import test from 'node:test';
import assert from 'node:assert/strict';
import type { LiveServerMessage, Session } from '@google/genai';
import {
  type CallEndReason,
  type HospitalSettings,
  type ServerWsEvent,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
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
    // Low-frequency ambient fan/AC hum (~0.03 RMS when amplitude=1400)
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

  // Greeting completes at t=2s
  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete(
    'Namaste! Rohilkand Hospital mein aapka swagat hai. Main aapki kya madad kar sakti hoon?'
  );
  ctrl.onAgentPlaybackDone(greetId);
  assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), false);

  // 10s silent -> polite gentle reminder fires ONCE
  clock.advance(10_000);
  assert.equal(silenceActions.length, 1);
  assert.equal(silenceActions[0].kind, 'reminder');
  const rem = ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Sorry, sunai nahi diya — ek baar phir batayenge?');
  ctrl.onAgentPlaybackDone(rem.responseId);

  // Up to 29.9s after greeting -> still waiting
  clock.advance(17_900);
  assert.equal(timeouts.length, 0);
  assert.equal(endedCalls.length, 0);

  // At exactly 30.0s after greeting with ZERO human interaction -> immediate polite closing + hangup!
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

  // Simulate repeated background noise / fan / room sounds triggering raw VAD & [noise] tags every 3 seconds
  for (let i = 0; i < 9; i++) {
    clock.advance(3_000);
    ctrl.onCallerActivity('audio_vad');
    const noiseRes = ctrl.onCallerTranscript('[noise] (music) fan uh');
    assert.equal(noiseRes.action, 'noise_ignored');
    ctrl.onNonMeaningfulSpeechEnded(true);
    assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');
    assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), false);
  }

  // Even with one unclosed raw audio_vad spike at 28s, zero-interaction timer STILL fires at 30s!
  clock.advance(1_000);
  ctrl.onCallerActivity('audio_vad');
  assert.equal(ctrl.getState(), 'CALLER_SPEAKING');

  clock.advance(2_000); // 30s since greeting finished!
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].reason, 'inactivity_timeout');

  // Even if browser never acks closing audio playback, watchdog fallback guarantees auto-hangup!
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

  // Greeting completes
  const greetId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Namaste! Kaise madad kar sakti hoon?');
  ctrl.onAgentPlaybackDone(greetId);

  // Human interacts meaningfully ONCE -> clears 30s zero-interaction timer
  clock.advance(2_000);
  const first = ctrl.onCallerTranscript('Mujhe appointment book karni hai');
  assert.equal(first.action, 'meaningful');
  assert.equal(ctrl.hasVerifiedHumanInteractionOccurred(), true);
  ctrl.onCallerSpeechEnded();

  // Agent asks for name and finishes at t=6s -> 60s hard no-answer timer starts!
  const q1 = ctrl.shouldForwardModelAudio();
  clock.advance(2_000);
  ctrl.onGeminiTurnComplete('Ji bilkul, kripya apna poora naam batayein.');
  ctrl.onAgentPlaybackDone(q1.responseId);

  // Caller stops answering for 1 full minute while ambient noise triggers raw VAD every 4s
  for (let i = 0; i < 14; i++) {
    clock.advance(4_000);
    ctrl.onCallerActivity('audio_vad');
  }
  // 56s elapsed -> not yet 60s (and safety escape keeps preventing permanent stuck state)
  assert.equal(timeouts.length, 0);

  // 4 more seconds -> hits exact 60s (1 minute) hard no-answer cap!
  clock.advance(4_000);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].reason, 'inactivity_timeout');

  // Closing finishes -> call disconnects cleanly!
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

  // Wait 29s (reminder at 10s ignored by Gemini -> fallback recovers cleanly!)
  clock.advance(29_000);
  assert.equal(timeouts.length, 0);

  // Real human starts speaking at t=29s -> partial transcript arrives right before 30s cutoff
  ctrl.onCallerActivity('partial_transcript');
  clock.advance(1_200); // crosses 30s boundary while human is mid-sentence -> brief 2.5s settle grace saves them!
  assert.equal(timeouts.length, 0);

  // Human finishes their sentence -> verified human interaction cancels 30s cutoff!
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
  const hooks: {
    audioHandler: ((b64: string) => void) | null;
    playbackDoneHandler: (() => void) | null;
    onMessageCb: ((msg: LiveServerMessage) => void) | null;
  } = {
    audioHandler: null,
    playbackDoneHandler: null,
    onMessageCb: null,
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

  const sentClientPrompts: string[] = [];
  const fakeLiveSession = {
    sendRealtimeInput: () => {},
    sendClientContent: (payload: {
      turns?: Array<{ parts?: Array<{ text?: string }> }>;
    }) => {
      const text = payload.turns?.[0]?.parts?.[0]?.text ?? '';
      sentClientPrompts.push(text);
    },
    sendToolResponse: () => {},
    close: () => {},
  } as unknown as Session;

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

  const config = {
    geminiApiKey: 'test-key',
    voiceModel: 'gemini-3.8-live',
    geminiLiveModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    inactivityTimeoutSeconds: 0.25, // fast deterministic 250ms for real-timer integration test
    maxCallDurationSeconds: 600,
    geminiPricing: {
      audioInputPerMillionUsd: 3,
      audioOutputPerMillionUsd: 12,
      textInputPerMillionUsd: 0.5,
      textOutputPerMillionUsd: 2,
      usdToInr: 85,
    },
  } as unknown as AppConfig;

  const session = new VoiceAgentSession({
    transport,
    repo,
    syncHook: new LocalOnlySyncHook(),
    syncHub: new RealtimeSyncHub(),
    config,
    settings,
    liveConnectFn: async (params) => {
      hooks.onMessageCb = params.callbacks?.onmessage ?? null;
      setTimeout(() => {
        hooks.onMessageCb?.({ setupComplete: {} } as LiveServerMessage);
      }, 5);
      return fakeLiveSession;
    },
  });

  await session.start();

  // Deliver opening greeting & finish playback
  hooks.onMessageCb?.({
    serverContent: {
      outputTranscription: {
        text: 'Namaste! Rohilkand Hospital mein aapka swagat hai. Main aapki kya madad kar sakti hoon?',
      },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }],
      },
      turnComplete: true,
    },
  } as LiveServerMessage);
  hooks.playbackDoneHandler?.();

  // Stream continuous ambient room/fan noise (~0.03 RMS, well above old 0.018 threshold!)
  // plus `[noise]` ASR chunks for 350ms — previously this trapped CALLER_SPEAKING FOREVER!
  const ambientNoiseFrame = makeNoisePcmBase64(1400);
  const noiseInterval = setInterval(() => {
    hooks.audioHandler?.(ambientNoiseFrame);
  }, 30);

  setTimeout(() => {
    hooks.onMessageCb?.({
      serverContent: {
        inputTranscription: { text: '[noise] (music)' },
      },
    } as LiveServerMessage);
  }, 80);

  // Wait for 250ms zero-interaction cutoff to trigger closing prompt
  await new Promise((r) => setTimeout(r, 340));
  clearInterval(noiseInterval);

  const closingPromptSent = sentClientPrompts.some((p) =>
    p.includes(INACTIVITY_CLOSING_LINE)
  );
  assert.equal(
    closingPromptSent,
    true,
    `Expected polite inactivity closing prompt to be sent despite room noise. Prompts: ${JSON.stringify(sentClientPrompts)}`
  );

  // Simulate Gemini speaking closing line and browser finishing playback -> auto_hangup!
  hooks.onMessageCb?.({
    serverContent: {
      outputTranscription: { text: INACTIVITY_CLOSING_LINE },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }],
      },
      turnComplete: true,
    },
  } as LiveServerMessage);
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
