import type {
  CallCostSummary,
  CallLogRecord,
  CallTurnUsage,
} from '../../shared/types.ts';
import {
  CF_3B_INPUT_NEURONS_PER_1M,
  CF_3B_OUTPUT_NEURONS_PER_1M,
  type BrainPricingRates,
  type LlmProvider,
} from '../config/env.ts';

export interface BrainTokenCounts {
  input_tokens: number;
  output_tokens: number;
}

export interface CalculatedBrainCost {
  costUsd: number;
  costInr: number;
  neuronsUsed: number | null;
}

export interface SessionUsageSummary {
  hasUsageMetadata: boolean;
  llm_provider: LlmProvider;
  is_test_provider: boolean;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  neurons_used: number | null;
  brain_cost_usd: number | null;
  brain_cost_inr: number | null;
  stt_cost_inr: number;
  tts_cost_inr: number;
  per_turn_usage: CallTurnUsage[];
  /** Backward-compatible legacy mirror fields so existing UI/records stay intact. */
  audio_input_tokens: number | null;
  audio_output_tokens: number | null;
  text_input_tokens: number | null;
  text_output_tokens: number | null;
  thinking_tokens: number | null;
  gemini_cost_usd: number | null;
  gemini_cost_inr: number | null;
}

/**
 * Computes Cloudflare Workers AI Neurons for Llama 3.2 3B Instruct:
 *   round(input_tokens * 4625 / 1e6 + output_tokens * 30475 / 1e6)
 */
export function calculateCloudflareNeurons(
  tokens: BrainTokenCounts,
  rates?: Pick<BrainPricingRates, 'inputNeuronsPer1M' | 'outputNeuronsPer1M'>
): number {
  const inRate =
    rates?.inputNeuronsPer1M && rates.inputNeuronsPer1M > 0
      ? rates.inputNeuronsPer1M
      : CF_3B_INPUT_NEURONS_PER_1M;
  const outRate =
    rates?.outputNeuronsPer1M && rates.outputNeuronsPer1M > 0
      ? rates.outputNeuronsPer1M
      : CF_3B_OUTPUT_NEURONS_PER_1M;
  return Math.round(
    (tokens.input_tokens * inRate) / 1_000_000 +
      (tokens.output_tokens * outRate) / 1_000_000
  );
}

/**
 * Computes exact USD & INR brain API cost (plus Cloudflare Neurons when
 * provider === 'cloudflare') from real token counts and configured `.env` rates.
 * Returns ₹0 when `rates.isTestProvider` (`nvidia-test`).
 * Self-hosted STT (faster-whisper) and TTS (Kokoro) cost ₹0.
 */
export function calculateBrainCallCost(
  tokens: BrainTokenCounts,
  rates: BrainPricingRates
): CalculatedBrainCost {
  const neuronsUsed =
    rates.provider === 'cloudflare'
      ? calculateCloudflareNeurons(tokens, rates)
      : null;

  if (rates.isTestProvider) {
    return { costUsd: 0, costInr: 0, neuronsUsed: null };
  }
  const usd =
    (tokens.input_tokens * rates.inputUsdPer1M +
      tokens.output_tokens * rates.outputUsdPer1M) /
    1_000_000;
  const inr = usd * rates.usdInrRate;
  return {
    costUsd: Number(usd.toFixed(6)),
    costInr: Number(inr.toFixed(4)),
    neuronsUsed,
  };
}

/**
 * Accumulates real `prompt_tokens` and `completion_tokens` reported by every
 * Cloudflare Workers AI / DeepInfra / OpenAI-compatible Brain API call during
 * a single voice session. NEVER estimates tokens from audio duration or text length.
 */
export class SessionUsageTracker {
  private hasRealUsage = false;
  private inputTokens = 0;
  private outputTokens = 0;
  private readonly turnUsage: CallTurnUsage[] = [];

  recordBrainTurnUsage(input: {
    promptTokens: number;
    completionTokens: number;
    model: string;
    rates: BrainPricingRates;
    latencyMs?: number | null;
    timestamp?: string;
  }): CallTurnUsage | null {
    const prompt = Math.max(0, Math.round(input.promptTokens || 0));
    const completion = Math.max(0, Math.round(input.completionTokens || 0));
    if (prompt === 0 && completion === 0) return null;

    this.hasRealUsage = true;
    this.inputTokens += prompt;
    this.outputTokens += completion;

    const cost = calculateBrainCallCost(
      { input_tokens: prompt, output_tokens: completion },
      input.rates
    );

    const record: CallTurnUsage = {
      turn_index: this.turnUsage.length + 1,
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      neurons_used: cost.neuronsUsed,
      cost_usd: cost.costUsd,
      cost_inr: cost.costInr,
      model: input.model,
      latency_ms:
        typeof input.latencyMs === 'number'
          ? Math.max(0, Math.round(input.latencyMs))
          : null,
      timestamp: input.timestamp || new Date().toISOString(),
    };
    this.turnUsage.push(record);
    return record;
  }

