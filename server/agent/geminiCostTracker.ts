import type { UsageMetadata } from '@google/genai';
import type { CallCostSummary, CallLogRecord } from '../../shared/types.ts';
import type { GeminiPricingRates } from '../config/env.ts';
import { formatLocalDateIso } from '../storage/slotUtils.ts';

export interface SessionTokenTotals {
  audio_input_tokens: number;
  audio_output_tokens: number;
  text_input_tokens: number;
  text_output_tokens: number;
  thinking_tokens?: number;
}

export interface FinalizedSessionUsage {
  hasUsageMetadata: boolean;
  audio_input_tokens: number | null;
  audio_output_tokens: number | null;
  text_input_tokens: number | null;
  text_output_tokens: number | null;
  thinking_tokens: number | null;
  gemini_cost_usd: number | null;
  gemini_cost_inr: number | null;
}

interface ModalityDetailLike {
  modality?: string;
  tokenCount?: number;
}

interface UsageMetadataLike extends UsageMetadata {
  candidatesTokenCount?: number;
  candidatesTokensDetails?: ModalityDetailLike[];
}

function toSafeCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function splitByModality(details?: ModalityDetailLike[]): {
  audio: number;
  text: number;
  found: boolean;
} {
  if (!Array.isArray(details) || details.length === 0) {
    return { audio: 0, text: 0, found: false };
  }

  let audio = 0;
  let text = 0;
  let found = false;

  for (const item of details) {
    const count = toSafeCount(item?.tokenCount);
    if (count <= 0) continue;
    found = true;
    const mod = String(item?.modality || 'TEXT').toUpperCase();
    if (mod === 'AUDIO') {
      audio += count;
    } else {
      // Official Gemini MediaModality spec treats unspecified / text / document tokens as TEXT
      text += count;
    }
  }

  return { audio, text, found };
}

/**
 * Computes USD and INR cost from exact token counts and configured .env rates.
 * Formula:
 *   cost_usd = (audio_in * rate_audio_in + audio_out * rate_audio_out
 *             + text_in * rate_text_in + text_out * rate_text_out) / 1_000_000
 *   cost_inr = cost_usd * usd_inr_rate
 */
export function calculateGeminiCallCost(
  tokens: SessionTokenTotals,
  rates: GeminiPricingRates
): { costUsd: number; costInr: number } {
  const costUsd =
    (tokens.audio_input_tokens * rates.audioInputUsdPer1M +
      tokens.audio_output_tokens * rates.audioOutputUsdPer1M +
      tokens.text_input_tokens * rates.textInputUsdPer1M +
      tokens.text_output_tokens * rates.textOutputUsdPer1M) /
    1_000_000;

  const costInr = costUsd * rates.usdInrRate;
  return {
    costUsd: Number(costUsd.toFixed(6)),
    costInr: Number(costInr.toFixed(4)),
  };
}

/**
 * Accumulates real Gemini Live API `usageMetadata` frames emitted during a
 * single voice session — zero extra API calls, zero estimation when metadata
 * is absent (returns null cost & null token counts if none received).
 */
export class SessionUsageTracker {
  private hasUsage = false;
  private audioInputTokens = 0;
  private audioOutputTokens = 0;
  private textInputTokens = 0;
  private textOutputTokens = 0;
  private thinkingTokens = 0;

  recordUsageMetadata(rawUsage: UsageMetadataLike | undefined | null): boolean {
    if (!rawUsage || typeof rawUsage !== 'object') return false;

    let frameAudioIn = 0;
    let frameTextIn = 0;
    let frameAudioOut = 0;
    let frameTextOut = 0;
    let frameThinking = 0;
    let frameHasCounts = false;

    // 1. Prompt / Input tokens (audio vs text)
    const promptSplit = splitByModality(rawUsage.promptTokensDetails);
    if (promptSplit.found) {
      frameAudioIn += promptSplit.audio;
      frameTextIn += promptSplit.text;
      frameHasCounts = true;
    } else {
      const promptTotal = toSafeCount(rawUsage.promptTokenCount);
      if (promptTotal > 0) {
        frameTextIn += promptTotal;
        frameHasCounts = true;
      }
    }

    // Tool-use prompt tokens (function responses sent back to model as input)
    const toolSplit = splitByModality(rawUsage.toolUsePromptTokensDetails);
    if (toolSplit.found) {
      frameAudioIn += toolSplit.audio;
      frameTextIn += toolSplit.text;
      frameHasCounts = true;
    } else {
      const toolTotal = toSafeCount(rawUsage.toolUsePromptTokenCount);
      if (toolTotal > 0) {
        frameTextIn += toolTotal;
        frameHasCounts = true;
      }
    }

    // 2. Response / Output tokens (audio vs text)
    const responseDetails =
      rawUsage.responseTokensDetails && rawUsage.responseTokensDetails.length > 0
        ? rawUsage.responseTokensDetails
        : rawUsage.candidatesTokensDetails;
    const responseSplit = splitByModality(responseDetails);
    if (responseSplit.found) {
      frameAudioOut += responseSplit.audio;
      frameTextOut += responseSplit.text;
      frameHasCounts = true;
    } else {
      const responseTotal = toSafeCount(
        rawUsage.responseTokenCount ?? rawUsage.candidatesTokenCount
      );
      if (responseTotal > 0) {
        frameTextOut += responseTotal;
        frameHasCounts = true;
      }
    }

    // Thoughts tokens are billed as text output tokens per official Gemini pricing
    // and also tracked separately in `thinking_tokens` for visibility.
    const thoughtsTotal = toSafeCount(rawUsage.thoughtsTokenCount);
    if (thoughtsTotal > 0) {
      frameTextOut += thoughtsTotal;
      frameThinking += thoughtsTotal;
      frameHasCounts = true;
    }

    if (!frameHasCounts) {
      return false;
    }

    this.hasUsage = true;
    this.audioInputTokens += frameAudioIn;
    this.audioOutputTokens += frameAudioOut;
    this.textInputTokens += frameTextIn;
    this.textOutputTokens += frameTextOut;
    this.thinkingTokens += frameThinking;
    return true;
  }

