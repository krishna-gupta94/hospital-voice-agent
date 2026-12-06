import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveSpeechVad } from '../../shared/speechVad';
import {
  evaluateBufferedSpeechAfterPlayback,
  evaluateStage2BargeIn,
  extractMeaningfulWords,
  isRealMeaningfulSpeech,
  matchesClearGoodbye,
  matchesInterruptCommand,
} from './bargeInEvaluator';

function makeSineWave(
  freqHz: number,
  amp: number,
  sampleRate: number,
  length: number
): Float32Array {
  const buf = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    buf[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return buf;
}

function makeSimulatedSpeechFrame(
  sampleRate: number,
  length: number,
  amp = 0.22
): Float32Array {
  const buf = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    // Syllabic amplitude envelope (~5 Hz) + rich vocal formants (380 Hz, 760 Hz, 1450 Hz, 2400 Hz)
    const env = 0.25 + 0.75 * Math.abs(Math.sin(2 * Math.PI * 5 * t));
    buf[i] =
      amp *
      env *
      (0.45 * Math.sin(2 * Math.PI * 380 * t) +
        0.3 * Math.sin(2 * Math.PI * 760 * t) +
        0.18 * Math.sin(2 * Math.PI * 1450 * t) +
        0.07 * Math.sin(2 * Math.PI * 2400 * t));
  }
  return buf;
}

test('AdaptiveSpeechVad rejects pure steady car horn, low-frequency traffic rumble, and steady street noise', () => {
  const vad = new AdaptiveSpeechVad();
  const sampleRate = 16000;
  const frameLen = 2048;

  // 1. Low-frequency traffic rumble / door thud (90 Hz)
  const rumble = makeSineWave(90, 0.25, sampleRate, frameLen);
  const rumbleResult = vad.analyzeFrame(rumble, sampleRate);
  assert.equal(rumbleResult.isLikelyHumanSpeech, false);

  // 2. Pure steady car horn (440 Hz constant amplitude across multiple frames)
  const horn = makeSineWave(440, 0.3, sampleRate, frameLen);
  let hornMetrics = vad.analyzeFrame(horn, sampleRate);
  for (let i = 0; i < 4; i++) {
    hornMetrics = vad.analyzeFrame(horn, sampleRate);
  }
  assert.ok(hornMetrics.tonalityScore > 0.88);
  assert.equal(hornMetrics.isLikelyHumanSpeech, false);

  // 3. Modulated human speech above noise floor IS detected
  const vadClean = new AdaptiveSpeechVad();
  const speech = makeSimulatedSpeechFrame(sampleRate, frameLen, 0.25);
  const speechResult = vadClean.analyzeFrame(speech, sampleRate);
  assert.equal(speechResult.isLikelyHumanSpeech, true);
  assert.ok(speechResult.speechProbability >= 0.58);
});

test('AdaptiveSpeechVad adapts noise floor to continuous street background noise', () => {
  const vad = new AdaptiveSpeechVad({ initialNoiseFloor: 0.006 });
  const sampleRate = 16000;
  const frameLen = 2048;

  // Deterministic pseudo-random moderate street noise
  let seed = 42;
  const streetFrame = new Float32Array(frameLen);
  for (let i = 0; i < frameLen; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = (seed / 0xffffffff) * 2 - 1;
    streetFrame[i] = white * 0.06;
  }

  for (let i = 0; i < 20; i++) {
    vad.analyzeFrame(streetFrame, sampleRate);
  }
  assert.ok(vad.getNoiseFloor() > 0.01);
  const steadyResult = vad.analyzeFrame(streetFrame, sampleRate);
  assert.equal(steadyResult.isLikelyHumanSpeech, false);
});

test('Stage 2 barge-in evaluator rejects noise/coughs/short bursts and confirms clear commands or sustained intelligible speech', () => {
  assert.equal(evaluateStage2BargeIn('', 950).confirmed, false);
  assert.equal(evaluateStage2BargeIn('[noise] umm', 900).confirmed, false);
  assert.equal(evaluateStage2BargeIn('(cough)', 850).confirmed, false);

  assert.equal(evaluateStage2BargeIn('kal subah', 500).confirmed, false);

  assert.equal(matchesInterruptCommand('ruko'), true);
  assert.equal(matchesInterruptCommand('ek minute'), true);
  assert.equal(matchesInterruptCommand('रुको'), true);
  assert.equal(evaluateStage2BargeIn('ruko', 300).confirmed, true);
  assert.equal(evaluateStage2BargeIn('stop please', 320).confirmed, true);
  assert.equal(evaluateStage2BargeIn('hello', 280).confirmed, true);
  assert.equal(evaluateStage2BargeIn('ek minute', 350).confirmed, true);

  const fullSentence = evaluateStage2BargeIn(
    'Mujhe kal nahi parso subah aana hai',
    920
  );
  assert.equal(fullSentence.confirmed, true);
  assert.equal(fullSentence.reason, 'sustained_intelligible_speech');
  assert.ok(extractMeaningfulWords('Mujhe kal nahi parso').length >= 4);
});

test('matchesClearGoodbye & isRealMeaningfulSpeech distinguish goodbyes, follow-up questions, and noise', () => {
  // Clear English, Hindi, Hinglish, and Devanagari goodbyes
  assert.equal(matchesClearGoodbye('ok bye'), true);
  assert.equal(matchesClearGoodbye('bas ho gaya'), true);
  assert.equal(matchesClearGoodbye('thank you so much'), true);
  assert.equal(matchesClearGoodbye('that is all, goodbye'), true);
  assert.equal(matchesClearGoodbye('ठीक है बाय'), true);

  // Follow-up questions containing "thank you" must NOT trigger immediate hangup!
  assert.equal(
    matchesClearGoodbye('thank you so much, ek aur sawaal hai fees kitni hai?'),
    false
  );
  assert.equal(
    matchesClearGoodbye('thanks a lot, what is the clinic address?'),
    false
  );
  assert.equal(isRealMeaningfulSpeech('fees kitni hai'), true);
  assert.equal(isRealMeaningfulSpeech('[noise] (cough) umm'), false);
  assert.equal(isRealMeaningfulSpeech('uh'), false);
});

test('evaluateBufferedSpeechAfterPlayback discards noise and preserves real caller speech or goodbye', () => {
  assert.equal(
    evaluateBufferedSpeechAfterPlayback('[noise] (cough) hmm').isRealSpeech,
    false
  );
  assert.equal(
    evaluateBufferedSpeechAfterPlayback('a').isRealSpeech,
    false
  );

  const cmd = evaluateBufferedSpeechAfterPlayback('ek minute');
  assert.equal(cmd.isRealSpeech, true);
  assert.equal(cmd.reason, 'clear_command');

  const sentence = evaluateBufferedSpeechAfterPlayback(
    'Mera naam Priya Verma hai'
  );
  assert.equal(sentence.isRealSpeech, true);
  assert.equal(sentence.isClearGoodbye, false);
  assert.equal(sentence.reason, 'intelligible_speech');

  const bye = evaluateBufferedSpeechAfterPlayback('ok bye thank you so much');
  assert.equal(bye.isRealSpeech, true);
  assert.equal(bye.isClearGoodbye, true);
  assert.equal(bye.reason, 'clear_goodbye');
});
