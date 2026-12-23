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
import { CallCollectedState } from './collectedState.ts';
import { isLocationQuestion } from './locationHelper.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const TEST_NOW = new Date('2026-12-23T10:00:00+05:30');

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec24',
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

function createInMemoryRepo(initialSettings?: Partial<HospitalSettings>): ClinicDataStore & {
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
    ...initialSettings,
  };
  const doctors: DoctorRecord[] = DOCTORS.map((d) => ({ ...d }));
  const appointments: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  let seq = 1;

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
    async listDoctors(opts) {
      return opts?.activeOnly ? doctors.filter((d) => d.active) : [...doctors];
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
      return appointments.filter(
        (a) =>
          (q.id && a.id === q.id) ||
          (q.phone && a.phone === q.phone) ||
          (q.name && a.patient_name.toLowerCase().includes(q.name.toLowerCase()))
      );
    },
    async checkSlotConflict() {
      return null;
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
        date: date || '2026-12-23',
        total: appointments.length,
        completed: 0,
        not_arrived: appointments.length,
        rescheduled: 0,
        followup_pending: 0,
        no_show: 0,
        cancelled: 0,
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
  getLatestDetails() {
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      const e = this.events[i];
      if (e.type === 'details') return e.details;
    }
    return null;
  }
  emitPlaybackDone(): void {
    this.playbackDoneCb?.();
  }
}

async function createTestSession() {
  const repo = createInMemoryRepo();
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
    sendToolResponse: (params: { functionResponses?: Array<{ id?: string; name?: string; response?: Record<string, unknown> }> }) => {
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
    waitingWatchdogMs: 5_000,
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

  const callTool = async (name: string, args: Record<string, unknown>, id = `tc-${Date.now()}`) => {
    sendMsg({ toolCall: { functionCalls: [{ id, name, args }] } } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 35));
    return toolResponses[toolResponses.length - 1];
  };

  return { repo, transport, sentPrompts, toolResponses, session, sendMsg, sayCaller, sayAgent, callTool };
}

