import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActivityHandling,
  Behavior,
  EndSensitivity,
  Modality,
  StartSensitivity,
  type LiveConnectParameters,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  ServerWsEvent,
  TranscriptEntry,
} from '../../shared/types';
import { loadConfig, type AppConfig } from '../config/env';
import type { ClinicDataStore } from '../db/clinicRepository';
import type { AudioTransport } from '../integrations/telephony/transport';
import { RealtimeSyncHub } from '../realtime/syncHub';
import {
  buildLiveConnectConfig,
  CallerPauseTracker,
  DEFAULT_VOICE_MODEL,
  DEFAULT_VOICE_NAME,
  FullConversationHistory,
  HINDI_PATIENT_SILENCE_DURATION_MS,
  isHindiOpeningGreetingRepeat,
  isIncompleteHindiAgentReply,
  joinTranscriptionChunk,
} from './voiceSessionConfig';
import { VoiceAgentSession } from './voiceSession';
import { buildHospitalGreeting, buildSystemInstruction } from './systemPrompt';
import { buildAgentFunctionDeclarations } from './tools';
import { SessionUsageTracker } from './geminiCostTracker';
import {
  deduplicateReplySentences,
  hasCrossTurnDuplicateSentence,
} from './replyCompleteness';
import { ConversationController } from './conversationController';

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'Cardiology'],
  clinic_timings: 'Mon-Sat 9 AM - 8 PM',
  address: '42 MG Road, Indore',
  human_callback_number: '+91 98260 12345',
  default_language: 'hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 30,
  updated_at: '2026-12-07T00:00:00Z',
};

const SAMPLE_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dentist, Root Canal, Tooth Pain',
    specialization_tags: ['dentist', 'root canal', 'tooth pain'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 2:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
  },
];

function createTestConfig(overrides?: Partial<AppConfig>): AppConfig {
  const base = loadConfig();
  return {
    ...base,
    geminiApiKey: 'test-key',
    voiceModel: DEFAULT_VOICE_MODEL,
    geminiLiveModel: DEFAULT_VOICE_MODEL,
    geminiLiveVoice: DEFAULT_VOICE_NAME,
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    ...overrides,
  };
}

function createFakeTransport() {
  const events: ServerWsEvent[] = [];
  const audioOut: string[] = [];
  let audioInHandler: ((pcm: string) => void) | null = null;
  let speechStartHandler: (() => void) | null = null;
  let speechEndHandler: (() => void) | null = null;
  let playbackDoneHandler: (() => void) | null = null;
  let endCallHandler: (() => void) | null = null;
  let closeHandler: ((reason: string) => void) | null = null;
  let closed = false;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k: (pcm) => audioOut.push(pcm),
    sendEvent: (ev) => events.push(ev),
    onAudioPcm16k: (h) => {
      audioInHandler = h;
    },
    onCallerSpeechStart: (h) => {
      speechStartHandler = h;
    },
    onCallerSpeechEnd: (h) => {
      speechEndHandler = h;
    },
    onAgentPlaybackDone: (h) => {
      playbackDoneHandler = h;
    },
    onEndCall: (h) => {
      endCallHandler = h;
    },
    onClose: (h) => {
      closeHandler = h;
    },
    close: () => {
      closed = true;
    },
  };

  return {
    transport,
    events,
    audioOut,
    isClosed: () => closed,
    emitAudioIn: (pcm: string) => audioInHandler?.(pcm),
    emitSpeechStart: () => speechStartHandler?.(),
    emitSpeechEnd: () => speechEndHandler?.(),
    emitPlaybackDone: () => playbackDoneHandler?.(),
    emitEndCall: () => endCallHandler?.(),
    emitClose: (r: string) => closeHandler?.(r),
  };
}

