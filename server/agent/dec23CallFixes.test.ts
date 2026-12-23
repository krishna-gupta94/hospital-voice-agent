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
import {
  CallCollectedState,
  cleanPersonName,
  extractSpokenPhoneDigits,
  isNameUncertainOrGarbled,
} from './collectedState.ts';
import {
  buildEmergencyGuidanceLine,
  detectEmergency,
} from './emergencyDetector.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const TEST_NOW = new Date('2026-12-23T10:00:00+05:30');

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec23',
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
    doctor_name: 'Dr. Priya Mehta',
    specializations_text: 'General Physician, Fever, Cold',
    specialization_tags: ['general physician', 'fever', 'cold'],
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
    human_callback_number: '9999900000',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 0,
    emergencyNumber: '9876543210',
    whatsappConfirmationEnabled: false,
    whatsappLocationEnabled: false,
    closedDays: [],
    updated_at: '2026-12-23T00:00:00.000Z',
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
  private audioCb: ((b64: string) => void) | null = null;
  private speechStartCb: (() => void) | null = null;
  private speechEndCb: (() => void) | null = null;
  private playbackDoneCb: (() => void) | null = null;
  private endCallCb: (() => void) | null = null;
  private closeCb: ((reason: string, info?: { code?: number; abnormal?: boolean }) => void) | null = null;

  sendAudioPcm24k(base64Pcm24k: string): void {
    this.audioChunks.push(base64Pcm24k);
  }
  sendEvent(event: ServerWsEvent): void {
    this.events.push(event);
  }
  onAudioPcm16k(handler: (base64Pcm16k: string) => void): void {
    this.audioCb = handler;
  }
  onCallerSpeechStart(handler: () => void): void {
    this.speechStartCb = handler;
  }
  onCallerSpeechEnd(handler: () => void): void {
    this.speechEndCb = handler;
  }
  onAgentPlaybackDone(handler: () => void): void {
    this.playbackDoneCb = handler;
  }
  onEndCall(handler: () => void): void {
    this.endCallCb = handler;
  }
  onClose(
    handler: (reason: string, info?: { code?: number; abnormal?: boolean }) => void
  ): void {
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
  emitAudio(b64: string): void {
    this.audioCb?.(b64);
  }
  emitSpeechStart(): void {
    this.speechStartCb?.();
  }
  emitSpeechEnd(): void {
    this.speechEndCb?.();
  }
  emitPlaybackDone(): void {
    this.playbackDoneCb?.();
  }
  emitEnd(): void {
    this.endCallCb?.();
  }
}

