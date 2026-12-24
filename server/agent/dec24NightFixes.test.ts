import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveConnectParameters, LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  BookingStatus,
  CallLogRecord,
  DashboardCounts,
  DoctorRecord,
  FollowupCallTask,
  FollowupTaskStatus,
  FollowupTrigger,
  HospitalSettings,
  ServerWsEvent,
} from '../../shared/types.ts';
import { sanitizeClosedDays } from '../../shared/closedDayGuard.ts';
import type { AppConfig } from '../config/env.ts';
import type {
  ClinicDataStore,
  CreateAppointmentInput,
  CreateDoctorInput,
  UpdateDoctorInput,
  UpdateHospitalSettingsInput,
} from '../db/clinicRepository.ts';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { CallCollectedState, maskPhoneLast4 } from './collectedState.ts';
import { ConversationController } from './conversationController.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const TEST_NOW = new Date('2026-12-24T10:00:00+05:30');

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec24-night',
    geminiLiveModel: 'gemini-3.8-live',
    voiceModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    geminiPricing: {
      audioInputUsdPer1M: 3,
      audioOutputUsdPer1M: 12,
      textInputUsdPer1M: 0.5,
      textOutputUsdPer1M: 2,
      usdInrRate: 88,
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

const DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    code: '01',
    doctor_name: 'Dr. Rohan Kulkarni',
    specializations_text: 'Orthopedics, Knee Pain, Joint Pain, घुटने में दर्द',
    specialization_tags: ['orthopedics', 'knee pain', 'joint pain', 'घुटने'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 8:00 PM',
    consultation_fee: '500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-2',
    code: '02',
    doctor_name: 'Dr. Priya Sharma',
    specializations_text: 'General Physician, Fever, Cold, बुखार',
    specialization_tags: ['general physician', 'fever', 'cold', 'बुखार'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 7:00 PM',
    consultation_fee: '400',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createInMemoryRepo(opts?: {
  doctorLookupDelayMs?: number;
  initialAppointments?: BookingRecord[];
}): ClinicDataStore & {
  callLogs: CallLogRecord[];
  appointments: BookingRecord[];
} {
  let settings: HospitalSettings = {
    hospital_name: 'Rohilkhand',
    hospital_type: 'hospital',
    services: ['Orthopedics', 'General Checkup', 'Emergency'],
    clinic_timings: '9:00 AM - 8:00 PM',
    address: 'Civil Lines, Bareilly',
    hospitalAddress: 'Pilibhit Bypass Road, Bareilly',
    hospitalLandmark: 'Near Rohilkhand University Gate',
    human_callback_number: '9999900000',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 0,
    emergencyNumber: '9876543210',
    whatsappConfirmationEnabled: false,
    whatsappLocationEnabled: false,
    closedDays: [],
    updated_at: '2026-12-24T00:00:00.000Z',
  };
  const doctors: DoctorRecord[] = DOCTORS.map((d) => ({ ...d }));
  const appointments: BookingRecord[] = (opts?.initialAppointments ?? []).map((a) => ({ ...a }));
  const callLogs: CallLogRecord[] = [];
  let seq = appointments.length + 1;

  return {
    callLogs,
    appointments,
    async getSettings() {
      return { ...settings, closedDays: [...(settings.closedDays || [])] };
    },
    async updateSettings(patch: UpdateHospitalSettingsInput) {
      settings = {
        ...settings,
        ...patch,
        closedDays:
          patch.closedDays !== undefined
            ? sanitizeClosedDays(patch.closedDays)
            : [...(settings.closedDays || [])],
        updated_at: new Date().toISOString(),
      };
      return { ...settings, closedDays: [...(settings.closedDays || [])] };
    },
    async listDoctors(listOpts) {
      if (opts?.doctorLookupDelayMs) {
        await new Promise((r) => setTimeout(r, opts.doctorLookupDelayMs));
      }
      return listOpts?.activeOnly ? doctors.filter((d) => d.active) : [...doctors];
    },
    async getDoctorById(id) {
      return doctors.find((d) => d.id === id) ?? null;
    },
    async createDoctor(_input: CreateDoctorInput) {
      throw new Error('not needed');
    },
    async updateDoctor(_id: string, _patch: UpdateDoctorInput) {
      return null;
    },
    async deleteDoctor() {
      return false;
    },
    async findDoctorsForProblem() {
      if (opts?.doctorLookupDelayMs) {
        await new Promise((r) => setTimeout(r, opts.doctorLookupDelayMs));
      }
      return [...doctors];
    },
    async findDoctorByName(name) {
      const q = name.toLowerCase();
      return doctors.find((d) => d.doctor_name.toLowerCase().includes(q)) ?? null;
    },
    async listAppointments() {
      return [...appointments];
    },
    async getAppointmentById(id) {
      return appointments.find((a) => a.id === id) ?? null;
    },
    async findAppointments(q) {
      const norm = (v?: string) => String(v || '').replace(/\D/g, '').slice(-10);
      return appointments.filter((a) => {
        if (!q.includeCancelled && a.status === 'cancelled') return false;
        if (q.id && a.id === q.id) return true;
        if (q.phone && norm(a.phone) === norm(q.phone)) return true;
        if (q.name && a.patient_name.toLowerCase().includes(q.name.toLowerCase())) return true;
        return false;
      });
    },
    async checkSlotConflict({ doctor_name, date, time, excludeId }) {
      return (
        appointments.find(
          (a) =>
            a.id !== excludeId &&
            a.status !== 'cancelled' &&
            (!doctor_name || a.doctor_name.toLowerCase() === doctor_name.toLowerCase()) &&
            a.appointment_date === date &&
            a.appointment_time.toLowerCase() === time.toLowerCase()
        ) ?? null
      );
    },
    async createAppointment(input: CreateAppointmentInput) {
      const dateCompact = input.appointment_date.replace(/-/g, '');
      const doc = doctors.find((d) => d.doctor_name === input.doctor_name);
      const id =
        input.id || `${dateCompact}-${doc?.code || '01'}-${String(seq++).padStart(3, '0')}`;
      const booking: BookingRecord = {
        id,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name || '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source || 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript || [],
      };
      appointments.push(booking);
      return { booking };
    },
    async rescheduleAppointment(id, input) {
      const existing = appointments.find((a) => a.id === id);
      if (!existing) return { notFound: true };
      existing.appointment_date = input.new_date;
      existing.appointment_time = input.new_time;
      if (input.doctor_name) existing.doctor_name = input.doctor_name;
      existing.status = 'rescheduled';
      return { booking: { ...existing } };
    },
    async updateAppointmentStatus(id: string, status: BookingStatus) {
      const existing = appointments.find((a) => a.id === id);
      if (!existing) return null;
      existing.status = status;
      return { ...existing };
    },
    async cancelAppointment(id: string) {
      const existing = appointments.find((a) => a.id === id);
      if (!existing) return null;
      existing.status = 'cancelled';
      return { ...existing };
    },
    async saveNoShowReason() {
      return null;
    },
    async getDashboardCounts(date): Promise<DashboardCounts> {
      return {
        date: date || '2026-12-24',
        total: appointments.length,
        completed: 0,
        not_arrived: appointments.length,
        rescheduled: 0,
        followup_pending: 0,
        no_show: 0,
        cancelled: appointments.filter((a) => a.status === 'cancelled').length,
      };
    },
    async listFollowups(_f?: { statuses?: FollowupTaskStatus[] }): Promise<FollowupCallTask[]> {
      return [];
    },
    async getFollowupById() {
      return null;
    },
    async enqueueFollowup(_id: string, _t: FollowupTrigger) {
      return {};
    },
    async updateFollowupStatus() {
      return null;
    },
    async countAppointments() {
      return appointments.length;
    },
    async upsertActiveCallLog(entry) {
      const idx = callLogs.findIndex((c) => c.session_id === entry.session_id);
      if (idx >= 0) callLogs[idx] = entry;
      else callLogs.push(entry);
    },
    async saveCallLog(entry) {
      const idx = callLogs.findIndex((c) => c.session_id === entry.session_id);
      if (idx >= 0) callLogs[idx] = entry;
      else callLogs.push(entry);
    },
    async listCallLogs() {
      return [...callLogs];
    },
  };
}

class FakeAudioTransport implements AudioTransport {
  readonly transportType = 'browser-ws' as const;
  events: ServerWsEvent[] = [];
  audioChunks: string[] = [];
  closed = false;
  private playbackDoneCb: (() => void) | null = null;
  private closeCb: ((reason: string, info?: { code?: number; abnormal?: boolean }) => void) | null = null;

  sendAudioPcm24k(base64Pcm24k: string): void {
    this.audioChunks.push(base64Pcm24k);
  }
  sendEvent(event: ServerWsEvent): void {
    this.events.push(event);
  }
  onAudioPcm16k(): void {}
  onCallerSpeechStart(): void {}
  onCallerSpeechEnd(): void {}
  onAgentPlaybackDone(handler: () => void): void {
    this.playbackDoneCb = handler;
  }
  onEndCall(): void {}
  onClose(handler: (reason: string, info?: { code?: number; abnormal?: boolean }) => void): void {
    this.closeCb = handler;
  }
  close(): void {
    this.closed = true;
    this.closeCb?.('closed', { code: 1000, abnormal: false });
  }
  emitPlaybackDone(): void {
    this.playbackDoneCb?.();
  }
  getAgentTranscripts(): string[] {
    return this.events
      .filter((e): e is Extract<ServerWsEvent, { type: 'transcript' }> => e.type === 'transcript')
      .filter((e) => e.entry.speaker === 'agent')
      .map((e) => e.entry.text);
  }
}

async function createTestSession(repoOpts?: Parameters<typeof createInMemoryRepo>[0]) {
  const repo = createInMemoryRepo(repoOpts);
  const settings = await repo.getSettings();
  const transport = new FakeAudioTransport();
  const sentPrompts: string[] = [];
  const toolResponses: Array<{ id?: string; name?: string; response?: Record<string, unknown> }> = [];
  const cbHolder: { onMsg: ((msg: LiveServerMessage) => void) | null } = { onMsg: null };

  const fakeSession = {
    sendRealtimeInput: () => {},
    sendClientContent: (params: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
      const txt = params?.turns?.[0]?.parts?.[0]?.text ?? '';
      if (txt) sentPrompts.push(txt);
    },
    sendToolResponse: (params: {
      functionResponses?: Array<{ id?: string; name?: string; response?: Record<string, unknown> }>;
    }) => {
      if (params?.functionResponses) {
        toolResponses.push(...params.functionResponses);
      }
    },
    close: () => {},
  } as unknown as Session;

  const liveConnectFn = async (params: LiveConnectParameters): Promise<Session> => {
    cbHolder.onMsg = params.callbacks?.onmessage ?? null;
    queueMicrotask(() => params.callbacks?.onopen?.());
    return fakeSession;
  };

  const session = new VoiceAgentSession({
    transport,
    repo,
    syncHook: new LocalOnlySyncHook(),
    syncHub: new RealtimeSyncHub(),
    config: createTestConfig(),
    settings,
    mode: 'inbound',
    liveConnectFn,
    callerSettleMs: 5,
    waitingWatchdogMs: 2_800,
    now: TEST_NOW,
  });

  const sendMsg = (msg: LiveServerMessage) => {
    assert.ok(cbHolder.onMsg, 'Gemini onmessage handler must be attached');
    cbHolder.onMsg(msg);
  };

  const sayCaller = async (text: string) => {
    sendMsg({ serverContent: { inputTranscription: { text } } } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 25));
  };

  const sayAgent = (text: string, audioB64 = 'AAAA') => {
    sendMsg({
      serverContent: {
        outputTranscription: { text },
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audioB64 } }],
        },
        turnComplete: true,
      },
    } as LiveServerMessage);
    transport.emitPlaybackDone();
  };

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    id = `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    waitMs = 40
  ) => {
    sendMsg({ toolCall: { functionCalls: [{ id, name, args }] } } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, waitMs));
    return toolResponses.find((r) => r.id === id);
  };

  const captureLogs = () => {
    const lines: string[] = [];
    const origInfo = console.info;
    const origWarn = console.warn;
    const origError = console.error;
    console.info = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    return {
      lines,
      restore: () => {
        console.info = origInfo;
        console.warn = origWarn;
        console.error = origError;
      },
    };
  };

  return {
    repo,
    transport,
    sentPrompts,
    toolResponses,
    session,
    sendMsg,
    sayCaller,
    sayAgent,
    callTool,
    captureLogs,
  };
}

async function runNormalBookingIntake(h: Awaited<ReturnType<typeof createTestSession>>) {
  h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
  await h.sayCaller('मेरा नाम रमेश कुमार है');
  h.sayAgent('आपकी उम्र कितनी है?');
  await h.sayCaller('38 साल');
  h.sayAgent('अपना 10 अंकों का मोबाइल नंबर बताइए।');
  await h.sayCaller('नौ आठ दो सात चार एक छह तीन शून्य पांच');
  h.sayAgent('आपको क्या परेशानी है?');
  await h.sayCaller('घुटने में दर्द है');
  h.sayAgent('Dr. Rohan Kulkarni से मिलना चाहेंगे?');
  await h.sayCaller('हाँ, Dr. Rohan Kulkarni');
  h.sayAgent('किस तारीख को आना है?');
  await h.sayCaller('25 दिसम्बर को');
  h.sayAgent('किस समय आना है?');
  await h.sayCaller('शाम 4 बजे');
}

describe('Dec 24 Night Fixes — Save Retry Loop, Phone Re-ask Loop, Dead Air / Empty Replies', () => {
  describe('A. Booking save retry loop', () => {
    it('A1. Normal Hindi booking: 1 confirmation, save_booking ok=true on attempt 1, Appointment ID spoken and saved', async () => {
      const h = await createTestSession();
      const logs = h.captureLogs();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        await runNormalBookingIntake(h);
        await h.sayCaller('हाँ, ठीक है, बुक कर दीजिए');

        const res = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '4:00 PM',
        });
        assert.equal(res?.response?.ok, true);
        assert.equal(res?.response?.booking_id, '20261225-01-001');
        assert.ok(logs.lines.some((l) => l.includes('save_booking attempt') && l.includes('attempt=1') && l.includes('ok=true')));
        assert.equal(h.repo.appointments.length, 1);
      } finally {
        logs.restore();
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('A2. Caller changes time after confirmation: resets confirmation, 1 re-confirmation, then ok=true with total attempts <= 3', async () => {
      const h = await createTestSession();
      const logs = h.captureLogs();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        await runNormalBookingIntake(h);
        await h.sayCaller('हाँ, कन्फर्म कर दीजिए');
        assert.equal(h.session.getCollectedDetails().confirmed, true);

        // Caller changes time after confirming -> must reset confirmation & require re-confirmation once
        await h.sayCaller('नहीं, शाम 5 बजे कर दीजिए');
        assert.equal(h.session.getCollectedDetails().confirmed, false);
        assert.equal(h.session.getCollectedDetails().time, '5:00 PM');

        const blocked = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '5:00 PM',
        });
        assert.equal(blocked?.response?.ok, false);

        // Fresh confirmation -> saves cleanly on next attempt
        await h.sayCaller('हाँ, शाम 5 बजे ठीक है');
        const saved = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '5:00 PM',
        });
        assert.equal(saved?.response?.ok, true);
        assert.equal(h.repo.appointments.length, 1);
        assert.equal(h.repo.appointments[0].appointment_time, '5:00 PM');

        const saveAttemptLogs = logs.lines.filter((l) => l.includes('save_booking attempt'));
        assert.ok(saveAttemptLogs.length <= 3, `Expected <= 3 save attempts, got ${saveAttemptLogs.length}`);
      } finally {
        logs.restore();
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('A3. Cancel-then-book in same call: cancel succeeds without poisoning savedBooking, new booking saves cleanly', async () => {
      const h = await createTestSession({
        initialAppointments: [
          {
            id: '20261224-01-001',
            patient_name: 'रमेश कुमार',
            age: 38,
            phone: '98274 16305',
            service_or_problem: 'घुटने में दर्द',
            doctor_name: 'Dr. Rohan Kulkarni',
            appointment_date: '2026-12-24',
            appointment_time: '4:00 PM',
            status: 'booked',
            source: 'agent_call',
            no_show_reason: null,
            followup_status: 'none',
            created_at: '2026-12-23T10:00:00.000Z',
            updated_at: '2026-12-23T10:00:00.000Z',
            full_transcript: [],
          },
        ],
      });
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
        await h.sayCaller('मेरी अपॉइंटमेंट कैंसिल करनी है');
        const cancelRes = await h.callTool('cancel_booking', {
          id: '20261224-01-001',
        });
        assert.equal(cancelRes?.response?.ok, true);
        assert.equal(h.repo.appointments[0].status, 'cancelled');

        // Caller now wants a NEW booking in the same call
        await h.sayCaller('अब मुझे नई अपॉइंटमेंट बुक करनी है');
        await h.sayCaller('मेरा नाम रमेश कुमार है');
        await h.sayCaller('38 साल');
        await h.sayCaller('9827416305');
        await h.sayCaller('बुखार है');
        await h.sayCaller('Dr. Priya Sharma');
        await h.sayCaller('26 दिसम्बर को');
        await h.sayCaller('सुबह 11 बजे');
        await h.sayCaller('हाँ, कन्फर्म है');

        const saveRes = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'बुखार',
          doctor_name: 'Dr. Priya Sharma',
          date: '2026-12-26',
          time: '11:00 AM',
        });
        assert.equal(saveRes?.response?.ok, true);
        assert.notEqual(saveRes?.response?.booking_id, '20261224-01-001');
        assert.equal(h.repo.appointments.length, 2);
      } finally {
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('A4. Double booking same phone+date: blocked with existing Appointment ID and no retry after block', async () => {
      const h = await createTestSession({
        initialAppointments: [
          {
            id: '20261225-02-001',
            patient_name: 'रमेश कुमार',
            age: 38,
            phone: '98274 16305',
            service_or_problem: 'बुखार',
            doctor_name: 'Dr. Priya Sharma',
            appointment_date: '2026-12-25',
            appointment_time: '11:00 AM',
            status: 'booked',
            source: 'agent_call',
            no_show_reason: null,
            followup_status: 'none',
            created_at: '2026-12-23T10:00:00.000Z',
            updated_at: '2026-12-23T10:00:00.000Z',
            full_transcript: [],
          },
        ],
      });
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        await runNormalBookingIntake(h);
        await h.sayCaller('हाँ, बुक कर दीजिए');

        const blk = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '4:00 PM',
        });
        assert.equal(blk?.response?.ok, false);
        assert.equal(blk?.response?.blocked_reason, 'double_booking_conflict');
        assert.equal(blk?.response?.existing_booking_id, '20261225-02-001');
        assert.equal(blk?.response?.do_not_retry_save, true);

        // Blind retry right after conflict block must be short-circuited
        const retry = await h.callTool('save_booking', {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '4:00 PM',
        });
        assert.equal(retry?.response?.ok, false);
        assert.equal(retry?.response?.do_not_retry_save, true);
        assert.equal(h.repo.appointments.length, 1);
      } finally {
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('A5. Hard retry cap: 3rd unchanged save_booking attempt is blocked with retry_cap_reached', async () => {
      const h = await createTestSession();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        await runNormalBookingIntake(h);
        // Deliberately do NOT confirm so save_booking fails twice with same unchanged intent
        const args = {
          name: 'रमेश कुमार',
          age: 38,
          phone: '9827416305',
          service: 'घुटने में दर्द',
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-25',
          time: '4:00 PM',
        };
        const a1 = await h.callTool('save_booking', args);
        assert.equal(a1?.response?.ok, false);
        const a2 = await h.callTool('save_booking', args);
        assert.equal(a2?.response?.ok, false);
        const a3 = await h.callTool('save_booking', args);
        assert.equal(a3?.response?.ok, false);
        assert.equal(a3?.response?.blocked_reason, 'retry_cap_reached');
        assert.equal(a3?.response?.do_not_retry_save, true);
      } finally {
        await h.session.stop('done', 'caller_ended');
      }
    });
  });

  describe('B. Phone-number re-ask loop', () => {
    it('B1. Hindi-word phone once: advances next_step immediately past phone and masks logs', () => {
      const state = new CallCollectedState({ name: 'रमेश कुमार', age: '38' });
      const ctrl = new ConversationController({ onSilenceAction: () => {} });
      ctrl.syncDetails(state.getDetails(), state.needsPhoneReadbackHold());
      assert.equal(ctrl.getCurrentField(), 'phone');

      state.ingestCallerUtterance(
        'नौ आठ दो सात चार एक छह तीन शून्य पांच',
        'phone',
        DOCTORS,
        TEST_NOW
      );
      assert.equal(state.getDetails().phone, '98274 16305');
      assert.equal(state.needsPhoneReadbackHold(), false);
      assert.equal(maskPhoneLast4(state.getDetails().phone), '******6305');

      ctrl.syncDetails(state.getDetails(), state.needsPhoneReadbackHold());
      assert.equal(ctrl.getCurrentField(), 'service');
    });

    it('B2. 5+5 groups with +91 prefix normalized to 10 digits with no re-ask', () => {
      const state = new CallCollectedState({ name: 'अजय वर्मा', age: '32' });
      state.ingestCallerUtterance('+91 98765 43210', 'phone', DOCTORS, TEST_NOW);
      assert.equal(state.getDetails().phone, '98765 43210');
      assert.equal(state.needsPhoneReadbackHold(), false);
    });

    it('B3. Caller corrects one digit: updates state immediately, triggers one readback, old number never resurfaces', () => {
      const state = new CallCollectedState({ name: 'अजय वर्मा', age: '32' });
      state.ingestCallerUtterance('9410460500', 'phone', DOCTORS, TEST_NOW);
      assert.equal(state.getDetails().phone, '94104 60500');

      const corr = state.ingestCallerUtterance(
        'नहीं, मेरा नंबर 9410460640 है',
        'service',
        DOCTORS,
        TEST_NOW
      );
      assert.equal(state.getDetails().phone, '94104 60640');
      assert.equal(state.needsPhoneReadbackHold(), true);
      assert.equal(corr.latestCorrection?.field, 'phone');
      assert.equal(corr.latestCorrection?.newValue, '94104 60640');

      // Moving on to service clears the readback hold cleanly
      state.ingestCallerUtterance('बुखार है', 'phone', DOCTORS, TEST_NOW);
      assert.equal(state.needsPhoneReadbackHold(), false);
      assert.equal(state.getDetails().phone, '94104 60640');
    });

    it('B4. 8 digits only: asks only remaining 2 digits once, stitches cleanly when last 2 digits arrive', async () => {
      const h = await createTestSession();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
        await h.sayCaller('रमेश कुमार');
        h.sayAgent('आपकी उम्र कितनी है?');
        await h.sayCaller('38');
        h.sayAgent('मोबाइल नंबर बताइए।');
        await h.sayCaller('98765432');

        assert.equal(h.session.getCollectedDetails().phone, '');
        assert.ok(
          h.sentPrompts.some((p) => p.includes('सिर्फ़ आखिरी 2 अंक बोल दीजिए')),
          'Expected missing-2-digits Hindi prompt'
        );

        await h.sayCaller('10');
        assert.equal(h.session.getCollectedDetails().phone, '98765 43210');
      } finally {
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('B5. Repeated failed phone attempts capped at MAX_PHONE_ASKS_PER_CALL (2) with Hindi callback fallback', async () => {
      const h = await createTestSession();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
        await h.sayCaller('रमेश कुमार');
        h.sayAgent('आपकी उम्र कितनी है?');
        await h.sayCaller('38');
        h.sayAgent('मोबाइल नंबर बताइए।');
        await h.sayCaller('123');
        h.sayAgent('दोबारा बोलिए।');
        await h.sayCaller('456');
        h.sayAgent('दोबारा बोलिए।');
        await h.sayCaller('789');

        assert.ok(
          h.sentPrompts.some((p) => p.includes('Phone ask cap (2) reached') || p.includes('रिसेप्शन टीम आपको')),
          'Expected callback fallback after 2 phone asks'
        );
      } finally {
        await h.session.stop('done', 'caller_ended');
      }
    });
  });

  describe('C. Dead air / empty replies', () => {
    it('C1. 10 consecutive simulated calls: zero empty_reply_no_audio events', async () => {
      for (let i = 0; i < 10; i++) {
        const h = await createTestSession();
        const logs = h.captureLogs();
        try {
          await h.session.start();
          await new Promise((r) => setTimeout(r, 10));
          h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
          await h.sayCaller(`टेस्ट कॉलर ${i + 1}`);
          h.sayAgent('आपकी उम्र कितनी है?');
          await h.sayCaller('30 साल');
          h.sayAgent('अपना मोबाइल नंबर बताइए।');
        } finally {
          await h.session.stop('done', 'caller_ended');
          logs.restore();
        }
        assert.equal(
          logs.lines.some((l) => l.includes('empty_reply_no_audio')),
          false,
          `Call ${i + 1} emitted unexpected empty_reply_no_audio`
        );
      }
    });

    it('C2. Slow tool (doctor lookup > 1.4s): emits Hindi filler before tool finishes, then answers', async () => {
      const h = await createTestSession({ doctorLookupDelayMs: 1_700 });
      const logs = h.captureLogs();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
        await h.sayCaller('रमेश कुमार');
        h.sayAgent('उम्र बताइए।');
        await h.sayCaller('38');
        h.sayAgent('नंबर बताइए।');
        await h.sayCaller('9827416305');

        const toolPromise = h.callTool('get_doctors_for_problem', { problem: 'घुटने में दर्द' }, 'tc-slow', 2_000);
        const toolRes = await toolPromise;
        assert.equal(toolRes?.response?.ok, true);
        assert.ok(
          h.sentPrompts.some((p) => p.includes('एक सेकंड, देख रही हूँ।')),
          'Expected Hindi filler while slow tool ran'
        );
        assert.ok(logs.lines.some((l) => l.includes('filler_spoken') && l.includes('reason=slow_tool')));
      } finally {
        logs.restore();
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('C3. Two consecutive empty replies trigger fixed Hindi recovery line', async () => {
      const h = await createTestSession();
      const logs = h.captureLogs();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
        await h.sayCaller('रमेश कुमार');

        h.sendMsg({ serverContent: { turnComplete: true } } as LiveServerMessage);
        await new Promise((r) => setTimeout(r, 15));
        h.sendMsg({ serverContent: { turnComplete: true } } as LiveServerMessage);
        await new Promise((r) => setTimeout(r, 15));

        const fixedLine = 'माफ़ कीजिए, मैं ठीक से सुन नहीं पाई। कृपया दोबारा बता दीजिए।';
        assert.ok(
          h.transport.getAgentTranscripts().some((t) => t.includes(fixedLine)),
          'Expected fixed Hindi recovery transcript after 2 consecutive empty replies'
        );
        assert.ok(
          h.sentPrompts.some((p) => p.includes(fixedLine)),
          'Expected fixed Hindi recovery prompt sent to Gemini'
        );
        assert.ok(logs.lines.some((l) => l.includes('action=fixed_hindi_recovery')));
      } finally {
        logs.restore();
        await h.session.stop('done', 'caller_ended');
      }
    });

    it('C4. Emergency chest-pain turn with empty reply logs [CRITICAL] and emits 108 guidance immediately', async () => {
      const h = await createTestSession();
      const logs = h.captureLogs();
      try {
        await h.session.start();
        await new Promise((r) => setTimeout(r, 15));
        h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है।');
        await h.sayCaller('मेरे सीने में बहुत दर्द हो रहा है');

        // Simulate Gemini returning an empty turn with NO audio on the emergency turn
        h.sendMsg({ serverContent: { turnComplete: true } } as LiveServerMessage);
        await new Promise((r) => setTimeout(r, 20));

        assert.ok(
          logs.lines.some((l) => l.includes('[CRITICAL] empty_reply_on_emergency_turn')),
          'Expected [CRITICAL] emergency empty reply log'
        );
        assert.ok(
          h.transport.getAgentTranscripts().some((t) => t.includes('108')),
          'Expected immediate 108 transcript on emergency empty reply'
        );
        assert.ok(
          h.sentPrompts.some((p) => p.includes('EMERGENCY RECOVERY') && p.includes('108')),
          'Expected immediate 108 recovery prompt sent to Gemini'
        );
      } finally {
        logs.restore();
        await h.session.stop('done', 'caller_ended');
      }
    });
  });
});
