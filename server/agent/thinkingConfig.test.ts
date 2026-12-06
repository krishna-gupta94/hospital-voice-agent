import test from 'node:test';
import assert from 'node:assert/strict';
import { Behavior, ThinkingLevel } from '@google/genai';
import { resolveGeminiThinkingConfig } from './thinkingConfig';
import { buildAgentFunctionDeclarations } from './tools';
import { SessionUsageTracker } from './geminiCostTracker';
import type { HospitalSettings } from '../../shared/types';

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'CityCare Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['General Consultation', 'Cardiology'],
  clinic_timings: 'Mon-Sat 9:00 AM - 7:00 PM',
  address: 'MG Road',
  human_callback_number: '+91-9999999999',
  default_language: 'Hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 0,
  updated_at: '2026-12-05T00:00:00.000Z',
};

test('resolveGeminiThinkingConfig defaults to MINIMAL with extended thinking OFF', () => {
  for (const input of [undefined, '', 'MINIMAL', 'minimal', 'OFF', 'none']) {
    const resolved = resolveGeminiThinkingConfig(input);
    assert.equal(resolved.level, 'MINIMAL');
    assert.deepEqual(resolved.thinkingConfig, {
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    assert.equal(resolved.extendedThinkingEnabled, false);
    assert.equal(resolved.requiresNonBlockingTools, false);
  }
});

test('resolveGeminiThinkingConfig maps LOW, MEDIUM, HIGH with non-blocking tool requirement', () => {
  const low = resolveGeminiThinkingConfig('LOW');
  assert.equal(low.level, 'LOW');
  assert.deepEqual(low.thinkingConfig, { thinkingLevel: ThinkingLevel.LOW });
  assert.equal(low.extendedThinkingEnabled, true);
  assert.equal(low.requiresNonBlockingTools, true);

  const med = resolveGeminiThinkingConfig('medium');
  assert.equal(med.level, 'MEDIUM');
  assert.deepEqual(med.thinkingConfig, { thinkingLevel: ThinkingLevel.MEDIUM });
  assert.equal(med.requiresNonBlockingTools, true);

  const high = resolveGeminiThinkingConfig('HIGH');
  assert.equal(high.level, 'HIGH');
  assert.deepEqual(high.thinkingConfig, { thinkingLevel: ThinkingLevel.HIGH });
  assert.equal(high.requiresNonBlockingTools, true);
});

test('resolveGeminiThinkingConfig safely falls back to MINIMAL for unsupported values like XHIGH', () => {
  const unsupported = resolveGeminiThinkingConfig('XHIGH');
  assert.equal(unsupported.level, 'MINIMAL');
  assert.deepEqual(unsupported.thinkingConfig, {
    thinkingLevel: ThinkingLevel.MINIMAL,
  });
  assert.equal(unsupported.extendedThinkingEnabled, false);
});

test('buildAgentFunctionDeclarations adds Behavior.NON_BLOCKING only when nonBlocking=true', () => {
  const standardTools = buildAgentFunctionDeclarations(
    SAMPLE_SETTINGS,
    'inbound',
    { nonBlocking: false }
  );
  assert.ok(standardTools.length > 0);
  for (const decl of standardTools) {
    assert.equal(decl.behavior, undefined);
  }

  const nonBlockingTools = buildAgentFunctionDeclarations(
    SAMPLE_SETTINGS,
    'inbound',
    { nonBlocking: true }
  );
  assert.equal(nonBlockingTools.length, standardTools.length);
  for (const decl of nonBlockingTools) {
    assert.equal(decl.behavior, Behavior.NON_BLOCKING);
  }
});

test('SessionUsageTracker tracks thinking_tokens separately while billing inside text_output_tokens', () => {
  const tracker = new SessionUsageTracker();
  tracker.recordUsageMetadata({
    promptTokensDetails: [
      { modality: 'AUDIO' as never, tokenCount: 1000 },
      { modality: 'TEXT' as never, tokenCount: 500 },
    ],
    responseTokensDetails: [
      { modality: 'AUDIO' as never, tokenCount: 600 },
      { modality: 'TEXT' as never, tokenCount: 120 },
    ],
    thoughtsTokenCount: 850,
  });

  const finalized = tracker.finalize({
    audioInputUsdPer1M: 3.0,
    audioOutputUsdPer1M: 12.0,
    textInputUsdPer1M: 0.5,
    textOutputUsdPer1M: 2.0,
    usdInrRate: 88,
  });

  assert.equal(finalized.thinking_tokens, 850);
  assert.equal(finalized.text_output_tokens, 970); // 120 spoken text + 850 thinking tokens
  assert.equal(finalized.audio_input_tokens, 1000);
  assert.equal(finalized.audio_output_tokens, 600);
  assert.equal(finalized.text_input_tokens, 500);
  assert.ok(finalized.gemini_cost_inr !== null && finalized.gemini_cost_inr > 0);
});
