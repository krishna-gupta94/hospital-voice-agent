import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  findNearestAlternativeDoctors,
  matchActiveDoctorsForProblem,
} from '../storage/doctorMatcher.ts';
import {
  CallCollectedState,
  extractSpokenPhoneDigits,
  formatPhoneDigitByDigit,
  isNameUncertainOrGarbled,
} from './collectedState.ts';
import {
  AUTO_HANGUP_AFTER_CLOSING_MS,
  CLOSING_PLAYBACK_FALLBACK_MS,
} from './conversationController.ts';
import { parseHindiTime } from './hindiTimeParser.ts';
import { validateOutboundSpeech } from './outboundSpeechGuard.ts';
import { buildHospitalGreeting } from './systemPrompt.ts';
import { executeAgentTool } from './tools.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import { buildLiveConnectConfig } from './voiceSessionConfig.ts';

const DEC_15_2026 = new Date('2026-12-15T10:30:00+05:30');

const OPAL_CARE_SETTINGS: HospitalSettings = {
  hospital_name: 'Opal Care Clinic',
  hospital_type: 'Multi-Specialty Clinic',
  services: ['Dental Care', 'Internal Medicine', 'Orthopedics'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '14 MG Road, Indore',
  human_callback_number: '+91 98260 55443',
  default_language: 'Hindi/Hinglish',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-15T00:00:00.000Z',
};

const OPAL_CARE_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-meera',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dental, Tooth Pain, Root Canal, Cleaning',
    specialization_tags: ['dental', 'tooth pain', 'root canal', 'cleaning'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-sunita',
    doctor_name: 'Dr. Sunita Rao',
    specializations_text: 'Internal Medicine, General Physician, Fever, Checkup',
    specialization_tags: ['internal medicine', 'general physician', 'fever'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 5:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-vikram',
    doctor_name: 'Dr. Vikram Patel',
    specializations_text: 'Orthopedics, Knee Pain, Fracture, Joint Pain',
    specialization_tags: ['orthopedics', 'knee pain', 'fracture'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '11:00 AM - 7:00 PM',
    consultation_fee: '₹700',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec15',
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

function createMockRepo(doctors: DoctorRecord[] = OPAL_CARE_DOCTORS): {
  repo: ClinicDataStore;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
} {
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  let seq = 1;

  const repo = {
    getSettings: async () => ({ ...OPAL_CARE_SETTINGS }),
    updateSettings: async () => ({ ...OPAL_CARE_SETTINGS }),
    listDoctors: async (opts?: { activeOnly?: boolean }) =>
      opts?.activeOnly ? doctors.filter((d) => d.active) : [...doctors],
    getDoctorById: async (id: string) =>
      doctors.find((d) => d.id === id) ?? null,
    createDoctor: async () => doctors[0],
    updateDoctor: async () => null,
    deleteDoctor: async () => false,
    findDoctorsForProblem: async (problem: string) =>
      matchActiveDoctorsForProblem(doctors, problem),
    findDoctorByName: async (q: string) =>
      doctors.find((d) =>
        d.doctor_name.toLowerCase().includes(q.toLowerCase())
      ) ?? null,
    listAppointments: async () => [...bookings],
    getAppointmentById: async (id: string) =>
      bookings.find((b) => b.id === id) ?? null,
    findAppointments: async () => [...bookings],
    checkSlotConflict: async () => null,
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name?: string;
      appointment_date: string;
      appointment_time: string;
      source?: 'agent_call' | 'portal_manual' | 'followup_call';
      full_transcript?: Array<{
        id: string;
        speaker: 'caller' | 'agent' | 'system';
        text: string;
        timestamp: string;
      }>;
    }) => {
      const record: BookingRecord = {
        id: `APT-DEC15-${seq++}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name ?? '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source ?? 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript ?? [],
      };
      bookings.push(record);
      return { booking: record };
    },
    rescheduleAppointment: async () => ({ notFound: true }),
    updateAppointmentStatus: async () => null,
    cancelAppointment: async () => null,
    saveNoShowReason: async () => null,
    getDashboardCounts: async () => ({
      date: '2026-12-15',
      total: bookings.length,
      completed: 0,
      not_arrived: bookings.length,
      rescheduled: 0,
      followup_pending: 0,
      no_show: 0,
      cancelled: 0,
    }),
    listFollowups: async () => [],
    getFollowupById: async () => null,
    enqueueFollowup: async () => ({ error: 'not implemented' }),
    updateFollowupStatus: async () => null,
    countAppointments: async () => bookings.length,
    saveCallLog: async (entry: CallLogRecord) => {
      callLogs.push(entry);
    },
    listCallLogs: async () => [...callLogs],
  } as unknown as ClinicDataStore;

  return { repo, bookings, callLogs };
}

class FakeAudioTransport implements AudioTransport {
  readonly transportType = 'browser-ws' as const;
  readonly sentEvents: ServerWsEvent[] = [];
  readonly sentAudioChunks: string[] = [];
  private audioCb: ((b64: string) => void) | null = null;
  private speechStartCb: (() => void) | null = null;
  private speechEndCb: (() => void) | null = null;
  private playbackDoneCb: (() => void) | null = null;
  private endCallCb: (() => void) | null = null;
  private closeCb: ((reason: string) => void) | null = null;
  closed = false;

  sendAudioPcm24k(base64Pcm24k: string): void {
    this.sentAudioChunks.push(base64Pcm24k);
  }
  sendEvent(event: ServerWsEvent): void {
    this.sentEvents.push(event);
  }
  onAudioPcm16k(cb: (base64Pcm16k: string) => void): void {
    this.audioCb = cb;
  }
  onCallerSpeechStart(cb: () => void): void {
    this.speechStartCb = cb;
  }
  onCallerSpeechEnd(cb: () => void): void {
    this.speechEndCb = cb;
  }
  onAgentPlaybackDone(cb: () => void): void {
    this.playbackDoneCb = cb;
  }
  onEndCall(cb: () => void): void {
    this.endCallCb = cb;
  }
  onClose(cb: (reason: string) => void): void {
    this.closeCb = cb;
  }
  close(): void {
    this.closed = true;
  }
  triggerCallerAudio(b64: string): void {
    this.audioCb?.(b64);
  }
  triggerCallerSpeechStart(): void {
    this.speechStartCb?.();
  }
  triggerCallerSpeechEnd(): void {
    this.speechEndCb?.();
  }
  triggerPlaybackDone(): void {
    this.playbackDoneCb?.();
  }
  triggerEndCall(): void {
    this.endCallCb?.();
  }
  triggerClose(reason = 'Transport closed'): void {
    this.closeCb?.(reason);
  }
}

interface FakeLiveHarness {
  sentClientContents: Array<{ text: string; turnComplete: boolean }>;
  sentToolResponses: Array<Record<string, unknown>>;
  emitMessage: (msg: LiveServerMessage) => void;
  session: Session;
}

function createFakeLiveHarness(): {
  liveConnectFn: (params: {
    callbacks?: { onmessage?: (msg: LiveServerMessage) => void };
  }) => Promise<Session>;
  getHarness: () => FakeLiveHarness;
} {
  let harness!: FakeLiveHarness;

  const liveConnectFn = async (params: {
    callbacks?: { onmessage?: (msg: LiveServerMessage) => void };
  }) => {
    const sentClientContents: Array<{ text: string; turnComplete: boolean }> = [];
    const sentToolResponses: Array<Record<string, unknown>> = [];

    const session = {
      sendClientContent: (payload: {
        turns?: Array<{ parts?: Array<{ text?: string }> }>;
        turnComplete?: boolean;
      }) => {
        const text =
          payload.turns
            ?.flatMap((t) => t.parts ?? [])
            .map((p) => p.text ?? '')
            .join(' ') ?? '';
        sentClientContents.push({
          text,
          turnComplete: Boolean(payload.turnComplete),
        });
      },
      sendRealtimeInput: () => {},
      sendToolResponse: (payload: {
        functionResponses?: Array<Record<string, unknown>>;
      }) => {
        for (const r of payload.functionResponses ?? []) {
          sentToolResponses.push(r);
        }
      },
      close: () => {},
    } as unknown as Session;

    harness = {
      sentClientContents,
      sentToolResponses,
      emitMessage: (msg: LiveServerMessage) => {
        params.callbacks?.onmessage?.(msg);
      },
      session,
    };

    return session;
  };

  return {
    liveConnectFn,
    getHarness: () => harness,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function emitAgentTurn(
  harness: FakeLiveHarness,
  transport: FakeAudioTransport,
  text: string
): Promise<void> {
  harness.emitMessage({
    serverContent: {
      modelTurn: {
        parts: [
          { inlineData: { data: makeFakePcm16Base64(0.06), mimeType: 'audio/pcm;rate=24000' } },
        ],
      },
      outputTranscription: { text },
    },
  } as unknown as LiveServerMessage);
  harness.emitMessage({
    serverContent: { turnComplete: true },
  } as unknown as LiveServerMessage);
  await sleep(15);
  transport.triggerPlaybackDone();
  await sleep(15);
}

async function emitCallerTurn(
  harness: FakeLiveHarness,
  transport: FakeAudioTransport,
  text: string,
  settleMs = 40
): Promise<void> {
  transport.triggerCallerSpeechStart();
  harness.emitMessage({
    serverContent: {
      inputTranscription: { text },
    },
  } as unknown as LiveServerMessage);
  transport.triggerCallerSpeechEnd();
  await sleep(settleMs);
}

describe('Dec 15 2026 Call Fixes — All 8 Acceptance Tests', () => {
  it('1. Problem with no exact doctor suggests nearest available active doctor first (no premature callback) and books on agreement', async () => {
    const { repo, bookings } = createMockRepo(OPAL_CARE_DOCTORS);

    // 1a. Stomach pain in Hindi ("पेट में दर्द") now matches Dr. Sunita Rao (Internal Medicine) directly!
    const stomachMatches = matchActiveDoctorsForProblem(
      OPAL_CARE_DOCTORS,
      'पेट में दर्द'
    );
    assert.equal(stomachMatches.length, 1);
    assert.equal(stomachMatches[0].doctor_name, 'Dr. Sunita Rao');

    // 1b. Problem with genuinely NO exact specialty match (e.g. eye / skin allergy when only Dental, Internal Medicine, Orthopedics exist)
    const noExactToolRes = await executeAgentTool(
      'get_doctors_for_problem',
      { problem: 'skin rash and itching' },
      {
        settings: OPAL_CARE_SETTINGS,
        repo,
        syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
        mode: 'inbound',
        getTranscript: () => [],
        getDetails: () => ({
          intent: 'booking',
          name: 'Rahul Verma',
          age: '30',
          phone: '9876543210',
          service: 'skin rash and itching',
          doctor_name: '',
          date: '',
          time: '',
          matchedBookingId: '',
          noShowReason: '',
          confirmed: false,
        }),
        setDetails: () => {},
      }
    );

    assert.equal(noExactToolRes.response.ok, true);
    assert.equal(noExactToolRes.response.matched_count, 0);
    assert.equal(noExactToolRes.response.exact_match, false);
    assert.ok(
      Number(noExactToolRes.response.alternative_count) >= 1,
      'Must suggest nearest available active doctor(s) from DB'
    );
    assert.equal(
      noExactToolRes.response.suggested_doctor,
      'Dr. Sunita Rao',
      'Internal Medicine / General Physician must be suggested first'
    );
    const instruction = String(noExactToolRes.response.instruction || '');
    assert.match(
      instruction,
      /Dr\. Sunita Rao/i,
      'Instruction must name the nearest active doctor from DB'
    );
    assert.match(
      instruction,
      /ONLY if the caller declines/i,
      'Must NOT offer callback before suggesting the nearest available doctor'
    );

    // 1c. Caller agrees to Dr. Sunita Rao -> locks doctor_name cleanly!
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Rahul Verma',
      age: '30',
      phone: '9876543210',
      service: 'skin rash and itching',
    });
    state.setSuggestedDoctorName('Dr. Sunita Rao', true);
    const agree = state.ingestCallerUtterance(
      'Haan theek hai, unse book kar dijiye',
      'doctor',
      OPAL_CARE_DOCTORS,
      DEC_15_2026
    );
    assert.ok(agree.newlyCaptured.includes('doctor_name'));
    assert.equal(state.getDetails().doctor_name, 'Dr. Sunita Rao');
    assert.equal(state.wasSuggestedDoctorDeclined(), false);

    // 1d. Zero active doctors -> alternatives empty, callback offered directly
    assert.deepEqual(
      findNearestAlternativeDoctors(
        OPAL_CARE_DOCTORS.map((d) => ({ ...d, active: false })),
        'skin rash'
      ),
      []
    );
    assert.equal(bookings.length, 0);
  });

  it('2. Caller declines suggested alternative doctor -> only then callback offered; on agreement, thank-you spoken once and call auto-ends <= 2s', async () => {
    const { repo, callLogs } = createMockRepo(OPAL_CARE_DOCTORS);
    const transport = new FakeAudioTransport();
    const { liveConnectFn, getHarness } = createFakeLiveHarness();
    const syncHub = new RealtimeSyncHub();

    const session = new VoiceAgentSession({
      transport,
      repo,
      syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
      syncHub,
      config: createTestConfig(),
      settings: OPAL_CARE_SETTINGS,
      liveConnectFn: liveConnectFn as never,
      callerSettleMs: 15,
      waitingWatchdogMs: 1500,
      now: DEC_15_2026,
    });

    await session.start();
    try {
      const harness = getHarness();

      // Greeting
      await emitAgentTurn(
        harness,
        transport,
        buildHospitalGreeting(OPAL_CARE_SETTINGS)
      );

      // Caller gives name, age, phone, problem
      await emitCallerTurn(harness, transport, 'Mera naam Anita Verma hai');
      await emitAgentTurn(harness, transport, 'Aapki umar kitni hai?');
      await emitCallerTurn(harness, transport, '32 saal');
      await emitAgentTurn(harness, transport, 'Apna 10-digit mobile number batayein.');
      await emitCallerTurn(harness, transport, '9876543210');
      await emitAgentTurn(harness, transport, 'Aapko kis pareshani ke liye appointment chahiye?');
      await emitCallerTurn(harness, transport, 'Mujhe skin allergy hai');

      // Model calls get_doctors_for_problem -> nearest alternative Dr. Sunita Rao suggested
      harness.emitMessage({
        toolCall: {
          functionCalls: [
            {
              id: 'call-doc-alt',
              name: 'get_doctors_for_problem',
              args: { problem: 'skin allergy' },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await sleep(30);

      await emitAgentTurn(
        harness,
        transport,
        'Skin allergy ke alag specialist abhi available nahi hain, par Dr. Sunita Rao (Internal Medicine) available hain. Kya main unke saath appointment book kar doon?'
      );

      const beforeDeclinePrompts = harness.sentClientContents.length;
      // Caller declines suggested doctor!
      await emitCallerTurn(harness, transport, 'Nahi, mujhe unse nahi milna');

      const callbackOfferPrompt = harness.sentClientContents
        .slice(beforeDeclinePrompts)
        .map((c) => c.text)
        .join(' ');
      assert.match(
        callbackOfferPrompt,
        /callback/i,
        'Must offer callback ONLY after caller declined suggested doctor'
      );

      await emitAgentTurn(
        harness,
        transport,
        'Koi baat nahi, hamari reception team aapko +91 98260 55443 se callback kar legi. Kya main callback arrange karwa doon?'
      );

      // Caller agrees to callback -> thank-you once + auto-hangup <= 2s
      const agreedStartMs = Date.now();
      await emitCallerTurn(harness, transport, 'Haan karwa dijiye');
      await emitAgentTurn(
        harness,
        transport,
        'Theek hai, hamari reception team aapko jald hi callback kar legi. Dhanyavaad, namaste!'
      );

      // Wait up to 2.2s for auto-hangup (AUTO_HANGUP_AFTER_CLOSING_MS = 1200ms)
      const deadline = Date.now() + 2_200;
      while (!transport.closed && Date.now() < deadline) {
        await sleep(50);
      }
      const elapsedMs = Date.now() - agreedStartMs;

      assert.equal(transport.closed, true, 'Call must auto-end after callback closing');
      assert.ok(
        elapsedMs <= 2_200,
        `Auto-hangup must fire within <= 2s after closing playback (took ${elapsedMs}ms)`
      );
      assert.equal(callLogs.length, 1);
      assert.equal(callLogs[0].end_reason, 'closing_clear_goodbye');
      assert.equal(callLogs[0].end_category, 'agent_goodbye');
      assert.notEqual(callLogs[0].end_reason, 'closing_silence_timeout');
    } finally {
      await session.stop('cleanup', 'caller_ended');
    }
  });

  it('3. Booking confirmed -> fast confirm readback + closing line once + auto-hangup <= 2s (no silence timeout)', async () => {
    assert.ok(AUTO_HANGUP_AFTER_CLOSING_MS <= 2_000);
    assert.ok(CLOSING_PLAYBACK_FALLBACK_MS <= 2_000);

    const { repo, bookings, callLogs } = createMockRepo(OPAL_CARE_DOCTORS);
    const transport = new FakeAudioTransport();
    const { liveConnectFn, getHarness } = createFakeLiveHarness();
    const syncHub = new RealtimeSyncHub();

    const session = new VoiceAgentSession({
      transport,
      repo,
      syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
      syncHub,
      config: createTestConfig(),
      settings: OPAL_CARE_SETTINGS,
      liveConnectFn: liveConnectFn as never,
      callerSettleMs: 15,
      waitingWatchdogMs: 1500,
      now: DEC_15_2026,
    });

    await session.start();
    try {
      const harness = getHarness();

      await emitAgentTurn(harness, transport, buildHospitalGreeting(OPAL_CARE_SETTINGS));
      await emitCallerTurn(harness, transport, 'Mera naam Rohit Sharma hai');
      await emitAgentTurn(harness, transport, 'Aapki umar kitni hai?');
      await emitCallerTurn(harness, transport, '28 saal');
      await emitAgentTurn(harness, transport, 'Apna 10-digit mobile number batayein.');
      await emitCallerTurn(harness, transport, '9876543210');
      await emitAgentTurn(harness, transport, 'Aapko kis pareshani ke liye appointment chahiye?');
      await emitCallerTurn(harness, transport, 'Mujhe daant mein dard hai');
      await emitAgentTurn(
        harness,
        transport,
        'Dental ke liye Dr. Meera Deshmukh available hain. Kya main unke saath book kar doon?'
      );
      await emitCallerTurn(harness, transport, 'Haan Dr. Meera Deshmukh theek hain');
      await emitAgentTurn(harness, transport, 'Aap kis tareekh aur samay par aana chahenge?');

      // Measure confirm-readback prompt latency (Issue 7: was ~22s in CALL-84E3DEBE!)
      const promptsBeforeDateTime = harness.sentClientContents.length;
      const t0 = Date.now();
      await emitCallerTurn(harness, transport, 'Aaj dopahar ke 12 baje', 35);
      const confirmPromptLatencyMs = Date.now() - t0;

      const detailEventsBeforeConfirm = transport.sentEvents.filter(
        (e) => e.type === 'details'
      );
      const latestBeforeConfirm =
        detailEventsBeforeConfirm[detailEventsBeforeConfirm.length - 1];
      assert.ok(latestBeforeConfirm && latestBeforeConfirm.type === 'details');
      assert.equal(
        latestBeforeConfirm.details.time,
        '12:00 PM',
        'Stored time must be canonical 12:00 PM for dopahar ke 12 baje'
      );

      const newPrompts = harness.sentClientContents
        .slice(promptsBeforeDateTime)
        .map((c) => c.text)
        .join(' ');
      assert.match(
        newPrompts,
        /Ek baar jaankari confirm kar lijiye.*dopahar ke baarah baje/i,
        'Must immediately trigger concise verified confirmation readback in natural Hindi (dopahar ke baarah baje)'
      );
      assert.ok(
        confirmPromptLatencyMs < 500,
        `Confirm prompt must start promptly without 3s stall or guard retry (took ${confirmPromptLatencyMs}ms)`
      );

      // Agent speaks confirmation summary
      await emitAgentTurn(
        harness,
        transport,
        'Ek baar jaankari confirm kar lijiye: naam Rohit Sharma, umar 28 saal, mobile number 98765 43210, pareshani daant mein dard, doctor Dr. Meera Deshmukh, tareekh 15 December, samay dopahar ke baarah baje. Kya ye jaankari sahi hai?'
      );

      // Before caller says yes: ZERO bookings saved!
      assert.equal(bookings.length, 0);

      // Caller confirms -> model calls save_booking -> closing line spoken once -> auto-hangup <= 2s
      await emitCallerTurn(harness, transport, 'Haan sahi hai');
      harness.emitMessage({
        toolCall: {
          functionCalls: [
            {
              id: 'call-save-1',
              name: 'save_booking',
              args: {
                name: 'Rohit Sharma',
                age: 28,
                phone: '9876543210',
                service: 'daant mein dard',
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-15',
                time: '12:00 PM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await sleep(30);

      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].appointment_time, '12:00 PM');

      const closingStartMs = Date.now();
      await emitAgentTurn(
        harness,
        transport,
        'Aapki appointment Dr. Meera Deshmukh ke saath 15 December ko dopahar 12 baje book ho gayi hai. Dhanyavaad!'
      );

      const deadline = Date.now() + 2_200;
      while (!transport.closed && Date.now() < deadline) {
        await sleep(50);
      }
      const closingElapsedMs = Date.now() - closingStartMs;

      assert.equal(transport.closed, true, 'Call must auto-end after booking closing line');
      assert.ok(
        closingElapsedMs <= 2_200,
        `Booking closing auto-hangup must fire within <= 2s (took ${closingElapsedMs}ms)`
      );
      assert.equal(callLogs.length, 1);
      assert.equal(callLogs[0].end_reason, 'closing_clear_goodbye');
      assert.equal(callLogs[0].end_category, 'agent_goodbye');
      assert.notEqual(callLogs[0].end_reason, 'closing_silence_timeout');
      const autoHangupEvents = transport.sentEvents.filter(
        (e) => e.type === 'auto_hangup'
      );
      assert.equal(autoHangupEvents.length, 1);
      assert.equal(autoHangupEvents[0].reason, 'closing_clear_goodbye');
    } finally {
      await session.stop('cleanup', 'caller_ended');
    }
  });

  it('4. Phone in Hindi words in two parts (+91/0 prefix & 2-fail slowdown) captured cleanly, read back digit-by-digit, locked fields untouched', async () => {
    // 4a. Prefix handling (+91, plus nine one, leading 0)
    assert.equal(
      extractSpokenPhoneDigits('+91 nau aath saat chhe paanch chaar teen do ek shunya'),
      '9876543210'
    );
    assert.equal(
      extractSpokenPhoneDigits('09876543210'),
      '9876543210'
    );
    assert.equal(
      formatPhoneDigitByDigit('9876543210'),
      '9-8-7-6-5, 4-3-2-1-0'
    );

    // 4b. Full session: 2 failed attempts trigger slowdown (pehle 5 ank, phir baaki 5 ank),
    //     then caller speaks Hindi words in two parts -> captured, read back digit-by-digit, name/age stay locked!
    const { repo } = createMockRepo(OPAL_CARE_DOCTORS);
    const transport = new FakeAudioTransport();
    const { liveConnectFn, getHarness } = createFakeLiveHarness();
    const syncHub = new RealtimeSyncHub();

    const session = new VoiceAgentSession({
      transport,
      repo,
      syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
      syncHub,
      config: createTestConfig(),
      settings: OPAL_CARE_SETTINGS,
      liveConnectFn: liveConnectFn as never,
      callerSettleMs: 15,
      waitingWatchdogMs: 1500,
      now: DEC_15_2026,
    });

    await session.start();
    try {
      const harness = getHarness();
      await emitAgentTurn(harness, transport, buildHospitalGreeting(OPAL_CARE_SETTINGS));
      await emitCallerTurn(harness, transport, 'Mera naam Deepak Verma hai');
      await emitAgentTurn(harness, transport, 'Aapki umar kitni hai?');
      await emitCallerTurn(harness, transport, '35 saal');
      await emitAgentTurn(harness, transport, 'Apna 10-digit mobile number batayein.');

      // 2 garbled/failed phone attempts
      await emitCallerTurn(harness, transport, 'mera number hai umm');
      await emitAgentTurn(harness, transport, 'Kripya apna 10-digit mobile number batayein.');

      const beforeSecondFail = harness.sentClientContents.length;
      await emitCallerTurn(harness, transport, 'woh yaad nahi aa raha ek second');
      const slowdownText = harness.sentClientContents
        .slice(beforeSecondFail)
        .map((c) => c.text)
        .join(' ');
      assert.match(
        slowdownText,
        /pehle 5 ank,\s*phir baaki 5 ank|पहले 5 अंक,\s*फिर\s*(?:आखिरी|बाकी)\s*5\s*अंक/i,
        'After 2 failed phone attempts, must slow down and ask first 5 digits then last 5 digits'
      );

      await emitAgentTurn(
        harness,
        transport,
        'Koi baat nahi, kripya apna 10-digit mobile number aaram se ek-ek ank karke batayein — pehle 5 ank, phir baaki 5 ank.'
      );

      // Part 1 of 2 in Hindi words
      const beforePart1 = harness.sentClientContents.length;
      await emitCallerTurn(harness, transport, 'नौ आठ सात छह पांच');
      const part1Prompt = harness.sentClientContents
        .slice(beforePart1)
        .map((c) => c.text)
        .join(' ');
      assert.match(part1Prompt, /9-8-7-6-5/, 'Must acknowledge first 5 digits');
      await emitAgentTurn(
        harness,
        transport,
        'Ji, 9-8-7-6-5 note kar liya hai — baaki ke 5 ank batayein.'
      );

      // Part 2 of 2 in Hindi words
      const beforePart2 = harness.sentClientContents.length;
      await emitCallerTurn(harness, transport, 'चार तीन दो एक शून्य');
      const part2Prompt = harness.sentClientContents
        .slice(beforePart2)
        .map((c) => c.text)
        .join(' ');
      assert.match(
        part2Prompt,
        /9-8-7-6-5, 4-3-2-1-0/,
        'Must read back captured split Hindi phone number digit-by-digit'
      );

      // Verify locked name & age were NEVER disturbed and phone is captured
      const detailEvents = transport.sentEvents.filter((e) => e.type === 'details');
      const latestDetails = detailEvents[detailEvents.length - 1];
      assert.ok(latestDetails && latestDetails.type === 'details');
      assert.equal(latestDetails.details.name, 'Deepak Verma');
      assert.equal(latestDetails.details.age, '35');
      assert.equal(latestDetails.details.phone, '98765 43210');
    } finally {
      await session.stop('test complete', 'caller_ended');
    }
  });

  it('5. Garbled/uncertain name (e.g. "پانی में घुलती") triggers one confirmation question before locking/saving', async () => {
    assert.equal(isNameUncertainOrGarbled('پانی में घुलती', 'پانی में घुलती'), true);
    assert.equal(isNameUncertainOrGarbled('पानी में घुलती', 'पानी में घुलती'), true);
    assert.equal(isNameUncertainOrGarbled('Priya Sharma', 'Mera naam Priya Sharma hai'), false);

    const { repo } = createMockRepo(OPAL_CARE_DOCTORS);
    const transport = new FakeAudioTransport();
    const { liveConnectFn, getHarness } = createFakeLiveHarness();
    const syncHub = new RealtimeSyncHub();

    const session = new VoiceAgentSession({
      transport,
      repo,
      syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
      syncHub,
      config: createTestConfig(),
      settings: OPAL_CARE_SETTINGS,
      liveConnectFn: liveConnectFn as never,
      callerSettleMs: 15,
      waitingWatchdogMs: 1500,
      now: DEC_15_2026,
    });

    await session.start();
    try {
      const harness = getHarness();
      await emitAgentTurn(harness, transport, buildHospitalGreeting(OPAL_CARE_SETTINGS));

      // Caller's name comes in ASR-garbled (exact CALL-84E3DEBE artifact!)
      const beforeGarbled = harness.sentClientContents.length;
      await emitCallerTurn(harness, transport, 'پانی में घुलती');

      const confirmPrompt = harness.sentClientContents
        .slice(beforeGarbled)
        .map((c) => c.text)
        .join(' ');
      assert.match(
        confirmPrompt,
        /Aapka naam .* hai, sahi hai\?/i,
        'Must ask caller to confirm garbled/uncertain name before locking'
      );

      // Ensure garbled name was NOT silently committed to details.name
      const detailEventsBefore = transport.sentEvents.filter((e) => e.type === 'details');
      const latestBefore = detailEventsBefore[detailEventsBefore.length - 1];
      assert.equal(
        latestBefore && latestBefore.type === 'details' ? latestBefore.details.name : '',
        ''
      );

      await emitAgentTurn(harness, transport, 'Aapka naam पानी में घुलती hai, sahi hai?');

      // Caller corrects with real name
      await emitCallerTurn(harness, transport, 'Nahi, mera naam Priya Sharma hai');
      const detailEventsAfter = transport.sentEvents.filter((e) => e.type === 'details');
      const latestAfter = detailEventsAfter[detailEventsAfter.length - 1];
      assert.ok(latestAfter && latestAfter.type === 'details');
      assert.equal(latestAfter.details.name, 'Priya Sharma');
    } finally {
      await session.stop('test complete', 'caller_ended');
    }
  });

  it('6. No-booking call ended by caller persists full transcript + captured fields in CallLogRecord', async () => {
    const { repo, bookings, callLogs } = createMockRepo(OPAL_CARE_DOCTORS);
    const transport = new FakeAudioTransport();
    const { liveConnectFn, getHarness } = createFakeLiveHarness();
    const syncHub = new RealtimeSyncHub();

    const session = new VoiceAgentSession({
      transport,
      repo,
      syncHook: { name: 'noop', onBookingCreated: async () => {}, onBookingRescheduled: async () => {}, onBookingCancelled: async () => {} },
      syncHub,
      config: createTestConfig(),
      settings: OPAL_CARE_SETTINGS,
      liveConnectFn: liveConnectFn as never,
      callerSettleMs: 15,
      waitingWatchdogMs: 1500,
      now: DEC_15_2026,
    });

    await session.start();
    try {
      const harness = getHarness();
      await emitAgentTurn(harness, transport, buildHospitalGreeting(OPAL_CARE_SETTINGS));
      await emitCallerTurn(harness, transport, 'Mera naam Suresh Kumar hai');
      await emitAgentTurn(harness, transport, 'Aapki umar kitni hai?');
      await emitCallerTurn(harness, transport, '40 saal');

      // Caller hangs up mid-call without booking
      transport.triggerEndCall();
      await sleep(40);

      assert.equal(bookings.length, 0);
      assert.equal(callLogs.length, 1);
      const savedLog = callLogs[0];
      assert.equal(savedLog.matched_booking_id, null);
      assert.equal(savedLog.end_reason, 'caller_ended');
      assert.equal(savedLog.end_category, 'caller_hangup');
      assert.equal(savedLog.patient_name, 'Suresh Kumar');
      assert.ok(
        Array.isArray(savedLog.full_transcript) && savedLog.full_transcript.length >= 3,
        `Expected full transcript entries persisted on no-booking call, got ${savedLog.full_transcript?.length ?? 0}`
      );
      assert.equal(savedLog.transcript_count, savedLog.full_transcript.length);
      assert.equal(savedLog.captured_details?.name, 'Suresh Kumar');
      assert.equal(savedLog.captured_details?.age, '40');
    } finally {
      await session.stop('cleanup', 'caller_ended');
    }
  });

  it('7. Admin panel & Call Logs UI contain ZERO cost/token breakdown display and expose transcript for every call', () => {
    const uiFiles = [
      'src/App.tsx',
      'src/components/glass/AdminShell.tsx',
      'src/components/glass/DashboardScreen.tsx',
      'src/components/glass/CallLogsScreen.tsx',
      'src/components/TranscriptModal.tsx',
      'src/components/portal/AdminPortalView.tsx',
      'src/components/portal/CallLogsPanel.tsx',
    ];

    const forbiddenPatterns = [
      /Today&apos;s Total Cost/i,
      /Avg\. Cost \/ Call/i,
      /Cost \(₹\)/i,
      /Gemini Cost \(₹\)/i,
      /Token Breakdown/i,
      /Audio Input Tokens/i,
      /Audio Output Tokens/i,
      /Text Input Tokens/i,
      /Text Output Tokens/i,
      /Total Tokens/i,
      /Total Cost/i,
      /Call Logs &amp; Cost/i,
      /Call Logs & Cost/i,
      /formatInr\(/,
      /CallCostSummaryBar/,
      /No linked booking transcript stored/,
    ];

    for (const rel of uiFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      for (const rx of forbiddenPatterns) {
        assert.doesNotMatch(
          content,
          rx,
          `Cost/token UI pattern ${rx} must NOT appear in ${rel}`
        );
      }
    }

    // Confirm CallLogsScreen renders call count, duration, status, captured fields, and View Full Transcript for every call
    const callLogsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/glass/CallLogsScreen.tsx'),
      'utf8'
    );
    assert.match(callLogsSrc, /Total Calls/);
    assert.match(callLogsSrc, /Total Duration/);
    assert.match(callLogsSrc, /Status/);
    assert.match(callLogsSrc, /View Full Transcript/);
    assert.match(callLogsSrc, /captured_details/);
    assert.match(callLogsSrc, /full_transcript/);
  });

  it('8. Regression: dopahar 12 = 12:00 PM, bare "12 baje" asks clarification, no time spoken before capture, AI+recording greeting intact, NO thinkingLevel for gemini-3.8-live', () => {
    // 8a. dopahar 12 -> 12:00 PM
    const noonParsed = parseHindiTime('aaj dopahar ke 12 baje');
    assert.equal(noonParsed.status, 'resolved');
    assert.equal(noonParsed.canonicalTime, '12:00 PM');

    // 8b. bare "12 baje" -> ambiguous clarification, NEVER silently 12:00 AM
    const bareTwelve = parseHindiTime('12 baje');
    assert.equal(bareTwelve.status, 'ambiguous_noon_midnight');

    // 8c. No time spoken before capture
    const emptyTimeCheck = validateOutboundSpeech({
      text: 'Aapki appointment 12:00 PM par set kar deti hoon.',
      details: {
        intent: 'booking',
        name: 'Rohit Sharma',
        age: '28',
        phone: '9876543210',
        service: 'tooth pain',
        doctor_name: 'Dr. Meera Deshmukh',
        date: '2026-12-15',
        time: '',
        matchedBookingId: '',
        noShowReason: '',
        confirmed: false,
      },
      savedBooking: null,
      foundBookings: [],
      currentStep: 'time',
      stepQuestionsEmitted: new Set(),
      lockedFields: new Set(['name', 'age', 'phone', 'service', 'doctor_name', 'date']),
      confirmationLocked: false,
      pendingChangeField: null,
      hospitalCallbackNumber: OPAL_CARE_SETTINGS.human_callback_number,
      isSlotConflictTurn: false,
      lastCallerInvalidPhoneDigits: '',
      clarificationUsedForStep: new Set(),
      pendingTimeClarification: null,
      isStreaming: false,
      now: DEC_15_2026,
    });
    assert.equal(emptyTimeCheck.allowed, false);
    assert.equal(emptyTimeCheck.reason, 'invented_time_readback');

    // 8d. Opening greeting AI + recording disclosure byte-for-byte
    const greeting = buildHospitalGreeting(OPAL_CARE_SETTINGS);
    assert.equal(
      greeting,
      'नमस्ते, Opal Care Clinic में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?'
    );

    // 8e. gemini-3.8-live config MUST NOT send thinkingConfig / thinkingLevel
    const liveCfg = buildLiveConnectConfig({
      voiceName: 'Kore',
      systemInstruction: 'test',
      functionDeclarations: [],
    });
    assert.equal(
      (liveCfg as unknown as Record<string, unknown>).thinkingConfig,
      undefined,
      'gemini-3.8-live must NEVER send thinkingConfig / thinkingLevel'
    );
  });
});
