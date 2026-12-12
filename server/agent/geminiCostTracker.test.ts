import test from 'node:test';
import assert from 'node:assert/strict';
import type { CallLogRecord } from '../../shared/types.ts';
import {
  DEFAULT_CF_3B_INPUT_USD_PER_1M,
  DEFAULT_CF_3B_OUTPUT_USD_PER_1M,
  DEFAULT_CLOUDFLARE_MODEL,
  DEFAULT_LLM_MODEL,
  FALLBACK_LLM_70B_MODEL,
  loadConfig,
  resolveBrainPricing,
  type BrainPricingRates,
} from '../config/env.ts';
import {
  calculateBrainCallCost,
  calculateCloudflareNeurons,
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker.ts';

const DEFAULT_8B_RATES: BrainPricingRates = {
  inputUsdPer1M: 0.02,
  outputUsdPer1M: 0.04,
  usdInrRate: 88,
  provider: 'deepinfra',
  model: DEFAULT_LLM_MODEL,
  isTestProvider: false,
};

const FALLBACK_70B_RATES: BrainPricingRates = {
  inputUsdPer1M: 0.1,
  outputUsdPer1M: 0.32,
  usdInrRate: 88,
  provider: 'deepinfra',
  model: FALLBACK_LLM_70B_MODEL,
  isTestProvider: false,
};

const NVIDIA_TEST_RATES: BrainPricingRates = {
  inputUsdPer1M: 0,
  outputUsdPer1M: 0,
  usdInrRate: 88,
  provider: 'nvidia-test',
  model: DEFAULT_LLM_MODEL,
  isTestProvider: true,
};

test('Acceptance Test 1: Multi-turn DeepInfra 8B call accumulates exact prompt/completion tokens, per-turn breakdown, and matches INR formula', () => {
  const tracker = new SessionUsageTracker();

  // Simulate 6 conversational turns with growing full conversation history (no compaction)
  const turns = [
    { prompt: 1_900, completion: 48 },
    { prompt: 2_050, completion: 52 },
    { prompt: 2_210, completion: 45 },
    { prompt: 2_400, completion: 60 },
    { prompt: 2_620, completion: 55 },
    { prompt: 2_820, completion: 65 },
  ];

  for (const t of turns) {
    tracker.recordBrainTurnUsage({
      promptTokens: t.prompt,
      completionTokens: t.completion,
      model: DEFAULT_LLM_MODEL,
      rates: DEFAULT_8B_RATES,
      latencyMs: 240,
    });
  }

  const finalized = tracker.finalize(DEFAULT_8B_RATES);
  assert.equal(finalized.hasUsageMetadata, true);
  assert.equal(finalized.input_tokens, 14_000);
  assert.equal(finalized.output_tokens, 325);
  assert.equal(finalized.total_tokens, 14_325);
  assert.equal(finalized.per_turn_usage.length, 6);
  assert.equal(finalized.stt_cost_inr, 0);
  assert.equal(finalized.tts_cost_inr, 0);
  assert.equal(finalized.is_test_provider, false);

  // Manual formula:
  // input:  14,000 * $0.02 / 1M = $0.000280
  // output:    325 * $0.04 / 1M = $0.000013
  // Total USD = $0.000293 -> INR @ 88 = ₹0.025784 -> ₹0.0258
  const expectedUsd = (14_000 * 0.02 + 325 * 0.04) / 1_000_000;
  const expectedInr = Number((expectedUsd * 88).toFixed(4));

  assert.equal(finalized.brain_cost_usd, Number(expectedUsd.toFixed(6)));
  assert.equal(finalized.brain_cost_inr, expectedInr);

  console.info(
    `[CostTest1] 8B call (6 turns): in=${finalized.input_tokens}, out=${finalized.output_tokens} -> $${finalized.brain_cost_usd} = ₹${finalized.brain_cost_inr?.toFixed(4)} (STT/TTS ₹0)`
  );
});

test('70B fallback model uses 70B rates automatically, and nvidia-test forces ₹0 with is_test_provider=true', () => {
  const auto70B = resolveBrainPricing({
    provider: 'deepinfra',
    model: FALLBACK_LLM_70B_MODEL,
  });
  assert.equal(auto70B.inputUsdPer1M, 0.1);
  assert.equal(auto70B.outputUsdPer1M, 0.32);
  assert.equal(auto70B.isTestProvider, false);

  const cost70B = calculateBrainCallCost(
    { input_tokens: 14_000, output_tokens: 325 },
    FALLBACK_70B_RATES
  );
  // (14,000 * 0.10 + 325 * 0.32) / 1M = $0.001504 -> * 88 = ₹0.1324
  assert.equal(cost70B.costUsd, 0.001504);
  assert.equal(cost70B.costInr, 0.1324);

  const nvidiaTracker = new SessionUsageTracker();
  nvidiaTracker.recordBrainTurnUsage({
    promptTokens: 3_000,
    completionTokens: 120,
    model: DEFAULT_LLM_MODEL,
    rates: NVIDIA_TEST_RATES,
  });
  const nvidiaFinal = nvidiaTracker.finalize(NVIDIA_TEST_RATES);
  assert.equal(nvidiaFinal.llm_provider, 'nvidia-test');
  assert.equal(nvidiaFinal.is_test_provider, true);
  assert.equal(nvidiaFinal.input_tokens, 3_000);
  assert.equal(nvidiaFinal.output_tokens, 120);
  assert.equal(nvidiaFinal.brain_cost_usd, 0);
  assert.equal(nvidiaFinal.brain_cost_inr, 0);
});

test('Missing API usage returns null tokens and null cost (never estimated)', () => {
  const tracker = new SessionUsageTracker();
  const finalized = tracker.finalize(DEFAULT_8B_RATES);

  assert.equal(finalized.hasUsageMetadata, false);
  assert.equal(finalized.input_tokens, null);
  assert.equal(finalized.output_tokens, null);
  assert.equal(finalized.brain_cost_usd, null);
  assert.equal(finalized.brain_cost_inr, null);
  assert.equal(finalized.per_turn_usage.length, 0);
});

test('Acceptance Test 2: Dashboard summary adds today calls, today cost, month cost, and avg cost per metered call', () => {
  const now = new Date(2026, 11, 5, 15, 30, 0);
  const todayCall: CallLogRecord = {
    session_id: 'CALL-TODAY-1',
    mode: 'inbound',
    model_name: DEFAULT_LLM_MODEL,
    llm_provider: 'deepinfra',
    is_test_provider: false,
    patient_name: 'Krishna Gupta',
    started_at: new Date(2026, 11, 5, 14, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 5, 14, 2, 0).toISOString(),
    duration_seconds: 120,
    end_reason: 'closing_silence_timeout',
    end_message: 'Completed',
    transcript_count: 14,
    matched_booking_id: 'APT-1001',
    input_tokens: 14_000,
    output_tokens: 325,
    brain_cost_usd: 0.000293,
    brain_cost_inr: 0.0258,
    stt_cost_inr: 0,
    tts_cost_inr: 0,
    audio_input_tokens: 0,
    audio_output_tokens: 0,
    text_input_tokens: 14_000,
    text_output_tokens: 325,
    gemini_cost_inr: 0.0258,
  };

  const unmeteredTodayCall: CallLogRecord = {
    ...todayCall,
    session_id: 'CALL-TODAY-NULL',
    patient_name: null,
    duration_seconds: 12,
    end_reason: 'error',
    input_tokens: null,
    output_tokens: null,
    brain_cost_usd: null,
    brain_cost_inr: null,
    text_input_tokens: null,
    text_output_tokens: null,
    gemini_cost_inr: null,
  };

  const earlierMonthCall: CallLogRecord = {
    ...todayCall,
    session_id: 'CALL-MONTH-1',
    model_name: FALLBACK_LLM_70B_MODEL,
    started_at: new Date(2026, 11, 2, 11, 0, 0).toISOString(),
    ended_at: new Date(2026, 11, 2, 11, 1, 30).toISOString(),
    duration_seconds: 90,
    brain_cost_inr: 0.1324,
    gemini_cost_inr: 0.1324,
  };

  const summary = computeCallCostSummary(
    [todayCall, unmeteredTodayCall, earlierMonthCall],
    now
  );

  assert.equal(summary.today_calls, 2);
  assert.equal(summary.today_metered_calls, 1);
  assert.equal(summary.today_cost_inr, 0.0258);
  assert.equal(summary.month_calls, 3);
  assert.equal(summary.month_cost_inr, 0.1582);
  assert.equal(summary.avg_cost_per_call_inr, 0.0791);
});

test('Acceptance Test 3: Changing .env pricing rates affects ONLY new calls; previously saved call costs remain immutable', () => {
  const savedLogs: CallLogRecord[] = [];
  const sampleTokens = { input_tokens: 14_000, output_tokens: 325 };

  const prevIn = process.env.LLM_INPUT_RATE_PER_1M;
  const prevOut = process.env.LLM_OUTPUT_RATE_PER_1M;
  const prevUsdInr = process.env.USD_INR_RATE;
  const prevProvider = process.env.LLM_PROVIDER;

  try {
    process.env.LLM_PROVIDER = 'deepinfra';
    process.env.LLM_INPUT_RATE_PER_1M = '0.02';
    process.env.LLM_OUTPUT_RATE_PER_1M = '0.04';
    process.env.USD_INR_RATE = '88';

    const cfg1 = loadConfig();
    const cost1 = calculateBrainCallCost(sampleTokens, cfg1.llmPricing);
    savedLogs.push({
      session_id: 'CALL-RATE-1',
      mode: 'inbound',
      model_name: cfg1.llmModel,
      llm_provider: cfg1.llmProvider,
      patient_name: 'Patient One',
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      duration_seconds: 120,
      end_reason: 'closing_silence_timeout',
      end_message: 'Completed',
      transcript_count: 10,
      matched_booking_id: null,
      input_tokens: sampleTokens.input_tokens,
      output_tokens: sampleTokens.output_tokens,
      brain_cost_usd: cost1.costUsd,
      brain_cost_inr: cost1.costInr,
      audio_input_tokens: 0,
      audio_output_tokens: 0,
      text_input_tokens: sampleTokens.input_tokens,
      text_output_tokens: sampleTokens.output_tokens,
      gemini_cost_inr: cost1.costInr,
    });

    process.env.LLM_INPUT_RATE_PER_1M = '0.10';
    process.env.LLM_OUTPUT_RATE_PER_1M = '0.32';
    process.env.USD_INR_RATE = '92';
    const cfg2 = loadConfig();
    assert.equal(cfg2.llmPricing.inputUsdPer1M, 0.1);
    assert.equal(cfg2.llmPricing.outputUsdPer1M, 0.32);
    assert.equal(cfg2.llmPricing.usdInrRate, 92);

    const cost2 = calculateBrainCallCost(sampleTokens, cfg2.llmPricing);
    savedLogs.push({
      session_id: 'CALL-RATE-2',
      mode: 'inbound',
      model_name: cfg2.llmModel,
      llm_provider: cfg2.llmProvider,
      patient_name: 'Patient Two',
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      duration_seconds: 120,
      end_reason: 'closing_silence_timeout',
      end_message: 'Completed',
      transcript_count: 10,
      matched_booking_id: null,
      input_tokens: sampleTokens.input_tokens,
      output_tokens: sampleTokens.output_tokens,
      brain_cost_usd: cost2.costUsd,
      brain_cost_inr: cost2.costInr,
      audio_input_tokens: 0,
      audio_output_tokens: 0,
      text_input_tokens: sampleTokens.input_tokens,
      text_output_tokens: sampleTokens.output_tokens,
      gemini_cost_inr: cost2.costInr,
    });

    assert.equal(savedLogs[0].brain_cost_inr, 0.0258);
    assert.equal(savedLogs[1].brain_cost_inr, 0.1384);
    assert.notEqual(savedLogs[0].brain_cost_inr, savedLogs[1].brain_cost_inr);
  } finally {
    if (prevIn === undefined) delete process.env.LLM_INPUT_RATE_PER_1M;
    else process.env.LLM_INPUT_RATE_PER_1M = prevIn;
    if (prevOut === undefined) delete process.env.LLM_OUTPUT_RATE_PER_1M;
    else process.env.LLM_OUTPUT_RATE_PER_1M = prevOut;
    if (prevUsdInr === undefined) delete process.env.USD_INR_RATE;
    else process.env.USD_INR_RATE = prevUsdInr;
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
  }
});

test('Cloudflare Workers AI Llama 3.2 3B uses $0.051/$0.335 defaults, computes exact Neurons, and sums today_neurons in dashboard summary', () => {
  const cfRates = resolveBrainPricing({
    provider: 'cloudflare',
    model: DEFAULT_CLOUDFLARE_MODEL,
    usdInrRate: 88,
  });

  assert.equal(cfRates.inputUsdPer1M, DEFAULT_CF_3B_INPUT_USD_PER_1M);
  assert.equal(cfRates.outputUsdPer1M, DEFAULT_CF_3B_OUTPUT_USD_PER_1M);
  assert.equal(cfRates.isTestProvider, false);

  const tracker = new SessionUsageTracker();
  tracker.recordBrainTurnUsage({
    promptTokens: 14_000,
    completionTokens: 325,
    model: DEFAULT_CLOUDFLARE_MODEL,
    rates: cfRates,
    latencyMs: 185,
  });

  const finalized = tracker.finalize(cfRates);
  // Neurons = Math.round(14000 * 4625 / 1e6 + 325 * 30475 / 1e6) = Math.round(64.75 + 9.904375) = 75
  const expectedNeurons = calculateCloudflareNeurons({
    input_tokens: 14_000,
    output_tokens: 325,
  });
  assert.equal(expectedNeurons, 75);
  assert.equal(finalized.neurons_used, 75);
  assert.equal(finalized.per_turn_usage[0].neurons_used, 75);

  // USD = (14000 * 0.051 + 325 * 0.335) / 1e6 = 0.000822875 -> 0.000823 -> * 88 = ₹0.0724
  const expectedUsd = Number(((14_000 * 0.051 + 325 * 0.335) / 1_000_000).toFixed(6));
  const expectedInr = Number((((14_000 * 0.051 + 325 * 0.335) / 1_000_000) * 88).toFixed(4));
  assert.equal(finalized.brain_cost_usd, expectedUsd);
  assert.equal(finalized.brain_cost_inr, expectedInr);

  const now = new Date(2026, 11, 10, 12, 0, 0);
  const cfCall: CallLogRecord = {
    session_id: 'CALL-CF-1',
    mode: 'inbound',
    model_name: DEFAULT_CLOUDFLARE_MODEL,
    llm_provider: 'cloudflare',
    is_test_provider: false,
    patient_name: 'Rahul Verma',
    started_at: new Date(2026, 11, 10, 11, 30, 0).toISOString(),
    ended_at: new Date(2026, 11, 10, 11, 32, 0).toISOString(),
    duration_seconds: 120,
    end_reason: 'closing_clear_goodbye',
    end_message: 'Done',
    transcript_count: 14,
    matched_booking_id: 'APT-1001',
    input_tokens: 14_000,
    output_tokens: 325,
    neurons_used: 75,
    brain_cost_usd: expectedUsd,
    brain_cost_inr: expectedInr,
    stt_cost_inr: 0,
    tts_cost_inr: 0,
    audio_input_tokens: 0,
    audio_output_tokens: 0,
    text_input_tokens: 14_000,
    text_output_tokens: 325,
    gemini_cost_inr: expectedInr,
  };

  const summary = computeCallCostSummary([cfCall], now);
  assert.equal(summary.today_neurons, 75);
  assert.equal(summary.month_neurons, 75);
  assert.equal(summary.today_cost_inr, expectedInr);
});
