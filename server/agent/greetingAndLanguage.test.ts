import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  LiveConnectParameters,
  LiveServerMessage,
  Session,
} from '@google/genai';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  ServerWsEvent,
} from '../../shared/types.ts';
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
  loadConfig,
  type AppConfig,
} from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { CallCollectedState } from './collectedState.ts';
import { classifyCallerUtterance } from './inactivityWatchdog.ts';
import { isRepeatedGreetingUtterance } from './replyCompleteness.ts';
import { buildHospitalGreeting, buildSystemInstruction } from './systemPrompt.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import {
  detectCallerLanguage,
  isCallerAskingIfHuman,
  isCallerRecordingObjection,
  isHindiOpeningGreetingRepeat,
} from './voiceSessionConfig.ts';

const SETTINGS: HospitalSettings = {
  hospital_name: 'Neeldev hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'General Medicine', 'Orthopedics'],
  clinic_timings: 'Monday to Saturday, 9:00 AM to 7:00 PM',
  address: 'Civil Lines, Bareilly',
  human_callback_number: '+91 98111 22334',
  default_language: 'Hindi',
  autocall_enabled: false,
  autocall_grace_minutes: 0,
  updated_at: '2026-12-12T00:00:00.000Z',
};

const DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-meera',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dentist, Tooth Pain Consultation, Dental Checkup',
    specialization_tags: ['dental', 'tooth pain', 'dentist', 'tooth'],
    consultation_days: 'Monday to Saturday',
    consultation_timings: '10:00 AM to 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestConfig(): AppConfig {
  const base = loadConfig();
  return {
    ...base,
    geminiApiKey: 'test-gemini-live-key',
    voiceModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveVoice: DEFAULT_GEMINI_LIVE_VOICE,
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
  };
}

function createFakeTransport() {
  const events: ServerWsEvent[] = [];
  let playbackDoneCb: (() => void) | null = null;
  let closeCb: ((reason: string) => void) | null = null;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    onAudioPcm16k: () => {},
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: () => {},
    onAgentPlaybackDone: (cb) => {
      playbackDoneCb = cb;
    },
    onEndCall: () => {},
    onClose: (cb) => {
      closeCb = cb;
    },
    sendAudioPcm24k: (base64Pcm24k) => {
      events.push({ type: 'audio', data: base64Pcm24k, mimeType: 'audio/pcm;rate=24000' });
    },
    sendEvent: (event) => {
      events.push(event);
    },
    close: () => {
      closeCb?.('closed');
    },
  };

  return {
    transport,
    events,
    emitPlaybackDone: () => playbackDoneCb?.(),
  };
}

