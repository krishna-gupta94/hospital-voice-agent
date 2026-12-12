import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type CallEndReason,
  type HospitalSettings,
  type ServerWsEvent,
} from '../../shared/types.ts';
import { DEFAULT_KOKORO_VOICE, DEFAULT_LLM_MODEL, loadConfig, type AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import {
  ConversationController,
  NO_ANSWER_HARD_TIMEOUT_MS,
  type SilenceAction,
  type TimerAdapter,
  type WatchdogTimeoutAction,
} from './conversationController.ts';
import {
  hasNonNoiseSpeechContent,
  INACTIVITY_CLOSING_LINE,
} from './inactivityWatchdog.ts';
import { VoiceAgentSession } from './voiceSession.ts';

class FakeClock implements TimerAdapter {
  private nowMs = 0;
  private nextId = 1;
  private tasks = new Map<number, { runAt: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.tasks.set(id, { runAt: this.nowMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.tasks.delete(handle as unknown as number);
  };

  now = (): number => this.nowMs;

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let nextEntry: [number, { runAt: number; fn: () => void }] | null = null;
      for (const entry of this.tasks.entries()) {
        if (
          entry[1].runAt <= target &&
          (!nextEntry || entry[1].runAt < nextEntry[1].runAt)
        ) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, task] = nextEntry;
      this.tasks.delete(id);
      this.nowMs = task.runAt;
      task.fn();
    }
    this.nowMs = target;
  }
}

function makeNoisePcmBase64(amplitude = 1400): string {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    const sample = Math.round(Math.sin(i * 0.08) * amplitude);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString('base64');
}

test('hasNonNoiseSpeechContent rejects ambient noise tags & fillers while accepting real Hindi/English words', () => {
  assert.equal(hasNonNoiseSpeechContent('[noise]'), false);
  assert.equal(hasNonNoiseSpeechContent('(music) [breathing] uh umm hmm'), false);
  assert.equal(hasNonNoiseSpeechContent('fan wind static'), false);
  assert.equal(hasNonNoiseSpeechContent(''), false);
  assert.equal(hasNonNoiseSpeechContent('हाँ'), true);
  assert.equal(hasNonNoiseSpeechContent('मुझे अपॉइंटमेंट बुक करनी है'), true);
  assert.equal(hasNonNoiseSpeechContent('Hello'), true);
});

test('Accidental dial / silent demo call (0 human interaction): cuts off automatically at 30 seconds', () => {
  const clock = new FakeClock();
  const silenceActions: SilenceAction[] = [];
  const timeouts: WatchdogTimeoutAction[] = [];
  const endedCalls: Array<{ reason: string; code: CallEndReason }> = [];

  const ctrl = new ConversationController(
    {
      onSilenceAction: (a) => silenceActions.push(a),
      onWatchdogTimeout: (t) => timeouts.push(t),
      onAutoEndCall: (reason, code) => endedCalls.push({ reason, code }),
    },
    {
      timers: clock,
      silenceWaitMs: 10_000,
      inactivityTimeoutMs: 30_000,
      zeroHumanInteractionTimeoutMs: 30_000,
      noAnswerHardTimeoutMs: NO_ANSWER_HARD_TIMEOUT_MS,
    }
  );

  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete(
    'Namaste! Rohilkand Hospital mein aapka swagat hai. Main aapki kya madad kar sakti hoon?'
  );
  ctrl.onAgentPlaybackDone(greetId);
  assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), false);

  clock.advance(10_000);
  assert.equal(silenceActions.length, 1);
  assert.equal(silenceActions[0].kind, 'reminder');
  const rem = ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Sorry, sunai nahi diya — ek baar phir batayenge?');
  ctrl.onAgentPlaybackDone(rem.responseId);

  clock.advance(17_900);
  assert.equal(timeouts.length, 0);
  assert.equal(endedCalls.length, 0);

  clock.advance(100);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].reason, 'inactivity_timeout');
  assert.equal(timeouts[0].closingLine, INACTIVITY_CLOSING_LINE);

  const closeAudio = ctrl.shouldForwardModelAudio();
  assert.equal(closeAudio.allowed, true);
  clock.advance(3_000);
  ctrl.onGeminiTurnComplete(INACTIVITY_CLOSING_LINE);
  const done = ctrl.onAgentPlaybackDone(closeAudio.responseId);
  assert.equal(done.action, 'end_call_immediately');
  assert.equal(endedCalls.length, 1);
  assert.equal(endedCalls[0].code, 'inactivity_timeout');
  ctrl.dispose();
});

