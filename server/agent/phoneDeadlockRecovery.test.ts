import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
  loadConfig,
  type AppConfig,
} from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { CallCollectedState } from './collectedState.ts';
import {
  AGENT_SPEAKING_NO_AUDIO_SAFETY_MS,
  ConversationController,
  type TimerAdapter,
} from './conversationController.ts';
import { validateOutboundSpeech } from './outboundSpeechGuard.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import { isIncompleteHindiAgentReply } from './voiceSessionConfig.ts';

function makePcm16Base64(amplitude: number, samples = 320): string {
  const buf = Buffer.alloc(samples * 2);
  const val = Math.max(-32767, Math.min(32767, Math.round(amplitude * 32767)));
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString('base64');
}

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'General Medicine'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '12 MG Road',
  human_callback_number: '+91 98000 00000',
  default_language: 'Hindi',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-07T00:00:00.000Z',
};

const SAMPLE_DOCTORS: DoctorRecord[] = [
  {
    id: 'DOC-1',
    doctor_name: 'Dr. Vikram Patel',
    specializations_text: 'Orthopedics, knee pain, general checkup',
    specialization_tags: ['orthopedics', 'knee', 'general'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 7:00 PM',
    consultation_fee: '600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createMockRepo(initial: BookingRecord[] = []): ClinicDataStore {
  const appointments: BookingRecord[] = initial.map((b) => ({ ...b }));
  return {
    getSettings: async () => SAMPLE_SETTINGS,
    updateSettings: async () => SAMPLE_SETTINGS,
    listDoctors: async () => SAMPLE_DOCTORS,
    getDoctorById: async () => SAMPLE_DOCTORS[0],
    createDoctor: async () => SAMPLE_DOCTORS[0],
    updateDoctor: async () => SAMPLE_DOCTORS[0],
    deleteDoctor: async () => true,
    findDoctorsForProblem: async () => SAMPLE_DOCTORS,
    findDoctorByName: async () => SAMPLE_DOCTORS[0],
    listAppointments: async () => [...appointments],
    getAppointmentById: async (id: string) =>
      appointments.find((a) => a.id === id) ?? null,
    findAppointments: async (q: {
      id?: string;
      phone?: string;
      name?: string;
      includeCancelled?: boolean;
    }) => filterAndSortAppointments(appointments, q),
    checkSlotConflict: async () => null,
    createAppointment: async () => ({ booking: appointments[0] }),
    rescheduleAppointment: async () => ({ notFound: true }),
    updateAppointmentStatus: async () => null,
    cancelAppointment: async () => null,
    saveNoShowReason: async () => null,
    getDashboardCounts: async () => ({
      date: '2026-12-07',
      total: appointments.length,
      completed: 0,
      not_arrived: 0,
      rescheduled: 0,
      followup_pending: 0,
      no_show: 0,
      cancelled: 0,
    }),
    listFollowups: async () => [],
    getFollowupById: async () => null,
    enqueueFollowup: async () => ({}),
    updateFollowupStatus: async () => null,
    countAppointments: async () => appointments.length,
    saveCallLog: async () => {},
    listCallLogs: async () => [],
  } as unknown as ClinicDataStore;
}

function createFakeTransport() {
  const events: Array<Record<string, unknown>> = [];
  let audioInHandler: ((pcm: string) => void) | null = null;
  let speechStartHandler: (() => void) | null = null;
  let speechEndHandler: (() => void) | null = null;
  let playbackDoneHandler: (() => void) | null = null;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    onAudioPcm16k: (cb) => {
      audioInHandler = cb;
    },
    onCallerSpeechStart: (cb) => {
      speechStartHandler = cb;
    },
    onCallerSpeechEnd: (cb) => {
      speechEndHandler = cb;
    },
    onAgentPlaybackDone: (cb) => {
      playbackDoneHandler = cb;
    },
    onEndCall: () => {},
    onClose: () => {},
    sendAudioPcm24k: () => {},
    sendEvent: (ev) => {
      events.push(ev as unknown as Record<string, unknown>);
    },
    close: () => {},
  };

  return {
    transport,
    events,
    emitMicFrame: (pcm: string) => audioInHandler?.(pcm),
    emitSpeechStart: () => speechStartHandler?.(),
    emitSpeechEnd: () => speechEndHandler?.(),
    emitPlaybackDone: () => playbackDoneHandler?.(),
  };
}

function createTestConfig(): AppConfig {
  return {
    ...loadConfig(),
    geminiApiKey: 'test-gemini-live-key',
    voiceModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveVoice: DEFAULT_GEMINI_LIVE_VOICE,
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    timezone: 'Asia/Kolkata',
  };
}

function createFakeTimers() {
  let currentMs = 1_000;
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();

  const timers: TimerAdapter = {
    now: () => currentMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      tasks.set(id, { due: currentMs + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      tasks.delete(handle as unknown as number);
    },
  };

  const advance = (ms: number) => {
    const target = currentMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, t] of tasks.entries()) {
        if (t.due <= target && t.due < earliestDue) {
          earliestDue = t.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = tasks.get(earliestId)!;
      tasks.delete(earliestId);
      currentMs = task.due;
      task.fn();
    }
    currentMs = target;
  };

  return { timers, advance };
}

function getTranscriptTexts(
  events: Array<Record<string, unknown>>,
  speaker: 'agent' | 'caller'
): string[] {
  return events
    .filter((e) => e.type === 'transcript')
    .map((e) => e.entry as TranscriptEntry)
    .filter((entry) => entry && entry.speaker === speaker)
    .map((entry) => entry.text);
}

describe('Phone 9-digit retry, streaming digit prefix, and AGENT_SPEAKING deadlock recovery', () => {
  it('captures Devanagari spoken digits, survives 9-digit mistake + 2-chunk 10-digit retry, and allows partial streaming prefixes', () => {
    // 1. Devanagari spoken digits must be captured properly
    const devanagariState = new CallCollectedState({ name: 'कनक शर्मा', age: '28' });
    devanagariState.ingestCallerUtterance(
      'मेरा नंबर नौ आठ सात छह पांच चार तीन दो एक शून्य है',
      'phone',
      SAMPLE_DOCTORS
    );
    assert.equal(devanagariState.getDetails().phone, '98765 43210');

    // 2. Caller accidentally gives 9 digits, then gives 10 digits across 2 pauses
    const state = new CallCollectedState({ name: 'कनक शर्मा', age: '28' });
    state.ingestCallerUtterance('941046064', 'phone', SAMPLE_DOCTORS);
    assert.equal(state.getDetails().phone, '');
    assert.equal(state.getLastCallerInvalidPhoneDigits(), '941046064');

    // Agent tells caller they gave 9 digits and asks for 10-digit mobile number again
    const nineDigitRetryVerdict = validateOutboundSpeech({
      text: 'आपने 9 डिजिट का नंबर 941046064 बताया है, कृपया अपना 10 डिजिट का मोबाइल नंबर फिर से बताइए।',
      details: state.getDetails(),
      currentStep: 'phone',
      stepQuestionsEmitted: new Set(['greeting', 'name', 'age', 'phone']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      lastCallerInvalidPhoneDigits: state.getLastCallerInvalidPhoneDigits(),
      isStreaming: true,
    });
    assert.equal(
      nineDigitRetryVerdict.allowed,
      true,
      `9-digit correction reply must NEVER be blocked, got ${nineDigitRetryVerdict.reason}`
    );

    // Caller now speaks the 10-digit number in 2 pauses ("94104" + "60640")
    state.ingestCallerUtterance('94104', 'phone', SAMPLE_DOCTORS);
    state.ingestCallerUtterance('60640', 'phone', SAMPLE_DOCTORS);
    assert.equal(state.getDetails().phone, '94104 60640');
    assert.equal(state.getLastCallerInvalidPhoneDigits(), '');

    // 3. Valid leading 6-digit prefix while streaming MUST be allowed
    const streamingPrefixVerdict = validateOutboundSpeech({
      text: 'आपका मोबाइल नंबर 941046',
      details: state.getDetails(),
      currentStep: 'service',
      stepQuestionsEmitted: new Set(['greeting', 'name', 'age', 'phone']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      isStreaming: true,
    });
    assert.equal(
      streamingPrefixVerdict.allowed,
      true,
      'Valid leading 6-digit prefix of captured 10-digit phone must be allowed while streaming'
    );

    // 4. A genuinely wrong digit prefix while streaming MUST STILL be blocked immediately
    const wrongPrefixVerdict = validateOutboundSpeech({
      text: 'आपका मोबाइल नंबर 888888',
      details: state.getDetails(),
      currentStep: 'service',
      stepQuestionsEmitted: new Set(['greeting', 'name', 'age', 'phone']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      isStreaming: true,
    });
    assert.equal(wrongPrefixVerdict.allowed, false);
    assert.equal(wrongPrefixVerdict.reason, 'mismatched_phone_readback');

    // 5. At turnComplete (isStreaming:false), a truncated 6-digit number is still flagged
    const finalTruncatedVerdict = validateOutboundSpeech({
      text: 'आपका मोबाइल नंबर 941046 दर्ज हो गया है।',
      details: state.getDetails(),
      currentStep: 'service',
      stepQuestionsEmitted: new Set(['greeting', 'name', 'age', 'phone']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      isStreaming: false,
    });
    assert.equal(finalTruncatedVerdict.allowed, false);
    assert.equal(finalTruncatedVerdict.reason, 'mismatched_phone_readback');
  });

  it('completes full 9-digit retry -> 10-digit confirmation sentence in Gemini Live VoiceAgentSession with zero mid-sentence cutoffs', async () => {
    const repo = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const fakeTransport = createFakeTransport();
    const fakeAudio = makePcm16Base64(0.05);
    const emitServer = { fn: null as ((msg: LiveServerMessage) => void) | null };

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: SAMPLE_SETTINGS,
      liveConnectFn: async (params) => {
        emitServer.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServer.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Sunrise Health Hospital me aapka swagat hai.' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Name + Age
      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा नाम कृष्णा कनक है और उम्र 28 साल है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'धन्यवाद कृष्णा कनक जी। कृपया अपना 10 डिजिट का मोबाइल नंबर बताइए।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller accidentally speaks 9 digits
      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा नंबर 941046064 है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'आपने 9 डिजिट का नंबर बताया है, कृपया अपना 10 डिजिट का मोबाइल नंबर फिर से बताइए।',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        '9-digit validation prompt MUST NOT be cut off'
      );

      // Caller speaks full 10-digit number
      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा मोबाइल नंबर 9410460640 है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'आपका मोबाइल नंबर 9410460640 दर्ज हो गया है। अब बताइए आपको किस परेशानी के लिए अपॉइंटमेंट चाहिए?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(session.getCollectedDetails().phone, '94104 60640');
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Confirmation "आपका मोबाइल नंबर 9410460640 दर्ज हो गया है" MUST NEVER trigger mid-sentence interruption'
      );
      const agentTexts = getTranscriptTexts(fakeTransport.events, 'agent');
      assert.ok(
        agentTexts.some((t) => t.includes('9410460640 दर्ज हो गया है')),
        'Full uninterrupted confirmation sentence must reach the transcript'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('never deadlocks in AGENT_SPEAKING or mutes caller mic after recovery budget exhaustion, and immediately hears "हेलो-हेलो क्या हुआ?"', async () => {
    const repo = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const fakeTransport = createFakeTransport();
    const fakeAudio = makePcm16Base64(0.05);
    const emitServer = { fn: null as ((msg: LiveServerMessage) => void) | null };
    let forwardedAudioFrames = 0;

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: SAMPLE_SETTINGS,
      liveConnectFn: async (params) => {
        emitServer.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServer.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {
            forwardedAudioFrames += 1;
          },
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Sunrise Health Hospital me aapka swagat hai.' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      emitServer.fn?.({
        serverContent: {
          inputTranscription: {
            text: 'मेरा नाम कृष्णा कनक है, उम्र 28 साल और नंबर 9410460640 है।',
          },
        },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      // Model hallucinates wrong phone 4 times -> recovery budget exhausts and exits cleanly to WAITING_FOR_CALLER
      for (let i = 0; i < 4; i++) {
        emitServer.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: 'आपका मोबाइल नंबर 1111111111 दर्ज हो गया है।' },
            turnComplete: true,
          },
        } as LiveServerMessage);
        await new Promise((r) => setTimeout(r, 290));
      }

      // Wait past post-playback echo guard so mic forwarding is active
      await new Promise((r) => setTimeout(r, 550));

      const micBeforeHello = forwardedAudioFrames;
      fakeTransport.emitMicFrame(makePcm16Base64(0.04));
      fakeTransport.emitMicFrame(makePcm16Base64(0.04));
      assert.ok(
        forwardedAudioFrames > micBeforeHello,
        'Caller mic audio MUST be forwarded to Gemini Live after recovery exhaustion'
      );

      // Caller speaks "हेलो हेलो क्या हुआ"
      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'हेलो हेलो क्या हुआ' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'जी कनक जी, मैं लाइन पर हूँ। कृपया बताइए आपको किस परेशानी के लिए डॉक्टर से मिलना है?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      const callerTexts = getTranscriptTexts(fakeTransport.events, 'caller');
      assert.ok(
        callerTexts.some((t) => t.includes('हेलो हेलो क्या हुआ')),
        'Caller "हेलो हेलो क्या हुआ" must be processed immediately, never swallowed'
      );

      const agentTexts = getTranscriptTexts(fakeTransport.events, 'agent');
      assert.equal(
        session.getCollectedDetails().service,
        '',
        '"हेलो हेलो क्या हुआ" must NEVER be misclassified as a medical symptom/service'
      );
      assert.ok(
        agentTexts.some((t) => t.includes('मैं लाइन पर हूँ')),
        'Agent MUST reply cleanly to caller "हेलो हेलो क्या हुआ"'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('escapes silent AGENT_SPEAKING via no-audio safety timer, empty turnComplete, and caller release', () => {
    const { timers, advance } = createFakeTimers();
    const ctrl = new ConversationController(
      { onSilenceAction: () => {} },
      { timers, inactivityTimeoutMs: 30_000 }
    );

    ctrl.beginRecoveryTurn();
    assert.equal(ctrl.getState(), 'AGENT_SPEAKING');
    advance(AGENT_SPEAKING_NO_AUDIO_SAFETY_MS + 10);
    assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

    ctrl.beginPostToolResponse();
    assert.equal(ctrl.getState(), 'AGENT_SPEAKING');
    ctrl.onGeminiTurnComplete('');
    assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

    ctrl.beginRecoveryTurn();
    assert.equal(ctrl.getState(), 'AGENT_SPEAKING');
    ctrl.releaseSilentAgentSpeakingForCaller();
    assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');
    const outcome = ctrl.onCallerTranscript('हेलो क्या हुआ');
    assert.equal(outcome.action, 'meaningful');

    ctrl.dispose();
  });

  it('flags dangling Hindi phone confirmation tails like "आपका मोबाइल नंबर दर्ज" as incomplete', () => {
    assert.equal(isIncompleteHindiAgentReply('आपका मोबाइल नंबर दर्ज').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपका 10 डिजिट').incomplete, true);
    assert.equal(
      isIncompleteHindiAgentReply('आपका मोबाइल नंबर 9410460640 दर्ज हो गया है।').incomplete,
      false
    );
  });
});
