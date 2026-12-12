/**
 * OpenAI-compatible text-only Brain client for Cloudflare Workers AI,
 * DeepInfra, and optional nvidia-test endpoints.
 *
 * Design guarantees:
 * - Receives the VERBATIM system prompt and the FULL untrimmed conversation history on every turn
 *   (ZERO compaction, ZERO summarization, ZERO trimming, ZERO thinkingConfig).
 * - Streams text deltas and OpenAI-format tool calls (`function`) back to VoiceAgentSession.
 * - Captures REAL API token usage (`prompt_tokens`, `completion_tokens`, `total_tokens`) from
 *   every response (`stream_options: { include_usage: true }`) — never estimates.
 * - Handles Cloudflare Workers AI error envelopes (HTTP 429 / error code 3036 daily Neurons
 *   exhaustion, HTTP 401/403 auth errors) via typed `BrainApiError` without ever logging tokens.
 * - Handles Cloudflare Workers AI quirks (object-typed `function.arguments`, optional-field
 *   400 fallback for `stream_options`/`tool_choice` without ever dropping `tools`).
 */

import type { LlmProvider } from '../config/env.ts';
import type { OpenAiToolDefinition } from './tools.ts';

export interface BrainToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type BrainChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    }
  | {
      role: 'tool';
      tool_call_id: string;
      name: string;
      content: string;
    };

export interface BrainTokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface BrainTurnRequest {
  model: string;
  messages: BrainChatMessage[];
  tools: OpenAiToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface BrainTurnResult {
  text: string;
  toolCalls: BrainToolCall[];
  usage: BrainTokenUsage | null;
  firstTokenMs: number | null;
  totalMs: number;
  model: string;
}

export type BrainStreamTurnFn = (
  req: BrainTurnRequest
) => Promise<BrainTurnResult>;

export class BrainApiError extends Error {
  readonly status: number;
  readonly provider: LlmProvider;
  readonly model: string;
  readonly errorCode: number | null;
  readonly isQuotaExhausted: boolean;
  readonly isAuthError: boolean;
  readonly rawBody: string;

  constructor(params: {
    message: string;
    status: number;
    provider: LlmProvider;
    model: string;
    errorCode?: number | null;
    isQuotaExhausted?: boolean;
    isAuthError?: boolean;
    rawBody?: string;
  }) {
    super(params.message);
    this.name = 'BrainApiError';
    this.status = params.status;
    this.provider = params.provider;
    this.model = params.model;
    this.errorCode = params.errorCode ?? null;
    this.isQuotaExhausted = Boolean(params.isQuotaExhausted);
    this.isAuthError = Boolean(params.isAuthError);
    this.rawBody = (params.rawBody || '').slice(0, 500);
  }
}

interface RawSseChunk {
  model?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string | Record<string, unknown>;
        };
      }>;
    };
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string | Record<string, unknown>;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
}

function safeParseToolArgs(
  raw: string | Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function parseBrainApiError(
  status: number,
  errBody: string,
  provider: LlmProvider,
  model: string
): BrainApiError {
  let errorCode: number | null = null;
  let extractedMsg = errBody.slice(0, 300);

  try {
    const parsed = JSON.parse(errBody) as {
      errors?: Array<{ code?: number | string; message?: string }>;
      error?: { code?: number | string; message?: string } | string;
      message?: string;
    };

    // Cloudflare Workers AI envelope: { success: false, errors: [{ code: 3036, message: "..." }] }
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const first = parsed.errors[0];
      if (first?.code !== undefined) {
        const numeric = Number(first.code);
        if (Number.isFinite(numeric)) errorCode = numeric;
      }
      if (first?.message) {
        extractedMsg = first.message;
      }
    } else if (parsed.error && typeof parsed.error === 'object') {
      if (parsed.error.code !== undefined) {
        const numeric = Number(parsed.error.code);
        if (Number.isFinite(numeric)) errorCode = numeric;
      }
      if (parsed.error.message) {
        extractedMsg = parsed.error.message;
      }
    } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
      extractedMsg = parsed.error.trim();
    } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
      extractedMsg = parsed.message.trim();
    }
  } catch {
    // Non-JSON error body — keep truncated raw text
  }

  const lower = `${extractedMsg} ${errBody}`.toLowerCase();
  const isQuotaExhausted =
    status === 429 ||
    errorCode === 3036 ||
    /\b3036\b|free allocation|neurons.*exhaust|rate limit|quota exceeded/i.test(
      lower
    );
  const isAuthError = status === 401 || status === 403;

  const codeLabel = errorCode !== null ? ` code=${errorCode}` : '';
  return new BrainApiError({
    message: `Brain API HTTP ${status}${codeLabel} (${provider}/${model}): ${extractedMsg.slice(0, 300)}`,
    status,
    provider,
    model,
    errorCode,
    isQuotaExhausted,
    isAuthError,
    rawBody: errBody,
  });
}