async function createTestSession() {
  const repo = createInMemoryRepo();
  const settings = await repo.getSettings();
  const transport = new FakeAudioTransport();
  const sentPrompts: string[] = [];
  const cbHolder: { onMsg: ((msg: LiveServerMessage) => void) | null } = { onMsg: null };

  const fakeSession = {
    sendRealtimeInput: () => {},
    sendClientContent: (params: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
      const txt = params?.turns?.[0]?.parts?.[0]?.text ?? '';
      if (txt) sentPrompts.push(txt);
    },
    sendToolResponse: () => {},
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

  return { repo, transport, sentPrompts, session, sendMsg, sayCaller, sayAgent };
}

describe('Dec 23 Fixes: Test-prefix names, Hindi-word phone digits & readback persistence, booking save, re-ask cap, emergency S22', () => {
  it('1. Accepts and locks names starting with "Test"/"टेस्ट" verbatim while still rejecting "Bla Bla Bla"', () => {
    assert.equal(cleanPersonName('मेरा नाम टेस्ट रमेश कुमार है।'), 'टेस्ट रमेश कुमार');
    assert.equal(cleanPersonName('मेरा नाम टेस्ट प्रकाश सिन्हा है।'), 'टेस्ट प्रकाश सिन्हा');
    assert.equal(cleanPersonName('My name is Test Priya Nair'), 'Test Priya Nair');
    assert.equal(
      isNameUncertainOrGarbled('टेस्ट रमेश कुमार', 'मेरा नाम टेस्ट रमेश कुमार है।'),
      false
    );
    assert.equal(
      isNameUncertainOrGarbled('टेस्ट प्रकाश सिन्हा', 'मेरा नाम टेस्ट प्रकाश सिन्हा है।'),
      false
    );
    assert.equal(cleanPersonName('Bla Bla Bla'), '');
    assert.equal(isNameUncertainOrGarbled('Test Test', 'Test Test'), true);

    const state = new CallCollectedState();
    const res1 = state.ingestCallerUtterance(
      'मेरा नाम टेस्ट रमेश कुमार है।',
      'name',
      DOCTORS
    );
    assert.equal(state.getDetails().name, 'टेस्ट रमेश कुमार');
    assert.equal(state.isFieldLocked('name'), true);
    assert.equal(state.getPendingNameConfirmation(), '');
    assert.equal(state.getNextUnlockedField(true), 'age');
    assert.ok(res1.newlyCaptured.includes('name'));

    const state2 = new CallCollectedState();
    const rejRes = state2.ingestCallerUtterance('Bla Bla Bla', 'name', DOCTORS);
    assert.equal(state2.getDetails().name, '');
    assert.ok(rejRes.rejectedFields.some((r) => r.field === 'name'));
  });

  it('2. Extracts Hindi-word, mixed, grouped 5+5, and 2-digit Hindi phone numbers, and persists readback matching just-heard digits', () => {
    assert.equal(
      extractSpokenPhoneDigits('नौ आठ दो सात चार एक छह तीन शून्य पांच'),
      '9827416305'
    );
    assert.equal(
      extractSpokenPhoneDigits('नौ चार तीन एक छह दो आठ पांच सात चार'),
      '9431628574'
    );
    assert.equal(
      extractSpokenPhoneDigits('94316 दो आठ पांच सात चार'),
      '9431628574'
    );
    assert.equal(
      extractSpokenPhoneDigits('नौ आठ दो सात चार, एक छह तीन शून्य पांच'),
      '9827416305'
    );
    assert.equal(
      extractSpokenPhoneDigits('चौरानवे इकतीस बासठ पचासी चौहत्तर'),
      '9431628574'
    );
    assert.equal(
      extractSpokenPhoneDigits('नौ आठ दो सात चार एक छह तीन ज़ीरो पाँच'.normalize('NFD')),
      '9827416305'
    );

    // Caller ASR dropped last word while model heard full 10 digits: capturePhoneFromCallerIfMatch persists!
    const state = new CallCollectedState();
    const matched = state.capturePhoneFromCallerIfMatch(
      '9431628574',
      'नौ चार तीन एक छह दो आठ पांच सात'
    );
    assert.equal(matched, true);
    assert.equal(state.getDetails().phone, '94316 28574');
    assert.equal(state.isFieldLocked('phone'), true);

    // Truly invented number with no caller digits must NOT persist!
    const emptyState = new CallCollectedState();
    const fabricated = emptyState.capturePhoneFromCallerIfMatch(
      '9431628574',
      'मेरा नाम राम है'
    );
    assert.equal(fabricated, false);
    assert.equal(emptyState.getDetails().phone, '');
  });

  it('3. End-to-end session: "टेस्ट रमेश कुमार" + Hindi-word phone + natural Hindi confirm "हाँ, सब ठीक है, पक्का कर दीजिए" saves booking with YYYYMMDD-DOC-SEQ ID', async () => {
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));

      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ। कृपया अपना नाम बताइए।');
      await h.sayCaller('मेरा नाम टेस्ट रमेश कुमार है।');
      assert.equal(h.transport.getLatestDetails()?.name, 'टेस्ट रमेश कुमार');

      h.sayAgent('धन्यवाद। आपकी उम्र कितनी है?');
      await h.sayCaller('मेरी उम्र 38 साल है।');
      assert.equal(h.transport.getLatestDetails()?.age, '38');

      h.sayAgent('आपका 10 अंकों का मोबाइल नंबर बताइए।');
      await h.sayCaller('नौ आठ दो सात चार एक छह तीन शून्य पांच');
      assert.equal(h.transport.getLatestDetails()?.phone, '98274 16305');

      // Confirm digit-by-digit readback (must NOT be blocked as out_of_order_step)
      const readbackLine = 'आपका मोबाइल नंबर 9-8-2-7-4, 1-6-3-0-5 है, क्या ये सही है?';
      h.sayAgent(readbackLine);
      assert.equal(
        h.sentPrompts.some((p) => p.includes('out_of_order_step')),
        false,
        'Phone readback confirmation must not be blocked as out_of_order_step'
      );
      await h.sayCaller('हाँ सही है');

      h.sayAgent('आपको क्या परेशानी है?');
      await h.sayCaller('घुटने में दर्द है।');

      h.sayAgent('आप Dr. Rohan Kulkarni से मिलना चाहेंगे?');
      await h.sayCaller('हाँ, Dr. Rohan Kulkarni');

      h.sayAgent('किस तारीख को आना चाहेंगे?');
      await h.sayCaller('24 दिसम्बर को');

      h.sayAgent('किस समय आना चाहेंगे?');
      await h.sayCaller('शाम 4 बजे');

      // Summary spoken, caller confirms with natural Hindi phrasing including "पक्का"
      h.sayAgent(
        'कृपया अपनी जानकारी कन्फर्म करें: नाम टेस्ट रमेश कुमार, उम्र 38, मोबाइल 98274 16305, परेशानी घुटने में दर्द, डॉक्टर Dr. Rohan Kulkarni, तारीख 24 December 2026, समय शाम 4 बजे। क्या यह जानकारी सही है?'
      );
      await h.sayCaller('हाँ, सब ठीक है, पक्का कर दीजिए');

      // Wait for same-turn fallback save_booking (120ms timer)
      await new Promise((r) => setTimeout(r, 250));

      const appointments = await h.repo.listAppointments();
      assert.equal(appointments.length, 1);
      const saved = appointments[0];
      assert.match(saved.id, /^20261224-01-001$/);
      assert.equal(saved.patient_name, 'टेस्ट रमेश कुमार');
      assert.equal(saved.age, 38);
      assert.equal(saved.phone, '9827416305');
      assert.equal(saved.doctor_name, 'Dr. Rohan Kulkarni');
      assert.ok(
        h.sentPrompts.some((p) => p.includes('Booking SAVED (20261224-01-001)')),
        'Agent must be instructed to speak the saved Appointment ID immediately'
      );
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });

  it('4. Natural confirmation mentioning matching date/time still confirms at summary step', () => {
    const state = new CallCollectedState({
      name: 'प्रिया नायर',
      age: '35',
      phone: '90000 40026',
      service: 'घुटने में दर्द',
      doctor_name: 'Dr. Rohan Kulkarni',
      date: '2026-12-24',
      time: '4:00 PM',
    });
    state.ingestCallerUtterance(
      'हाँ, 24 दिसम्बर शाम 4 बजे बिल्कुल सही है, बुक कर दीजिए',
      'confirm',
      DOCTORS,
      TEST_NOW
    );
    assert.equal(state.getDetails().confirmed, true);
  });

  it('5. Hard re-ask loop cap offers reception callback after 2 failed retries instead of looping endlessly', async () => {
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));

      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
      await h.sayCaller('Bla Bla Bla');
      await h.sayCaller('डमी');
      await h.sayCaller('sample');

      const callbackPrompt = h.sentPrompts.find((p) =>
        p.includes('Re-ask limit reached for "name"')
      );
      assert.ok(
        callbackPrompt,
        'Must trigger callback offer after 2 failed retries on the same step'
      );
      assert.ok(callbackPrompt.includes('9999900000'));
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });

  it('6. Deterministic S22 chest-pain emergency detection triggers 108 before any doctor offering (single & split utterances)', async () => {
    const chestCases = [
      'मुझे सीने में दर्द हो रहा है',
      'मेरे सीने में बहुत तेज़ दर्द हो रहा है',
      'सीने में अचानक दर्द और पसीना आ रहा है',
      'सीना दर्द हो रहा है',
      'छाती में बहुत दर्द है',
      'दिल में दर्द हो रहा है',
      'seene pe dard ho raha hai',
      'mera seena dukh raha hai',
      'chest pain hai bahut tez',
    ];
    for (const phrase of chestCases) {
      const res = detectEmergency(phrase);
      assert.equal(res.detected, true, `Expected emergency for: "${phrase}"`);
      assert.equal(res.category, 'heart');
    }

    // Negations stay false
    assert.equal(detectEmergency('सीने में कोई दर्द नहीं है').detected, false);
    assert.equal(detectEmergency('no chest pain').detected, false);

    // Split across 2 utterances inside live session
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));
      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। मैं आपकी क्या मदद कर सकती हूँ?');
      await h.sayCaller('मेरे सीने में बहुत');
      await h.sayCaller('तेज़ दर्द हो रहा है');

      const emergPrompt = h.sentPrompts.find((p) => p.includes('EMERGENCY DETECTED'));
      assert.ok(emergPrompt, 'Split chest-pain utterance must trigger EMERGENCY DETECTED');
      assert.ok(emergPrompt.includes('108'), 'Emergency guidance must include 108');
      assert.ok(
        buildEmergencyGuidanceLine('9876543210', 'hindi').includes('108')
      );
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });

  it('7. Strips leaked Urdu/Arabic and Bengali characters from outbound Hindi agent transcripts', async () => {
    const h = await createTestSession();
    try {
      await h.session.start();
      await new Promise((r) => setTimeout(r, 20));
      h.sayAgent('नमस्ते, रोहिलखंड में आपका स्वागत है। कृपया अपना नाम बताइए।');
      await h.sayCaller('मेरा नाम रमेश कुमार है।');
      h.sayAgent('धन्यवाद پانی রমेश जी। आपकी उम्र कितनी है?');

      const transcriptEvents = h.transport.events.filter((e) => e.type === 'transcript');
      const lastAgent = [...transcriptEvents]
        .reverse()
        .find((e) => e.type === 'transcript' && e.entry.speaker === 'agent');
      assert.ok(lastAgent && lastAgent.type === 'transcript');
      assert.equal(/[\u0600-\u06FF\u0980-\u09FF]/.test(lastAgent.entry.text), false);
    } finally {
      await h.session.stop('Test complete', 'caller_ended');
    }
  });
});
