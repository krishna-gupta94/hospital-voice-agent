import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  BookingStatus,
  CallLogRecord,
  CouponRecord,
  DashboardCounts,
  DoctorRecord,
  FollowupCallTask,
  FollowupTaskStatus,
  FollowupTrigger,
  HospitalSettings,
  ServerWsEvent,
  WhatsAppFlowType,
  WhatsAppMessageRecord,
  WhatsAppOptOutRecord,
} from '../../shared/types.ts';
import { sanitizeClosedDays } from '../../shared/closedDayGuard.ts';
import type { AppConfig, WhatsAppConfig } from '../config/env.ts';
import type {
  ClinicDataStore,
  CreateAppointmentInput,
  CreateDoctorInput,
  UpdateDoctorInput,
  UpdateHospitalSettingsInput,
} from '../db/clinicRepository.ts';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import type {
  WhatsAppSender,
  WhatsAppSendResult,
} from '../integrations/whatsapp/whatsappClient.ts';
import {
  buildLocationTemplatePayload,
  buildMetaTemplateSubmissionCatalog,
  WHATSAPP_TEMPLATE_NAMES,
} from '../integrations/whatsapp/templates.ts';
import { WhatsAppService } from '../integrations/whatsapp/whatsappService.ts';
import type { WhatsAppStore } from '../integrations/whatsapp/whatsappStore.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import {
  buildLocationConsentLine,
  buildLocationSentLine,
  buildOralLocationLine,
  hasValidCoordinates,
  isLocationPhoneRequest,
  isLocationQuestion,
} from './locationHelper.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const TEST_NOW = new Date('2026-12-21T10:00:00+05:30');

function createWhatsAppConfig(enabled = true): WhatsAppConfig {
  return {
    enabled,
    phoneNumberId: enabled ? '1234567890' : '',
    accessToken: enabled ? 'test-access-token' : '',
    verifyToken: enabled ? 'test-verify-token' : '',
    appSecret: '',
    apiVersion: 'v21.0',
    reviewTemplateCategory: 'UTILITY',
  };
}

function createTestConfig(waEnabled = true): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-prompt3',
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
    whatsapp: createWhatsAppConfig(waEnabled),
    timezone: 'Asia/Kolkata',
  };
}

const DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    code: '01',
    doctor_name: 'Dr. Rajesh Verma',
    specializations_text: 'General Physician, Fever',
    specialization_tags: ['general physician', 'fever'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 5:00 PM',
    consultation_fee: '500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createInMemoryRepo(initialSettings?: Partial<HospitalSettings>): ClinicDataStore {
  let settings: HospitalSettings = {
    hospital_name: 'Rohilkhand Hospital',
    hospital_type: 'hospital',
    services: ['General Checkup'],
    clinic_timings: '9:00 AM - 8:00 PM',
    address: 'Civil Lines, Bareilly',
    hospitalAddress: 'Civil Lines, Bareilly',
    hospitalLandmark: 'Ayub Khan Chauraha',
    hospitalLatitude: 28.367,
    hospitalLongitude: 79.4304,
    googleMapsLink: 'https://maps.app.goo.gl/rohilkhand-test',
    whatsappLocationEnabled: true,
    human_callback_number: '9876500001',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 0,
    updated_at: '2026-12-21T00:00:00.000Z',
    ...initialSettings,
  };
  const appointments: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];

  return {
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
      return { ...settings };
    },
    async listDoctors(opts) {
      return opts?.activeOnly ? DOCTORS.filter((d) => d.active) : [...DOCTORS];
    },
    async getDoctorById(id) {
      return DOCTORS.find((d) => d.id === id) ?? null;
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
      return [...DOCTORS];
    },
    async findDoctorByName(name) {
      return DOCTORS.find((d) => d.doctor_name.toLowerCase().includes(name.toLowerCase())) ?? null;
    },
    async listAppointments() {
      return [...appointments];
    },
    async getAppointmentById(id) {
      return appointments.find((a) => a.id === id) ?? null;
    },
    async findAppointments() {
      return [...appointments];
    },
    async checkSlotConflict() {
      return null;
    },
    async createAppointment(input: CreateAppointmentInput) {
      const booking: BookingRecord = {
        id: input.id || '20261221-01-001',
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
    async rescheduleAppointment() {
      return { notFound: true };
    },
    async updateAppointmentStatus(_id: string, _status: BookingStatus) {
      return null;
    },
    async cancelAppointment() {
      return null;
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
}

class InMemoryWhatsAppStore implements WhatsAppStore {
  messages: WhatsAppMessageRecord[] = [];
  optOuts = new Map<string, WhatsAppOptOutRecord>();
  coupons = new Map<string, CouponRecord>();

  async createMessage(record: WhatsAppMessageRecord) {
    this.messages.push({ ...record });
    return record;
  }
  async updateMessage(id: string, patch: Partial<WhatsAppMessageRecord>) {
    const idx = this.messages.findIndex((m) => m.id === id);
    if (idx < 0) return null;
    this.messages[idx] = { ...this.messages[idx], ...patch };
    return { ...this.messages[idx] };
  }
  async findMessageById(id: string) {
    const found = this.messages.find((m) => m.id === id);
    return found ? { ...found } : null;
  }
  async findMessageByProviderId(providerMessageId: string) {
    const found = this.messages.find((m) => m.providerMessageId === providerMessageId);
    return found ? { ...found } : null;
  }
  async listMessages(options?: {
    limit?: number;
    appointmentId?: string;
    flowType?: WhatsAppFlowType;
  }) {
    let rows = [...this.messages];
    if (options?.appointmentId) rows = rows.filter((m) => m.appointmentId === options.appointmentId);
    if (options?.flowType) rows = rows.filter((m) => m.flowType === options.flowType);
    rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows.slice(0, options?.limit ?? 150);
  }
  async findDueScheduledMessages(nowIso: string) {
    return this.messages.filter(
      (m) => m.status === 'pending' && m.scheduledFor && m.scheduledFor <= nowIso
    );
  }
  async cancelPendingMessagesForAppointment(appointmentId: string, flowTypes: WhatsAppFlowType[]) {
    let count = 0;
    for (const m of this.messages) {
      if (m.appointmentId === appointmentId && flowTypes.includes(m.flowType) && m.status === 'pending') {
        m.status = 'cancelled';
        count += 1;
      }
    }
    return count;
  }
  async countDoctorNoticesOnDate(): Promise<{
    count: number;
    lastNoticeAt: string | null;
    lastNoticeType: 'late' | 'absent' | null;
  }> {
    return { count: 0, lastNoticeAt: null, lastNoticeType: null };
  }
  async upsertOptOut(record: WhatsAppOptOutRecord) {
    this.optOuts.set(record.phone, { ...record });
    return { ...record };
  }
  async isOptedOut(phone: string) {
    const clean = phone.replace(/\D/g, '').slice(-10);
    return this.optOuts.has(clean);
  }
  async listOptOuts() {
    return [...this.optOuts.values()];
  }
  async listOptedOutPhonesSet() {
    return new Set(this.optOuts.keys());
  }
  async createCoupon(record: CouponRecord) {
    this.coupons.set(record.code, { ...record });
    return record;
  }
  async findCouponByCode(code: string) {
    return this.coupons.get(code.toUpperCase()) ?? null;
  }
  async findCouponByAppointmentId(appointmentId: string) {
    for (const c of this.coupons.values()) {
      if (c.appointmentId === appointmentId) return c;
    }
    return null;
  }
  async redeemCoupon() {
    return null;
  }
  async listCoupons() {
    return [...this.coupons.values()];
  }
}

class FakeWhatsAppSender implements WhatsAppSender {
  configured: boolean;
  sentPayloads: Array<Record<string, unknown>> = [];
  nextResults: WhatsAppSendResult[] = [];
  attempts = 0;

  constructor(configured = true) {
    this.configured = configured;
  }
  isConfigured() {
    return this.configured;
  }
  async sendPayload(payload: Record<string, unknown>): Promise<WhatsAppSendResult> {
    this.attempts += 1;
    this.sentPayloads.push(payload);
    if (this.nextResults.length > 0) {
      return this.nextResults.shift()!;
    }
    return { ok: true, providerMessageId: `wamid.loc-${this.attempts}`, statusCode: 200 };
  }
}

class FakeAudioTransport implements AudioTransport {
  readonly transportType = 'browser-ws' as const;
  events: ServerWsEvent[] = [];
  closed = false;
  private closeCb: ((reason: string, info?: { code?: number; abnormal?: boolean }) => void) | null = null;

  sendAudioPcm24k(): void {}
  sendEvent(event: ServerWsEvent): void {
    this.events.push(event);
  }
  onAudioPcm16k(): void {}
  onCallerSpeechStart(): void {}
  onCallerSpeechEnd(): void {}
  onAgentPlaybackDone(): void {}
  onEndCall(): void {}
  onClose(handler: (reason: string, info?: { code?: number; abnormal?: boolean }) => void): void {
    this.closeCb = handler;
  }
  close(): void {
    this.closed = true;
    this.closeCb?.('closed', { code: 1000, abnormal: false });
  }
}

async function waitTicks(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function createLocationHarness(opts?: {
  settings?: Partial<HospitalSettings>;
  waConfigured?: boolean;
  retryDelayMs?: number;
}) {
  const repo = createInMemoryRepo(opts?.settings);
  const store = new InMemoryWhatsAppStore();
  const sender = new FakeWhatsAppSender(opts?.waConfigured ?? true);
  const syncHub = new RealtimeSyncHub();
  const whatsappService = new WhatsAppService({
    config: createWhatsAppConfig(opts?.waConfigured ?? true),
    repo,
    store,
    sender,
    syncHub,
    retryDelayMs: opts?.retryDelayMs ?? 15,
  });

  const transport = new FakeAudioTransport();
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

  const settings = await repo.getSettings();
  const session = new VoiceAgentSession({
    transport,
    config: createTestConfig(opts?.waConfigured ?? true),
    repo,
    syncHook: new LocalOnlySyncHook(),
    syncHub,
    settings,
    whatsappService,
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
  cbHolder.onMsg?.({
    serverContent: {
      outputTranscription: {
        text: 'नमस्ते, Rohilkhand Hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?',
      },
      turnComplete: true,
    },
  } as LiveServerMessage);
  sentPrompts.length = 0;

  return {
    repo,
    store,
    sender,
    whatsappService,
    session,
    transport,
    sentPrompts,
    sayCaller: (text: string) => {
      (session as unknown as { processSettledCallerUtterance: (u: string) => void }).processSettledCallerUtterance(
        text
      );
    },
  };
}

describe('Prompt 3 of 3 — Location Help During a Call (Voice + WhatsApp)', () => {
  it('1. Caller asks location -> oral explanation (address + landmark) -> consent -> on yes sends hospital_location template with lat/lng/name/address + Maps link -> resumes same booking step without re-asking fields', async () => {
    const h = await createLocationHarness();

    // Capture name, age, and confirmed 10-digit phone FIRST
    h.sayCaller('mera naam Krishna Gupta hai');
    h.sayCaller('meri umar 28 saal hai');
    h.sayCaller('9876543210');
    h.sayCaller('haan sahi hai');

    const beforeDetour = h.transport.events.filter((e) => e.type === 'details').pop();
    assert.equal(beforeDetour?.type === 'details' ? beforeDetour.details.name : '', 'Krishna Gupta');
    assert.equal(beforeDetour?.type === 'details' ? beforeDetour.details.age : '', '28');

    // Step 1: caller asks where the hospital is -> ORAL ONLY first
    h.sentPrompts.length = 0;
    h.sayCaller('hospital kahan hai?');
    assert.equal(h.sentPrompts.length, 1);
    assert.match(h.sentPrompts[0], /हमारा अस्पताल Civil Lines, Bareilly में है, Ayub Khan Chauraha के पास।/);
    assert.equal(h.sender.sentPayloads.length, 0);

    // Step 2: caller still unsure -> consent asked
    h.sentPrompts.length = 0;
    h.sayCaller('mujhe samajh nahi aaya');
    assert.equal(h.sentPrompts.length, 1);
    assert.match(h.sentPrompts[0], /क्या मैं आपके इस नंबर पर WhatsApp पर अस्पताल की location भेज दूँ\?/);
    assert.equal(h.sender.sentPayloads.length, 0);

    // Step 3: caller says yes -> sends hospital_location template with lat/lng/name/address + Google Maps link!
    h.sentPrompts.length = 0;
    h.sayCaller('haan bhej do');
    await waitTicks(30);

    assert.equal(h.sender.sentPayloads.length, 1);
    const payload = h.sender.sentPayloads[0] as {
      type: string;
      to: string;
      template: {
        name: string;
        components: Array<{
          type: string;
          parameters: Array<Record<string, unknown>>;
        }>;
      };
    };
    assert.equal(payload.to, '919876543210');
    assert.equal(payload.template.name, WHATSAPP_TEMPLATE_NAMES.location);
    const headerParam = payload.template.components[0].parameters[0] as {
      type: string;
      location: { latitude: number; longitude: number; name: string; address: string };
    };
    assert.equal(headerParam.type, 'location');
    assert.equal(headerParam.location.latitude, 28.367);
    assert.equal(headerParam.location.longitude, 79.4304);
    assert.equal(headerParam.location.name, 'Rohilkhand Hospital');
    assert.equal(headerParam.location.address, 'Civil Lines, Bareilly');
    const bodyParams = payload.template.components[1].parameters as Array<{ text: string }>;
    assert.equal(bodyParams[0].text, 'Rohilkhand Hospital');
    assert.equal(bodyParams[1].text, 'Civil Lines, Bareilly');
    assert.equal(bodyParams[2].text, 'https://maps.app.goo.gl/rohilkhand-test');

    // Logged in whatsapp_messages with flowType = 'location'
    const logs = await h.store.listMessages({ flowType: 'location' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].status, 'sent');
    assert.equal(logs[0].templateName, 'hospital_location');

    // Spoken confirmation + resumed cleanly without re-asking captured fields
    const lastPrompt = h.sentPrompts[h.sentPrompts.length - 1];
    assert.match(lastPrompt, /मैंने आपके WhatsApp पर location भेज दी है, आप map खोलकर रास्ता देख सकते हैं।/);
    assert.match(lastPrompt, /without re-asking/);
    const afterDetour = h.transport.events.filter((e) => e.type === 'details').pop();
    assert.equal(afterDetour?.type === 'details' ? afterDetour.details.name : '', 'Krishna Gupta');
    assert.equal(afterDetour?.type === 'details' ? afterDetour.details.age : '', '28');

    // Meta catalog includes LOCATION-header UTILITY template
    const catalogEntry = buildMetaTemplateSubmissionCatalog().find(
      (e) => e.name === 'hospital_location'
    );
    assert.ok(catalogEntry);
    assert.equal(catalogEntry.category, 'UTILITY');
    assert.equal(catalogEntry.components[0].type, 'HEADER');
    assert.equal(catalogEntry.components[0].format, 'LOCATION');

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });

  it('2. Number not yet captured -> takes number with digit-by-digit readback and 10-digit hard gate before sending; invalid number never sends', async () => {
    const h = await createLocationHarness();

    h.sayCaller('location whatsapp par bhej do');
    h.sayCaller('haan bhej dijiye');
    assert.equal(h.sender.sentPayloads.length, 0);
    assert.match(h.sentPrompts[h.sentPrompts.length - 1], /10-digit mobile number/);

    // Invalid 8-digit number -> hard gate blocks, NEVER sends
    h.sayCaller('98765432');
    await waitTicks(25);
    assert.equal(h.sender.sentPayloads.length, 0);

    // Valid 10-digit number -> triggers digit-by-digit readback FIRST (does NOT send yet!)
    h.sayCaller('9876543210');
    await waitTicks(25);
    assert.equal(h.sender.sentPayloads.length, 0);

    // Caller confirms digit-by-digit readback -> NOW sends!
    h.sayCaller('haan sahi hai');
    await waitTicks(30);
    assert.equal(h.sender.sentPayloads.length, 1);
    assert.equal(h.sender.sentPayloads[0].to, '919876543210');

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });

  it('3. Location send happens at most once per call, even if caller asks twice', async () => {
    const h = await createLocationHarness();
    h.sayCaller('9876543210');
    h.sayCaller('haan sahi hai');

    h.sayCaller('location whatsapp par bhej do');
    h.sayCaller('haan bhej do');
    await waitTicks(30);
    assert.equal(h.sender.sentPayloads.length, 1);

    // Caller asks a second time -> NO second send!
    h.sentPrompts.length = 0;
    h.sayCaller('ek baar aur location whatsapp par bhej do');
    await waitTicks(30);
    assert.equal(h.sender.sentPayloads.length, 1);
    assert.match(h.sentPrompts[0], /ALREADY SENT ONCE/i);

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });

  it('4. Caller declines -> no send, oral explanation only, booking continues', async () => {
    const h = await createLocationHarness();
    h.sayCaller('mera naam Rahul hai');
    h.sayCaller('location whatsapp par bhej do');
    assert.equal(h.sender.sentPayloads.length, 0);

    h.sentPrompts.length = 0;
    h.sayCaller('nahi mat bhejo');
    await waitTicks(25);

    assert.equal(h.sender.sentPayloads.length, 0);
    assert.match(h.sentPrompts[0], /DECLINED/);
    assert.match(h.sentPrompts[0], /Civil Lines, Bareilly/);
    const detailsAfter = h.transport.events.filter((e) => e.type === 'details').pop();
    assert.equal(detailsAfter?.type === 'details' ? detailsAfter.details.name : '', 'Rahul');

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });

  it('5. WhatsApp disabled (env vars missing) or coordinates empty -> oral only, no message promised', async () => {
    // Case A: WhatsApp env vars missing
    const hDisabled = await createLocationHarness({ waConfigured: false });
    hDisabled.sayCaller('location whatsapp par bhej do');
    await waitTicks(25);
    assert.equal(hDisabled.sender.sentPayloads.length, 0);
    assert.match(hDisabled.sentPrompts[0], /ORAL ONLY/);
    assert.doesNotMatch(hDisabled.sentPrompts[0], /क्या मैं आपके इस नंबर पर WhatsApp/);
    assert.doesNotMatch(hDisabled.sentPrompts[0], /मैंने आपके WhatsApp पर location भेज दी है/);
    await hDisabled.session.stop('Done', 'caller_ended');
    hDisabled.whatsappService.stop();

    // Case B: Latitude / longitude empty
    const hNoCoords = await createLocationHarness({
      settings: { hospitalLatitude: null, hospitalLongitude: null },
    });
    hNoCoords.sayCaller('location whatsapp par bhej do');
    await waitTicks(25);
    assert.equal(hNoCoords.sender.sentPayloads.length, 0);
    assert.match(hNoCoords.sentPrompts[0], /ORAL ONLY/);
    assert.doesNotMatch(hNoCoords.sentPrompts[0], /मैंने आपके WhatsApp पर location भेज दी है/);
    const directRes = await hNoCoords.whatsappService.sendHospitalLocation({
      phone: '9876543210',
    });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.skippedReason, 'missing_coordinates');
    await hNoCoords.session.stop('Done', 'caller_ended');
    hNoCoords.whatsappService.stop();
  });

  it('6. Opted-out number -> no send, oral only, skipped logged in whatsapp_messages', async () => {
    const h = await createLocationHarness();
    await h.whatsappService.optOutPhone('9876543210', 'whatsapp_stop', 'STOP');

    h.sayCaller('9876543210');
    h.sayCaller('haan sahi hai');
    h.sayCaller('location whatsapp par bhej do');
    h.sentPrompts.length = 0;
    h.sayCaller('haan bhej do');
    await waitTicks(30);

    assert.equal(h.sender.sentPayloads.length, 0);
    assert.match(h.sentPrompts[0], /ORAL ONLY - opted_out/);
    assert.doesNotMatch(h.sentPrompts[0], /मैंने आपके WhatsApp पर location भेज दी है/);

    const logs = await h.store.listMessages({ flowType: 'location' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].status, 'skipped');

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });

  it('7. WhatsApp API failure does not fail the call or booking; retries once then logs failed status', async () => {
    const h = await createLocationHarness({ retryDelayMs: 15 });
    h.sender.nextResults = [
      { ok: false, statusCode: 500, error: 'Meta API HTTP 500: temporary error' },
      { ok: false, statusCode: 500, error: 'Meta API HTTP 500: still failing' },
    ];

    h.sayCaller('9876543210');
    h.sayCaller('haan sahi hai');
    h.sayCaller('location whatsapp par bhej do');
    h.sentPrompts.length = 0;
    h.sayCaller('haan bhej do');
    await waitTicks(10);

    // Call is NOT crashed or stopped on API failure!
    assert.equal(h.transport.closed, false);
    assert.equal(h.sender.attempts, 1);
    assert.match(h.sentPrompts[0], /RETRY QUEUED/);

    // Wait for single retry after retryDelayMs
    await waitTicks(60);
    assert.equal(h.sender.attempts, 2);

    const logs = await h.store.listMessages({ flowType: 'location' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].status, 'failed');
    assert.equal(logs[0].retryCount, 1);
    assert.match(logs[0].error || '', /500/);

    // Pure helper sanity checks
    assert.equal(isLocationQuestion('hospital kahan hai?'), true);
    assert.equal(isLocationPhoneRequest('location whatsapp par bhej do'), true);
    assert.equal(hasValidCoordinates(28.36, 79.43), true);
    assert.equal(hasValidCoordinates(null, 79.43), false);
    assert.equal(
      buildOralLocationLine({
        hospital_name: 'Rohilkhand',
        address: 'Civil Lines',
        hospitalAddress: 'Civil Lines',
        hospitalLandmark: 'Station Road',
      }),
      'हमारा अस्पताल Civil Lines में है, Station Road के पास।'
    );
    assert.match(buildLocationConsentLine('hindi'), /WhatsApp/);
    assert.match(buildLocationSentLine('hindi'), /map खोलकर रास्ता देख सकते हैं/);
    const built = buildLocationTemplatePayload({
      to: '919876543210',
      latitude: 28.367,
      longitude: 79.4304,
      hospitalName: 'Rohilkhand',
      address: 'Civil Lines',
    });
    assert.equal((built.template as { name: string }).name, 'hospital_location');

    await h.session.stop('Done', 'caller_ended');
    h.whatsappService.stop();
  });
});