export class LlmBrainClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly provider: LlmProvider;
  private readonly streamTurnOverride: BrainStreamTurnFn | null;

  constructor(options: {
    baseUrl: string;
    apiKey: string;
    model: string;
    provider?: LlmProvider;
    streamTurnFn?: BrainStreamTurnFn | null;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.defaultModel = options.model;
    this.provider = options.provider ?? 'deepinfra';
    this.streamTurnOverride = options.streamTurnFn ?? null;
  }

  private buildRequestBody(
    req: BrainTurnRequest,
    model: string,
    opts?: { omitStreamOptions?: boolean; omitToolChoice?: boolean }
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      stream: true,
      temperature: req.temperature ?? 0.35,
    };

    if (!opts?.omitStreamOptions) {
      body.stream_options = { include_usage: true };
    }

    if (req.tools.length > 0) {
      body.tools = req.tools;
      if (!opts?.omitToolChoice) {
        body.tool_choice = 'auto';
      }
    }

    if (typeof req.maxTokens === 'number' && req.maxTokens > 0) {
      body.max_tokens = req.maxTokens;
    }

    return body;
  }

  async streamTurn(req: BrainTurnRequest): Promise<BrainTurnResult> {
    if (this.streamTurnOverride) {
      return this.streamTurnOverride(req);
    }

    const t0 = Date.now();
    const model = (req.model || this.defaultModel).trim();
    const endpoint = `${this.baseUrl}/chat/completions`;

    const postOnce = async (opts?: {
      omitStreamOptions?: boolean;
      omitToolChoice?: boolean;
    }) => {
      const body = this.buildRequestBody(req, model, opts);
      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
    };

    let response = await postOnce();

    // Cloudflare-only defensive parameter shaping: if a Cloudflare model build
    // rejects an optional OpenAI parameter (stream_options or tool_choice) with
    // HTTP 400, retry ONCE omitting ONLY that optional field — NEVER drop `tools`.
    if (!response.ok && response.status === 400 && this.provider === 'cloudflare') {
      const firstErrBody = await response.text().catch(() => '');
      const mentionsStreamOptions = /stream_options|include_usage/i.test(
        firstErrBody
      );
      const mentionsToolChoice = /tool_choice/i.test(firstErrBody);
      if (mentionsStreamOptions || mentionsToolChoice) {
        console.warn(
          `[LlmBrainClient] Cloudflare rejected optional field (${[
            mentionsStreamOptions ? 'stream_options' : '',
            mentionsToolChoice ? 'tool_choice' : '',
          ]
            .filter(Boolean)
            .join(', ')}) — retrying once with tools preserved`
        );
        response = await postOnce({
          omitStreamOptions: mentionsStreamOptions,
          omitToolChoice: mentionsToolChoice,
        });
      } else {
        throw parseBrainApiError(
          response.status,
          firstErrBody,
          this.provider,
          model
        );
      }
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw parseBrainApiError(response.status, errBody, this.provider, model);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // Non-streaming JSON fallback if upstream ignores stream:true
    if (contentType.includes('application/json') || !response.body) {
      const data = (await response.json()) as RawSseChunk;
      const firstTokenMs = Math.max(0, Date.now() - t0);
      const choice = data.choices?.[0];
      const text = (choice?.message?.content ?? '').trim();
      if (text) {
        req.onTextDelta?.(text);
      }
      const toolCalls: BrainToolCall[] = (choice?.message?.tool_calls ?? []).map(
        (tc, idx) => ({
          id: tc.id || `call_${Date.now()}_${idx}`,
          name: tc.function?.name || '',
          args: safeParseToolArgs(tc.function?.arguments),
        })
      );
      const usage: BrainTokenUsage | null =
        data.usage &&
        (typeof data.usage.prompt_tokens === 'number' ||
          typeof data.usage.completion_tokens === 'number')
          ? {
              prompt_tokens: Math.max(0, Math.round(data.usage.prompt_tokens ?? 0)),
              completion_tokens: Math.max(
                0,
                Math.round(data.usage.completion_tokens ?? 0)
              ),
              total_tokens: Math.max(
                0,
                Math.round(
                  data.usage.total_tokens ??
                    (data.usage.prompt_tokens ?? 0) +
                      (data.usage.completion_tokens ?? 0)
                )
              ),
            }
          : null;

      return {
        text,
        toolCalls: toolCalls.filter((tc) => Boolean(tc.name)),
        usage,
        firstTokenMs,
        totalMs: Math.max(0, Date.now() - t0),
        model: data.model || model,
      };
    }

    // Standard OpenAI SSE streaming response
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';
    let fullText = '';
    let firstTokenMs: number | null = null;
    let resolvedModel = model;
    let usage: BrainTokenUsage | null = null;

    const toolBuilders = new Map<
      number,
      {
        id: string;
        name: string;
        argumentsRaw: string;
        argumentsObj: Record<string, unknown> | null;
      }
    >();

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) return;
      if (!line.startsWith('data:')) return;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr || payloadStr === '[DONE]') return;

      let chunk: RawSseChunk;
      try {
        chunk = JSON.parse(payloadStr) as RawSseChunk;
      } catch {
        return;
      }

      if (chunk.model) {
        resolvedModel = chunk.model;
      }

      if (
        chunk.usage &&
        (typeof chunk.usage.prompt_tokens === 'number' ||
          typeof chunk.usage.completion_tokens === 'number')
      ) {
        const promptTokens = Math.max(0, Math.round(chunk.usage.prompt_tokens ?? 0));
        const completionTokens = Math.max(
          0,
          Math.round(chunk.usage.completion_tokens ?? 0)
        );
        usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: Math.max(
            promptTokens + completionTokens,
            Math.round(chunk.usage.total_tokens ?? 0)
          ),
        };
      }

      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (firstTokenMs === null) {
          firstTokenMs = Math.max(0, Date.now() - t0);
        }
        fullText += delta.content;
        req.onTextDelta?.(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (firstTokenMs === null) {
            firstTokenMs = Math.max(0, Date.now() - t0);
          }
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolBuilders.get(idx) ?? {
            id: tc.id || `call_${Date.now()}_${idx}`,
            name: '',
            argumentsRaw: '',
            argumentsObj: null,
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments !== undefined) {
            if (typeof tc.function.arguments === 'string') {
              existing.argumentsRaw += tc.function.arguments;
            } else if (
              tc.function.arguments &&
              typeof tc.function.arguments === 'object'
            ) {
              existing.argumentsObj = tc.function.arguments;
            }
          }
          toolBuilders.set(idx, existing);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let nlIdx = sseBuffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = sseBuffer.slice(0, nlIdx);
          sseBuffer = sseBuffer.slice(nlIdx + 1);
          processLine(line);
          nlIdx = sseBuffer.indexOf('\n');
        }
      }
      if (sseBuffer.trim()) {
        processLine(sseBuffer);
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: BrainToolCall[] = Array.from(toolBuilders.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, builder]) => ({
        id: builder.id,
        name: builder.name.trim(),
        args: builder.argumentsObj ?? safeParseToolArgs(builder.argumentsRaw),
      }))
      .filter((tc) => Boolean(tc.name));

    return {
      text: fullText.trim(),
      toolCalls,
      usage,
      firstTokenMs,
      totalMs: Math.max(0, Date.now() - t0),
      model: resolvedModel,
    };
  }
}