test('Accidental dial with continuous background noise & raw VAD bursts: NEVER stuck in CALLER_SPEAKING and cuts off at 30 seconds', () => {
  const clock = new FakeClock();
  const timeouts: WatchdogTimeoutAction[] = [];
  const endedCalls: Array<{ reason: string; code: CallEndReason }> = [];

  const ctrl = new ConversationController(
    {
      onSilenceAction: () => {},
      onWatchdogTimeout: (t) => timeouts.push(t),
      onAutoEndCall: (reason, code) => endedCalls.push({ reason, code }),
    },
    {
      timers: clock,
      silenceWaitMs: 10_000,
      inactivityTimeoutMs: 30_000,
      zeroHumanInteractionTimeoutMs: 30_000,
      noAnswerHardTimeoutMs: NO_ANSWER_HARD_TIMEOUT_MS,
    }
  );

  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Namaste! Kaise madad kar sakti hoon?');
  ctrl.onAgentPlaybackDone(greetId);

  for (let i = 0; i < 9; i++) {
    clock.advance(3_000);
    ctrl.onCallerActivity('audio_vad');
    const noiseRes = ctrl.onCallerTranscript('[noise] (music) fan uh');
    assert.equal(noiseRes.action, 'noise_ignored');
    ctrl.onNonMeaningfulSpeechEnded(true);
    assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');
    assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), false);
  }

  clock.advance(1_000);
  ctrl.onCallerActivity('audio_vad');
  assert.equal(ctrl.getState(), 'CALLER_SPEAKING');

  clock.advance(2_000);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].reason, 'inactivity_timeout');

  clock.advance(12_000);
  assert.equal(endedCalls.length, 1);
  assert.equal(endedCalls[0].code, 'inactivity_timeout');
  ctrl.dispose();
});

test('Mid-call 1-minute (60s) hard no-answer cutoff: even with continuous raw VAD / background noise / off-topic chatter, call disconnects at 60s', () => {
  const clock = new FakeClock();
  const timeouts: WatchdogTimeoutAction[] = [];
  const endedCalls: Array<{ reason: string; code: CallEndReason }> = [];

  const ctrl = new ConversationController(
    {
      onSilenceAction: () => {},
      onWatchdogTimeout: (t) => timeouts.push(t),
      onAutoEndCall: (reason, code) => endedCalls.push({ reason, code }),
    },
    {
      timers: clock,
      silenceWaitMs: 10_000,
      inactivityTimeoutMs: 30_000,
      zeroHumanInteractionTimeoutMs: 30_000,
      noAnswerHardTimeoutMs: 60_000,
    }
  );

  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Namaste! Kaise madad kar sakti hoon?');
  ctrl.onAgentPlaybackDone(greetId);

  clock.advance(2_000);
  const first = ctrl.onCallerTranscript('Mujhe appointment book karni hai');
  assert.equal(first.action, 'meaningful');
  assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), true);
  ctrl.onCallerSpeechEnded();

  const q1 = ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Ji bilkul, kripya apna poora naam batayein.');
  ctrl.onAgentPlaybackDone(q1.responseId);

  for (let i = 0; i < 14; i++) {
    clock.advance(4_000);
    ctrl.onCallerActivity('audio_vad');
  }
  assert.equal(timeouts.length, 0);

  clock.advance(4_000);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].reason, 'inactivity_timeout');

  const closeAudio = ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete(INACTIVITY_CLOSING_LINE);
  const done = ctrl.onAgentPlaybackDone(closeAudio.responseId);
  assert.equal(done.action, 'end_call_immediately');
  assert.equal(endedCalls.length, 1);
  assert.equal(endedCalls[0].code, 'inactivity_timeout');
  ctrl.dispose();
});

test('Caller speaking normally (and even starting right at t=29s) NEVER gets cut off prematurely', () => {
  const clock = new FakeClock();
  const timeouts: WatchdogTimeoutAction[] = [];

  const ctrl = new ConversationController(
    {
      onSilenceAction: () => {},
      onWatchdogTimeout: (t) => timeouts.push(t),
    },
    {
      timers: clock,
      silenceWaitMs: 10_000,
      inactivityTimeoutMs: 30_000,
      zeroHumanInteractionTimeoutMs: 30_000,
      noAnswerHardTimeoutMs: 60_000,
    }
  );

  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Namaste! Kaise madad kar sakti hoon?');
  ctrl.onAgentPlaybackDone(greetId);

  clock.advance(29_000);
  assert.equal(timeouts.length, 0);

  ctrl.onCallerActivity('partial_transcript');
  clock.advance(1_200);
  assert.equal(timeouts.length, 0);

  const res = ctrl.onCallerTranscript('Mujhe doctor se appointment book karni hai');
  assert.equal(res.action, 'meaningful');
  assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), true);
  ctrl.onCallerSpeechEnded();

  clock.advance(5_000);
  assert.equal(timeouts.length, 0);
  ctrl.dispose();
});