function createFakeRepo() {
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  const repo = {
    getSettings: async () => SAMPLE_SETTINGS,
    listDoctors: async () => SAMPLE_DOCTORS,
    findDoctorByName: async (name: string) =>
      SAMPLE_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(name.toLowerCase())
      ) ?? null,
    listAppointments: async () => [...bookings],
    listFollowups: async () => [],
    listCallLogs: async () => [...callLogs],
    saveCallLog: async (log: CallLogRecord) => {
      callLogs.push(log);
    },
    createAppointment: async (input: {
      patient_name: string;
      age: number;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
      source: 'agent_call';
      full_transcript: TranscriptEntry[];
    }) => {
      const booking: BookingRecord = {
        id: `APT-TEST-${bookings.length + 1}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source,
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript,
      };
      bookings.push(booking);
      return { booking };
    },
  } as unknown as ClinicDataStore;
  return { repo, bookings, callLogs };
}

function makeFakePcm16Base64(amplitude: number, samples = 320): string {
  const buf = Buffer.alloc(samples * 2);
  const intVal = Math.max(
    -32767,
    Math.min(32767, Math.round(amplitude * 32767))
  );
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(intVal, i * 2);
  }
  return buf.toString('base64');
}

describe('Voice Layer Rebuild (gemini-3.8-live, Full History, Patient Hindi VAD)', () => {
  it('(a) connects to gemini-3.8-live with Kore voice, logs model name, and sends ZERO thinkingConfig or contextWindowCompression', async () => {
    const capturedCalls: LiveConnectParameters[] = [];
    const loggedLines: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();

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
        capturedCalls.push(params);
        params.callbacks?.onopen?.();
        setImmediate(() => {
          params.callbacks?.onmessage?.({ setupComplete: {} } as LiveServerMessage);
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

      assert.equal(capturedCalls.length, 1);
      const connectParams = capturedCalls[0];
      assert.equal(connectParams.model, 'gemini-3.8-live');

      const cfg = connectParams.config as Record<string, unknown>;
      assert.equal(
        'thinkingConfig' in cfg,
        false,
        'thinkingConfig MUST NOT be sent to gemini-3.8-live'
      );
      assert.equal(
        'contextWindowCompression' in cfg,
        false,
        'contextWindowCompression MUST NOT be sent (full history preserved)'
      );
      assert.deepEqual(cfg.responseModalities, [Modality.AUDIO]);
      assert.deepEqual(cfg.speechConfig, {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      });
      assert.deepEqual(cfg.sessionResumption, {});

      // Patient Hindi VAD settings verified
      const rt = cfg.realtimeInputConfig as {
        activityHandling: ActivityHandling;
        automaticActivityDetection: {
          startOfSpeechSensitivity: StartSensitivity;
          endOfSpeechSensitivity: EndSensitivity;
          silenceDurationMs: number;
          prefixPaddingMs: number;
        };
      };
      assert.equal(rt.activityHandling, ActivityHandling.START_OF_ACTIVITY_INTERRUPTS);
      assert.equal(
        rt.automaticActivityDetection.endOfSpeechSensitivity,
        EndSensitivity.END_SENSITIVITY_LOW
      );
      assert.equal(
        rt.automaticActivityDetection.startOfSpeechSensitivity,
        StartSensitivity.START_SENSITIVITY_LOW
      );
      assert.ok(
        rt.automaticActivityDetection.silenceDurationMs >= 1100,
        'silenceDurationMs must be >= 1100ms for Hindi mid-sentence pauses'
      );

      // Session start log includes exact model name
      const startLog = loggedLines.find((line) => line.includes('Session start'));
      assert.ok(startLog, 'Session start log line must be emitted');
      assert.ok(startLog.includes('model=gemini-3.8-live'));
      assert.ok(startLog.includes('thinking=NONE'));
      assert.ok(startLog.includes('history=FULL'));

      // Ready event reports gemini-3.8-live and Kore
      const readyEvent = fakeTransport.events.find((e) => e.type === 'ready');
      assert.ok(readyEvent && readyEvent.type === 'ready');
      assert.equal(readyEvent.model, 'gemini-3.8-live');
      assert.equal(readyEvent.voice, 'Kore');
      assert.equal('thinkingLevel' in readyEvent, false);

      // Full uncompressed system prompt contains Part 3 greeting and honesty rules
      const prompt = buildSystemInstruction(SAMPLE_SETTINGS, SAMPLE_DOCTORS);
      assert.equal(
        buildHospitalGreeting(SAMPLE_SETTINGS),
        'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?'
      );
      assert.ok(prompt.includes('Namaste, Sunrise Health Hospital me aapka swagat hai'));
      assert.ok(prompt.includes('Iske baare me main reception se confirm karke batati hoon'));
      assert.ok(prompt.includes('Kya ye sab sahi hai?'));
      assert.equal(
        isHindiOpeningGreetingRepeat(
          'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?'
        ),
        true
      );
    } finally {
      console.info = origInfo;
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(b) preserves FULL conversation history across every turn with zero trimming or compaction', () => {
    const history = new FullConversationHistory();
    for (let i = 1; i <= 25; i++) {
      history.record('caller', `Caller message #${i}`, 'service');
      history.record('agent', `Agent reply #${i}`, 'service');
    }
    const all = history.getAll();
    assert.equal(all.length, 50, 'All 50 turns must be retained verbatim');
    assert.equal(all[0].text, 'Caller message #1');
    assert.equal(all[49].text, 'Agent reply #25');

    // Also verify buildLiveConnectConfig never attaches compression even when resuming with a handle
    const resumedCfg = buildLiveConnectConfig({
      voiceName: 'Kore',
      systemInstruction: 'Full prompt',
      functionDeclarations: buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound'),
      resumptionHandle: 'resume-handle-abc123',
    }) as Record<string, unknown>;
    assert.deepEqual(resumedCfg.sessionResumption, {
      handle: 'resume-handle-abc123',
    });
    assert.equal('contextWindowCompression' in resumedCfg, false);
    assert.equal('thinkingConfig' in resumedCfg, false);
  });

  it('(c) does NOT cut off caller on short mid-sentence Hindi breathing pauses and ignores background noise during playback', () => {
    const tracker = new CallerPauseTracker({
      endOfTurnSilenceMs: HINDI_PATIENT_SILENCE_DURATION_MS,
    });

    // Caller starts speaking ("Mera naam...") at t=0..200ms
    const f1 = tracker.evaluateFrame(0.08, 0, false);
    assert.equal(f1.speechActive, true);
    assert.equal(f1.shouldFinalizeCallerTurn, false);

    const f2 = tracker.evaluateFrame(0.07, 200, false);
    assert.equal(f2.speechActive, true);

    // Caller pauses mid-sentence to breathe for 700ms (t=200..900ms) -> MUST NOT cut off!
    const pause450 = tracker.evaluateFrame(0.002, 650, false);
    assert.equal(pause450.midSentencePauseActive, true);
    assert.equal(pause450.shouldFinalizeCallerTurn, false);

    const pause850 = tracker.evaluateFrame(0.003, 1050, false);
    assert.equal(pause850.midSentencePauseActive, true);
    assert.equal(pause850.shouldFinalizeCallerTurn, false);

    // Caller resumes speaking ("...Krishna Sharma hai") at t=1100ms
    const resume = tracker.evaluateFrame(0.09, 1100, false);
    assert.equal(resume.speechActive, true);
    assert.equal(resume.midSentencePauseActive, false);
    assert.equal(resume.shouldFinalizeCallerTurn, false);

    // Only after full >=1150ms silence (t=2300ms) is end-of-turn reached
    const endTurn = tracker.evaluateFrame(0.001, 2300, false);
    assert.equal(endTurn.shouldFinalizeCallerTurn, true);

    // Noise-safe barge-in while AGENT_SPEAKING:
    // 1. Background fan/traffic (low RMS) NEVER triggers barge-in or forwards audio
    const bgNoise = tracker.evaluateFrame(0.015, 3000, true);
    assert.equal(bgNoise.shouldBargeIn, false);
    assert.equal(bgNoise.shouldForwardAudioToModel, false);

    // 2. Brief 100ms horn/cough spike NEVER pauses agent playback
    const spikeStart = tracker.evaluateFrame(0.12, 3100, true);
    const spikeMid = tracker.evaluateFrame(0.11, 3200, true);
    const spikeEnd = tracker.evaluateFrame(0.005, 3260, true);
    assert.equal(spikeStart.shouldBargeIn, false);
    assert.equal(spikeMid.shouldBargeIn, false);
    assert.equal(spikeEnd.shouldBargeIn, false);

    // 3. Sustained real human speech (>=220ms above barge-in threshold) DOES trigger barge-in cleanly
    const speech1 = tracker.evaluateFrame(0.09, 4000, true);
    const speech2 = tracker.evaluateFrame(0.08, 4120, true);
    const speech3 = tracker.evaluateFrame(0.085, 4240, true);
    assert.equal(speech1.shouldBargeIn, false);
    assert.equal(speech2.shouldBargeIn, false);
    assert.equal(speech3.shouldBargeIn, true);
    assert.equal(speech3.shouldForwardAudioToModel, true);
  });

  it('(d) completes a simulated 22-turn long call in ONE single session without losing context or repeating greeting', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, callLogs } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();

    const emitServerMsg = {
      fn: null as ((msg: LiveServerMessage) => void) | null,
    };
    let connectCount = 0;
    const fakeAudio24k = makeFakePcm16Base64(0.05, 160);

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
        connectCount += 1;
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
          emitServerMsg.fn?.({
            sessionResumptionUpdate: {
              newHandle: 'handle-long-call-1',
              resumable: true,
            },
          } as LiveServerMessage);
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

      // Emit opening greeting (Turn 1)
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Simulate 22 caller-agent exchanges across the full booking & Q&A call in ONE session
      const scriptedTurns: Array<{ caller: string; agent: string }> = [
        { caller: 'Mujhe dental appointment book karni hai.', agent: 'Ji zaroor, kripya apna poora naam batayein.' },
        { caller: 'Mera naam Aarav Verma hai.', agent: 'Dhanyavaad Aarav ji, aapki umar kitni hai?' },
        { caller: 'Meri umar 29 saal hai.', agent: 'Theek hai, ab apna 10-digit mobile number batayein.' },
        { caller: '9876543210', agent: 'Shukriya, aapko kya pareshani hai?' },
        { caller: 'Daant me tej dard ho raha hai.', agent: 'Oh, ye to bahut takleef wali baat hai. Dr. Ananya Sharma available hain, kya unse milna chahenge?' },
        { caller: 'Doctor ki fees kitni hai?', agent: 'Dr. Ananya Sharma ki consultation fee 500 rupaye hai.' },
        { caller: 'Clinic timings kya hain?', agent: 'Hospital Monday se Saturday subah 9 baje se raat 8 baje tak khula hai.' },
        { caller: 'Parking facility hai kya?', agent: 'Iske baare me main reception se confirm karke batati hoon.' },
        { caller: 'X-ray bhi hota hai wahan?', agent: 'Iske baare me main reception se confirm karke batati hoon.' },
        { caller: 'Dr. Ananya Sharma ke saath book kar dijiye.', agent: 'Ji bilkul, aap kis date par aana chahenge?' },
        { caller: 'Kal subah kya slot free hai?', agent: 'Kal subah 10 baje aur 11 baje available hai, kaunsa time theek rahega?' },
        { caller: 'Subah 11 baje theek rahega.', agent: 'Bahut badhiya, maine subah 11 baje note kar liya hai.' },
        { caller: 'Kya mujhe purani report laani chahiye?', agent: 'Ji haan, purani prescription ya report saath laana accha rahega.' },
        { caller: 'Kitni der pehle aana hoga?', agent: 'Appointment se 10 minute pehle reception par aa jayein.' },
        { caller: 'Payment UPI se ho sakta hai?', agent: 'Iske baare me main reception se confirm karke batati hoon.' },
        { caller: 'Address ek baar bata dijiye.', agent: 'Hospital 42 MG Road, Indore par sthit hai.' },
        { caller: 'Doctor kis floor par baithte hain?', agent: 'Reception desk aapko doctor ke cabin tak guide kar degi.' },
        { caller: 'Subah khali pet aana hai kya?', agent: 'Dental checkup ke liye khali pet aane ki zaroorat nahi hoti.' },
        { caller: 'Kya Sunday ko bhi khula rehta hai?', agent: 'Hospital Monday se Saturday khula rehta hai.' },
        { caller: 'Theek hai, meri details ek baar check kar lijiye.', agent: 'Aarav Verma, umar 29, Dr. Ananya Sharma ke saath kal 11 baje — kya ye sab sahi hai?' },
        { caller: 'Haan ji bilkul sahi hai.', agent: 'Dhanyavaad Aarav ji, main abhi aapki appointment save kar rahi hoon.' },
        { caller: 'Shukriya, aur kuch nahi chahiye.', agent: 'Sunrise Health Hospital ko call karne ke liye dhanyavaad, namaste!' },
      ];

      for (const pair of scriptedTurns) {
        emitServerMsg.fn?.({
          serverContent: {
            inputTranscription: { text: pair.caller },
          },
        } as LiveServerMessage);
        // Wait for caller draft settle (320ms)
        await new Promise((r) => setTimeout(r, 360));

        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
            },
            outputTranscription: { text: pair.agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Verify: strictly ONE single Live session was opened across all 22+ turns!
      assert.equal(connectCount, 1, 'Entire 22-turn call must run in ONE single Live session');
      assert.equal(session.getLiveSessionOpenCount(), 1);

      // Verify: full history preserved every turn without trimming
      const fullHistory = session.getFullHistory();
      assert.ok(
        fullHistory.length >= 40,
        `Expected >=40 retained history turns, got ${fullHistory.length}`
      );
      assert.equal(fullHistory[0].speaker, 'agent');
      assert.ok(fullHistory[0].text.includes('Sunrise Health Hospital me aapka swagat hai'));

      // Verify: details collected early in the call (Turn 2-5) remained intact at Turn 22
      const details = session.getCollectedDetails();
      assert.equal(details.name, 'Aarav Verma');
      assert.equal(details.age, '29');
      assert.equal(details.phone, '98765 43210');
      assert.equal(details.doctor_name, 'Dr. Ananya Sharma');
    } finally {
      await session.stop('long call completed', 'caller_ended');
    }

    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].model_name, 'gemini-3.8-live');
  });

  it('(e) preserves outgoing reply deduplication, standard blocking tool declarations, and v11 SessionUsageTracker cost metering', () => {
    // 1. Outgoing reply deduplication (preserved from old contextManager.test.ts)
    const repeated3x =
      'Oh, sun kar bura laga. Kya aap apni pareshani batayenge? Oh, sun kar bura laga. Kya aap apni pareshani batayenge?';
    const dedup = deduplicateReplySentences(repeated3x);
    assert.equal(dedup.hadDuplicate, true);
    assert.equal(dedup.cleaned, 'Oh, sun kar bura laga. Kya aap apni pareshani batayenge?');

    assert.equal(
      hasCrossTurnDuplicateSentence(
        'Oh, ye sun kar bura laga. Aap kis doctor se milna chahenge?',
        'Oh, ye sun kar bura laga. Kripya doctor ka naam batayein.'
      ),
      true
    );

    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    try {
      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Namaste, Sunrise Health Hospital me aapka swagat hai.');
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      ctrl.onCallerTranscript('Mujhe appointment book karni hai.');
      ctrl.shouldForwardModelAudio();
      const rep = ctrl.checkModelUtteranceText(
        'Ji zaroor, kripya apna poora naam batayein. Ji zaroor, kripya apna'
      );
      assert.equal(rep.suppress, true);
      assert.equal(rep.reason, 'intra_turn_repeat_guard');
    } finally {
      ctrl.dispose();
    }

    // 2. Standard blocking tool declarations (no Behavior.NON_BLOCKING by default)
    const inboundTools = buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound');
    assert.ok(inboundTools.some((t) => t.name === 'save_booking'));
    assert.ok(!inboundTools.some((t) => t.name === 'save_no_show_reason'));
    for (const decl of inboundTools) {
      assert.notEqual(decl.behavior, Behavior.NON_BLOCKING);
    }

    // 3. v11 SessionUsageTracker cost metering intact (preserved from old thinkingConfig.test.ts)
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
    });
    const finalized = tracker.finalize({
      audioInputUsdPer1M: 3.0,
      audioOutputUsdPer1M: 12.0,
      textInputUsdPer1M: 0.5,
      textOutputUsdPer1M: 2.0,
      usdInrRate: 88,
    });
    assert.equal(finalized.audio_input_tokens, 1000);
    assert.equal(finalized.audio_output_tokens, 600);
    assert.equal(finalized.text_input_tokens, 500);
    assert.equal(finalized.text_output_tokens, 120);
    assert.ok(finalized.gemini_cost_inr !== null && finalized.gemini_cost_inr > 0);
  });

  it('(f) flushes Devanagari sub-word caller turns eagerly before fast Gemini replies so "आपकी उम्र" and "आपका 10 डिजिट" NEVER cut off mid-sentence', async () => {
    // Verify sub-word Devanagari & digit chunk joining preserves intact words
    let joined = '';
    for (const piece of ['मेरा', ' नाम', ' कृ', 'ष्णा', ' श', 'र्मा', ' है']) {
      joined = joinTranscriptionChunk(joined, piece);
    }
    assert.equal(joined.trim(), 'मेरा नाम कृष्णा शर्मा है');
    assert.equal(joinTranscriptionChunk(joinTranscriptionChunk('', '2'), '5'), '25');
    assert.equal(
      joinTranscriptionChunk(joinTranscriptionChunk('', 'आपका 10 डि'), 'जिट'),
      'आपका 10 डिजिट'
    );

    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio24k = makeFakePcm16Base64(0.05, 160);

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
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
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

      // Opening greeting
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Turn 1: Caller asks for appointment -> Gemini replies immediately (0ms delay!)
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'मुझे अपॉइंटमेंट बुक करनी है।' } },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'जी, कृपया अपना पूरा नाम बताइए।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Turn 2: Caller says Devanagari full name in sub-word pieces -> Gemini replies IMMEDIATELY (0ms wait!)
      for (const piece of ['मेरा', ' नाम', ' कृ', 'ष्णा', ' श', 'र्मा', ' है']) {
        emitServerMsg.fn?.({
          serverContent: { inputTranscription: { text: piece } },
        } as LiveServerMessage);
      }
      // Stream "आपकी उम्र" followed by " कितनी है?" WITHOUT waiting 320ms
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपकी उम्र' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: ' कितनी है?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Turn 3: Caller says age in split digit chunks ("2" + "5" + " साल") -> Gemini replies IMMEDIATELY!
      for (const piece of ['2', '5', ' साल']) {
        emitServerMsg.fn?.({
          serverContent: { inputTranscription: { text: piece } },
        } as LiveServerMessage);
      }
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपका 10 डि' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'जिट मोबाइल नंबर क्या है?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Verify ZERO mid-sentence interruptions occurred and BOTH name + age were captured cleanly
      const interruptedEvents = fakeTransport.events.filter((e) => e.type === 'interrupted');
      assert.equal(
        interruptedEvents.length,
        0,
        'Valid next-step Hindi questions must NEVER be interrupted mid-sentence'
      );
      const details = session.getCollectedDetails();
      assert.equal(details.name, 'कृष्णा शर्मा');
      assert.equal(details.age, '25');

      const agentLines = session
        .getFullHistory()
        .filter((h) => h.speaker === 'agent')
        .map((h) => h.text);
      assert.ok(agentLines.includes('आपकी उम्र कितनी है?'));
      assert.ok(agentLines.includes('आपका 10 डिजिट मोबाइल नंबर क्या है?'));
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(g) blocks speaker-echo barge-in and auto-recovers truncated Devanagari replies ("आपकी उम्र", "आपका 10 डिजिट") even on interrupted without turnComplete', async () => {
    // 1. Speaker echo at RMS 0.055 for 350ms during AGENT_SPEAKING must NEVER trigger barge-in
    const tracker = new CallerPauseTracker();
    const echo1 = tracker.evaluateFrame(0.055, 1000, true);
    const echo2 = tracker.evaluateFrame(0.058, 1180, true);
    const echo3 = tracker.evaluateFrame(0.052, 1360, true);
    assert.equal(echo1.shouldBargeIn, false);
    assert.equal(echo2.shouldBargeIn, false);
    assert.equal(echo3.shouldBargeIn, false);
    assert.equal(echo3.shouldForwardAudioToModel, false);

    // 2. Devanagari & Hinglish incomplete-sentence detector catches exact user-reported cutoffs
    assert.equal(isIncompleteHindiAgentReply('आपकी उम्र').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपका 10 डिजिट').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('Aapki umar').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('Aapka 10 digit').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपकी उम्र कितनी है?').incomplete, false);
    assert.equal(
      isIncompleteHindiAgentReply('कृपया अपना 10 डिजिट मोबाइल नंबर बताइए।').incomplete,
      false
    );
    assert.equal(
      isIncompleteHindiAgentReply('नहीं कॉल नहीं कटी है, कॉल अभी भी चल रही है।').incomplete,
      false
    );

    // 3. Live session auto-recovers when Gemini stops at "आपकी उम्र" (with turnComplete)
    //    AND when Gemini emits `interrupted: true` WITHOUT `turnComplete` on "आपका 10 डिजिट"!
    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const sentClientPrompts: string[] = [];
    const fakeAudio24k = makeFakePcm16Base64(0.05, 160);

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
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const txt = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            if (txt) sentClientPrompts.push(txt);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller gives full name -> Gemini stops prematurely at "आपकी उम्र"
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा नाम राहुल वर्मा है।' } },
      } as LiveServerMessage);
      const promptsBeforeCutoff1 = sentClientPrompts.length;
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपकी उम्र' },
          turnComplete: true,
        },
      } as LiveServerMessage);

      // Recovery prompt MUST have been sent immediately to finish "आपकी उम्र"
      assert.equal(sentClientPrompts.length, promptsBeforeCutoff1 + 1);
      assert.ok(sentClientPrompts[sentClientPrompts.length - 1].includes('आपकी उम्र'));

      // Complete recovery reply plays cleanly
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपकी उम्र कितनी है?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller gives age -> Gemini emits "आपका 10 डिजिट" + `interrupted: true` WITHOUT `turnComplete`
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: '28 साल' } },
      } as LiveServerMessage);
      const promptsBeforeCutoff2 = sentClientPrompts.length;
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपका 10 डिजिट' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: { interrupted: true },
      } as LiveServerMessage);

      // Wait for the 260ms interrupted-without-turnComplete grace timer
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(
        sentClientPrompts.length,
        promptsBeforeCutoff2 + 1,
        'Stray server interruption without turnComplete must auto-recover incomplete Hindi sentence'
      );
      assert.ok(sentClientPrompts[sentClientPrompts.length - 1].includes('आपका 10 डिजिट'));
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(h) queues mid-stream guard recovery cleanly until suppressed turn finishes so leftover chunks never swallow recovery audio', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const sentClientPrompts: string[] = [];
    const fakeAudio24k = makeFakePcm16Base64(0.05, 160);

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
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const txt = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            if (txt) sentClientPrompts.push(txt);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller gives only 1-word name ("कृष्णा") -> full name not captured yet -> currentStep stays 'name'
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा नाम कृष्णा है' } },
      } as LiveServerMessage);

      const promptsBefore = sentClientPrompts.length;

      // Gemini prematurely asks age in 2 chunks -> 1st chunk triggers out_of_order_step mid-stream
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपकी उम्र बताइए' },
        },
      } as LiveServerMessage);

      // Recovery must wait cleanly for the suppressed turn to end (NOT fire mid-stream)
      assert.equal(sentClientPrompts.length, promptsBefore);

      // Leftover chunk from the suppressed old turn arrives and MUST be ignored
      const audioCountDuringSuppress = fakeTransport.audioOut.length;
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: ' कृपया?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      assert.equal(fakeTransport.audioOut.length, audioCountDuringSuppress);

      // Now recovery prompt fires cleanly on the turn boundary asking for full name + surname!
      assert.equal(sentClientPrompts.length, promptsBefore + 1);
      assert.ok(sentClientPrompts[sentClientPrompts.length - 1].includes('surname'));

      // And Gemini's real recovery audio MUST be forwarded to the caller (ZERO dead silence!)
      const audioBeforeRecovery = fakeTransport.audioOut.length;
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'जी कृष्णा जी, कृपया अपना पूरा नाम और सरनेम बता दीजिए।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      assert.equal(
        fakeTransport.audioOut.length,
        audioBeforeRecovery + 1,
        'Recovery reply audio MUST reach the caller cleanly without being dropped'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(i) handles Dr. Vikram Patel 7:00 PM slot-conflict, Hindi repeat ("मुझे जरा हिंदी में बताइए" / "क्या?"), and recovery language lock with ZERO mid-sentence cutoffs or English switch', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    // Simulate a double-booking conflict when save_booking is called for 7:00 PM
    (repo as unknown as Record<string, unknown>).createAppointment = async () => ({
      conflict: {
        id: 'APT-EXISTING-1',
        patient_name: 'Existing Patient',
        doctor_name: 'Dr. Ananya Sharma',
        appointment_date: '2026-12-08',
        appointment_time: '7:00 PM',
        status: 'booked',
      },
      booking: null,
    });

    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const sentClientPrompts: string[] = [];
    const fakeAudio24k = makeFakePcm16Base64(0.05, 160);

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
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const txt = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            if (txt) sentClientPrompts.push(txt);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Complete all 7 booking details in Hindi
      const setupTurns: Array<{ caller: string; agent: string }> = [
        { caller: 'मेरा नाम कृष्ण कनक है।', agent: 'जी कृष्ण कनक जी, आपकी उम्र कितनी है?' },
        { caller: 'मेरी उम्र 26 साल है।', agent: 'धन्यवाद, आपका 10 डिजिट मोबाइल नंबर बताइए।' },
        { caller: '9876543210', agent: 'आपको क्या परेशानी है?' },
        { caller: 'दांत में दर्द है।', agent: 'डॉक्टर अनन्या शर्मा उपलब्ध हैं, क्या उनसे मिलना चाहेंगे?' },
        { caller: 'हां Dr. Ananya Sharma से बुक कर दीजिए।', agent: 'किस तारीख को आना चाहेंगे?' },
        { caller: '8 दिसंबर शाम 7:00 बजे।', agent: 'कृष्ण कनक, उम्र 26, Dr. Ananya Sharma, 8 दिसंबर शाम 7:00 बजे — क्या ये सब सही है?' },
        { caller: 'हां ठीक है।', agent: 'जी, मैं अभी स्लॉट चेक कर रही हूं।' },
      ];
      for (const pair of setupTurns) {
        emitServerMsg.fn?.({
          serverContent: { inputTranscription: { text: pair.caller } },
        } as LiveServerMessage);
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
            },
            outputTranscription: { text: pair.agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Now Gemini calls save_booking -> hits conflict: true!
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'call-save-conflict',
              name: 'save_booking',
              args: {
                name: 'कृष्ण कनक',
                age: 26,
                phone: '9876543210',
                service: 'दांत में दर्द',
                doctor_name: 'Dr. Ananya Sharma',
                date: '2026-12-08',
                time: '7:00 PM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);

      // Let async tool call finish
      await new Promise((r) => setTimeout(r, 40));

      const interruptedBeforeConflictReply = fakeTransport.events.filter(
        (e) => e.type === 'interrupted'
      ).length;
      assert.equal(
        interruptedBeforeConflictReply,
        0,
        'Hindi intake and confirmation readback turns must have ZERO false guard interruptions'
      );

      // Agent streams the FULL Hindi unavailable-slot explanation + asks for alternative time
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'कनक जी माफी चाहती हूं, ' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'लेकिन डॉक्टर अनन्या शर्मा को 8 दिसंबर शाम 7:00 बजे का कोई स्लॉट अवेलेबल नहीं है। क्या आप कोई और समय बताना चाहेंगे?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        interruptedBeforeConflictReply,
        'Unavailable-slot Hindi explanation MUST NOT be interrupted mid-sentence!'
      );

      // Caller asks to repeat in Hindi ("मुझे जरा हिंदी में बताइए") and then ("क्या?")
      for (const repeatAsk of ['मुझे जरा हिंदी में बताइए', 'क्या?']) {
        const audioBefore = fakeTransport.audioOut.length;
        emitServerMsg.fn?.({
          serverContent: { inputTranscription: { text: repeatAsk } },
        } as LiveServerMessage);
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
            },
            outputTranscription: {
              text: 'कनक जी माफी चाहती हूं, डॉक्टर अनन्या शर्मा 8 दिसंबर शाम 7:00 बजे अवेलेबल नहीं हैं। कृपया कोई और समय बताइए।',
            },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();

        assert.equal(
          fakeTransport.audioOut.length,
          audioBefore + 1,
          `Agent MUST speak full Hindi audio after caller said "${repeatAsk}"`
        );
      }

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        interruptedBeforeConflictReply,
        'Hindi repeat/clarification explanations MUST NOT be cut off mid-sentence'
      );

      // If an incomplete Hindi fragment ("कनक जी मैं माफी") ever occurs, recovery prompt MUST enforce Hindi (NEVER English!)
      const promptsBefore = sentClientPrompts.length;
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'हेलो' } },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'कनक जी मैं माफी' },
          turnComplete: true,
        },
      } as LiveServerMessage);

      assert.equal(sentClientPrompts.length, promptsBefore + 1);
      const recoveryPrompt = sentClientPrompts[sentClientPrompts.length - 1];
      assert.ok(
        recoveryPrompt.includes('NEVER switch to English'),
        'Recovery prompt during a Hindi call MUST enforce Hindi and forbid switching to English'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });
});