function createFakeRepo(bookings: BookingRecord[], callLogs: CallLogRecord[]): ClinicDataStore {
  return {
    getSettings: async () => SETTINGS,
    updateSettings: async () => SETTINGS,
    listDoctors: async () => DOCTORS,
    getDoctorById: async (id) => DOCTORS.find((d) => d.id === id) ?? null,
    createDoctor: async () => DOCTORS[0],
    updateDoctor: async () => DOCTORS[0],
    deleteDoctor: async () => true,
    findDoctorsForProblem: async () => DOCTORS,
    findDoctorByName: async (name) =>
      DOCTORS.find((d) => d.doctor_name.toLowerCase() === name.toLowerCase()) ?? null,
    listAppointments: async () => [...bookings],
    getAppointmentById: async (id) => bookings.find((b) => b.id === id) ?? null,
    findAppointments: async () => [],
    checkSlotConflict: async () => null,
    createAppointment: async (input) => {
      const record: BookingRecord = {
        id: `BK-${bookings.length + 1}`,
        patient_name: input.patient_name,
        age: input.age ?? null,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name ?? '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source ?? 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        full_transcript: input.full_transcript ?? [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      bookings.push(record);
      return { booking: record };
    },
    rescheduleAppointment: async () => ({ booking: undefined }),
    cancelAppointment: async () => null,
    saveNoShowReason: async () => null,
    updateAppointmentStatus: async () => null,
    getDashboardCounts: async () => ({
      date: '2026-12-12',
      total: 0,
      completed: 0,
      not_arrived: 0,
      rescheduled: 0,
      followup_pending: 0,
      no_show: 0,
      cancelled: 0,
    }),
    listFollowups: async () => [],
    getFollowupById: async () => null,
    enqueueFollowup: async () => ({ error: 'unused' }),
    updateFollowupStatus: async () => null,
    countAppointments: async () => bookings.length,
    saveCallLog: async (entry) => {
      callLogs.push(entry);
    },
    listCallLogs: async () => [...callLogs],
  };
}

function createFakeLiveHarness() {
  let callbacks: LiveConnectParameters['callbacks'] | null = null;
  const clientContents: string[] = [];
  const toolResponses: Array<Record<string, unknown>> = [];

  const liveConnectFn = async (params: LiveConnectParameters): Promise<Session> => {
    callbacks = params.callbacks;
    const session = {
      sendRealtimeInput: () => {},
      sendClientContent: (input: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
        const text = (input.turns || [])
          .flatMap((t) => (t.parts || []).map((p) => p.text || ''))
          .join('\n');
        clientContents.push(text);
      },
      sendToolResponse: (resp: { functionResponses?: Array<{ response?: Record<string, unknown> }> }) => {
        for (const r of resp.functionResponses || []) {
          if (r.response) toolResponses.push(r.response);
        }
      },
      close: () => {},
    } as unknown as Session;
    callbacks?.onopen?.();
    return session;
  };

  const emitServer = (msg: Record<string, unknown>) => {
    callbacks?.onmessage?.(msg as unknown as LiveServerMessage);
  };

  return { liveConnectFn, emitServer, clientContents, toolResponses };
}

async function wait(ms = 35): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe('Opening AI+recording greeting, human-identity honesty, recording objection, and Hindi/Indian English switching', () => {
  it('(1) opens with the exact Hindi AI+recording greeting using exact hospital name, spoken once, and blocks mid-call repeats', async () => {
    const expectedGreeting =
      'नमस्ते, Neeldev hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?';

    assert.equal(buildHospitalGreeting(SETTINGS), expectedGreeting);

    const prompt = buildSystemInstruction(SETTINGS, DOCTORS, new Date('2026-12-12T06:00:00Z'));
    assert.ok(prompt.includes(expectedGreeting));
    assert.ok(prompt.includes('जी नहीं, मैं अस्पताल की AI सहायक हूँ।'));
    assert.ok(prompt.includes("I am the hospital's AI assistant, and this call may be recorded."));
    assert.ok(prompt.includes('simple, clear Indian English'));

    // Greeting-once guard catches repeats of the new greeting
    assert.equal(isHindiOpeningGreetingRepeat(expectedGreeting), true);
    assert.equal(isRepeatedGreetingUtterance(expectedGreeting), true);

    // Greeting-once guard must NOT falsely block the one-line AI identity answer when asked
    assert.equal(isHindiOpeningGreetingRepeat('जी नहीं, मैं अस्पताल की AI सहायक हूँ।'), false);
    assert.equal(isRepeatedGreetingUtterance('जी नहीं, मैं अस्पताल की AI सहायक हूँ।'), false);
    assert.equal(
      isRepeatedGreetingUtterance("I am the hospital's AI assistant, and this call may be recorded."),
      false
    );

    const fakeTransport = createFakeTransport();
    const bookings: BookingRecord[] = [];
    const callLogs: CallLogRecord[] = [];
    const harness = createFakeLiveHarness();
    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo: createFakeRepo(bookings, callLogs),
      syncHook: new LocalOnlySyncHook(),
      syncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      settings: SETTINGS,
      liveConnectFn: harness.liveConnectFn,
      callerSettleMs: 10,
      waitingWatchdogMs: 5000,
    });

    try {
      await session.start();
      harness.emitServer({ setupComplete: {} });
      await wait();

      // Exact opening greeting sent once at call start
      assert.ok(
        harness.clientContents.some((c) => c.includes(expectedGreeting)),
        'Initial trigger must instruct exact new greeting'
      );

      // Agent delivers opening greeting once
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          outputTranscription: { text: expectedGreeting },
          turnComplete: true,
        },
      });
      fakeTransport.emitPlaybackDone();

      // Caller says they want an appointment, then model mistakenly tries to repeat the new greeting -> blocked!
      harness.emitServer({
        serverContent: { inputTranscription: { text: 'मुझे अपॉइंटमेंट बुक करना है' } },
      });
      await wait(30);

      const audioBeforeRepeat = fakeTransport.events.filter((e) => e.type === 'audio').length;
      harness.emitServer({
        serverContent: {
          outputTranscription: { text: expectedGreeting },
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          turnComplete: true,
        },
      });
      await wait(30);

      const uniqueAgentById = new Map<string, string>();
      for (const e of fakeTransport.events) {
        if (e.type === 'transcript' && e.entry.speaker === 'agent') {
          uniqueAgentById.set(e.entry.id, e.entry.text);
        }
      }
      const greetingOccurrences = Array.from(uniqueAgentById.values()).filter((t) =>
        t.includes('मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है')
      ).length;
      assert.equal(greetingOccurrences, 1, 'Opening disclosure greeting must appear strictly once');
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'audio').length,
        audioBeforeRepeat,
        'Repeated greeting audio must be suppressed'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('(2) caller asks if agent is human -> NOT off-topic, NOT captured as name, honest one-line answer passes guards, and recording objection flags call log while continuing', async () => {
    // Pure detectors
    assert.equal(isCallerAskingIfHuman('Are you a human or a real person?'), true);
    assert.equal(isCallerAskingIfHuman('क्या आप इंसान हैं?'), true);
    assert.equal(isCallerRecordingObjection('Please do not record this call'), true);
    assert.equal(isCallerRecordingObjection('मेरी कॉल रिकॉर्ड मत कीजिए'), true);
    assert.equal(isCallerRecordingObjection('Okay you can record it'), false);

    // Watchdog treats both as related (never off_topic)
    assert.equal(classifyCallerUtterance('Are you a human?', 'name').category, 'related_question');
    assert.equal(classifyCallerUtterance('क्या आप इंसान हैं?', 'age').category, 'related_question');
    assert.equal(
      classifyCallerUtterance('मेरी कॉल रिकॉर्ड मत कीजिए', 'phone').category,
      'related_question'
    );

    // State capture must never overwrite name with human-question or recording-objection
    const state = new CallCollectedState();
    state.ingestCallerUtterance('Are you a real person', 'name', DOCTORS);
    state.ingestCallerUtterance('Please do not record this call', 'name', DOCTORS);
    state.ingestCallerUtterance('Please speak in English', 'name', DOCTORS);
    assert.equal(state.getDetails().name, '');

    // End-to-end session test: caller asks if human, objects to recording, then continues booking
    const fakeTransport = createFakeTransport();
    const bookings: BookingRecord[] = [];
    const callLogs: CallLogRecord[] = [];
    const harness = createFakeLiveHarness();
    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo: createFakeRepo(bookings, callLogs),
      syncHook: new LocalOnlySyncHook(),
      syncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      settings: SETTINGS,
      liveConnectFn: harness.liveConnectFn,
      callerSettleMs: 10,
      waitingWatchdogMs: 5000,
    });

    try {
      await session.start();
      harness.emitServer({ setupComplete: {} });
      await wait();

      // Opening greeting
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          outputTranscription: { text: buildHospitalGreeting(SETTINGS) },
          turnComplete: true,
        },
      });
      fakeTransport.emitPlaybackDone();

      // Caller asks if human
      harness.emitServer({
        serverContent: { inputTranscription: { text: 'क्या आप इंसान हैं?' } },
      });
      await wait(30);

      // Agent gives honest one-line AI answer and asks name
      const honestReply = 'जी नहीं, मैं अस्पताल की AI सहायक हूँ। कृपया अपना पूरा नाम बताइए।';
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          outputTranscription: { text: honestReply },
          turnComplete: true,
        },
      });
      fakeTransport.emitPlaybackDone();

      const agentLines = fakeTransport.events
        .filter((e) => e.type === 'transcript' && e.entry.speaker === 'agent')
        .map((e) => (e.type === 'transcript' ? e.entry.text : ''));
      assert.ok(
        agentLines.some((t) => t.includes('जी नहीं, मैं अस्पताल की AI सहायक हूँ।')),
        'Honest one-line AI identity answer must pass through all guards'
      );

      // Caller objects to recording and then gives their name
      harness.emitServer({
        serverContent: { inputTranscription: { text: 'मेरी कॉल रिकॉर्ड मत कीजिए' } },
      });
      await wait(30);

      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          outputTranscription: { text: 'जी, मैंने आपकी बात नोट कर ली है। कृपया अपना पूरा नाम बताइए।' },
          turnComplete: true,
        },
      });
      fakeTransport.emitPlaybackDone();

      // Caller continues normally with their name
      harness.emitServer({
        serverContent: { inputTranscription: { text: 'मेरा नाम रोहन शर्मा है' } },
      });
      await wait(30);
      assert.equal(session.getCollectedDetails().name, 'रोहन शर्मा');
    } finally {
      await session.stop('test done', 'caller_ended');
    }

    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].recording_objection, true, 'Call log must flag recording_objection=true for staff');
    assert.ok(
      (callLogs[0].recording_objection_note || '').includes('रिकॉर्ड मत'),
      'Call log must capture recording objection note'
    );
  });

  it('(3) English-speaking caller switches to simple Indian English, completes & saves full booking after yes, and switching back to Hindi switches language back', async () => {
    // Pure language switching transitions
    assert.equal(detectCallerLanguage('Hello, I want to book an appointment', 'hindi'), 'english');
    assert.equal(detectCallerLanguage('Priya Sharma', 'english'), 'english');
    assert.equal(detectCallerLanguage('9876543210', 'english'), 'english');
    assert.equal(detectCallerLanguage('हिंदी में बात कीजिए', 'english'), 'hindi');
    assert.equal(detectCallerLanguage('इंग्लिश में बोलिए', 'hindi'), 'english');

    const fakeTransport = createFakeTransport();
    const bookings: BookingRecord[] = [];
    const callLogs: CallLogRecord[] = [];
    const harness = createFakeLiveHarness();
    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo: createFakeRepo(bookings, callLogs),
      syncHook: new LocalOnlySyncHook(),
      syncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      settings: SETTINGS,
      liveConnectFn: harness.liveConnectFn,
      callerSettleMs: 10,
      waitingWatchdogMs: 5000,
      now: new Date('2026-12-14T10:00:00Z'),
    });

    const sayCaller = async (text: string) => {
      harness.emitServer({
        serverContent: { inputTranscription: { text } },
      });
      await wait(30);
    };

    const sayAgent = async (text: string) => {
      harness.emitServer({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(64).toString('base64') } }] },
          outputTranscription: { text },
          turnComplete: true,
        },
      });
      fakeTransport.emitPlaybackDone();
      await wait(20);
    };

    try {
      await session.start();
      harness.emitServer({ setupComplete: {} });
      await wait();

      // Hindi opening greeting
      await sayAgent(buildHospitalGreeting(SETTINGS));

      // Caller speaks English
      await sayCaller('Hello, I would like to book an appointment please.');
      await sayAgent('Yes sir, please tell me your full name.');

      await sayCaller('My name is Vikram Nair.');
      await sayAgent('Thank you Vikram. What is your age?');

      await sayCaller('I am 34 years old.');
      await sayAgent('Please tell me your 10-digit mobile number.');

      await sayCaller('9876543210');
      await sayAgent('Your mobile number is 9-8-7-6-5, 4-3-2-1-0. What health problem do you need the appointment for?');

      await sayCaller('I have tooth pain.');
      harness.emitServer({
        toolCall: {
          functionCalls: [
            { id: 'tc-1', name: 'get_doctors_for_problem', args: { problem: 'tooth pain' } },
          ],
        },
      });
      await wait(30);
      await sayAgent('Dr. Meera Deshmukh is available for tooth pain, consultation fee is 500 rupees. Would you like to book with Dr. Meera Deshmukh?');

      await sayCaller('Yes, Dr. Meera Deshmukh is fine.');
      await sayAgent('Which date would you prefer for your appointment?');

      await sayCaller('Tuesday 15 December');
      await sayAgent('What time slot would you prefer?');

      await sayCaller('2 pm');
      await sayAgent(
        'Please confirm your details: Vikram Nair, age 34, mobile 9-8-7-6-5, 4-3-2-1-0, tooth pain with Dr. Meera Deshmukh on 15 December at 2:00 PM. Is all this information correct?'
      );

      // Must NOT save before caller says yes
      assert.equal(bookings.length, 0);

      // Caller confirms -> save_booking succeeds
      await sayCaller('Yes, that is correct, please confirm.');
      harness.emitServer({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-2',
              name: 'save_booking',
              args: {
                name: 'Vikram Nair',
                age: 34,
                phone: '9876543210',
                service: 'tooth pain',
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-15',
                time: '2:00 PM',
              },
            },
          ],
        },
      });
      await wait(40);

      assert.equal(bookings.length, 1, 'English booking must save after caller says yes');
      assert.equal(bookings[0].patient_name, 'Vikram Nair');
      assert.equal(bookings[0].doctor_name, 'Dr. Meera Deshmukh');
      assert.equal(bookings[0].appointment_date, '2026-12-15');
      assert.equal(bookings[0].appointment_time, '2:00 PM');

      await sayAgent('Your appointment with Dr. Meera Deshmukh is confirmed for Tuesday 15 December at 2:00 PM. Thank you.');

      // Verify clean English responses passed through without being blocked or forced into Hindi
      const uniqueAgentById = new Map<string, string>();
      for (const e of fakeTransport.events) {
        if (e.type === 'transcript' && e.entry.speaker === 'agent') {
          uniqueAgentById.set(e.entry.id, e.entry.text);
        }
      }
      const englishAgentReplies = Array.from(uniqueAgentById.values()).slice(1); // skip initial Hindi greeting
      assert.ok(englishAgentReplies.length >= 8);
      assert.ok(
        englishAgentReplies.every((line) => !/[\u0900-\u097F]/.test(line)),
        'Once caller switched to English, agent replies must stay purely in English'
      );

      // Now caller switches back to Hindi -> switches back cleanly
      await sayCaller('धन्यवाद, अब हिंदी में बताइए हॉस्पिटल का पता क्या है?');
      assert.equal(
        detectCallerLanguage('धन्यवाद, अब हिंदी में बताइए हॉस्पिटल का पता क्या है?', 'english'),
        'hindi'
      );
    } finally {
      await session.stop('english booking completed', 'closing_clear_goodbye');
    }

    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].recording_objection, false);
  });
});
