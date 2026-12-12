import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  ServerWsEvent,
  TranscriptEntry,
} from '../../shared/types.ts';
import {
  DEFAULT_KOKORO_VOICE,
  DEFAULT_LLM_MODEL,
  loadConfig,
  type AppConfig,
} from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import {
  CallerPauseTracker,
  FullConversationHistory,
  HINDI_PATIENT_SILENCE_DURATION_MS,
  isHindiOpeningGreetingRepeat,
  isIncompleteHindiAgentReply,
  joinTranscriptionChunk,
} from './voiceSessionConfig.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import { buildHospitalGreeting, buildSystemInstruction } from './systemPrompt.ts';
import { buildAgentFunctionDeclarations, toOpenAiTools } from './tools.ts';
import { SessionUsageTracker } from './geminiCostTracker.ts';
import {
  deduplicateReplySentences,
  hasCrossTurnDuplicateSentence,
} from './replyCompleteness.ts';
import { ConversationController } from './conversationController.ts';
import type { BrainTurnRequest, BrainTurnResult } from './llmBrainClient.ts';
import type { TtsSynthesizeFn } from './kokoroTtsClient.ts';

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
    llmProvider: 'deepinfra',
    llmApiKey: 'test-deepinfra-key',
    llmModel: DEFAULT_LLM_MODEL,
    kokoroVoice: DEFAULT_KOKORO_VOICE,
    whisperModel: 'base',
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

function createFakeTts(spokenTexts?: string[]): TtsSynthesizeFn {
  const fakeAudio24k = makeFakePcm16Base64(0.05, 160);
  return async (text, opts) => {
    spokenTexts?.push(text);
    opts.onChunk(fakeAudio24k);
    return { chunksSent: 1, firstAudioMs: 12, totalMs: 18 };
  };
}

