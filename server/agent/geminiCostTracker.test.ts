import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaModality } from '@google/genai';
import type { CallLogRecord } from '../../shared/types.ts';
import {
  DEFAULT_GEMINI_AUDIO_INPUT_USD_PER_1M,
  DEFAULT_GEMINI_AUDIO_OUTPUT_USD_PER_1M,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
  DEFAULT_GEMINI_TEXT_INPUT_USD_PER_1M,
  DEFAULT_GEMINI_TEXT_OUTPUT_USD_PER_1M,
  DEFAULT_USD_INR_RATE,
  loadConfig,
  type GeminiPricingRates,
} from '../config/env.ts';
import {
  calculateGeminiCallCost,
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker.ts';

const DEFAULT_RATES: GeminiPricingRates = {
  audioInputUsdPer1M: DEFAULT_GEMINI_AUDIO_INPUT_USD_PER_1M,
  audioOutputUsdPer1M: DEFAULT_GEMINI_AUDIO_OUTPUT_USD_PER_1M,
  textInputUsdPer1M: DEFAULT_GEMINI_TEXT_INPUT_USD_PER_1M,
  textOutputUsdPer1M: DEFAULT_GEMINI_TEXT_OUTPUT_USD_PER_1M,
  usdInrRate: DEFAULT_USD_INR_RATE,
};

test('Multi-turn Gemini Live usageMetadata accumulates exact audio/text/thinking tokens and matches INR formula', () => {
  const tracker = new SessionUsageTracker();

  // Simulate 3 Live API turns reporting modality-specific token counts
  tracker.recordUsageMetadata({
    promptTokensDetails: [
      { modality: MediaModality.AUDIO, tokenCount: 1_200 },
      { modality: MediaModality.TEXT, tokenCount: 800 },
    ],
    responseTokensDetails: [
      { modality: MediaModality.AUDIO, tokenCount: 900 },
      { modality: MediaModality.TEXT, tokenCount: 120 },
    ],
    thoughtsTokenCount: 40,
  });

  tracker.recordUsageMetadata({
    promptTokensDetails: [
      { modality: MediaModality.AUDIO, tokenCount: 1_800 },
      { modality: MediaModality.TEXT, tokenCount: 1_200 },
    ],
    responseTokensDetails: [
      { modality: MediaModality.AUDIO, tokenCount: 1_100 },
      { modality: MediaModality.TEXT, tokenCount: 180 },
    ],
    thoughtsTokenCount: 60,
  });

  const finalized = tracker.finalize(DEFAULT_RATES);
  assert.equal(finalized.hasUsageMetadata, true);
  assert.equal(finalized.audio_input_tokens, 3_000);
  assert.equal(finalized.audio_output_tokens, 2_000);
  assert.equal(finalized.text_input_tokens, 2_000);
  assert.equal(finalized.text_output_tokens, 300);
  assert.equal(finalized.thinking_tokens, 100);

  // Manual formula:
  // audio_in:  3,000 * $3.00 / 1M = $0.0090
  // audio_out: 2,000 * $12.00 / 1M = $0.0240
  // text_in:   2,000 * $0.50 / 1M = $0.0010
  // text_out + thinking: (300 + 100) * $2.00 / 1M = $0.0008
  // Total USD = $0.0348 -> INR @ 88 = ₹3.0624
  const expectedUsd = Number(
    (
      (3_000 * 3 + 2_000 * 12 + 2_000 * 0.5 + (300 + 100) * 2) /
      1_000_000
    ).toFixed(6)
  );
  const expectedInr = Number((expectedUsd * 88).toFixed(4));

  assert.equal(finalized.gemini_cost_usd, expectedUsd);
  assert.equal(finalized.gemini_cost_inr, expectedInr);
});

test('Missing Gemini Live usageMetadata returns null tokens and null cost (never estimated)', () => {
  const tracker = new SessionUsageTracker();
  const finalized = tracker.finalize(DEFAULT_RATES);

  assert.equal(finalized.hasUsageMetadata, false);
  assert.equal(finalized.audio_input_tokens, null);
  assert.equal(finalized.audio_output_tokens, null);
  assert.equal(finalized.text_input_tokens, null);
  assert.equal(finalized.text_output_tokens, null);
  assert.equal(finalized.thinking_tokens, null);
  assert.equal(finalized.gemini_cost_usd, null);
  assert.equal(finalized.gemini_cost_inr, null);
});

test('Dashboard summary adds today calls, today Gemini Live cost, month cost, and avg cost per metered call', () => {
  const now = new Date(2026, 11, 5, 15, 30, 0);
  const todayCall: CallLogRecord = {
    session_id: 'CALL-TODAY-1',
    mode: 'inbound',
    model_name: DEFAULT_GEMINI_LIVE_MODEL,
    patient_name: 'Krishna Gupta',
    started_at: new Date(2026, 11, 5, 14, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 5, 14, 2, 0).toISOString(),
    duration_seconds: 120,
    end_reason: 'closing_silence_timeout',
    end_message: 'Completed',
    transcript_count: 14,
    matched_booking_id: 'APT-1001',
    audio_input_tokens: 3_000,
    audio_output_tokens: 2_000,
    text_input_tokens: 2_000,
    text_output_tokens: 300,
    thinking_tokens: 100,
    gemini_cost_usd: 0.0348,
    gemini_cost_inr: 3.0624,
  };

  const unmeteredTodayCall: CallLogRecord = {
    ...todayCall,
    session_id: 'CALL-TODAY-NULL',
    patient_name: null,
    duration_seconds: 12,
    end_reason: 'error',
    audio_input_tokens: null,
    audio_output_tokens: null,
    text_input_tokens: null,
    text_output_tokens: null,
    thinking_tokens: null,
    gemini_cost_usd: null,
    gemini_cost_inr: null,
  };

  const earlierMonthCall: CallLogRecord = {
    ...todayCall,
    session_id: 'CALL-MONTH-1',
    started_at: new Date(2026, 11, 2, 11, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 2, 11, 1, 30).toISOString(),
    duration_seconds: 90,
    gemini_cost_usd: 0.02,
    gemini_cost_inr: 1.76,
  };

  const summary = computeCallCostSummary(
    [todayCall, unmeteredTodayCall, earlierMonthCall],
    now
  );

  assert.equal(summary.today_calls, 2);
  assert.equal(summary.today_metered_calls, 1);
  assert.equal(summary.today_cost_inr, 3.0624);
  assert.equal(summary.month_calls, 3);
  assert.equal(summary.month_cost_inr, 4.8224);
  assert.equal(summary.avg_cost_per_call_inr, 2.4112);
});

test('Changing .env Gemini Live pricing rates affects ONLY new calls; previously saved call costs remain immutable', () => {
  const savedLogs: CallLogRecord[] = [];
  const sampleTokens = {
    audio_input_tokens: 3_000,
    audio_output_tokens: 2_000,
    text_input_tokens: 2_000,
    text_output_tokens: 300,
    thinking_tokens: 100,
  };

  const prevAudioIn = process.env.GEMINI_AUDIO_INPUT_USD_PER_1M;
  const prevAudioOut = process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M;
  const prevUsdInr = process.env.USD_INR_RATE;

  try {
    process.env.GEMINI_AUDIO_INPUT_USD_PER_1M = '3.0';
    process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = '12.0';
    process.env.USD_INR_RATE = '88';

    const cfg1 = loadConfig();
    const cost1 = calculateGeminiCallCost(sampleTokens, cfg1.geminiPricing);
    savedLogs.push({
      session_id: 'CALL-RATE-1',
      mode: 'inbound',
      model_name: cfg1.geminiLiveModel,
      patient_name: 'Patient One',
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      duration_seconds: 120,
      end_reason: 'closing_silence_timeout',
      end_message: 'Completed',
      transcript_count: 10,
      matched_booking_id: null,
      ...sampleTokens,
      gemini_cost_usd: cost1.costUsd,
      gemini_cost_inr: cost1.costInr,
    });

    process.env.GEMINI_AUDIO_INPUT_USD_PER_1M = '4.0';
    process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = '16.0';
    process.env.USD_INR_RATE = '92';
    const cfg2 = loadConfig();
    assert.equal(cfg2.geminiPricing.audioInputUsdPer1M, 4);
    assert.equal(cfg2.geminiPricing.audioOutputUsdPer1M, 16);
    assert.equal(cfg2.geminiPricing.usdInrRate, 92);

    const cost2 = calculateGeminiCallCost(sampleTokens, cfg2.geminiPricing);
    savedLogs.push({
      session_id: 'CALL-RATE-2',
      mode: 'inbound',
      model_name: cfg2.geminiLiveModel,
      patient_name: 'Patient Two',
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      duration_seconds: 120,
      end_reason: 'closing_silence_timeout',
      end_message: 'Completed',
      transcript_count: 10,
      matched_booking_id: null,
      ...sampleTokens,
      gemini_cost_usd: cost2.costUsd,
      gemini_cost_inr: cost2.costInr,
    });

    assert.equal(savedLogs[0].gemini_cost_inr, 3.0624);
    assert.notEqual(savedLogs[0].gemini_cost_inr, savedLogs[1].gemini_cost_inr);
  } finally {
    if (prevAudioIn === undefined) delete process.env.GEMINI_AUDIO_INPUT_USD_PER_1M;
    else process.env.GEMINI_AUDIO_INPUT_USD_PER_1M = prevAudioIn;
    if (prevAudioOut === undefined) delete process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M;
    else process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = prevAudioOut;
    if (prevUsdInr === undefined) delete process.env.USD_INR_RATE;
    else process.env.USD_INR_RATE = prevUsdInr;
  }
});

test('Pure Gemini Live config defaults to gemini-3.8-live and Kore voice without sending any thinking level', () => {
  assert.equal(DEFAULT_GEMINI_LIVE_MODEL, 'gemini-3.8-live');
  assert.equal(DEFAULT_GEMINI_LIVE_VOICE, 'Kore');

  const cfg = loadConfig({
    GEMINI_API_KEY: 'test-key',
  });
  assert.equal(cfg.geminiLiveModel, 'gemini-3.8-live');
  assert.equal(cfg.geminiLiveVoice, 'Kore');
  assert.equal('geminiThinkingLevel' in cfg, false);
});
