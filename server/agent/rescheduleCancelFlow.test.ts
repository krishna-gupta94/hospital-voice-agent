import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
} from '../../shared/types.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import type { AppConfig } from '../config/env.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { normalizePhoneDigits } from './detailExtractor.ts';
import { CallCollectedState } from './collectedState.ts';
import { executeAgentTool } from './tools.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'General Checkup'],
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
    specializations_text: 'Orthopedics, knee pain, bone fracture',
    specialization_tags: ['orthopedics', 'knee'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 7:00 PM',
    consultation_fee: '600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'DOC-2',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dental, tooth pain, root canal',
    specialization_tags: ['dental', 'tooth'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function makeInitialAppointments(): BookingRecord[] {
  return [
    {
      id: 'APT-CANCELLED-1',
      patient_name: 'Krishna Kanak',
      age: 26,
      phone: '9876543210',
      service_or_problem: 'Old Fever',
      doctor_name: 'Dr. Ananya Sharma',
      appointment_date: '2026-12-06',
      appointment_time: '10:00 AM',
      status: 'cancelled',
      source: 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: '2026-12-05T10:00:00.000Z',
      updated_at: '2026-12-06T11:00:00.000Z',
      full_transcript: [],
    },
    {
      id: 'APT-ACTIVE-2',
      patient_name: 'Krishna Kanak',
      age: 26,
      phone: '9876543210',
      service_or_problem: 'Tooth pain',
      doctor_name: 'Dr. Ananya Sharma',
      appointment_date: '2026-12-09',
      appointment_time: '11:00 AM',
      status: 'booked',
      source: 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: '2026-12-06T12:00:00.000Z',
      updated_at: '2026-12-06T12:00:00.000Z',
      full_transcript: [],
    },
    {
      id: 'APT-ACTIVE-1',
      patient_name: 'Krishna Kanak',
      age: 26,
      phone: '9876543210',
      service_or_problem: 'Knee pain',
      doctor_name: 'Dr. Vikram Patel',
      appointment_date: '2026-12-08',
      appointment_time: '5:00 PM',
      status: 'booked',
      source: 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: '2026-12-06T09:00:00.000Z',
      updated_at: '2026-12-06T09:00:00.000Z',
      full_transcript: [],
    },
  ];
}

function createInMemoryRepo(initialAppointments: BookingRecord[]) {
  const appointments: BookingRecord[] = initialAppointments.map((a) => ({ ...a }));
  const repo = {
    getSettings: async () => SAMPLE_SETTINGS,
    updateSettings: async () => SAMPLE_SETTINGS,
    listDoctors: async () => SAMPLE_DOCTORS,
    getDoctorById: async (id: string) =>
      SAMPLE_DOCTORS.find((d) => d.id === id) ?? null,
    createDoctor: async () => SAMPLE_DOCTORS[0],
    updateDoctor: async () => SAMPLE_DOCTORS[0],
    deleteDoctor: async () => true,
    findDoctorsForProblem: async () => SAMPLE_DOCTORS,
    findDoctorByName: async (name: string) =>
      SAMPLE_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(name.toLowerCase())
      ) ?? null,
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
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name?: string;
      appointment_date: string;
      appointment_time: string;
    }) => {
      const created: BookingRecord = {
        id: `APT-NEW-${appointments.length + 1}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: normalizePhoneDigits(input.phone),
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name || '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: [],
      };
      appointments.push(created);
      return { booking: created };
    },
    rescheduleAppointment: async (
      id: string,
      input: { new_date: string; new_time: string; doctor_name?: string }
    ) => {
      const idx = appointments.findIndex((a) => a.id === id);
      if (idx < 0) return { notFound: true };
      const updated: BookingRecord = {
        ...appointments[idx],
        appointment_date: input.new_date,
        appointment_time: input.new_time,
        doctor_name: input.doctor_name ?? appointments[idx].doctor_name,
        status: 'rescheduled',
        updated_at: new Date().toISOString(),
      };
      appointments[idx] = updated;
      return { booking: updated };
    },
    updateAppointmentStatus: async () => null,
    cancelAppointment: async (id: string) => {
      const idx = appointments.findIndex((a) => a.id === id);
      if (idx < 0) return null;
      const cancelled: BookingRecord = {
        ...appointments[idx],
        status: 'cancelled',
        updated_at: new Date().toISOString(),
      };
      appointments[idx] = cancelled;
      return cancelled;
    },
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

  return { repo, appointments };
}

function createFakeTransport() {
  let playbackDoneCb: (() => void) | null = null;
  const events: Array<Record<string, unknown>> = [];
  const audioOut: string[] = [];

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k: (b64) => audioOut.push(b64),
    sendEvent: (ev) => events.push(ev as unknown as Record<string, unknown>),
    onAudioPcm16k: () => {},
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: () => {},
    onAgentPlaybackDone: (cb) => {
      playbackDoneCb = cb;
    },
    onEndCall: () => {},
    onClose: () => {},
    close: () => {},
  };

  return {
    transport,
    events,
    audioOut,
    emitPlaybackDone: () => playbackDoneCb?.(),
  };
}

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    geminiApiKey: 'test-key',
    voiceModel: 'gemini-3.8-live',
    geminiLiveModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    mongodbUri: 'mongodb://localhost/test',
    adminPortalPassword: 'test',
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    geminiPricing: {
      usdToInr: 85,
      textInputPer1MUsd: 0.5,
      textOutputPer1MUsd: 2.0,
      audioInputPer1MUsd: 3.0,
      audioOutputPer1MUsd: 12.0,
    },
  } as unknown as AppConfig;
}

function makeFakeAudioBase64(): string {
  const buf = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) {
    buf.writeInt16LE(1500, i * 2);
  }
  return buf.toString('base64');
}

describe('Existing Appointments Visibility, Reschedule & Cancel Flows', () => {
  it('matches appointments across Devanagari <-> Roman names and Devanagari phone digits, sorting active first', () => {
    const records = makeInitialAppointments();

    // Devanagari phone digits normalize cleanly
    assert.equal(normalizePhoneDigits('९८७६५४३२१०'), '9876543210');

    // Devanagari name matches Roman DB records ("Krishna Kanak") with active appointments first
    const byDevanagariName = filterAndSortAppointments(records, {
      name: 'कृष्ण कनक',
      includeCancelled: true,
    });
    assert.equal(byDevanagariName.length, 3);
    assert.equal(byDevanagariName[0].id, 'APT-ACTIVE-1', 'Earliest active booking first');
    assert.equal(byDevanagariName[1].id, 'APT-ACTIVE-2', 'Second active booking second');
    assert.equal(byDevanagariName[2].id, 'APT-CANCELLED-1', 'Cancelled booking last');

    // Devanagari phone matches cleanly
    const byDevanagariPhone = filterAndSortAppointments(records, {
      phone: '९८७६५४३२१०',
      includeCancelled: true,
    });
    assert.equal(byDevanagariPhone.length, 3);

    // Roman query matches Devanagari DB record too
    const devanagariRecord: BookingRecord = {
      ...records[2],
      id: 'APT-DEV-1',
      patient_name: 'कृष्णा कनक',
    };
    const byRomanQuery = filterAndSortAppointments([devanagariRecord], {
      name: 'Krishna Kanak',
      includeCancelled: true,
    });
    assert.equal(byRomanQuery.length, 1);
    assert.equal(byRomanQuery[0].id, 'APT-DEV-1');
  });

  it('find_booking lists all active appointments clearly, blocks accidental save_booking during reschedule, and updates/cancels cleanly', async () => {
    const { repo, appointments } = createInMemoryRepo(makeInitialAppointments());
    const state = new CallCollectedState({
      intent: 'reschedule',
      name: 'Krishna Kanak',
      age: '26',
      phone: '98765 43210',
      service: 'Tooth pain',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-10',
      time: '4:00 PM',
    });

    const ctx = {
      settings: SAMPLE_SETTINGS,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      mode: 'inbound' as const,
      requireCapturedInCall: true,
      getTranscript: () => [
        {
          id: 't1',
          speaker: 'caller' as const,
          text: 'मुझे अपनी अपॉइंटमेंट रीशेड्यूल करनी है।',
          timestamp: '2026-12-07T10:00:00.000Z',
        },
      ],
      getDetails: () => state.getDetails(),
      setDetails: (next: ReturnType<CallCollectedState['getDetails']>) =>
        state.applyToolPatch(next),
    };

    // 1. find_booking finds ALL active appointments (2) separately from cancelled (1)
    const findRes = await executeAgentTool('find_booking', { name: 'कृष्ण कनक' }, ctx);
    assert.equal(findRes.response.ok, true);
    assert.equal(findRes.response.active_count, 2);
    assert.equal(findRes.response.other_count, 1);
    assert.equal(findRes.foundBookings?.length, 3);
    assert.equal(
      state.getDetails().matchedBookingId,
      '',
      'Must NOT auto-lock a single booking ID when 2 active bookings exist'
    );

    // 2. Accidental save_booking during reschedule MUST BE HARD-BLOCKED (never creates duplicate booking!)
    const blockedSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Kanak',
        age: 26,
        phone: '9876543210',
        service: 'Tooth pain',
        doctor_name: 'Dr. Ananya Sharma',
        date: '2026-12-10',
        time: '4:00 PM',
      },
      ctx
    );
    assert.equal(blockedSave.response.ok, false);
    assert.equal(
      blockedSave.response.blocked_reason,
      'wrong_tool_for_existing_booking_intent'
    );
    assert.equal(appointments.length, 3, 'No duplicate appointment may be created!');

    // 3. update_booking without id when 2 active bookings exist asks to pick one instead of mutating wrong booking
    const ambiguousUpdate = await executeAgentTool(
      'update_booking',
      { new_date: '2026-12-10', new_time: '4:00 PM' },
      ctx
    );
    assert.equal(ambiguousUpdate.response.ok, false);
    assert.equal(ambiguousUpdate.response.active_count, 2);

    // 4. update_booking with exact chosen id reschedules in-place
    const rescheduleRes = await executeAgentTool(
      'update_booking',
      { id: 'APT-ACTIVE-2', new_date: '2026-12-10', new_time: '4:00 PM' },
      ctx
    );
    assert.equal(rescheduleRes.response.ok, true);
    assert.equal(rescheduleRes.action, 'updated');
    assert.equal(appointments.length, 3, 'Total appointment count stays 3 (updated in place)');
    const updatedAppt = appointments.find((a) => a.id === 'APT-ACTIVE-2');
    assert.equal(updatedAppt?.appointment_date, '2026-12-10');
    assert.equal(updatedAppt?.appointment_time, '4:00 PM');
    assert.equal(updatedAppt?.status, 'rescheduled');

    // 5. cancel_booking cancels APT-ACTIVE-1 cleanly with exact_readback
    const cancelRes = await executeAgentTool(
      'cancel_booking',
      { id: 'APT-ACTIVE-1' },
      ctx
    );
    assert.equal(cancelRes.response.ok, true);
    assert.equal(cancelRes.action, 'cancelled');
    assert.equal(appointments.find((a) => a.id === 'APT-ACTIVE-1')?.status, 'cancelled');
  });

  it('VoiceAgentSession handles full Hindi reschedule flow: asks phone directly, reads ALL active bookings without guard cutoffs, blocks save_booking, and completes update_booking', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, appointments } = createInMemoryRepo(makeInitialAppointments());
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const toolResponses: Array<{ name: string; response: Record<string, unknown> }> = [];
    const fakeAudio24k = makeFakeAudioBase64();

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
          sendToolResponse: (arg: {
            functionResponses?: Array<{ name: string; response: Record<string, unknown> }>;
          }) => {
            for (const fr of arg.functionResponses ?? []) {
              toolResponses.push({ name: fr.name, response: fr.response });
            }
          },
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      // Initial greeting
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

      // Turn 1: Caller asks in Hindi to reschedule -> agent immediately asks registered phone (skipping name/age!)
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'मुझे अपनी अपॉइंटमेंट रीशेड्यूल करनी है।' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'जी बिल्कुल, कृपया अपना रजिस्टर्ड 10 डिजिट मोबाइल नंबर बताइए।',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(session.getCollectedDetails().intent, 'reschedule');
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Asking phone directly on reschedule MUST NOT trigger out_of_order_step interruption'
      );

      // Turn 2: Caller gives phone -> Gemini calls find_booking -> gets BOTH active appointments
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: '9876543210' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            { id: 'fc-find-1', name: 'find_booking', args: { phone: '9876543210' } },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));

      const findReply = toolResponses.find((t) => t.name === 'find_booking');
      assert.ok(findReply);
      assert.equal(findReply.response.active_count, 2);

      // Agent lists BOTH active appointments (8 December 5:00 PM & 9 December 11:00 AM) — MUST NOT be interrupted!
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'आपकी 2 एक्टिव अपॉइंटमेंट हैं: पहली 8 दिसंबर शाम 5:00 बजे डॉक्टर विक्रम पटेल के साथ और दूसरी 9 दिसंबर सुबह 11:00 बजे डॉक्टर अनन्या शर्मा के साथ। आप कौन सी रीशेड्यूल करना चाहेंगे?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Reading back ALL active appointments from find_booking MUST NOT trigger invented/mismatched date/time cutoffs!'
      );

      // Turn 3: Caller chooses the second appointment & asks for 10 December 4:00 PM -> Gemini calls update_booking
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'दूसरी वाली 10 दिसंबर शाम 4:00 बजे कर दीजिए।' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'fc-update-1',
              name: 'update_booking',
              args: {
                id: 'APT-ACTIVE-2',
                new_date: '2026-12-10',
                new_time: '4:00 PM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));

      const updateReply = toolResponses.find((t) => t.name === 'update_booking');
      assert.equal(updateReply?.response.ok, true);
      assert.equal(appointments.length, 3, 'Reschedule MUST NOT create a duplicate appointment');
      assert.equal(
        appointments.find((a) => a.id === 'APT-ACTIVE-2')?.appointment_date,
        '2026-12-10'
      );
      assert.equal(
        appointments.find((a) => a.id === 'APT-ACTIVE-2')?.status,
        'rescheduled'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('VoiceAgentSession handles Hindi inquiry -> cancel upgrade smoothly without unexpected-cancellation block', async () => {
    const fakeTransport = createFakeTransport();
    const { repo, appointments } = createInMemoryRepo(makeInitialAppointments());
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const toolResponses: Array<{ name: string; response: Record<string, unknown> }> = [];
    const fakeAudio24k = makeFakeAudioBase64();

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
          sendToolResponse: (arg: {
            functionResponses?: Array<{ name: string; response: Record<string, unknown> }>;
          }) => {
            for (const fr of arg.functionResponses ?? []) {
              toolResponses.push({ name: fr.name, response: fr.response });
            }
          },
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

      // Turn 1: Caller asks how many appointments they have -> intent = 'inquiry'
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'मेरी कितनी अपॉइंटमेंट हैं? मेरा नाम कृष्ण कनक है।' },
        },
      } as LiveServerMessage);

      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            { id: 'fc-find-c', name: 'find_booking', args: { name: 'कृष्ण कनक' } },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(session.getCollectedDetails().intent, 'inquiry');

      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'कृष्ण कनक जी, आपकी 2 एक्टिव अपॉइंटमेंट हैं: 8 दिसंबर शाम 5:00 बजे डॉक्टर विक्रम पटेल और 9 दिसंबर सुबह 11:00 बजे डॉक्टर अनन्या शर्मा।',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Turn 2: Caller asks to cancel the Vikram Patel appointment -> intent upgrades to 'cancel'
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'डॉक्टर विक्रम पटेल वाली अपॉइंटमेंट कैंसल कर दीजिए।' },
        },
      } as LiveServerMessage);

      // Agent asks confirmation for cancel -> MUST NOT be blocked by unexpected_cancellation_branch!
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'क्या मैं आपकी 8 दिसंबर शाम 5:00 बजे डॉक्टर विक्रम पटेल वाली अपॉइंटमेंट कैंसल करने की पुष्टि कर दूं?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();
      assert.equal(session.getCollectedDetails().intent, 'cancel');

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Cancel confirmation during explicit cancel intent MUST NOT be blocked'
      );

      // Turn 3: Caller confirms -> cancel_booking runs cleanly
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'हां कैंसल कर दीजिए।' } },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            { id: 'fc-cancel-1', name: 'cancel_booking', args: { id: 'APT-ACTIVE-1' } },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));

      const cancelReply = toolResponses.find((t) => t.name === 'cancel_booking');
      assert.equal(cancelReply?.response.ok, true);
      assert.equal(
        appointments.find((a) => a.id === 'APT-ACTIVE-1')?.status,
        'cancelled'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });
});
