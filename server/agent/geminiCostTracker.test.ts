import test from 'node:test';
import assert from 'node:assert/strict';
import type { CallLogRecord } from '../../shared/types';
import { loadConfig, type GeminiPricingRates } from '../config/env';
import {
  calculateGeminiCallCost,
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker';

const DEFAULT_RATES: GeminiPricingRates = {
  audioInputUsdPer1M: 3.0,
  audioOutputUsdPer1M: 12.0,
  textInputUsdPer1M: 0.5,
  textOutputUsdPer1M: 2.0,
  usdInrRate: 88,
};

test('Acceptance Test 1: 2-minute multi-turn Gemini Live call accumulates exact audio/text tokens and matches manual INR formula', () => {
  const tracker = new SessionUsageTracker();

  // Simulate 6 conversational turns over a ~2-minute (120s) booking call
  // Gemini Live audio runs ~32 tokens/sec -> ~640 audio-in tokens per 20s turn, ~320 audio-out per 10s turn
  const turns = [
    { audioIn: 640, textIn: 520, audioOut: 320, textOut: 70 },
    { audioIn: 640, textIn: 240, audioOut: 320, textOut: 85 },
    { audioIn: 640, textIn: 220, audioOut: 320, textOut: 80 },
    { audioIn: 640, textIn: 210, audioOut: 320, textOut: 90 },
    { audioIn: 640, textIn: 210, audioOut: 320, textOut: 80 },
    { audioIn: 640, textIn: 200, audioOut: 320, textOut: 75 },
  ];

  for (const t of turns) {
    tracker.recordUsageMetadata({
      promptTokenCount: t.audioIn + t.textIn,
      responseTokenCount: t.audioOut + t.textOut,
      promptTokensDetails: [
        { modality: 'AUDIO' as never, tokenCount: t.audioIn },
        { modality: 'TEXT' as never, tokenCount: t.textIn },
      ],
      responseTokensDetails: [
        { modality: 'AUDIO' as never, tokenCount: t.audioOut },
        { modality: 'TEXT' as never, tokenCount: t.textOut },
      ],
    });
  }

  const finalized = tracker.finalize(DEFAULT_RATES);
  assert.equal(finalized.hasUsageMetadata, true);
  assert.equal(finalized.audio_input_tokens, 3_840);
  assert.equal(finalized.audio_output_tokens, 1_920);
  assert.equal(finalized.text_input_tokens, 1_600);
  assert.equal(finalized.text_output_tokens, 480);

  // Manual hand calculation:
  // audio_in:  3,840 * $3.00 / 1M = $0.011520
  // audio_out: 1,920 * $12.00 / 1M = $0.023040
  // text_in:   1,600 * $0.50 / 1M = $0.000800
  // text_out:    480 * $2.00 / 1M = $0.000960
  // Total USD = $0.036320 -> INR @ 88 = ₹3.19616 -> ₹3.1962
  const expectedUsd =
    (3_840 * 3.0 + 1_920 * 12.0 + 1_600 * 0.5 + 480 * 2.0) / 1_000_000;
  const expectedInr = Number((expectedUsd * 88).toFixed(4));

  assert.equal(finalized.gemini_cost_usd, Number(expectedUsd.toFixed(6)));
  assert.equal(finalized.gemini_cost_inr, expectedInr);

  console.info(
    `[CostTest1] 2m call (120s): audio_in=${finalized.audio_input_tokens}, audio_out=${finalized.audio_output_tokens}, text_in=${finalized.text_input_tokens}, text_out=${finalized.text_output_tokens} -> $${finalized.gemini_cost_usd} = ₹${finalized.gemini_cost_inr?.toFixed(2)}`
  );
});

test('Missing usageMetadata returns null tokens and null cost (never guessed)', () => {
  const tracker = new SessionUsageTracker();
  const finalized = tracker.finalize(DEFAULT_RATES);

  assert.equal(finalized.hasUsageMetadata, false);
  assert.equal(finalized.audio_input_tokens, null);
  assert.equal(finalized.audio_output_tokens, null);
  assert.equal(finalized.text_input_tokens, null);
  assert.equal(finalized.text_output_tokens, null);
  assert.equal(finalized.gemini_cost_usd, null);
  assert.equal(finalized.gemini_cost_inr, null);
});

test('Acceptance Test 2: Dashboard summary adds today calls, today cost, month cost, and avg cost per metered call', () => {
  const now = new Date(2026, 11, 5, 15, 30, 0); // 2026-12-05 local
  const todayCall: CallLogRecord = {
    session_id: 'CALL-TODAY-1',
    mode: 'inbound',
    model_name: 'gemini-4-live',
    patient_name: 'Krishna Gupta',
    started_at: new Date(2026, 11, 5, 14, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 5, 14, 2, 0).toISOString(),
    duration_seconds: 120,
    end_reason: 'closing_silence_timeout',
    end_message: 'Completed',
    transcript_count: 14,
    matched_booking_id: 'APT-1001',
    audio_input_tokens: 3_840,
    audio_output_tokens: 1_920,
    text_input_tokens: 1_600,
    text_output_tokens: 480,
    gemini_cost_inr: 3.1962,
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
    gemini_cost_inr: null,
  };

  const earlierMonthCall: CallLogRecord = {
    ...todayCall,
    session_id: 'CALL-MONTH-1',
    started_at: new Date(2026, 11, 2, 11, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 2, 11, 1, 30).toISOString(),
    duration_seconds: 90,
    gemini_cost_inr: 2.0038,
  };

  const summary = computeCallCostSummary(
    [todayCall, unmeteredTodayCall, earlierMonthCall],
    now
  );

  assert.equal(summary.today_calls, 2);
  assert.equal(summary.today_metered_calls, 1);
  assert.equal(summary.today_cost_inr, 3.1962);
  assert.equal(summary.month_calls, 3);
  assert.equal(summary.month_cost_inr, 5.2);
  // Average is strictly across the 2 metered calls (3.1962 + 2.0038) / 2 = 2.60
  assert.equal(summary.avg_cost_per_call_inr, 2.6);
});

test('Acceptance Test 3: Changing .env pricing rates affects ONLY new calls; previously saved call costs remain immutable', () => {
  const savedLogs: CallLogRecord[] = [];
  const sampleTokens = {
    audio_input_tokens: 3_840,
    audio_output_tokens: 1_920,
    text_input_tokens: 1_600,
    text_output_tokens: 480,
  };

  const prevAudioOut = process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M;
  const prevUsdInr = process.env.USD_INR_RATE;

  try {
    // 1. Call 1 with default rates (audioOut=$12, USD_INR=88)
    process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = '12.00';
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
      gemini_cost_inr: cost1.costInr,
    });

    // 2. Update .env rates (audioOut=$24, USD_INR=92) and place Call 2
    process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = '24.00';
    process.env.USD_INR_RATE = '92';
    const cfg2 = loadConfig();
    assert.equal(cfg2.geminiPricing.audioOutputUsdPer1M, 24);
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
      gemini_cost_inr: cost2.costInr,
    });

    // Call 1 cost MUST stay fixed at ₹3.1962; Call 2 uses new rate (₹5.4611)
    assert.equal(savedLogs[0].gemini_cost_inr, 3.1962);
    assert.equal(savedLogs[1].gemini_cost_inr, 5.4611);
    assert.notEqual(savedLogs[0].gemini_cost_inr, savedLogs[1].gemini_cost_inr);
  } finally {
    if (prevAudioOut === undefined)
      delete process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M;
    else process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M = prevAudioOut;

    if (prevUsdInr === undefined) delete process.env.USD_INR_RATE;
    else process.env.USD_INR_RATE = prevUsdInr;
  }
});
