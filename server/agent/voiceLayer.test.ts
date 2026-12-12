import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MediaModality,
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
import {
  buildLiveConnectConfig,
  CallerPauseTracker,
  FullConversationHistory,
  HINDI_PATIENT_SILENCE_DURATION_MS,
  isHindiOpeningGreetingRepeat,
  isIncompleteHindiAgentReply,
  joinTranscriptionChunk,
} from './voiceSessionConfig.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import { buildHospitalGreeting, buildSystemInstruction } from './systemPrompt.ts';
import { buildAgentFunctionDeclarations } from './tools.ts';
import { SessionUsageTracker } from './geminiCostTracker.ts';
import {
  deduplicateReplySentences,
  hasCrossTurnDuplicateSentence,
} from './replyCompleteness.ts';
import { ConversationController } from './conversationController.ts';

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
    geminiApiKey: 'test-gemini-live-key',
    voiceModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveVoice: DEFAULT_GEMINI_LIVE_VOICE,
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

function createMockLiveHarness() {
  const connectParamsList: LiveConnectParameters[] = [];
  const clientContents: string[] = [];
  let onMessage: ((msg: LiveServerMessage) => void) | null = null;

  const liveConnectFn = async (params: LiveConnectParameters): Promise<Session> => {
    connectParamsList.push(params);
    onMessage = params.callbacks?.onmessage ?? null;
    params.callbacks?.onopen?.();
    setImmediate(() => {
      onMessage?.({ setupComplete: {} } as LiveServerMessage);
    });
    return {
      sendRealtimeInput: () => {},
      sendClientContent: (payload: {
        turns?: Array<{ parts?: Array<{ text?: string }> }>;
      }) => {
        const text =
          payload.turns
            ?.flatMap((t) => t.parts ?? [])
            .map((p) => p.text ?? '')
            .join(' ') ?? '';
        if (text) clientContents.push(text);
      },
      sendToolResponse: () => {},
      close: () => {},
    } as unknown as Session;
  };

  const emitServer = (msg: LiveServerMessage) => {
    onMessage?.(msg);
  };

  return {
    liveConnectFn,
    connectParamsList,
    clientContents,
    emitServer,
  };
}

