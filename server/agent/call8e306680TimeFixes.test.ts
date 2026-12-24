import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  ServerWsEvent,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import {
  buildSpokenConfirmationSummary,
  CallCollectedState,
} from './collectedState.ts';
import {
  extractAllCanonicalTimesFromText,
  formatSpokenTimeEnglish,
  formatSpokenTimeHindi,
  isBareTwelveClarificationQuestion,
  isUnusualClinicTime,
  parseHindiTime,
} from './hindiTimeParser.ts';
import { validateOutboundSpeech } from './outboundSpeechGuard.ts';
import { buildSystemInstruction } from './systemPrompt.ts';
import { executeAgentTool } from './tools.ts';
import { mapEndReasonCategory, VoiceAgentSession } from './voiceSession.ts';

// Reference timestamp matching live server call CALL-8E306680 (13 Dec 2026, 16:40 IST)
const DEC_13_2026 = new Date('2026-12-13T16:40:00+05:30');

const OPAL_CARE_SETTINGS: HospitalSettings = {
  hospital_name: 'Opal Care Clinic',
  hospital_type: 'Multi-Specialty Clinic',
  services: ['Dental Care', 'General Medicine', 'Dermatology'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '14 MG Road, Indore',
  human_callback_number: '+91 98260 55443',
  default_language: 'Hindi/Hinglish',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-13T00:00:00.000Z',
};

const OPAL_CARE_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-ananya',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dental, Tooth Pain, Root Canal, Cleaning, Checkup',
    specialization_tags: ['dental', 'tooth pain', 'root canal', 'cleaning', 'checkup'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-call8e306680',
    geminiLiveModel: 'gemini-3.8-live',
    voiceModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    geminiPricing: {
      audioInputUsdPer1M: 3,
      audioOutputUsdPer1M: 12,
      textInputUsdPer1M: 0.5,
      textOutputUsdPer1M: 2,
      usdInrRate: 85,
    },
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    mongodbUri: '',
    adminPasscode: 'test-passcode',
    adminPortalPassword: 'test-passcode',
    portalSessionSecret: 'test-secret',
    telephony: {
      exotel: { accountSid: '', apiKey: '', apiToken: '', subdomain: '', callerId: '' },
      plivo: { authId: '', authToken: '', phoneNumber: '' },
      twilio: { accountSid: '', authToken: '', phoneNumber: '' },
    },
    externalSync: {
      googleCalendarId: '',
      googleSheetsSpreadsheetId: '',
      googleSheetsRange: '',
    },
    timezone: 'Asia/Kolkata',
  };
}

function makeFakePcm16Base64(amplitude = 0.08, samples = 160): string {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const sample = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * i) / 24));
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString('base64');
}