test('VoiceAgentSession end-to-end (browser-ws): silent call with continuous 0.03 RMS room noise does NOT stick in CALLER_SPEAKING and auto-hangs up', async () => {
  const sentEvents: ServerWsEvent[] = [];
  const spokenToTts: string[] = [];
  const hooks: {
    audioHandler: ((b64: string) => void) | null;
    playbackDoneHandler: (() => void) | null;
  } = {
    audioHandler: null,
    playbackDoneHandler: null,
  };
  let closed = false;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    onAudioPcm16k: (h) => {
      hooks.audioHandler = h;
    },
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: () => {},
    onAgentPlaybackDone: (h) => {
      hooks.playbackDoneHandler = h;
    },
    onEndCall: () => {},
    onClose: () => {},
    sendAudioPcm24k: () => {},
    sendEvent: (ev) => {
      sentEvents.push(ev);
    },
    close: () => {
      closed = true;
    },
  };

  const settings: HospitalSettings = {
    hospital_name: 'Rohilkand Hospital',
    hospital_type: 'Multi-Specialty Hospital',
    services: ['General Medicine'],
    clinic_timings: 'Mon-Sat 9:00 AM - 7:00 PM',
    address: 'Bareilly',
    human_callback_number: '+91 90000 00000',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 15,
    updated_at: '2026-01-01T00:00:00Z',
  };

  let savedEndReason: CallEndReason | null = null;
  const repo = {
    getSettings: async () => settings,
    listDoctors: async () => [],
    listAppointments: async () => [],
    listFollowups: async () => [],
    saveCallLog: async (log: { end_reason: CallEndReason }) => {
      savedEndReason = log.end_reason;
    },
    listCallLogs: async () => [],
  } as unknown as ClinicDataStore;

  const config: AppConfig = {
    ...loadConfig(),
    llmProvider: 'deepinfra',
    llmApiKey: 'test-key',
    llmModel: DEFAULT_LLM_MODEL,
    kokoroVoice: DEFAULT_KOKORO_VOICE,
    inactivityTimeoutSeconds: 0.25,
    maxCallDurationSeconds: 600,
  };

  const session = new VoiceAgentSession({
    transport,
    repo,
    syncHook: new LocalOnlySyncHook(),
    syncHub: new RealtimeSyncHub(),
    config,
    settings,
    sttTranscribeFn: async () => ({
      text: '[noise] (music)',
      language: 'hi',
      durationMs: 10,
      sttLatencyMs: 10,
    }),
    brainStreamTurnFn: async () => ({
      text: 'Ji, main line par hoon.',
      toolCalls: [],
      usage: null,
      firstTokenMs: 20,
      totalMs: 40,
      model: DEFAULT_LLM_MODEL,
    }),
    ttsSynthesizeFn: async (text, opts) => {
      spokenToTts.push(text);
      opts.onChunk('AAAA');
      return { chunksSent: 1, firstAudioMs: 5, totalMs: 10 };
    },
  });

  await session.start();
  hooks.playbackDoneHandler?.();

  // Stream continuous ambient room/fan noise (~0.03 RMS) + [noise] transcript
  const ambientNoiseFrame = makeNoisePcmBase64(1400);
  const noiseInterval = setInterval(() => {
    hooks.audioHandler?.(ambientNoiseFrame);
  }, 30);

  setTimeout(() => {
    void session.ingestTranscribedUtterance('[noise] (music)');
  }, 80);

  // Wait for 250ms zero-interaction cutoff to speak INACTIVITY_CLOSING_LINE via Kokoro TTS
  await new Promise((r) => setTimeout(r, 340));
  clearInterval(noiseInterval);

  const closingSpoken = spokenToTts.join(' ').includes(INACTIVITY_CLOSING_LINE);
  assert.equal(
    closingSpoken,
    true,
    `Expected polite inactivity closing line to be spoken via Kokoro despite room noise. Spoken: ${JSON.stringify(spokenToTts)}`
  );

  // Browser finishes playing closing audio -> auto_hangup!
  hooks.playbackDoneHandler?.();
  await new Promise((r) => setTimeout(r, 40));

  const autoHangup = sentEvents.find((e) => e.type === 'auto_hangup');
  assert.ok(autoHangup, 'Expected auto_hangup event to be sent to browser');
  if (autoHangup && autoHangup.type === 'auto_hangup') {
    assert.equal(autoHangup.reason, 'inactivity_timeout');
  }
  assert.equal(closed, true);
  assert.equal(savedEndReason, 'inactivity_timeout');
});