describe('Voice Layer Hybrid Cascade (faster-whisper + DeepInfra LLM + Kokoro-82M TTS)', () => {
  it('(a) initializes hybrid cascade with verbatim systemPrompt, OpenAI tools, Kokoro greeting, and ZERO thinkingConfig or compaction', async () => {
    const loggedLines: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };

    const spokenTexts: string[] = [];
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
      brainStreamTurnFn: async () => ({
        text: 'Ji zaroor, kripya apna poora naam batayein.',
        toolCalls: [],
        usage: { prompt_tokens: 1800, completion_tokens: 20, total_tokens: 1820 },
        firstTokenMs: 45,
        totalMs: 90,
        model: DEFAULT_LLM_MODEL,
      }),
      ttsSynthesizeFn: createFakeTts(spokenTexts),
    });

    try {
      await session.start();

      // Session start log reflects hybrid cascade and FULL history
      const startLog = loggedLines.find((line) => line.includes('Session start'));
      assert.ok(startLog, 'Session start log line must be emitted');
      assert.ok(startLog.includes('faster-whisper(base)'));
      assert.ok(startLog.includes(`deepinfra(${DEFAULT_LLM_MODEL})`));
      assert.ok(startLog.includes(`kokoro(${DEFAULT_KOKORO_VOICE})`));
      assert.ok(startLog.includes('history=FULL'));

      // Ready event reports DeepInfra model and Kokoro voice (no thinkingLevel)
      const readyEvent = fakeTransport.events.find((e) => e.type === 'ready');
      assert.ok(readyEvent && readyEvent.type === 'ready');
      assert.equal(readyEvent.model, DEFAULT_LLM_MODEL);
      assert.equal(readyEvent.voice, DEFAULT_KOKORO_VOICE);
      assert.equal('thinkingLevel' in readyEvent, false);

      // Verbatim system prompt stored untouched at chatMessages[0]
      const expectedPrompt = buildSystemInstruction(SAMPLE_SETTINGS, SAMPLE_DOCTORS);
      assert.equal(session.getChatMessages()[0].role, 'system');
      assert.equal(session.getChatMessages()[0].content, expectedPrompt);

      // Opening greeting spoken ONCE via Kokoro TTS matching buildHospitalGreeting verbatim
      assert.equal(
        buildHospitalGreeting(SAMPLE_SETTINGS),
        'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?'
      );
      assert.ok(
        spokenTexts.join(' ').includes('Sunrise Health Hospital me aapka swagat hai')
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

  it('(d) completes a simulated 22-turn long call sending FULL untrimmed history on every Brain call without losing early context', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, callLogs } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const observedMessageLengths: number[] = [];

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

    let turnIdx = 0;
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
      brainStreamTurnFn: async (req: BrainTurnRequest): Promise<BrainTurnResult> => {
        observedMessageLengths.push(req.messages.length);
        const reply = scriptedTurns[turnIdx++]?.agent ?? 'Ji, kripya batayein.';
        return {
          text: reply,
          toolCalls: [],
          usage: {
            prompt_tokens: 1500 + turnIdx * 90,
            completion_tokens: 30,
            total_tokens: 1530 + turnIdx * 90,
          },
          firstTokenMs: 60,
          totalMs: 110,
          model: DEFAULT_LLM_MODEL,
        };
      },
      ttsSynthesizeFn: createFakeTts(),
    });

    try {
      await session.start();
      fakeTransport.emitPlaybackDone();

      for (const pair of scriptedTurns) {
        await session.ingestTranscribedUtterance(pair.caller, 80);
        fakeTransport.emitPlaybackDone();
      }

      // Every turn sent monotonically growing FULL history (ZERO trimming!)
      assert.equal(observedMessageLengths.length, 22);
      for (let i = 1; i < observedMessageLengths.length; i++) {
        assert.ok(
          observedMessageLengths[i] > observedMessageLengths[i - 1],
          `History must grow monotonically without compaction (turn ${i})`
        );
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
    assert.equal(callLogs[0].model_name, DEFAULT_LLM_MODEL);
    assert.equal(callLogs[0].per_turn_usage?.length, 22);
    assert.ok((callLogs[0].brain_cost_inr ?? 0) > 0);
  });

  it('(e) preserves outgoing reply deduplication, OpenAI function tool declarations, and real SessionUsageTracker brain cost metering', () => {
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

    // OpenAI function-calling tools match existing tool names & schemas
    const inboundTools = toOpenAiTools(
      buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound')
    );
    assert.ok(inboundTools.some((t) => t.type === 'function' && t.function.name === 'save_booking'));
    assert.ok(inboundTools.some((t) => t.function.name === 'find_booking'));
    assert.ok(inboundTools.some((t) => t.function.name === 'update_booking'));
    assert.ok(inboundTools.some((t) => t.function.name === 'cancel_booking'));
    assert.ok(!inboundTools.some((t) => t.function.name === 'save_no_show_reason'));

    // Real Brain token cost tracking
    const tracker = new SessionUsageTracker();
    tracker.recordBrainTurnUsage({
      promptTokens: 2000,
      completionTokens: 100,
      model: DEFAULT_LLM_MODEL,
      rates: {
        inputUsdPer1M: 0.02,
        outputUsdPer1M: 0.04,
        usdInrRate: 88,
        provider: 'deepinfra',
        model: DEFAULT_LLM_MODEL,
        isTestProvider: false,
      },
    });
    const finalized = tracker.finalize({
      inputUsdPer1M: 0.02,
      outputUsdPer1M: 0.04,
      usdInrRate: 88,
      provider: 'deepinfra',
      model: DEFAULT_LLM_MODEL,
      isTestProvider: false,
    });
    assert.equal(finalized.input_tokens, 2000);
    assert.equal(finalized.output_tokens, 100);
    assert.ok(finalized.brain_cost_inr !== null && finalized.brain_cost_inr > 0);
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
    const replies = [
      'जी, कृपया अपना पूरा नाम बताइए।',
      'आपकी उम्र कितनी है?',
      'आपका 10 डिजिट मोबाइल नंबर क्या है?',
    ];
    let idx = 0;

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
      brainStreamTurnFn: async () => ({
        text: replies[idx++] ?? 'जी बताइए।',
        toolCalls: [],
        usage: { prompt_tokens: 1800, completion_tokens: 25, total_tokens: 1825 },
        firstTokenMs: 40,
        totalMs: 80,
        model: DEFAULT_LLM_MODEL,
      }),
      ttsSynthesizeFn: createFakeTts(),
    });

    try {
      await session.start();
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('मुझे अपॉइंटमेंट बुक करनी है।');
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('मेरा नाम कृष्णा शर्मा है');
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('25 साल');
      fakeTransport.emitPlaybackDone();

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

  it('(g) blocks speaker-echo barge-in and auto-recovers truncated Devanagari replies ("आपकी उम्र", "आपका 10 डिजिट") BEFORE Kokoro TTS speaks', async () => {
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
    const spokenToTts: string[] = [];
    const brainCalls: BrainTurnRequest[] = [];

    const scriptedBrainOutputs = [
      'आपकी उम्र', // truncated -> must be caught BEFORE TTS and recovered!
      'आपकी उम्र कितनी है?', // complete recovery -> spoken!
      'आपका 10 डिजिट', // truncated -> caught BEFORE TTS and recovered!
      'कृपया अपना 10 डिजिट मोबाइल नंबर बताइए।', // complete recovery -> spoken!
    ];
    let brainIdx = 0;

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
      brainStreamTurnFn: async (req) => {
        brainCalls.push(req);
        return {
          text: scriptedBrainOutputs[brainIdx++] ?? 'जी बताइए।',
          toolCalls: [],
          usage: { prompt_tokens: 1800, completion_tokens: 20, total_tokens: 1820 },
          firstTokenMs: 40,
          totalMs: 80,
          model: DEFAULT_LLM_MODEL,
        };
      },
      ttsSynthesizeFn: createFakeTts(spokenToTts),
    });

    try {
      await session.start();
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('मेरा नाम राहुल वर्मा है।');
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('28 साल');
      fakeTransport.emitPlaybackDone();

      // Truncated fragments NEVER reached Kokoro TTS!
      assert.equal(spokenToTts.includes('आपकी उम्र'), false);
      assert.equal(spokenToTts.includes('आपका 10 डिजिट'), false);
      // Complete recovered sentences DID reach Kokoro TTS!
      assert.ok(spokenToTts.some((s) => s.includes('आपकी उम्र कितनी है?')));
      assert.ok(spokenToTts.some((s) => s.includes('10 डिजिट मोबाइल नंबर बताइए')));
      assert.equal(brainCalls.length, 4);
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(h) blocks premature out-of-order step BEFORE Kokoro TTS and cleanly recovers asking for full name + surname', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createFakeRepo();
    const syncHub = new RealtimeSyncHub();
    const spokenToTts: string[] = [];
    const brainPrompts: string[] = [];

    const outputs = [
      'आपकी उम्र बताइए कृपया?', // premature age while only 1-word name given -> blocked BEFORE TTS!
      'जी कृष्णा जी, कृपया अपना पूरा नाम और सरनेम बता दीजिए।', // recovered!
    ];
    let idx = 0;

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
      brainStreamTurnFn: async (req) => {
        const last = req.messages[req.messages.length - 1];
        if (last && 'content' in last && typeof last.content === 'string') {
          brainPrompts.push(last.content);
        }
        return {
          text: outputs[idx++] ?? 'जी बताइए।',
          toolCalls: [],
          usage: { prompt_tokens: 1800, completion_tokens: 20, total_tokens: 1820 },
          firstTokenMs: 40,
          totalMs: 80,
          model: DEFAULT_LLM_MODEL,
        };
      },
      ttsSynthesizeFn: createFakeTts(spokenToTts),
    });

    try {
      await session.start();
      fakeTransport.emitPlaybackDone();

      await session.ingestTranscribedUtterance('मेरा नाम कृष्णा है');
      fakeTransport.emitPlaybackDone();

      assert.equal(spokenToTts.some((s) => s.includes('उम्र बताइए')), false);
      assert.ok(brainPrompts.some((p) => p.includes('surname')));
      assert.ok(spokenToTts.some((s) => s.includes('पूरा नाम और सरनेम')));
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });
});