describe('Pure Gemini Live Voice Layer (gemini-3.8-live, no thinkingConfig)', () => {
  it('(a) initializes Gemini Live with gemini-3.8-live, Kore voice, ZERO thinkingConfig, verbatim systemPrompt, and ZERO compaction', async () => {
    const loggedLines: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const harness = createMockLiveHarness();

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
      liveConnectFn: harness.liveConnectFn,
    });

    try {
      await session.start();

      // Verify Live connect params: gemini-3.8-live + Kore + ZERO thinkingConfig + ZERO compaction
      assert.equal(harness.connectParamsList.length, 1);
      const liveParams = harness.connectParamsList[0];
      assert.equal(liveParams.model, 'gemini-3.8-live');
      assert.equal('thinkingConfig' in (liveParams.config ?? {}), false);
      assert.equal(liveParams.config?.thinkingConfig, undefined);
      assert.equal(
        liveParams.config?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName,
        'Kore'
      );
      assert.equal('contextWindowCompression' in (liveParams.config ?? {}), false);

      // Verify buildLiveConnectConfig helper omits thinkingConfig completely
      const builtCfg = buildLiveConnectConfig({
        systemInstruction: buildSystemInstruction(SAMPLE_SETTINGS, SAMPLE_DOCTORS),
        functionDeclarations: buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound'),
        voiceName: 'Kore',
      });
      assert.equal('thinkingConfig' in builtCfg, false);
      assert.equal(builtCfg.thinkingConfig, undefined);

      // Session start log reflects pure Gemini Live
      const startLog = loggedLines.find((line) => line.includes('Session start'));
      assert.ok(startLog, 'Session start log line must be emitted');
      assert.ok(startLog.includes('model=gemini-3.8-live'));
      assert.ok(startLog.includes('voice=Kore'));
      assert.equal(startLog.includes('thinking='), false);

      // Ready event reports gemini-3.8-live and Kore
      const readyEvent = fakeTransport.events.find((e) => e.type === 'ready');
      assert.ok(readyEvent && readyEvent.type === 'ready');
      assert.equal(readyEvent.model, 'gemini-3.8-live');
      assert.equal(readyEvent.voice, 'Kore');

      // Greeting prompt sent to Gemini Live matches buildHospitalGreeting verbatim
      assert.equal(
        buildHospitalGreeting(SAMPLE_SETTINGS),
        'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?'
      );
      assert.ok(
        harness.clientContents.some((c) =>
          c.includes('Sunrise Health Hospital me aapka swagat hai')
        )
      );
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
  });

  it('(c) does NOT cut off caller on short mid-sentence Hindi breathing pauses and ignores background noise during playback', () => {
    const tracker = new CallerPauseTracker({
      endOfTurnSilenceMs: HINDI_PATIENT_SILENCE_DURATION_MS,
    });

    const f1 = tracker.evaluateFrame(0.08, 0, false);
    assert.equal(f1.speechActive, true);
    assert.equal(f1.shouldFinalizeCallerTurn, false);

    const f2 = tracker.evaluateFrame(0.07, 200, false);
    assert.equal(f2.speechActive, true);

    const pause450 = tracker.evaluateFrame(0.002, 650, false);
    assert.equal(pause450.midSentencePauseActive, true);
    assert.equal(pause450.shouldFinalizeCallerTurn, false);

    const pause850 = tracker.evaluateFrame(0.003, 1050, false);
    assert.equal(pause850.midSentencePauseActive, true);
    assert.equal(pause850.shouldFinalizeCallerTurn, false);

    const resume = tracker.evaluateFrame(0.09, 1100, false);
    assert.equal(resume.speechActive, true);
    assert.equal(resume.midSentencePauseActive, false);
    assert.equal(resume.shouldFinalizeCallerTurn, false);

    const endTurn = tracker.evaluateFrame(0.001, 2300, false);
    assert.equal(endTurn.shouldFinalizeCallerTurn, true);

    // Background noise never triggers barge-in
    const bgNoise = tracker.evaluateFrame(0.015, 3000, true);
    assert.equal(bgNoise.shouldBargeIn, false);
    assert.equal(bgNoise.shouldForwardAudioToModel, false);

    // Brief horn/cough spike never pauses playback
    const spikeStart = tracker.evaluateFrame(0.12, 3100, true);
    const spikeMid = tracker.evaluateFrame(0.11, 3200, true);
    const spikeEnd = tracker.evaluateFrame(0.005, 3260, true);
    assert.equal(spikeStart.shouldBargeIn, false);
    assert.equal(spikeMid.shouldBargeIn, false);
    assert.equal(spikeEnd.shouldBargeIn, false);

    // Sustained human speech >=220ms triggers barge-in cleanly
    const speech1 = tracker.evaluateFrame(0.09, 4000, true);
    const speech2 = tracker.evaluateFrame(0.08, 4120, true);
    const speech3 = tracker.evaluateFrame(0.085, 4240, true);
    assert.equal(speech1.shouldBargeIn, false);
    assert.equal(speech2.shouldBargeIn, false);
    assert.equal(speech3.shouldBargeIn, true);
    assert.equal(speech3.shouldForwardAudioToModel, true);
  });

  it('(d) completes a simulated 22-turn long call on Gemini Live retaining FULL history and metering real usageMetadata cost', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, callLogs } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const harness = createMockLiveHarness();
    const fakeAudio = makeFakePcm16Base64(0.05, 160);

    const scriptedTurns: Array<{ caller: string; agent: string }> = [
      { caller: 'Mujhe appointment book karni hai.', agent: 'Ji zaroor, kripya apna poora naam batayein.' },
      { caller: 'Mera naam Aarav Verma hai.', agent: 'Dhanyavaad Aarav ji, aapki umar kitni hai?' },
      { caller: 'Meri umar 29 saal hai.', agent: 'Theek hai, ab apna 10-digit mobile number batayein.' },
      { caller: '9876543210', agent: 'Shukriya, aapko kya pareshani hai?' },
      { caller: 'Daant me tej dard ho raha hai.', agent: 'Oh, ye to bahut takleef wali baat hai. Dr. Ananya Sharma available hain, kya unse milna chahenge?' },
      { caller: 'Doctor ki fees kitni hai?', agent: 'Dr. Ananya Sharma ki consultation fee 500 rupaye hai.' },
      { caller: 'Clinic timings kya hain?', agent: 'Hospital Monday se Saturday subah 9 baje se raat 8 baje tak khula hai.' },
      { caller: 'Hospital me parking facility hai kya?', agent: 'Hospital ke bahar basement parking facility uplabdh hai.' },
      { caller: 'Clinic me dental X-ray bhi hota hai?', agent: 'Ji haan, digital dental X-ray clinic ke andar hi ho jata hai.' },
      { caller: 'Dr. Ananya Sharma ke saath appointment book kar dijiye.', agent: 'Ji bilkul, aap kis date par aana chahenge?' },
      { caller: 'Kal subah kya slot free hai?', agent: 'Kal subah 10 baje aur 11 baje available hai, kaunsa time theek rahega?' },
      { caller: 'Subah 11 baje theek rahega.', agent: 'Bahut badhiya, maine subah 11 baje note kar liya hai.' },
      { caller: 'Kya mujhe purani report laani chahiye?', agent: 'Ji haan, purani prescription ya report saath laana accha rahega.' },
      { caller: 'Appointment se kitni der pehle aana hoga?', agent: 'Appointment se 10 minute pehle reception par aa jayein.' },
      { caller: 'Consultation fee UPI se pay ho sakti hai?', agent: 'Ji bilkul, reception counter par UPI aur card dono accept hote hain.' },
      { caller: 'Hospital ka address ek baar bata dijiye.', agent: 'Hospital 42 MG Road, Indore par sthit hai.' },
      { caller: 'Doctor kis floor par baithte hain?', agent: 'Reception desk aapko doctor ke cabin tak guide kar degi.' },
      { caller: 'Dental checkup ke liye khali pet aana hai kya?', agent: 'Dental checkup ke liye khali pet aane ki zaroorat nahi hoti.' },
      { caller: 'Kya hospital Sunday ko bhi khula rehta hai?', agent: 'Hospital Monday se Saturday khula rehta hai.' },
      { caller: 'Kya clinic me wheelchair facility available hai?', agent: 'Ji haan, reception entrance par wheelchair facility available hai.' },
      { caller: 'Theek hai, meri appointment details ek baar check kar lijiye.', agent: 'Aarav Verma, umar 29, Dr. Ananya Sharma ke saath — kya ye sab details sahi hain?' },
      { caller: 'Kya doctor ke paas emergency slot bhi milta hai?', agent: 'Emergency cases ke liye reception par priority slot arrange kiya jata hai.' },
    ];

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
      liveConnectFn: harness.liveConnectFn,
    });

    try {
      await session.start();
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: buildHospitalGreeting(SAMPLE_SETTINGS) },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      for (const pair of scriptedTurns) {
        harness.emitServer({
          serverContent: { inputTranscription: { text: pair.caller } },
        } as LiveServerMessage);
        fakeTransport.emitSpeechEnd();

        harness.emitServer({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: pair.agent },
            turnComplete: true,
          },
          usageMetadata: {
            promptTokensDetails: [
              { modality: MediaModality.AUDIO, tokenCount: 250 },
              { modality: MediaModality.TEXT, tokenCount: 150 },
            ],
            responseTokensDetails: [
              { modality: MediaModality.AUDIO, tokenCount: 220 },
              { modality: MediaModality.TEXT, tokenCount: 40 },
            ],
            thoughtsTokenCount: 10,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      const fullHistory = session.getFullHistory();
      assert.ok(fullHistory.length >= 44);
      assert.equal(fullHistory[0].speaker, 'agent');
      assert.ok(fullHistory[0].text.includes('Sunrise Health Hospital me aapka swagat hai'));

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
    assert.equal(callLogs[0].audio_input_tokens, 22 * 250);
    assert.equal(callLogs[0].audio_output_tokens, 22 * 220);
    assert.ok((callLogs[0].gemini_cost_inr ?? 0) > 0);
  });

  it('(e) preserves outgoing reply deduplication, Gemini function tool declarations, and real SessionUsageTracker cost metering', () => {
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

    // Gemini function-calling declarations match existing tool names & schemas
    const inboundTools = buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound');
    assert.ok(inboundTools.some((t) => t.name === 'save_booking'));
    assert.ok(inboundTools.some((t) => t.name === 'find_booking'));
    assert.ok(inboundTools.some((t) => t.name === 'update_booking'));
    assert.ok(inboundTools.some((t) => t.name === 'cancel_booking'));
    assert.ok(!inboundTools.some((t) => t.name === 'save_no_show_reason'));

    // Real Gemini Live usageMetadata cost tracking
    const tracker = new SessionUsageTracker();
    tracker.recordUsageMetadata({
      promptTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 2_000 },
        { modality: MediaModality.TEXT, tokenCount: 500 },
      ],
      responseTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 1_500 },
        { modality: MediaModality.TEXT, tokenCount: 100 },
      ],
      thoughtsTokenCount: 20,
    });
    const finalized = tracker.finalize({
      audioInputUsdPer1M: 3.0,
      audioOutputUsdPer1M: 12.0,
      textInputUsdPer1M: 0.5,
      textOutputUsdPer1M: 2.0,
      usdInrRate: 88,
    });
    assert.equal(finalized.audio_input_tokens, 2_000);
    assert.equal(finalized.audio_output_tokens, 1_500);
    assert.ok(finalized.gemini_cost_inr !== null && finalized.gemini_cost_inr > 0);
  });

  it('(f) captures Devanagari full name and age cleanly with zero mid-sentence interruptions', async () => {
    let joined = '';
    for (const piece of ['मेरा', ' नाम', ' कृ', 'ष्णा', ' श', 'र्मा', ' है']) {
      joined = joinTranscriptionChunk(joined, piece);
    }
    assert.equal(joined.trim(), 'मेरा नाम कृष्णा शर्मा है');
    assert.equal(joinTranscriptionChunk(joinTranscriptionChunk('', '2'), '5'), '25');

    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const harness = createMockLiveHarness();
    const fakeAudio = makeFakePcm16Base64(0.05, 160);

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
      liveConnectFn: harness.liveConnectFn,
    });

    try {
      await session.start();
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: buildHospitalGreeting(SAMPLE_SETTINGS) },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      const turns: Array<[string, string]> = [
        ['मुझे अपॉइंटमेंट बुक करनी है।', 'जी, कृपया अपना पूरा नाम बताइए।'],
        ['मेरा नाम कृष्णा शर्मा है', 'आपकी उम्र कितनी है?'],
        ['25 साल', 'आपका 10 डिजिट मोबाइल नंबर क्या है?'],
      ];

      for (const [caller, agent] of turns) {
        harness.emitServer({
          serverContent: { inputTranscription: { text: caller } },
        } as LiveServerMessage);
        fakeTransport.emitSpeechEnd();
        harness.emitServer({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      const interruptedEvents = fakeTransport.events.filter((e) => e.type === 'interrupted');
      assert.equal(interruptedEvents.length, 0);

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

  it('(g) blocks speaker-echo barge-in and auto-recovers truncated Devanagari replies ("आपकी उम्र", "आपका 10 डिजिट")', async () => {
    const tracker = new CallerPauseTracker();
    assert.equal(tracker.evaluateFrame(0.055, 1000, true).shouldBargeIn, false);
    assert.equal(tracker.evaluateFrame(0.058, 1180, true).shouldBargeIn, false);
    assert.equal(tracker.evaluateFrame(0.052, 1360, true).shouldBargeIn, false);

    assert.equal(isIncompleteHindiAgentReply('आपकी उम्र').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपका 10 डिजिट').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपकी उम्र कितनी है?').incomplete, false);

    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const harness = createMockLiveHarness();
    const fakeAudio = makeFakePcm16Base64(0.05, 160);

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
      liveConnectFn: harness.liveConnectFn,
    });

    try {
      await session.start();
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: buildHospitalGreeting(SAMPLE_SETTINGS) },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller provides full name -> model outputs truncated "आपकी उम्र" -> session issues recovery prompt!
      harness.emitServer({
        serverContent: { inputTranscription: { text: 'मेरा नाम राहुल वर्मा है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      const promptsBefore = harness.clientContents.length;
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'आपकी उम्र' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 320));
      assert.ok(
        harness.clientContents.length > promptsBefore,
        'Truncated Devanagari reply "आपकी उम्र" must trigger automatic recovery prompt'
      );

      // Recovery completes cleanly
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'आपकी उम्र कितनी है?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.ok(
        session
          .getFullHistory()
          .some((h) => h.speaker === 'agent' && h.text.includes('आपकी उम्र कितनी है?'))
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(h) blocks premature out-of-order step when only 1-word name is given and prompts to ask full name + surname', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const harness = createMockLiveHarness();
    const fakeAudio = makeFakePcm16Base64(0.05, 160);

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
      liveConnectFn: harness.liveConnectFn,
    });

    try {
      await session.start();
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: buildHospitalGreeting(SAMPLE_SETTINGS) },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      harness.emitServer({
        serverContent: { inputTranscription: { text: 'मेरा नाम कृष्णा है' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      // Model tries to jump straight to age before surname -> blocked by guard and recovery asks for surname!
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'आपकी उम्र बताइए कृपया?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 320));

      assert.ok(
        harness.clientContents.some((p) => /poora naam|surname|full name/i.test(p)),
        `Expected recovery prompt asking for full name/surname. Prompts: ${JSON.stringify(harness.clientContents)}`
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(i) never throws ReferenceError when Gemini Live fires onclose synchronously DURING connectFn (code 1007), ends cleanly with polite closing line, and allows next call to connect normally', async () => {
    const fakeTransport1 = createFakeTransport();
    const { repo, callLogs } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();

    const session1 = new VoiceAgentSession({
      transport: fakeTransport1.transport,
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
        params.callbacks?.onopen?.();
        // Exact reproduction of the Dec 12 crash: onclose fires BEFORE connectFn resolves!
        params.callbacks?.onclose?.({
          code: 1007,
          reason: 'Simulated early close during connect',
        } as CloseEvent);
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    // MUST resolve cleanly without throwing ReferenceError
    await session1.start();

    assert.equal(fakeTransport1.isClosed(), true, 'Transport must close cleanly');
    assert.equal(
      fakeTransport1.events.some((e) => e.type === 'ready'),
      false,
      'Must NOT emit ready after early close during connect'
    );
    const autoHangup = fakeTransport1.events.find((e) => e.type === 'auto_hangup');
    assert.ok(autoHangup && autoHangup.type === 'auto_hangup');
    assert.equal(autoHangup.reason, 'gemini_closed');
    assert.ok(
      autoHangup.message.includes('Maaf kijiye') && autoHangup.message.includes('Namaste'),
      'Caller must receive a polite closing line on early close'
    );
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].end_reason, 'gemini_closed');

    // Subsequent call connects normally right after!
    const fakeTransport2 = createFakeTransport();
    const harness2 = createMockLiveHarness();
    const session2 = new VoiceAgentSession({
      transport: fakeTransport2.transport,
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
      liveConnectFn: harness2.liveConnectFn,
    });

    try {
      await session2.start();
      const ready2 = fakeTransport2.events.find((e) => e.type === 'ready');
      assert.ok(ready2 && ready2.type === 'ready');
      assert.equal(ready2.model, 'gemini-3.8-live');
    } finally {
      await session2.stop('next call verified', 'caller_ended');
    }
  });

  it('(j) handles mid-call unexpected Gemini Live close (quota/network) cleanly with polite closing line and zero crash', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, callLogs } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const closeRef = { fn: null as ((ev: CloseEvent) => void) | null };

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
        closeRef.fn = params.callbacks?.onclose ?? null;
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

    await session.start();
    assert.ok(fakeTransport.events.some((e) => e.type === 'ready'));

    // Simulate sudden network/quota disconnect mid-call
    closeRef.fn?.({ code: 1011, reason: 'Quota exhausted' } as CloseEvent);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(fakeTransport.isClosed(), true);
    const autoHangup = fakeTransport.events.find((e) => e.type === 'auto_hangup');
    assert.ok(autoHangup && autoHangup.type === 'auto_hangup');
    assert.equal(autoHangup.reason, 'gemini_closed');
    assert.ok(autoHangup.message.includes('Maaf kijiye'));
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].end_reason, 'gemini_closed');
  });
});
