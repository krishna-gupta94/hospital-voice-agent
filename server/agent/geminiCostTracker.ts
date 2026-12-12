import type { UsageMetadata } from '@google/genai';
import type { CallCostSummary, CallLogRecord } from '../../shared/types.ts';
import type { GeminiPricingRates } from '../config/env.ts';

export interface GeminiTokenCounts {
  audio_input_tokens: number;
  audio_output_tokens: number;
  text_input_tokens: number;
  text_output_tokens: number;
  thinking_tokens: number;
}

export interface CalculatedGeminiCost {
  costUsd: number;
  costInr: number;
}

export interface SessionUsageSummary {
  hasUsageMetadata: boolean;
  audio_input_tokens: number | null;
  audio_output_tokens: number | null;
  text_input_tokens: number | null;
  text_output_tokens: number | null;
  thinking_tokens: number | null;
  gemini_cost_usd: number | null;
  gemini_cost_inr: number | null;
}

/**
 * Computes exact USD & INR Gemini Live cost from real token counts reported by
 * `usageMetadata` and configured `.env` rates.
 * Thinking tokens are billed at the text output rate.
 */
export function calculateGeminiCallCost(
  tokens: GeminiTokenCounts,
  rates: GeminiPricingRates
): CalculatedGeminiCost {
  const usd =
    (tokens.audio_input_tokens * rates.audioInputUsdPer1M +
      tokens.audio_output_tokens * rates.audioOutputUsdPer1M +
      tokens.text_input_tokens * rates.textInputUsdPer1M +
      (tokens.text_output_tokens + tokens.thinking_tokens) *
        rates.textOutputUsdPer1M) /
    1_000_000;
  const inr = usd * rates.usdInrRate;
  return {
    costUsd: Number(usd.toFixed(6)),
    costInr: Number(inr.toFixed(4)),
  };
}

function sumModalityTokens(
  details: ReadonlyArray<{ modality?: string; tokenCount?: number }> | undefined,
  target: 'AUDIO' | 'TEXT'
): number {
  if (!Array.isArray(details)) return 0;
  let total = 0;
  for (const d of details) {
    if (String(d.modality || '').toUpperCase() === target) {
      const count = Number(d.tokenCount || 0);
      if (Number.isFinite(count) && count > 0) total += Math.round(count);
    }
  }
  return total;
}

/**
 * Accumulates real `usageMetadata` reported by Gemini Live (`gemini-3.8-live`)
 * across a single voice session. NEVER estimates tokens from audio duration or text length.
 */
export class SessionUsageTracker {
  private hasRealUsage = false;
  private audioInputTokens = 0;
  private audioOutputTokens = 0;
  private textInputTokens = 0;
  private textOutputTokens = 0;
  private thinkingTokens = 0;

  recordUsageMetadata(meta: UsageMetadata | undefined | null): void {
    if (!meta) return;

    const promptDetails = meta.promptTokensDetails;
    const responseDetails =
      meta.responseTokensDetails ??
      (meta as { candidatesTokensDetails?: typeof meta.responseTokensDetails })
        .candidatesTokensDetails;

    let audioIn = sumModalityTokens(promptDetails, 'AUDIO');
    let textIn = sumModalityTokens(promptDetails, 'TEXT');
    let audioOut = sumModalityTokens(responseDetails, 'AUDIO');
    let textOut = sumModalityTokens(responseDetails, 'TEXT');
    const thoughts = Math.max(0, Math.round(Number(meta.thoughtsTokenCount || 0)));

    // Fallback to aggregate prompt/response counts when modality breakdown is absent
    if (audioIn === 0 && textIn === 0 && typeof meta.promptTokenCount === 'number' && meta.promptTokenCount > 0) {
      textIn = Math.round(meta.promptTokenCount);
    }
    if (audioOut === 0 && textOut === 0) {
      const respCount =
        typeof meta.responseTokenCount === 'number'
          ? meta.responseTokenCount
          : typeof (meta as { candidatesTokenCount?: number }).candidatesTokenCount === 'number'
            ? (meta as { candidatesTokenCount?: number }).candidatesTokenCount!
            : 0;
      if (respCount > 0) {
        audioOut = Math.round(respCount);
      }
    }

    if (
      audioIn === 0 &&
      textIn === 0 &&
      audioOut === 0 &&
      textOut === 0 &&
      thoughts === 0
    ) {
      return;
    }

    this.hasRealUsage = true;
    this.audioInputTokens += audioIn;
    this.audioOutputTokens += audioOut;
    this.textInputTokens += textIn;
    this.textOutputTokens += textOut;
    this.thinkingTokens += thoughts;
  }

  finalize(rates: GeminiPricingRates): SessionUsageSummary {
    if (!this.hasRealUsage) {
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

    const totalCost = calculateGeminiCallCost(
      {
        audio_input_tokens: this.audioInputTokens,
        audio_output_tokens: this.audioOutputTokens,
        text_input_tokens: this.textInputTokens,
        text_output_tokens: this.textOutputTokens,
        thinking_tokens: this.thinkingTokens,
      },
      rates
    );

    return {
      hasUsageMetadata: true,
      audio_input_tokens: this.audioInputTokens,
      audio_output_tokens: this.audioOutputTokens,
      text_input_tokens: this.textInputTokens,
      text_output_tokens: this.textOutputTokens,
      thinking_tokens: this.thinkingTokens,
      gemini_cost_usd: totalCost.costUsd,
      gemini_cost_inr: totalCost.costInr,
    };
  }
}

function getEffectiveCallCostInr(log: CallLogRecord): number | null {
  if (typeof log.gemini_cost_inr === 'number' && Number.isFinite(log.gemini_cost_inr)) {
    return log.gemini_cost_inr;
  }
  return null;
}

/**
 * Computes Today's Gemini Live Cost, This Month's Cost, Total Calls,
 * and Average Cost per Call (₹) from persisted MongoDB call logs.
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

  let monthCalls = 0;
  let monthMetered = 0;
  let monthCost = 0;

  let totalCalls = 0;
  let totalMetered = 0;
  let totalCost = 0;

  for (const log of logs) {
    totalCalls += 1;
    const cost = getEffectiveCallCostInr(log);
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
      if (metered) {
        monthMetered += 1;
        monthCost += cost;
      }
    }

    if (sameDay) {
      todayCalls += 1;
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
    month_calls: monthCalls,
    month_metered_calls: monthMetered,
    month_cost_inr: Number(monthCost.toFixed(4)),
    avg_cost_per_call_inr:
      totalMetered > 0 ? Number((totalCost / totalMetered).toFixed(4)) : null,
    total_calls: totalCalls,
    total_metered_calls: totalMetered,
    total_cost_inr: Number(totalCost.toFixed(4)),
  };
}