  finalize(rates: GeminiPricingRates): FinalizedSessionUsage {
    if (!this.hasUsage) {
      return {
        hasUsageMetadata: false,
        audio_input_tokens: null,
        audio_output_tokens: null,
        text_input_tokens: null,
        text_output_tokens: null,
        thinking_tokens: null,
        gemini_cost_usd: null,
        gemini_cost_inr: null,
      };
    }

    const totals: SessionTokenTotals = {
      audio_input_tokens: this.audioInputTokens,
      audio_output_tokens: this.audioOutputTokens,
      text_input_tokens: this.textInputTokens,
      text_output_tokens: this.textOutputTokens,
      thinking_tokens: this.thinkingTokens,
    };
    const { costUsd, costInr } = calculateGeminiCallCost(totals, rates);

    return {
      hasUsageMetadata: true,
      audio_input_tokens: totals.audio_input_tokens,
      audio_output_tokens: totals.audio_output_tokens,
      text_input_tokens: totals.text_input_tokens,
      text_output_tokens: totals.text_output_tokens,
      thinking_tokens: this.thinkingTokens,
      gemini_cost_usd: costUsd,
      gemini_cost_inr: costInr,
    };
  }
}

function getLocalDateIsoFromTimestamp(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return String(isoTimestamp || '').slice(0, 10);
  }
  return formatLocalDateIso(parsed);
}

/**
 * Pure aggregator for the Admin Portal Gemini Cost Summary Box:
 * - Today's total calls & today's total Gemini cost (INR)
 * - Current month's total Gemini cost (INR)
 * - Average cost per metered call (INR) — null when no metered calls exist
 */
export function computeCallCostSummary(
  callLogs: CallLogRecord[],
  now: Date = new Date()
): CallCostSummary {
  const todayIso = formatLocalDateIso(now);
  const currentMonthPrefix = todayIso.slice(0, 7); // YYYY-MM

  let todayCalls = 0;
  let todayMeteredCalls = 0;
  let todayCostInr = 0;

  let monthCalls = 0;
  let monthMeteredCalls = 0;
  let monthCostInr = 0;

  let totalCalls = 0;
  let totalMeteredCalls = 0;
  let totalCostInr = 0;

  for (const log of callLogs) {
    totalCalls += 1;
    const hasCost =
      typeof log.gemini_cost_inr === 'number' &&
      Number.isFinite(log.gemini_cost_inr);
    const cost = hasCost ? log.gemini_cost_inr! : 0;

    if (hasCost) {
      totalMeteredCalls += 1;
      totalCostInr += cost;
    }

    const logDateIso = getLocalDateIsoFromTimestamp(log.started_at);
    if (logDateIso.startsWith(currentMonthPrefix)) {
      monthCalls += 1;
      if (hasCost) {
        monthMeteredCalls += 1;
        monthCostInr += cost;
      }
    }

    if (logDateIso === todayIso) {
      todayCalls += 1;
      if (hasCost) {
        todayMeteredCalls += 1;
        todayCostInr += cost;
      }
    }
  }

  const avgCostPerCallInr =
    totalMeteredCalls > 0
      ? Number((totalCostInr / totalMeteredCalls).toFixed(4))
      : null;

  return {
    today_calls: todayCalls,
    today_metered_calls: todayMeteredCalls,
    today_cost_inr: Number(todayCostInr.toFixed(4)),
    month_calls: monthCalls,
    month_metered_calls: monthMeteredCalls,
    month_cost_inr: Number(monthCostInr.toFixed(4)),
    avg_cost_per_call_inr: avgCostPerCallInr,
    total_calls: totalCalls,
    total_metered_calls: totalMeteredCalls,
    total_cost_inr: Number(totalCostInr.toFixed(4)),
  };
}
