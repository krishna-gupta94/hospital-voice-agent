import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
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
import {
  buildClosedDaySpokenMessage,
  findNextOpenDate,
  isDateClosed,
  resolveClosedDayForAppointment,
  sanitizeClosedDays,
} from '../../shared/closedDayGuard.ts';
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
import {
  buildEmergencyGuidanceLine,
  containsMedicalAdvice,
  detectEmergency,
  formatEmergencyNumberDigitByDigit,
} from './emergencyDetector.ts';
import { validateOutboundSpeech } from './outboundSpeechGuard.ts';
import { executeAgentTool } from './tools.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const TEST_NOW = new Date('2026-12-21T10:00:00+05:30'); // Mon 21 Dec 2026

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-prompt2',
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
    doctor_name: 'Dr. Rajesh Verma',
    specializations_text: 'General Physician, Fever, Cold',
    specialization_tags: ['general physician', 'fever', 'cold'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 5:00 PM',
    consultation_fee: '500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-2',
    code: '02',
    doctor_name: 'Dr. Meera Nair',
    specializations_text: 'General Medicine, Checkup',
    specialization_tags: ['general medicine', 'checkup'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '600',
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
    services: ['General Checkup', 'Emergency'],
    clinic_timings: '9:00 AM - 8:00 PM',
    address: 'Bareilly',
    human_callback_number: '9876500001',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 0,
    emergencyNumber: '9876543210',
    closedDays: [],
    updated_at: '2026-12-21T00:00:00.000Z',
    ...initialSettings,
  };
  const doctors: DoctorRecord[] = DOCTORS.map((d) => ({ ...d }));
  const appointments: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  let seq = 1;

  const repo: ClinicDataStore & {
    callLogs: CallLogRecord[];
    appointments: BookingRecord[];
  } = {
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
        date: date || '2026-12-21',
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
  return repo;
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
  emitEndCall(): void {
    this.endCallCb?.();
  }
}

interface FakeLiveHarness {
  sentPrompts: string[];
  emitServerMessage: (msg: LiveServerMessage) => void;
  session: VoiceAgentSession;
  transport: FakeAudioTransport;
  repo: ReturnType<typeof createInMemoryRepo>;
}

async function createVoiceHarness(
  initialSettings?: Partial<HospitalSettings>
): Promise<FakeLiveHarness> {
  const repo = createInMemoryRepo(initialSettings);
  const settings = await repo.getSettings();
  const transport = new FakeAudioTransport();
  const syncHub = new RealtimeSyncHub();
  const sentPrompts: string[] = [];
  const cbHolder: { onMsg: ((msg: LiveServerMessage) => void) | null } = { onMsg: null };

  const fakeLiveSession = {
    sendRealtimeInput() {},
    sendToolResponse() {},
    sendClientContent(payload: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) {
      const text = payload.turns?.[0]?.parts?.[0]?.text || '';
      sentPrompts.push(text);
    },
    close() {},
  } as unknown as Session;

  const session = new VoiceAgentSession({
    transport,
    config: createTestConfig(),
    repo,
    syncHook: new LocalOnlySyncHook(),
    syncHub,
    settings,
    now: TEST_NOW,
    liveConnectFn: async (params) => {
      cbHolder.onMsg = params.callbacks.onmessage;
      setTimeout(() => {
        params.callbacks.onopen?.();
        params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      }, 0);
      return fakeLiveSession;
    },
  });

  await session.start();
  // Mark initial greeting as spoken
  cbHolder.onMsg?.({
    serverContent: {
      outputTranscription: {
        text: 'नमस्ते, Rohilkhand में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?',
      },
      turnComplete: true,
    },
  } as LiveServerMessage);
  sentPrompts.length = 0;

  return {
    sentPrompts,
    emitServerMessage: (msg) => cbHolder.onMsg?.(msg),
    session,
    transport,
    repo,
  };
}

function sendCallerTurn(h: FakeLiveHarness, text: string): void {
  // Drive settled caller utterance directly through the live session pipeline
  (h.session as unknown as { processSettledCallerUtterance: (u: string) => void }).processSettledCallerUtterance(
    text
  );
}

describe('Prompt 2 of 3 — Emergency Detection & Closed-Day Guard', () => {
  it('1. Emergency detection catches all 6 required phrases + categories, ignores ordinary fever/cold, gives calm guidance + digit-by-digit repeat with NO medical advice', async () => {
    const requiredPhrases: Array<[string, string]> = [
      ['seene mein dard ho raha hai', 'heart'],
      ['accident ho gaya hai', 'trauma_accident'],
      ['gale mein kuch atak gaya hai', 'breathing_choking'],
      ['saanp ne kaat liya', 'poisoning_bites'],
      ['heart attack aaya hai', 'heart'],
      ['emergency hai, jaldi batao', 'general_emergency'],
    ];

    for (const [phrase, expectedCategory] of requiredPhrases) {
      const h = await createVoiceHarness({ emergencyNumber: '9876543210' });
      sendCallerTurn(h, phrase);

      assert.ok(h.sentPrompts.length >= 1, `Expected prompt for "${phrase}"`);
      const prompt = h.sentPrompts[h.sentPrompts.length - 1];
      assert.match(prompt, /EMERGENCY DETECTED/i);
      assert.match(prompt, /108/);
      assert.match(prompt, /9876543210/);
      assert.ok(
        prompt.includes(formatEmergencyNumberDigitByDigit('9876543210')),
        `Expected slow digit-by-digit repeat for "${phrase}"`
      );
      assert.match(prompt, /ये आपातकालीन स्थिति लग रही है/);

      // Ensure spoken guidance itself has ZERO medical advice
      const spokenLine = buildEmergencyGuidanceLine('9876543210', 'hindi');
      assert.equal(containsMedicalAdvice(spokenLine), false);
      assert.equal(containsMedicalAdvice(buildEmergencyGuidanceLine('9876543210', 'english')), false);

      // Speech guard must NOT block emergency guidance containing emergencyNumber
      const guardResult = validateOutboundSpeech({
        text: spokenLine,
        details: {
          intent: 'booking',
          name: '',
          age: '',
          phone: '',
          service: '',
          doctor_name: '',
          date: '',
          time: '',
          matchedBookingId: '',
          noShowReason: '',
          confirmed: false,
        },
        currentStep: 'name',
        stepQuestionsEmitted: new Set(),
        lockedFields: new Set(),
        confirmationLocked: false,
        hospitalEmergencyNumber: '9876543210',
        isEmergencyTurn: true,
      });
      assert.equal(guardResult.allowed, true);

      await h.session.stop('Test complete', 'caller_ended');
      const savedLog = h.repo.callLogs.find((c) => c.emergencyDetected);
      assert.ok(savedLog, `Expected call log marked emergencyDetected for "${phrase}"`);
      assert.equal(savedLog.emergencyDetected, true);
      assert.equal(savedLog.emergencyCategory, expectedCategory);
    }

    // Additional Devanagari / English category checks
    assert.equal(detectEmergency('लकवा मार गया मुंह टेढ़ा हो गया').category, 'stroke_brain');
    assert.equal(detectEmergency('खून रुक नहीं रहा है').category, 'bleeding');
    assert.equal(detectEmergency('प्रसव पीड़ा शुरू हो गई है').category, 'pregnancy');
    assert.equal(detectEmergency('मिर्गी का दौरा पड़ा है').category, 'fits');
    assert.equal(detectEmergency('जल गए हैं बहुत').category, 'burns');
    assert.equal(detectEmergency('बच्चा बेहोश है नीला पड़ गया').category, 'other_critical');

    // Ordinary symptoms must NOT trigger emergency flow
    for (const ordinary of [
      'mujhe bukhar aur sardi hai',
      'halka zukaam aur khansi hai',
      'mild stomach ache since morning',
      'daant mein halka dard hai',
      'routine checkup ke liye appointment chahiye',
    ]) {
      const r = detectEmergency(ordinary);
      assert.equal(r.detected, false, `False positive on "${ordinary}"`);
    }
  });

  it('2. Emergency mid-booking: caller gives name, then describes emergency -> guidance first; resuming keeps captured name without re-asking', async () => {
    const h = await createVoiceHarness({ emergencyNumber: '9911223344' });

    // Step 1: caller gives name
    sendCallerTurn(h, 'mera naam Krishna Gupta hai');
    const afterName = h.transport.events.filter((e) => e.type === 'details').pop();
    assert.equal(afterName?.type === 'details' ? afterName.details.name : '', 'Krishna Gupta');

    // Step 2: emergency hits mid-booking!
    h.sentPrompts.length = 0;
    sendCallerTurn(h, 'seene mein dard ho raha hai');
    assert.equal(h.sentPrompts.length, 1);
    assert.match(h.sentPrompts[0], /EMERGENCY DETECTED/);
    assert.match(h.sentPrompts[0], /9911223344/);
    assert.match(h.sentPrompts[0], /Do NOT ask any booking question/);

    // Step 3: caller still wants an appointment — name must stay captured (never re-asked!)
    h.sentPrompts.length = 0;
    sendCallerTurn(h, 'haan mujhe phir bhi appointment chahiye');
    const detailsEvents = h.transport.events.filter((e) => e.type === 'details');
    const latestDetails = detailsEvents[detailsEvents.length - 1];
    assert.equal(latestDetails?.type === 'details' ? latestDetails.details.name : '', 'Krishna Gupta');

    await h.session.stop('Test complete', 'caller_ended');
    const log = h.repo.callLogs[h.repo.callLogs.length - 1];
    assert.equal(log.emergencyDetected, true);
    assert.equal(log.emergencyCategory, 'heart');
  });

  it('3. Closed days: hospital-closed date refused with next open day; doctor leave refused with next day + alternative doctor; kal/parson resolve correctly', async () => {
    // Tomorrow (2026-12-22) is whole-hospital closed; 2026-12-23 is open!
    const h = await createVoiceHarness({
      closedDays: [
        { date: '2026-12-22', reason: 'Foundation Day' },
        { date: '2026-12-24', doctorCode: '01', reason: 'Conference' },
      ],
    });

    // Live session: caller asks for "kal" (2026-12-22)
    h.sentPrompts.length = 0;
    sendCallerTurn(h, 'kal ki appointment chahiye');
    assert.equal(h.sentPrompts.length, 1);
    assert.match(h.sentPrompts[0], /CLOSED DAY GUARD/);
    assert.match(h.sentPrompts[0], /कल अस्पताल बंद है/);
    assert.match(h.sentPrompts[0], /परसों/);

    // Caller accepts suggestion -> 2026-12-23 ("parson") is stored!
    sendCallerTurn(h, 'haan de do');
    const afterAccept = h.transport.events.filter((e) => e.type === 'details').pop();
    assert.equal(afterAccept?.type === 'details' ? afterAccept.details.date : '', '2026-12-23');

    await h.session.stop('Done', 'caller_ended');

    // Tool-level HARD GATE: whole-hospital closed day refused in save_booking
    const state = new CallCollectedState();
    state.applyToolPatch(
      {
        intent: 'booking',
        name: 'Rahul Sharma',
        age: '30',
        phone: '9876543210',
        service: 'Fever',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-22',
        time: '10:00 AM',
        confirmed: true,
      },
      { now: TEST_NOW }
    );
    const closedRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Rahul Sharma',
        age: 30,
        phone: '9876543210',
        service: 'Fever',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-22',
        time: '10:00 AM',
      },
      {
        settings: await h.repo.getSettings(),
        repo: h.repo,
        syncHook: new LocalOnlySyncHook(),
        mode: 'inbound',
        now: TEST_NOW,
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (d) => {
          state.applyToolPatch(d, { allowOverwriteLocked: true, now: TEST_NOW });
        },
      }
    );
    assert.equal(closedRes.response.ok, false);
    assert.equal(closedRes.response.closed_day, true);
    assert.equal(closedRes.response.scope, 'hospital');
    assert.equal(closedRes.response.next_open_date, '2026-12-23');
    assert.equal(h.repo.appointments.length, 0);

    // Tool-level HARD GATE: doctor on leave (2026-12-24, Dr. Rajesh Verma code 01) refused & offers Dr. Meera Nair
    state.applyToolPatch(
      { date: '2026-12-24', confirmed: true },
      { allowOverwriteLocked: true, now: TEST_NOW }
    );
    const leaveRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Rahul Sharma',
        age: 30,
        phone: '9876543210',
        service: 'Fever',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-24',
        time: '10:00 AM',
      },
      {
        settings: await h.repo.getSettings(),
        repo: h.repo,
        syncHook: new LocalOnlySyncHook(),
        mode: 'inbound',
        now: TEST_NOW,
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (d) => {
          state.applyToolPatch(d, { allowOverwriteLocked: true, now: TEST_NOW });
        },
      }
    );
    assert.equal(leaveRes.response.ok, false);
    assert.equal(leaveRes.response.closed_day, true);
    assert.equal(leaveRes.response.scope, 'doctor');
    assert.equal(leaveRes.response.next_open_date, '2026-12-25');
    assert.equal(leaveRes.response.alternative_doctor_available_that_day, 'Dr. Meera Nair');
    assert.equal(h.repo.appointments.length, 0);

    // Pure helper checks for multi-day closure skip
    const closed = [{ date: '2026-12-22' }, { date: '2026-12-23' }];
    assert.equal(findNextOpenDate('2026-12-22', closed), '2026-12-24');
    assert.equal(isDateClosed('2026-12-22', closed).closed, true);
    assert.match(
      buildClosedDaySpokenMessage({
        closedDateIso: '2026-12-22',
        nextOpenDateIso: '2026-12-23',
        scope: 'hospital',
        language: 'hindi',
        now: TEST_NOW,
      }),
      /कल अस्पताल बंद है। क्या मैं परसों का समय दे दूँ\?/
    );
  });

  it('4. Closed-day change takes effect on the next call without restart (add -> refused; remove -> works)', async () => {
    const repo = createInMemoryRepo({ closedDays: [] });

    // Add closed day 2026-12-26 live
    await repo.updateSettings({
      closedDays: [{ date: '2026-12-26', reason: 'Maintenance' }],
    });

    const makeCtx = async () => {
      const state = new CallCollectedState();
      state.applyToolPatch({
        intent: 'booking',
        name: 'Amit Kumar',
        age: '29',
        phone: '9811112222',
        service: 'Checkup',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-26',
        time: '11:00 AM',
        confirmed: true,
      });
      const currentSettings = await repo.getSettings();
      return {
        state,
        ctx: {
          settings: currentSettings,
          repo,
          syncHook: new LocalOnlySyncHook(),
          mode: 'inbound' as const,
          now: TEST_NOW,
          getTranscript: () => [],
          getDetails: () => state.getDetails(),
          setDetails: (d: Parameters<CallCollectedState['applyToolPatch']>[0]) => {
            state.applyToolPatch(d, { allowOverwriteLocked: true });
          },
        },
      };
    };

    // Call 1 while closed -> REFUSED
    const c1 = await makeCtx();
    const res1 = await executeAgentTool(
      'save_booking',
      {
        name: 'Amit Kumar',
        age: 29,
        phone: '9811112222',
        service: 'Checkup',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-26',
        time: '11:00 AM',
      },
      c1.ctx
    );
    assert.equal(res1.response.ok, false);
    assert.equal(res1.response.closed_day, true);
    assert.equal(repo.appointments.length, 0);

    // Remove closed day live (no restart!)
    await repo.updateSettings({ closedDays: [] });

    // Call 2 after removal -> WORKS!
    const c2 = await makeCtx();
    const res2 = await executeAgentTool(
      'save_booking',
      {
        name: 'Amit Kumar',
        age: 29,
        phone: '9811112222',
        service: 'Checkup',
        doctor_name: 'Dr. Rajesh Verma',
        date: '2026-12-26',
        time: '11:00 AM',
      },
      c2.ctx
    );
    assert.equal(res2.response.ok, true);
    assert.equal(repo.appointments.length, 1);
  });

  it('5. Existing appointments on a newly closed day are flagged in admin, NOT cancelled', async () => {
    const repo = createInMemoryRepo({ closedDays: [] });
    const created = (
      await repo.createAppointment({
        patient_name: 'Existing Patient',
        age: 35,
        phone: '9822223333',
        service_or_problem: 'Checkup',
        doctor_name: 'Dr. Rajesh Verma',
        appointment_date: '2026-12-28',
        appointment_time: '10:30 AM',
      })
    ).booking!;
    assert.equal(created.status, 'booked');

    // Admin marks Dr. Rajesh Verma on leave on 2026-12-28
    const afterLeave = await repo.updateSettings({
      closedDays: [{ date: '2026-12-28', doctorCode: '01', reason: 'Personal Leave' }],
    });
    const flagLeave = resolveClosedDayForAppointment(created, afterLeave, DOCTORS);
    assert.equal(flagLeave.closed, true);
    assert.equal(flagLeave.scope, 'doctor');
    assert.equal(flagLeave.entry?.reason, 'Personal Leave');
    assert.equal((await repo.getAppointmentById(created.id))?.status, 'booked');

    // Other doctor on same day is NOT flagged
    const otherDocAppt = (
      await repo.createAppointment({
        patient_name: 'Other Doc Patient',
        age: 40,
        phone: '9822223344',
        service_or_problem: 'Checkup',
        doctor_name: 'Dr. Meera Nair',
        appointment_date: '2026-12-28',
        appointment_time: '11:00 AM',
      })
    ).booking!;
    assert.equal(
      resolveClosedDayForAppointment(otherDocAppt, afterLeave, DOCTORS).closed,
      false
    );

    // Whole-hospital closed flags BOTH doctors, still NOT cancelled
    const afterHoliday = await repo.updateSettings({
      closedDays: [{ date: '2026-12-28', reason: 'Public Holiday' }],
    });
    assert.equal(
      resolveClosedDayForAppointment(created, afterHoliday, DOCTORS).scope,
      'hospital'
    );
    assert.equal(
      resolveClosedDayForAppointment(otherDocAppt, afterHoliday, DOCTORS).scope,
      'hospital'
    );
    assert.equal((await repo.getAppointmentById(created.id))?.status, 'booked');
    assert.equal((await repo.getAppointmentById(otherDocAppt.id))?.status, 'booked');
  });
});