function createMockRepo(options?: {
  failCreateTimes?: number;
}): {
  repo: ClinicDataStore;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
} {
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  let seq = 1;
  let remainingFailures = options?.failCreateTimes ?? 0;

  const repo = {
    backend: 'local' as const,
    init: async () => {},
    getSettings: async () => ({ ...OPAL_CARE_SETTINGS }),
    updateSettings: async (s: HospitalSettings) => s,
    listDoctors: async (opts?: { activeOnly?: boolean }) =>
      opts?.activeOnly
        ? OPAL_CARE_DOCTORS.filter((d) => d.active)
        : [...OPAL_CARE_DOCTORS],
    findDoctorByName: async (q: string) =>
      OPAL_CARE_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(q.toLowerCase())
      ) ?? null,
    createDoctor: async (d: DoctorRecord) => d,
    updateDoctor: async () => null,
    deleteDoctor: async () => false,
    listAppointments: async () => [...bookings],
    getAppointmentById: async (id: string) =>
      bookings.find((b) => b.id === id) ?? null,
    findAppointments: async () => [...bookings],
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
      source: 'agent_call' | 'portal_manual' | 'followup_call';
      full_transcript?: Array<{
        id: string;
        speaker: 'caller' | 'agent' | 'system';
        text: string;
        timestamp: string;
      }>;
    }) => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error('Transient MongoDB write timeout');
      }
      const record: BookingRecord = {
        id: `APT-OPAL-${seq++}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript ?? [],
        no_show_reason: null,
        followup_status: 'none',
      };
      bookings.push(record);
      return { booking: record };
    },
    rescheduleAppointment: async () => ({ notFound: true }),
    cancelAppointment: async () => null,
    updateAppointment: async () => null,
    markAppointmentArrived: async () => null,
    deleteAppointment: async () => false,
    listFollowups: async () => [],
    getFollowupById: async () => null,
    upsertFollowupTask: async () => {
      throw new Error('not implemented');
    },
    updateFollowupTask: async () => null,
    saveCallLog: async (log: CallLogRecord) => {
      const saved: CallLogRecord = { ...log };
      callLogs.push(saved);
      return saved;
    },
    listCallLogs: async () => [...callLogs],
  } as unknown as ClinicDataStore;

  return { repo, bookings, callLogs };
}

interface MockHarness {
  session: VoiceAgentSession;
  transportEvents: ServerWsEvent[];
  audioOutChunks: string[];
  clientContentSent: string[];
  toolResponsesSent: Array<Array<{ id: string; name: string; response: Record<string, unknown> }>>;
  emitGemini: (msg: LiveServerMessage) => void;
  closeGemini: (code?: number, reason?: string) => void;
  triggerCallerPlaybackDone: () => void;
  triggerTransportClose: (reason?: string) => void;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
}

async function createLiveSessionHarness(options?: {
  failCreateTimes?: number;
  waitingWatchdogMs?: number;
}): Promise<MockHarness> {
  const transportEvents: ServerWsEvent[] = [];
  const audioOutChunks: string[] = [];
  const clientContentSent: string[] = [];
  const toolResponsesSent: Array<
    Array<{ id: string; name: string; response: Record<string, unknown> }>
  > = [];

  const hooks: {
    playbackDone: (() => void) | null;
    transportClose: ((reason: string) => void) | null;
  } = {
    playbackDone: null,
    transportClose: null,
  };
  let geminiCallbacks: {
    onopen?: () => void;
    onmessage?: (msg: LiveServerMessage) => void;
    onerror?: (err: unknown) => void;
    onclose?: (ev: { code?: number; reason?: string }) => void;
  } = {};

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k(base64Pcm24k: string) {
      audioOutChunks.push(base64Pcm24k);
    },
    sendEvent(event: ServerWsEvent) {
      transportEvents.push(event);
    },
    onAudioPcm16k() {},
    onCallerSpeechStart() {},
    onCallerSpeechEnd() {},
    onAgentPlaybackDone(cb) {
      hooks.playbackDone = cb;
    },
    onEndCall() {},
    onClose(cb) {
      hooks.transportClose = cb;
    },
    close() {},
  };

  const { repo, bookings, callLogs } = createMockRepo({
    failCreateTimes: options?.failCreateTimes,
  });
  const syncHub = new RealtimeSyncHub();
  const noopSyncHook = {
    name: 'noop',
    onBookingCreated: async () => {},
    onBookingRescheduled: async () => {},
    onBookingCancelled: async () => {},
  };

  const mockLiveSession = {
    sendRealtimeInput() {},
    sendClientContent(payload: {
      turns?: Array<{ parts?: Array<{ text?: string }> }>;
    }) {
      const text = payload.turns?.[0]?.parts?.[0]?.text ?? '';
      clientContentSent.push(text);
    },
    sendToolResponse(payload: {
      functionResponses: Array<{
        id: string;
        name: string;
        response: Record<string, unknown>;
      }>;
    }) {
      toolResponsesSent.push(payload.functionResponses);
    },
    close() {},
  } as unknown as Session;

  const session = new VoiceAgentSession({
    transport,
    repo,
    syncHook: noopSyncHook,
    syncHub,
    config: createTestConfig(),
    settings: OPAL_CARE_SETTINGS,
    mode: 'inbound',
    waitingWatchdogMs: options?.waitingWatchdogMs ?? 250,
    callerSettleMs: 30,
    now: DEC_13_2026,
    liveConnectFn: async (params) => {
      geminiCallbacks = (params.callbacks ?? {}) as typeof geminiCallbacks;
      queueMicrotask(() => geminiCallbacks.onopen?.());
      return mockLiveSession;
    },
  });

  await session.start();

  // Complete initial greeting cleanly so session is ready at Step 1 (name)
  const greetingText =
    'नमस्ते, Opal Care Clinic में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?';
  geminiCallbacks.onmessage?.({
    serverContent: {
      outputTranscription: { text: greetingText },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
      },
      turnComplete: true,
    },
  } as unknown as LiveServerMessage);
  hooks.playbackDone?.();

  return {
    session,
    transportEvents,
    audioOutChunks,
    clientContentSent,
    toolResponsesSent,
    emitGemini: (msg) => geminiCallbacks.onmessage?.(msg),
    closeGemini: (code = 1006, reason = 'Socket dropped') =>
      geminiCallbacks.onclose?.({ code, reason }),
    triggerCallerPlaybackDone: () => hooks.playbackDone?.(),
    triggerTransportClose: (reason = 'Browser closed') =>
      hooks.transportClose?.(reason),
    bookings,
    callLogs,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('CALL-8E306680 Time Hallucination, AM/PM Resolution, Zero-Silence Recovery & Confirm-Save Fixes', () => {
  it('Acceptance Test 1: Caller gives no time -> agent only asks for time; never speaks clock time before capture; blocked invented time recovers cleanly', async () => {
    // 1a. System prompt explicitly instructs never speaking a time before capture
    const prompt = buildSystemInstruction(OPAL_CARE_SETTINGS, OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.ok(
      prompt.includes('NEVER speak any specific clock time in a readback until the caller has actually stated a time'),
      'System prompt must instruct never speaking clock time before caller states one'
    );

    // 1b. Outbound guard blocks ANY invented clock time when collectedState.time is empty (even without extra readback cues)
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Rohan Verma',
      age: '28',
      phone: '9876543210',
      service: 'Daant mein dard',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
      time: '',
    });

    const cleanAsk = validateOutboundSpeech({
      text: 'Aap kis samay aana chahenge?',
      details: state.getDetails(),
      currentStep: 'time',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_13_2026,
    });
    assert.equal(cleanAsk.allowed, true, 'Asking for time without mentioning a slot must be allowed');

    const invented12 = validateOutboundSpeech({
      text: 'Theek hai, 12:00 PM book kar lete hain?',
      details: state.getDetails(),
      currentStep: 'time',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_13_2026,
    });
    assert.equal(invented12.allowed, false);
    assert.equal(invented12.reason, 'invented_time_readback');
    assert.equal(invented12.replacement, 'Maaf kijiye, aap kis samay aana chahenge?');

    // 1c. Live session test: if model hallucinates 12:00 PM before caller gave time,
    // guard blocks it AND immediately sends clean re-ask recovery in the same turn (no silence!)
    const h = await createLiveSessionHarness();
    try {
      const sendCaller = async (text: string) => {
        h.emitGemini({
          serverContent: { inputTranscription: { text } },
        } as unknown as LiveServerMessage);
        await wait(60);
      };

      await sendCaller('Mera naam Rohan Verma hai, umar 28 saal, number 9876543210, daant mein dard hai, Dr. Ananya Sharma ke saath kal ki appointment chahiye.');
      // Model mistakenly speaks "Aapki appointment kal 12:00 PM par book kar lein?" while time is empty
      const promptsBefore = h.clientContentSent.length;
      h.emitGemini({
        serverContent: {
          outputTranscription: { text: 'Aapki appointment kal 12:00 PM par rakh doon?' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
          },
          turnComplete: true,
        },
      } as unknown as LiveServerMessage);
      await wait(40);

      assert.ok(
        h.clientContentSent.length > promptsBefore,
        'Guard must immediately trigger a clean spoken recovery turn instead of leaving dead air'
      );
      const recoveryPrompt = h.clientContentSent[h.clientContentSent.length - 1];
      assert.ok(
        recoveryPrompt.includes('Maaf kijiye, aap kis samay aana chahenge?'),
        `Expected clean Hindi time re-ask in recovery prompt, got: ${recoveryPrompt}`
      );
    } finally {
      await h.session.stop('test done', 'caller_ended');
    }
  });

  it('Acceptance Test 2: "dopahar ke 12 baje" -> stores "12:00 PM", confirm speaks "dopahar ke baarah baje", booking saves "12:00 PM"', async () => {
    // 2a. Unit checks across all Hindi/English noon & midnight variations
    assert.equal(parseHindiTime('dopahar ke 12 baje').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('दोपहर के 12 बजे').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('दोपहर के बारह बजे').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('12 baje dopahar').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('12 baje dopahar ko').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('noon').canonicalTime, '12:00 PM');
    assert.equal(parseHindiTime('raat ke 12 baje').canonicalTime, '12:00 AM');
    assert.equal(parseHindiTime('raat ke 12 baje').isUnusualClinicHour, true);
    assert.equal(parseHindiTime('aadhi raat').canonicalTime, '12:00 AM');
    assert.equal(parseHindiTime('subah 10 baje').canonicalTime, '10:00 AM');
    assert.equal(parseHindiTime('dopahar ke 2 baje').canonicalTime, '2:00 PM');
    assert.equal(parseHindiTime('raat ke 9 baje').canonicalTime, '9:00 PM');
    assert.equal(isUnusualClinicTime('12:00 AM'), true);
    assert.equal(isUnusualClinicTime('3:30 AM'), true);
    assert.equal(isUnusualClinicTime('12:00 PM'), false);
    assert.equal(formatSpokenTimeHindi('12:00 PM'), 'dopahar ke baarah baje');
    assert.equal(formatSpokenTimeEnglish('12:00 PM'), '12:00 PM noon');
    assert.deepEqual(
      extractAllCanonicalTimesFromText('Aapka samay dopahar ke baarah baje hai'),
      ['12:00 PM']
    );

    // 2b. State capture + spoken confirmation summary + save_booking
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Priya Mehta',
      age: '30',
      phone: '9876543210',
      service: 'Tooth pain',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
    });

    state.ingestCallerUtterance('Dopahar ke 12 baje', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(state.getDetails().time, '12:00 PM');
    assert.equal(state.needsTimeClarification(), false);
    assert.equal(state.getNextUnlockedField(true), 'confirm');

    const spokenSummary = buildSpokenConfirmationSummary(state.getDetails(), 'hindi');
    assert.ok(
      spokenSummary.includes('dopahar ke baarah baje'),
      `Spoken confirm must read "dopahar ke baarah baje", got: ${spokenSummary}`
    );

    // Outbound guard MUST accept our spoken confirmation summary (zero mismatch!)
    const guardVerdict = validateOutboundSpeech({
      text: spokenSummary,
      details: state.getDetails(),
      currentStep: 'confirm',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date', 'time']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_13_2026,
    });
    assert.equal(guardVerdict.allowed, true, `Expected spoken summary to be allowed, got: ${guardVerdict.reason}`);

    // Caller says haan -> save_booking stores "12:00 PM"
    state.ingestCallerUtterance('Haan, sahi hai', 'confirm', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(state.getDetails().confirmed, true);

    const { repo, bookings } = createMockRepo();
    const saveRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Priya Mehta',
        age: 30,
        phone: '9876543210',
        service: 'Tooth pain',
        doctor_name: 'Dr. Ananya Sharma',
        date: '2026-12-14',
        time: 'dopahar ke 12 baje',
      },
      {
        settings: OPAL_CARE_SETTINGS,
        repo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        mode: 'inbound',
        now: DEC_13_2026,
        requireCapturedInCall: true,
        isReconfirmationRequired: () => state.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (next) => state.applyToolPatch(next, { now: DEC_13_2026 }),
      }
    );
    assert.equal(saveRes.response.ok, true);
    assert.equal(bookings.length, 1);
    assert.equal(bookings[0].appointment_time, '12:00 PM');
  });

  it('Acceptance Test 3: Bare "12 baje" -> does NOT store 12:00 AM; asks "Dopahar ke 12 baje, ya raat ke?"; "dopahar ke" -> stores "12:00 PM"', async () => {
    // Also check unusual 12:00 AM re-confirmation before advancing to confirm
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Amit Joshi',
      age: '34',
      phone: '9123456789',
      service: 'Dental checkup',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
    });

    state.ingestCallerUtterance('12 baje', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(state.getDetails().time, '', 'Bare "12 baje" must NEVER silently store 12:00 AM');
    assert.equal(state.needsTimeClarification(), true);
    assert.equal(
      state.getPendingTimeClarification()?.questionHi,
      'Dopahar ke 12 baje, ya raat ke?'
    );
    assert.equal(state.getNextUnlockedField(true), 'time', 'Must stay on time step while clarification is pending');

    // Outbound guard MUST allow asking the clarification question and block premature confirm
    assert.equal(isBareTwelveClarificationQuestion('Dopahar ke 12 baje, ya raat ke?'), true);
    const clarifyVerdict = validateOutboundSpeech({
      text: 'Dopahar ke 12 baje, ya raat ke?',
      details: state.getDetails(),
      currentStep: 'time',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date', 'time']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      pendingTimeClarification: state.getPendingTimeClarification(),
      now: DEC_13_2026,
    });
    assert.equal(clarifyVerdict.allowed, true);

    const prematureConfirm = validateOutboundSpeech({
      text: 'Kya ye jaankari sahi hai?',
      details: state.getDetails(),
      currentStep: 'time',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date', 'time']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      pendingTimeClarification: state.getPendingTimeClarification(),
      now: DEC_13_2026,
    });
    assert.equal(prematureConfirm.allowed, false);
    assert.equal(prematureConfirm.replacement, 'Dopahar ke 12 baje, ya raat ke?');

    // Caller answers "dopahar ke" -> resolves to 12:00 PM and advances to confirm
    state.ingestCallerUtterance('Dopahar ke', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(state.getDetails().time, '12:00 PM');
    assert.equal(state.needsTimeClarification(), false);
    assert.equal(state.getNextUnlockedField(true), 'confirm');

    // Verify unusual 12:00 AM capture triggers "Dopahar ke baarah baje?" re-confirm
    const unusualState = new CallCollectedState({
      intent: 'booking',
      name: 'Neha Singh',
      age: '26',
      phone: '9988776655',
      service: 'Cleaning',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
    });
    unusualState.ingestCallerUtterance('12:00 AM', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(unusualState.getDetails().time, '', '12:00 AM must not lock silently without confirmation');
    assert.equal(unusualState.getPendingTimeClarification()?.questionHi, 'Dopahar ke baarah baje?');
    unusualState.ingestCallerUtterance('Haan dopahar ke', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(unusualState.getDetails().time, '12:00 PM');

    // Verify live VoiceAgentSession immediately sends the clarification question verbatim
    const h = await createLiveSessionHarness();
    try {
      h.emitGemini({
        serverContent: {
          inputTranscription: {
            text: 'Mera naam Amit Joshi hai, umar 34 saal, number 9123456789, daant checkup hai, Dr. Ananya Sharma ke saath kal 12 baje.',
          },
        },
      } as unknown as LiveServerMessage);
      await wait(70);
      const lastPrompt = h.clientContentSent[h.clientContentSent.length - 1];
      assert.ok(
        lastPrompt.includes('Dopahar ke 12 baje, ya raat ke?'),
        `Expected bare 12 baje clarification prompt, got: ${lastPrompt}`
      );
    } finally {
      await h.session.stop('test done', 'caller_ended');
    }
  });

  it('Acceptance Test 4: "shaam ke 5 baje" -> stores "5:00 PM", confirm matches, save succeeds', async () => {
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Suresh Kulkarni',
      age: '41',
      phone: '9876501234',
      service: 'Root canal',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
    });

    state.ingestCallerUtterance('Shaam ke 5 baje', 'time', OPAL_CARE_DOCTORS, DEC_13_2026);
    assert.equal(state.getDetails().time, '5:00 PM');
    assert.equal(state.getNextUnlockedField(true), 'confirm');

    const summary = buildSpokenConfirmationSummary(state.getDetails(), 'hindi');
    assert.ok(summary.includes('shaam ke paanch baje'), `Expected "shaam ke paanch baje" in "${summary}"`);

    const guardRes = validateOutboundSpeech({
      text: summary,
      details: state.getDetails(),
      currentStep: 'confirm',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date', 'time']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_13_2026,
    });
    assert.equal(guardRes.allowed, true);

    state.ingestCallerUtterance('Haan', 'confirm', OPAL_CARE_DOCTORS, DEC_13_2026);
    const { repo, bookings } = createMockRepo();
    const saveRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Suresh Kulkarni',
        age: 41,
        phone: '9876501234',
        service: 'Root canal',
        doctor_name: 'Dr. Ananya Sharma',
        date: '2026-12-14',
        time: '5:00 PM',
      },
      {
        settings: OPAL_CARE_SETTINGS,
        repo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        mode: 'inbound',
        now: DEC_13_2026,
        requireCapturedInCall: true,
        isReconfirmationRequired: () => state.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (next) => state.applyToolPatch(next, { now: DEC_13_2026 }),
      }
    );
    assert.equal(saveRes.response.ok, true);
    assert.equal(bookings.length, 1);
    assert.equal(bookings[0].appointment_time, '5:00 PM');
  });

  it('Acceptance Test 5: Guardrail block (invented_time_readback, mismatched_time_readback, empty_reply_no_audio, stale turnComplete race) -> clean spoken re-ask in same turn, zero dead air, stays on current step', async () => {
    const h = await createLiveSessionHarness();
    try {
      // Advance cleanly to step = time (date captured, time empty)
      h.emitGemini({
        serverContent: {
          inputTranscription: {
            text: 'Mera naam Kavita Rao hai, umar 29 saal, number 9811223344, daant mein dard hai, Dr. Ananya Sharma ke saath kal.',
          },
        },
      } as unknown as LiveServerMessage);
      await wait(70);

      // 5a. Force invented_time_readback WITHOUT turnComplete arriving before the 250ms timer,
      //     AND THEN send the stale empty turnComplete afterwards (exact race from CALL-8E306680!)
      const beforeBlock = h.clientContentSent.length;
      h.emitGemini({
        serverContent: {
          outputTranscription: { text: 'Aapki appointment kal 12:00 PM par fix kar doon?' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
          },
          // intentionally no turnComplete yet
        },
      } as unknown as LiveServerMessage);

      // Wait for 250ms PENDING_RECOVERY_FLUSH_MS to fire
      await wait(300);
      assert.equal(
        h.clientContentSent.length,
        beforeBlock + 1,
        'Timer must flush recovery cleanly with one clean spoken re-ask'
      );
      const firstRecovery = h.clientContentSent[h.clientContentSent.length - 1];
      assert.ok(firstRecovery.includes('Maaf kijiye, aap kis samay aana chahenge?'));

      // Now deliver the stale empty turnComplete from the old suppressed turn
      h.emitGemini({
        serverContent: { turnComplete: true },
      } as unknown as LiveServerMessage);
      await wait(30);
      assert.equal(
        h.clientContentSent.length,
        beforeBlock + 1,
        'Stale trailing empty turnComplete must be ignored and NOT trigger duplicate recovery or dead air'
      );

      // Recovery line plays cleanly with audio
      h.emitGemini({
        serverContent: {
          outputTranscription: { text: 'Maaf kijiye, aap kis samay aana chahenge?' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
          },
          turnComplete: true,
        },
      } as unknown as LiveServerMessage);
      h.triggerCallerPlaybackDone();

      // 5b. Caller answers "dopahar ke 12 baje" -> state stores 12:00 PM -> now on confirm step
      h.emitGemini({
        serverContent: { inputTranscription: { text: 'Dopahar ke 12 baje' } },
      } as unknown as LiveServerMessage);
      await wait(70);

      // Force mismatched_time_readback (model mistakenly reads back "12:00 AM")
      const beforeMismatch = h.clientContentSent.length;
      h.emitGemini({
        serverContent: {
          outputTranscription: {
            text: 'Ek baar confirm kar lijiye, Kavita Rao, kal 12:00 AM par. Kya ye jaankari sahi hai?',
          },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
          },
          turnComplete: true,
        },
      } as unknown as LiveServerMessage);
      await wait(40);

      assert.ok(
        h.clientContentSent.length > beforeMismatch,
        'mismatched_time_readback must immediately recover with canonical spoken confirm'
      );
      const mismatchRecovery = h.clientContentSent[h.clientContentSent.length - 1];
      assert.ok(
        mismatchRecovery.includes('dopahar ke baarah baje'),
        `Expected canonical "dopahar ke baarah baje" in recovery prompt, got: ${mismatchRecovery}`
      );

      // 5c. Force empty_reply_no_audio -> recovers cleanly instead of staying silent
      const beforeEmpty = h.clientContentSent.length;
      await wait(950); // wait past stale turnComplete grace window
      h.emitGemini({
        serverContent: { turnComplete: true },
      } as unknown as LiveServerMessage);
      await wait(40);
      assert.ok(
        h.clientContentSent.length > beforeEmpty,
        'empty_reply_no_audio must trigger immediate clean recovery line'
      );
    } finally {
      await h.session.stop('test done', 'caller_ended');
    }
  });

  it('Acceptance Test 6: Full booking end-to-end (Opal Care Clinic) -> confirm matches state, caller says "haan", save_booking saves (incl. 1-retry on transient failure & honest error on double failure), booking appears in repo', async () => {
    // 6a. Full end-to-end call with 1 transient DB failure that auto-retries and succeeds!
    const h = await createLiveSessionHarness({ failCreateTimes: 1, waitingWatchdogMs: 120 });
    try {
      const sendCaller = async (text: string) => {
        h.emitGemini({
          serverContent: { inputTranscription: { text } },
        } as unknown as LiveServerMessage);
        await wait(60);
      };
      const sendAgent = (text: string) => {
        h.emitGemini({
          serverContent: {
            outputTranscription: { text },
            modelTurn: {
              parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
            },
            turnComplete: true,
          },
        } as unknown as LiveServerMessage);
        h.triggerCallerPlaybackDone();
      };

      await sendCaller('Mera naam Vikram Nair hai');
      sendAgent('Aapki umar kitni hai?');

      await sendCaller('32 saal');
      sendAgent('Kripya apna 10-digit mobile number batayein.');

      await sendCaller('9876543210');
      sendAgent('Aapko kya pareshani hai?');

      await sendCaller('Daant mein dard hai');
      sendAgent('Dr. Ananya Sharma dental ke liye available hain, kya unke saath book karein?');

      await sendCaller('Haan Dr. Ananya Sharma theek hain');
      sendAgent('Kis tareekh ko aana chahenge?');

      await sendCaller('Kal');
      sendAgent('Aap kis samay aana chahenge?');

      await sendCaller('Dopahar ke 12 baje');
      // Agent speaks exact confirmation summary with canonical spoken time
      sendAgent(
        'Ek baar jaankari confirm kar lijiye: naam Vikram Nair, umar 32 saal, mobile number 98765 43210, pareshani Daant mein dard, doctor Dr. Ananya Sharma, tareekh 14 December 2026, samay dopahar ke baarah baje. Kya ye jaankari sahi hai?'
      );

      // Caller says "Haan" -> even if Gemini tries to announce confirmation before calling save_booking,
      // the verified save path executes save_booking (with 1-retry on transient failure!) and speaks ONLY the saved record!
      await sendCaller('Haan, bilkul sahi hai');
      h.emitGemini({
        serverContent: {
          outputTranscription: { text: 'Aapki appointment book ho gayi hai!' },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: makeFakePcm16Base64() } }],
          },
          turnComplete: true,
        },
      } as unknown as LiveServerMessage);
      await wait(80);

      assert.equal(h.bookings.length, 1, 'Booking must be saved in repo after caller confirmed "haan"');
      assert.equal(h.bookings[0].patient_name, 'Vikram Nair');
      assert.equal(h.bookings[0].age, 32);
      assert.equal(h.bookings[0].phone, '9876543210');
      assert.equal(h.bookings[0].doctor_name, 'Dr. Ananya Sharma');
      assert.equal(h.bookings[0].appointment_date, '2026-12-14');
      assert.equal(h.bookings[0].appointment_time, '12:00 PM');

      const bookingUpdatedEv = h.transportEvents.find(
        (e) => e.type === 'booking_updated' && e.action === 'created'
      );
      assert.ok(bookingUpdatedEv, 'Admin/UI booking_updated event must fire on save');

      const finalConfirmPrompt = h.clientContentSent[h.clientContentSent.length - 1];
      assert.ok(
        finalConfirmPrompt.includes('dopahar ke baarah baje'),
        `Final spoken confirmation must match saved record ("dopahar ke baarah baje"), got: ${finalConfirmPrompt}`
      );
    } finally {
      await h.session.stop('Booking completed', 'closing_clear_goodbye');
    }

    // 6b. Double transient failure -> returns save_failed: true, do_not_confirm: true, NEVER announces unsaved booking
    const { repo: failRepo, bookings: failBookings } = createMockRepo({ failCreateTimes: 5 });
    const failState = new CallCollectedState({
      intent: 'booking',
      name: 'Vikram Nair',
      age: '32',
      phone: '9876543210',
      service: 'Daant mein dard',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-14',
      time: '12:00 PM',
      confirmed: true,
    });
    const failRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Vikram Nair',
        age: 32,
        phone: '9876543210',
        service: 'Daant mein dard',
        doctor_name: 'Dr. Ananya Sharma',
        date: '2026-12-14',
        time: '12:00 PM',
      },
      {
        settings: OPAL_CARE_SETTINGS,
        repo: failRepo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        mode: 'inbound',
        now: DEC_13_2026,
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => failState.getDetails(),
        setDetails: (next) => failState.applyToolPatch(next, { now: DEC_13_2026 }),
      }
    );
    assert.equal(failRes.response.ok, false);
    assert.equal(failRes.response.save_failed, true);
    assert.equal(failRes.response.do_not_confirm, true);
    assert.equal(failBookings.length, 0);
  });

  it('Acceptance Test 7: Call end ALWAYS logs end_reason & end_category across every path (caller_hangup, agent_goodbye, inactivity_timeout, max_duration, error)', async () => {
    // 7a. Category mapping covers every CallEndReason
    assert.equal(mapEndReasonCategory('caller_ended'), 'caller_hangup');
    assert.equal(mapEndReasonCategory('transport_closed'), 'caller_hangup');
    assert.equal(mapEndReasonCategory('closing_clear_goodbye'), 'agent_goodbye');
    assert.equal(mapEndReasonCategory('closing_silence_timeout'), 'agent_goodbye');
    assert.equal(mapEndReasonCategory('inactivity_timeout'), 'inactivity_timeout');
    assert.equal(mapEndReasonCategory('max_duration'), 'max_duration');
    assert.equal(mapEndReasonCategory('gemini_closed'), 'error');
    assert.equal(mapEndReasonCategory('error'), 'error');

    // 7b. Verify actual VoiceAgentSession.stop() logs structured end_reason + end_category + reason & persists CallLog for every path
    const cases: Array<{
      endReason: 'caller_ended' | 'closing_clear_goodbye' | 'inactivity_timeout' | 'max_duration' | 'error';
      expectedCategory: string;
      message: string;
    }> = [
      { endReason: 'caller_ended', expectedCategory: 'caller_hangup', message: 'Caller hung up' },
      { endReason: 'closing_clear_goodbye', expectedCategory: 'agent_goodbye', message: 'Booking completed — goodbye' },
      { endReason: 'inactivity_timeout', expectedCategory: 'inactivity_timeout', message: 'No response for 30s' },
      { endReason: 'max_duration', expectedCategory: 'max_duration', message: 'Max call duration reached' },
      { endReason: 'error', expectedCategory: 'error', message: 'Live socket error' },
    ];

    const loggedLines: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      loggedLines.push(args.map(String).join(' '));
    };
    try {
      for (const c of cases) {
        const h = await createLiveSessionHarness();
        await h.session.stop(c.message, c.endReason);
        assert.equal(h.callLogs.length, 1);
        assert.equal(h.callLogs[0].end_reason, c.endReason);
        assert.equal(h.callLogs[0].end_message, c.message);

        const stopLog = loggedLines.find(
          (line) =>
            line.includes(h.session.sessionId) &&
            line.includes(`end_reason=${c.endReason}`) &&
            line.includes(`end_category=${c.expectedCategory}`)
        );
        assert.ok(
          stopLog,
          `Expected structured stop log with end_reason=${c.endReason} and end_category=${c.expectedCategory}`
        );
      }
    } finally {
      console.info = origInfo;
    }
  });
});