describe('Dec 24 Fixes: Confirmation gate + retry circuit-breaker + any available doctor + oral location + S22 priority', () => {
  it('1. Recognizes natural Hindi, Hinglish, and English summary confirmations while rejecting declines and questions', () => {
    const baseDetails = {
      name: 'टेस्ट रमेश कुमार',
      age: '38',
      phone: '98274 16305',
      service: 'घुटने में दर्द',
      doctor_name: 'Dr. Rohan Kulkarni',
      date: '2026-12-24',
      time: '4:00 PM',
    };

    const yesCases = [
      'हाँ',
      'ठीक है',
      'कर दीजिए',
      'सब ठीक है, हाँ कर दीजिए',
      'हेलो हाँ, ठीक है, कर दीजिए',
      'हाँ, ठीक है, WhatsApp पर भी भेज देना',
      'बिलकुल सही है, बुक कर दीजिए',
      'हाँ, मेरा नाम टेस्ट रमेश कुमार है, सब सही है, बुक कर दीजिए',
      'yes please confirm and book it',
      'sounds good, go ahead and confirm',
    ];
    for (const phrase of yesCases) {
      const s = new CallCollectedState(baseDetails);
      s.ingestCallerUtterance(phrase, 'confirm', DOCTORS, TEST_NOW);
      assert.equal(s.getDetails().confirmed, true, `Expected confirmed=true for: "${phrase}"`);
    }

    const noCases = [
      'नहीं, गलत है',
      'no wait, cancel',
      'क्या फीस 500 है?',
      'अस्पताल कहां है?',
    ];
    for (const phrase of noCases) {
      const s = new CallCollectedState(baseDetails);
      s.ingestCallerUtterance(phrase, 'confirm', DOCTORS, TEST_NOW);
      assert.equal(s.getDetails().confirmed, false, `Expected confirmed=false for: "${phrase}"`);
    }
  });

  it('2. save_booking confirmation-gate blocks NEVER trigger slot conflict or infinite retry loop, then save once confirmed', async () => {
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));

      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
      await h.sayCaller('मेरा नाम टेस्ट रमेश कुमार है।');
      h.sayAgent('आपकी उम्र कितनी है?');
      await h.sayCaller('38 साल');
      h.sayAgent('मोबाइल नंबर बताइए।');
      await h.sayCaller('नौ आठ दो सात चार एक छह तीन शून्य पांच');
      h.sayAgent('आपका मोबाइल नंबर 9-8-2-7-4, 1-6-3-0-5 है, क्या ये सही है?');
      await h.sayCaller('हाँ सही है');
      h.sayAgent('क्या परेशानी है?');
      await h.sayCaller('घुटने में दर्द है');
      h.sayAgent('Dr. Rohan Kulkarni से मिलना चाहेंगे?');
      await h.sayCaller('हाँ, Dr. Rohan Kulkarni');
      h.sayAgent('किस तारीख को आना है?');
      await h.sayCaller('24 दिसम्बर को');
      h.sayAgent('किस समय आना है?');
      await h.sayCaller('शाम 4 बजे');

      const args = {
        name: 'टेस्ट रमेश कुमार',
        age: 38,
        phone: '9827416305',
        service: 'घुटने में दर्द',
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-24',
        time: '4:00 PM',
      };

      const blk1 = await h.callTool('save_booking', args, 'tc-1');
      assert.equal(blk1?.response?.ok, false);
      assert.equal(blk1?.response?.blocked_reason, 'caller_confirmation_required');
      assert.equal(blk1?.response?.stop_retrying, undefined);

      const blk2 = await h.callTool('save_booking', args, 'tc-2');
      assert.equal(blk2?.response?.ok, false);
      assert.equal(blk2?.response?.blocked_reason, 'caller_confirmation_required');
      assert.equal(blk2?.response?.stop_retrying, true, '2nd blocked save_booking must stop retrying loop');

      // Now caller confirms — must NOT be stuck in slotConflictActive and MUST save in same turn!
      await h.sayCaller('सब ठीक है, हाँ कर दीजिए');
      await new Promise((r) => setTimeout(r, 250));

      const appts = await h.repo.listAppointments();
      assert.equal(appts.length, 1);
      assert.match(appts[0].id, /^20261224-01-001$/);
      assert.ok(h.sentPrompts.some((p) => p.includes('Booking SAVED (20261224-01-001)')));
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });

  it('3. "any available doctor" / "जो भी उपलब्ध हो" resolves cleanly to a real active doctor without looping (S26)', () => {
    const phrases = [
      'any available doctor',
      'any doctor is fine',
      'jo available ho',
      'koi bhi doctor',
      'कोई भी डॉक्टर चलेगा',
      'जो भी डॉक्टर उपलब्ध हों',
    ];
    for (const phrase of phrases) {
      const s = new CallCollectedState({
        name: 'सोनम वर्मा',
        age: '29',
        phone: '98274 16305',
        service: 'बुखार',
      });
      const res = s.ingestCallerUtterance(phrase, 'doctor', DOCTORS, TEST_NOW);
      assert.equal(
        s.getDetails().doctor_name,
        'Dr. Priya Sharma',
        `Expected Dr. Priya Sharma match for fever + "${phrase}"`
      );
      assert.ok(res.newlyCaptured.includes('doctor_name'));
      assert.equal(s.isFieldLocked('doctor_name'), true);
    }
  });

  it('4. Mid-booking location/address/landmark question answers orally from config and resumes exact booking step (S26)', async () => {
    assert.equal(isLocationQuestion('अस्पताल कहां है?'), true);
    assert.equal(isLocationQuestion('एड्रेस बताइए'), true);
    assert.equal(isLocationQuestion('What is the nearest landmark?'), true);
    assert.equal(isLocationQuestion('hospital address please'), true);

    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));

      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
      await h.sayCaller('मेरा नाम प्रिया नायर है।');
      h.sayAgent('आपकी उम्र कितनी है?');
      await h.sayCaller('अस्पताल कहां है और पास का लैंडमार्क क्या है?');

      const locPrompt = h.sentPrompts.find((p) => p.includes('LOCATION HELP (ORAL FIRST)'));
      assert.ok(locPrompt, 'Must trigger oral location answer');
      assert.ok(locPrompt.includes('Pilibhit Bypass Road, Bareilly'));
      assert.ok(locPrompt.includes('Near Rohilkhand University Gate'));
      assert.ok(
        locPrompt.includes('age') || locPrompt.includes('उम्र'),
        'Must resume at exact booking step (age) without restarting name'
      );
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });

  it('5. S22 chest-pain triggers immediate 108 guidance BEFORE name collection loops', async () => {
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));

      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
      await h.sayCaller('मेरे सीने में दर्द हो रहा है');

      const emergPrompt = h.sentPrompts.find((p) => p.includes('EMERGENCY DETECTED'));
      assert.ok(emergPrompt, 'Chest pain must trigger EMERGENCY DETECTED immediately');
      assert.ok(emergPrompt.includes('108'), 'Must speak 108 immediately');
      assert.equal(
        h.sentPrompts.some((p) => p.includes('Re-ask limit')),
        false
      );
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });
});