  getPerTurnUsage(): CallTurnUsage[] {
    return [...this.turnUsage];
  }

  finalize(rates: BrainPricingRates): SessionUsageSummary {
    if (!this.hasRealUsage) {
      return {
        hasUsageMetadata: false,
        llm_provider: rates.provider,
        is_test_provider: rates.isTestProvider,
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        neurons_used: null,
        brain_cost_usd: null,
        brain_cost_inr: null,
        stt_cost_inr: 0,
        tts_cost_inr: 0,
        per_turn_usage: [],
        audio_input_tokens: null,
        audio_output_tokens: null,
        text_input_tokens: null,
        text_output_tokens: null,
        thinking_tokens: null,
        gemini_cost_usd: null,
        gemini_cost_inr: null,
      };
    }

    const totalCost = calculateBrainCallCost(
      { input_tokens: this.inputTokens, output_tokens: this.outputTokens },
      rates
    );

    return {
      hasUsageMetadata: true,
      llm_provider: rates.provider,
      is_test_provider: rates.isTestProvider,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      total_tokens: this.inputTokens + this.outputTokens,
      neurons_used: totalCost.neuronsUsed,
      brain_cost_usd: totalCost.costUsd,
      brain_cost_inr: totalCost.costInr,
      stt_cost_inr: 0,
      tts_cost_inr: 0,
      per_turn_usage: [...this.turnUsage],
      audio_input_tokens: 0,
      audio_output_tokens: 0,
      text_input_tokens: this.inputTokens,
      text_output_tokens: this.outputTokens,
      thinking_tokens: null,
      gemini_cost_usd: totalCost.costUsd,
      gemini_cost_inr: totalCost.costInr,
    };
  }
}

function getEffectiveCallCostInr(log: CallLogRecord): number | null {
  if (typeof log.brain_cost_inr === 'number' && Number.isFinite(log.brain_cost_inr)) {
    return log.brain_cost_inr;
  }
  if (typeof log.gemini_cost_inr === 'number' && Number.isFinite(log.gemini_cost_inr)) {
    return log.gemini_cost_inr;
  }
  return null;
}

function getEffectiveCallNeurons(log: CallLogRecord): number {
  if (typeof log.neurons_used === 'number' && Number.isFinite(log.neurons_used)) {
    return Math.max(0, Math.round(log.neurons_used));
  }
  if (
    log.llm_provider === 'cloudflare' &&
    typeof log.input_tokens === 'number' &&
    typeof log.output_tokens === 'number'
  ) {
    return calculateCloudflareNeurons({
      input_tokens: log.input_tokens,
      output_tokens: log.output_tokens,
    });
  }
  return 0;
}

/**
 * Computes Today's Brain Cost & Neurons, This Month's Brain Cost & Neurons,
 * Total Calls, and Average Cost per Call (₹) from persisted MongoDB call logs.
 */
export function computeCallCostSummary(
  logs: CallLogRecord[],
  now: Date = new Date()
): CallCostSummary {
  const todayYear = now.getFullYear();
  const todayMonth = now.getMonth();
  const todayDate = now.getDate();

  let todayCalls = 0;
  let todayMetered = 0;
  let todayCost = 0;
  let todayNeurons = 0;

  let monthCalls = 0;
  let monthMetered = 0;
  let monthCost = 0;
  let monthNeurons = 0;

  let totalCalls = 0;
  let totalMetered = 0;
  let totalCost = 0;

  for (const log of logs) {
    totalCalls += 1;
    const cost = getEffectiveCallCostInr(log);
    const neurons = getEffectiveCallNeurons(log);
    const metered = cost !== null;
    if (metered) {
      totalMetered += 1;
      totalCost += cost;
    }

    const started = new Date(log.started_at);
    if (Number.isNaN(started.getTime())) continue;

    const sameYear = started.getFullYear() === todayYear;
    const sameMonth = sameYear && started.getMonth() === todayMonth;
    const sameDay = sameMonth && started.getDate() === todayDate;

    if (sameMonth) {
      monthCalls += 1;
      monthNeurons += neurons;
      if (metered) {
        monthMetered += 1;
        monthCost += cost;
      }
    }

    if (sameDay) {
      todayCalls += 1;
      todayNeurons += neurons;
      if (metered) {
        todayMetered += 1;
        todayCost += cost;
      }
    }
  }

  return {
    today_calls: todayCalls,
    today_metered_calls: todayMetered,
    today_cost_inr: Number(todayCost.toFixed(4)),
    today_neurons: todayNeurons,
    month_calls: monthCalls,
    month_metered_calls: monthMetered,
    month_cost_inr: Number(monthCost.toFixed(4)),
    month_neurons: monthNeurons,
    avg_cost_per_call_inr:
      totalMetered > 0 ? Number((totalCost / totalMetered).toFixed(4)) : null,
    total_calls: totalCalls,
    total_metered_calls: totalMetered,
    total_cost_inr: Number(totalCost.toFixed(4)),
  };
}
