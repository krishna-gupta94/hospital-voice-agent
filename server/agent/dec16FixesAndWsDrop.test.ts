import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import {
  INITIAL_COLLECTED_DETAILS,
  type BookingRecord,
  type BookingStatus,
  type CallLogRecord,
  type CollectedDetails,
  type DashboardCounts,
  type DoctorRecord,
  type FollowupCallTask,
  type FollowupTaskStatus,
  type FollowupTrigger,
  type HospitalSettings,
  type ServerWsEvent,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import { CachedClinicDataStore } from '../db/clinicCache.ts';
import {
  buildAppointmentId,
  computeDashboardCounts,
  extractSeqFromAppointmentId,
  findDoctorCode,
  formatDoctorCode,
  isFormattedAppointmentId,
  type ClinicDataStore,
  type CreateAppointmentInput,
  type CreateDoctorInput,
  type UpdateDoctorInput,
  type UpdateHospitalSettingsInput,
} from '../db/clinicRepository.ts';
import { BrowserWebSocketTransport } from '../integrations/telephony/browserWsTransport.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  CallCollectedState,
  cleanPersonName,
  findMentionedActiveDoctors,
  formatSpokenAppointmentNumber,
  isNameUncertainOrGarbled,
} from './collectedState.ts';
import { isFullName } from './detailExtractor.ts';
import {
  CLARIFICATION_LINE,
  getFieldNotHeardLine,
} from './outboundSpeechGuard.ts';
import { findActiveDoctorByName } from '../storage/doctorMatcher.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const DEC_16_2026 = new Date('2026-12-16T18:30:00+05:30');

const OPAL_SETTINGS: HospitalSettings = {
  hospital_name: 'Opal Care Clinic',
  hospital_type: 'Multi-Specialty Clinic',
  services: ['Dental Care', 'General Physician'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '14 MG Road, Indore',
  human_callback_number: '+91 98260 55443',
  default_language: 'Hindi/Hinglish',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-16T00:00:00.000Z',
};

const DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-meera',
    code: '01',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dental, Tooth Pain, Cleaning',
    specialization_tags: ['dental', 'tooth pain', 'cleaning'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-sunita',
    code: '02',
    doctor_name: 'Dr. Sunita Rao',
    specializations_text: 'General Physician, Fever, Checkup',
    specialization_tags: ['general physician', 'fever', 'checkup'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 5:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec16',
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

function makeFakePcm16Base64(): string {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < buf.length / 2; i += 1) {
    buf.writeInt16LE(1400, i * 2);
  }
  return buf.toString('base64');
}

function createInMemoryRepo(): {
  repo: ClinicDataStore;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
} {
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  const doctors: DoctorRecord[] = DOCTORS.map((d) => ({ ...d }));
  const followups: FollowupCallTask[] = [];
  const daySeq = new Map<string, number>();

  const repo: ClinicDataStore = {
    async getSettings() {
      return { ...OPAL_SETTINGS };
    },
    async updateSettings(input: UpdateHospitalSettingsInput) {
      return { ...OPAL_SETTINGS, ...input };
    },
    async listDoctors(opts) {
      return (opts?.activeOnly ? doctors.filter((d) => d.active) : doctors).map((d) => ({ ...d }));
    },
    async getDoctorById(doctorId: string) {
      return doctors.find((d) => d.id === doctorId) ?? null;
    },
    async createDoctor(input: CreateDoctorInput) {
      const code = formatDoctorCode(doctors.length + 1);
      const doc: DoctorRecord = {
        id: `doc-${doctors.length + 1}`,
        code,
        doctor_name: input.doctor_name,
        specializations_text: input.specializations_text ?? '',
        specialization_tags: [],
        consultation_days: input.consultation_days,
        consultation_timings: input.consultation_timings,
        consultation_fee: input.consultation_fee ?? null,
        active: input.active ?? true,
        created_at: DEC_16_2026.toISOString(),
        updated_at: DEC_16_2026.toISOString(),
      };
      doctors.push(doc);
      return doc;
    },
    async updateDoctor(_id: string, _input: UpdateDoctorInput) {
      return null;
    },
    async deleteDoctor() {
      return false;
    },
    async findDoctorsForProblem() {
      return doctors.filter((d) => d.active);
    },
    async findDoctorByName(name: string) {
      return doctors.find((d) => d.doctor_name.toLowerCase() === name.toLowerCase()) ?? null;
    },
    async listAppointments() {
      return bookings.map((b) => ({ ...b }));
    },
    async getAppointmentById(id: string) {
      return bookings.find((b) => b.id === id) ?? null;
    },
    async findAppointments(query) {
      return bookings.filter((b) => {
        if (query.id && b.id === query.id) return true;
        if (query.phone && b.phone.includes(query.phone)) return true;
        return false;
      });
    },
    async checkSlotConflict(input) {
      return (
        bookings.find(
          (b) =>
            b.status !== 'cancelled' &&
            b.appointment_date === input.date &&
            b.appointment_time === input.time &&
            (!input.doctor_name || b.doctor_name === input.doctor_name) &&
            b.id !== input.excludeId
        ) ?? null
      );
    },
    async createAppointment(input: CreateAppointmentInput) {
      const nextSeq = (daySeq.get(input.appointment_date) ?? 0) + 1;
      daySeq.set(input.appointment_date, nextSeq);
      const docCode = findDoctorCode(doctors, input.doctor_name ?? '');
      const id =
        input.id && isFormattedAppointmentId(input.id)
          ? input.id
          : buildAppointmentId(input.appointment_date, docCode, nextSeq);
      const rec: BookingRecord = {
        id,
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
        created_at: DEC_16_2026.toISOString(),
        updated_at: DEC_16_2026.toISOString(),
      };
      bookings.push(rec);
      return { booking: rec };
    },
    async rescheduleAppointment(id, input) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return { notFound: true };
      found.appointment_date = input.new_date;
      found.appointment_time = input.new_time;
      if (input.doctor_name) found.doctor_name = input.doctor_name;
      found.status = 'rescheduled';
      return { booking: found };
    },
    async updateAppointmentStatus(id: string, status: BookingStatus) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.status = status;
      found.updated_at = new Date().toISOString();
      return found;
    },
    async updateAppointmentFields(id, updates) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      if (updates.patient_name !== undefined) found.patient_name = updates.patient_name;
      if (updates.age !== undefined) found.age = updates.age;
      if (updates.phone !== undefined) found.phone = updates.phone;
      if (updates.service_or_problem !== undefined) {
        found.service_or_problem = updates.service_or_problem;
      }
      found.updated_at = new Date().toISOString();
      return found;
    },
    async cancelAppointment(id) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.status = 'cancelled';
      return found;
    },
    async saveNoShowReason(appointmentId, reason) {
      const found = bookings.find((b) => b.id === appointmentId);
      if (!found) return null;
      found.no_show_reason = reason;
      return found;
    },
    async getDashboardCounts(): Promise<DashboardCounts> {
      return computeDashboardCounts(bookings, '2026-12-16');
    },
    async listFollowups() {
      return followups;
    },
    async getFollowupById(id: string) {
      return followups.find((f) => f.id === id) ?? null;
    },
    async enqueueFollowup(appointmentId: string, trigger: FollowupTrigger) {
      const task: FollowupCallTask = {
        id: `FUP-${followups.length + 1}`,
        appointment_id: appointmentId,
        patient_name: 'Caller',
        patient_phone: '9876543210',
        service_or_problem: 'General',
        doctor_name: 'Dr. Meera Deshmukh',
        appointment_date: '2026-12-17',
        appointment_time: '10:00 AM',
        trigger,
        status: 'queued',
        no_show_reason: null,
        created_at: DEC_16_2026.toISOString(),
        completed_at: null,
      };
      followups.push(task);
      return { task };
    },
    async updateFollowupStatus(id: string, status: FollowupTaskStatus, reason?: string | null) {
      const task = followups.find((f) => f.id === id);
      if (!task) return null;
      task.status = status;
      if (reason !== undefined) task.no_show_reason = reason;
      return task;
    },
    async countAppointments() {
      return bookings.length;
    },
    async upsertActiveCallLog(log: CallLogRecord) {
      if (!log.session_id || !log.session_id.trim()) return;
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async saveCallLog(log: CallLogRecord) {
      if (!log.session_id || !log.session_id.trim()) return;
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async listCallLogs() {
      return callLogs
        .filter((l) => Boolean(l.session_id && l.session_id.trim()))
        .map((l) => ({ ...l }));
    },
  };

  return { repo, bookings, callLogs };
}

function createMockTransport() {
  const events: ServerWsEvent[] = [];
  let speechEndCb: (() => void) | null = null;
  let playbackDoneCb: (() => void) | null = null;
  let closeCb:
    | ((reason: string, info?: { code?: number; abnormal?: boolean }) => void)
    | null = null;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k: () => {},
    sendEvent: (ev) => events.push(ev),
    onAudioPcm16k: () => {},
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: (cb) => {
      speechEndCb = cb;
    },
    onAgentPlaybackDone: (cb) => {
      playbackDoneCb = cb;
    },
    onEndCall: () => {},
    onClose: (cb) => {
      closeCb = cb;
    },
    close: () => {},
  };

  return {
    transport,
    events,
    emitSpeechEnd: () => speechEndCb?.(),
    emitPlaybackDone: () => playbackDoneCb?.(),
    emitAbnormalClose: (code = 1006, reason = 'Abnormal close') =>
      closeCb?.(reason, { code, abnormal: true }),
  };
}

describe('Dec 16 Fixes — Phone Guard, Field Not-Heard, Name Rules, Confirm Lock, Appointment IDs & WS 1006 Drop', () => {
  it('Fix 1 & 2: rejects 8-digit phone cleanly with phone-specific Hindi/English line, accepts 5+5 split and Hindi spoken digits', () => {
    const state = new CallCollectedState();

    // 8-digit partial phone rejected immediately — NOT buffered silently or treated as valid
    const r1 = state.ingestCallerUtterance('98765432', 'phone', DOCTORS, DEC_16_2026);
    assert.equal(r1.lastPhoneDigitCount, 8);
    assert.equal(state.getDetails().phone, '');
    assert.equal(
      getFieldNotHeardLine('phone', 'hindi'),
      'मैं आपका नंबर सुन नहीं पाई, कृपया दोबारा बता दीजिए।'
    );
    assert.equal(
      getFieldNotHeardLine('phone', 'english'),
      'I could not hear your number clearly, please tell me again.'
    );

    // 5+5 split combined into valid 10-digit Indian phone
    state.ingestCallerUtterance('98765', 'phone', DOCTORS, DEC_16_2026);
    assert.equal(state.getDetails().phone, '');
    state.ingestCallerUtterance('43210', 'phone', DOCTORS, DEC_16_2026);
    assert.equal(state.getDetails().phone, '98765 43210');

    // Hindi spoken words for 10 digits
    const stateHi = new CallCollectedState();
    stateHi.ingestCallerUtterance(
      'नौ आठ सात छह पांच चार तीन दो एक शून्य',
      'phone',
      DOCTORS,
      DEC_16_2026
    );
    assert.equal(stateHi.getDetails().phone, '98765 43210');
  });

  it('Fix 2: every field has a specific not-heard line and never uses "Sorry, sunai nahi diya"', () => {
    assert.equal(CLARIFICATION_LINE.includes('Sorry, sunai nahi diya'), false);
    const fields = ['name', 'age', 'phone', 'service', 'doctor', 'date', 'time'] as const;
    for (const f of fields) {
      const hi = getFieldNotHeardLine(f, 'hindi');
      const en = getFieldNotHeardLine(f, 'english');
      assert.ok(hi.length > 10 && !hi.includes('Sorry, sunai nahi diya'));
      assert.ok(en.length > 10 && !en.includes('Sorry, sunai nahi diya'));
    }
  });

  it('Fix 3: accepts 1-word names, preserves Devanagari vowel matras without appending hai/है, and applies explicit correction immediately', () => {
    assert.equal(isFullName('Krishna'), true);
    assert.equal(isFullName('कृष्णा'), true);

    const stateDeva = new CallCollectedState();
    stateDeva.ingestCallerUtterance('मेरा नाम आराध्या है', 'name', DOCTORS, DEC_16_2026);
    assert.equal(stateDeva.getDetails().name, 'आराध्या');

    const stateCorr = new CallCollectedState();
    stateCorr.ingestCallerUtterance('मेरा नाम गुप्ता है', 'name', DOCTORS, DEC_16_2026);
    assert.equal(stateCorr.getDetails().name, 'गुप्ता');
    const corrRes = stateCorr.ingestCallerUtterance(
      'मेरा नाम Gupta नहीं है, मेरा नाम Krishna Gupta है',
      'age',
      DOCTORS,
      DEC_16_2026
    );
    assert.equal(stateCorr.getDetails().name, 'Krishna Gupta');
    assert.equal(corrRes.latestCorrection?.newValue, 'Krishna Gupta');
  });

  it('Fix 4 & 5b: confirmation hard lock executes save_booking once even when agent tries to jump backward to age/doctor, and speaks saved appointment number in words', async () => {
    const fakeTransport = createMockTransport();
    const { repo, bookings } = createInMemoryRepo();
    const syncHub = new RealtimeSyncHub();
    const clientPrompts: string[] = [];
    const emitServerMsg = { fn: null as ((m: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();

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
      settings: OPAL_SETTINGS,
      now: DEC_16_2026,
      callerSettleMs: 1,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const text = c.turns?.[0]?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'नमस्ते, Opal Care Clinic में आपका स्वागत है।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      const turns: Array<[string, string]> = [
        ['Krishna', 'कृष्णा जी, आपकी उम्र कितनी है?'],
        ['32', 'कृपया अपना 10 अंकों का मोबाइल नंबर बताइए।'],
        ['9876543210', 'आपको क्या परेशानी है?'],
        ['Daant mein dard hai', 'Dr. Meera Deshmukh Mon-Sat 10 AM se 6 PM available hain. Kya unke saath book kar doon?'],
        ['Haan ji, kar dijiye', 'किस तारीख को आना चाहेंगे?'],
        ['Kal subah 10 baje', 'Krishna, उम्र 32, 98765 43210, Daant mein dard, Dr. Meera Deshmukh, 17 December 10:00 AM — क्या यह जानकारी सही है?'],
      ];
      for (const [caller, agent] of turns) {
        emitServerMsg.fn?.({
          serverContent: { inputTranscription: { text: caller } },
        } as LiveServerMessage);
        fakeTransport.emitSpeechEnd();
        await new Promise((r) => setTimeout(r, 10));
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Caller confirms -> even if Gemini tries to jump backward to "aapki umar kitni hai",
      // confirmation hard lock blocks the jump AND saves immediately in the same flow!
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'Haan, sahi hai' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      await new Promise((r) => setTimeout(r, 15));

      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Aapki umar kitni hai?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 240));

      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].patient_name, 'Krishna');
      assert.match(bookings[0].id, /^20261217-01-001$/);
      assert.ok(
        clientPrompts.some((p) => p.includes('आपका अपॉइंटमेंट नंबर एक है')),
        `Expected spoken appointment number in words inside recovery confirmation. Prompts: ${JSON.stringify(clientPrompts)}`
      );

      // Even if a duplicate save_booking tool call arrives inside the same call, idempotency prevents creating a 2nd row
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-dup-save',
              name: 'save_booking',
              args: {
                name: 'Krishna',
                age: 32,
                phone: '9876543210',
                service: 'Daant mein dard hai',
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-17',
                time: '10:00 AM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(bookings.length, 1);
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('Fix 5: generates sequential YYYYMMDD-DOC-SEQ IDs across concurrent calls, counts cancelled bookings, and formats spoken appointment numbers', async () => {
    const { repo, bookings } = createInMemoryRepo();
    const cached = new CachedClinicDataStore(repo);
    await cached.prefetch(true);

    const r1 = await cached.createAppointmentFast({
      patient_name: 'Patient One',
      age: 30,
      phone: '9876500001',
      service_or_problem: 'Tooth Pain',
      doctor_name: 'Dr. Meera Deshmukh',
      appointment_date: '2026-12-17',
      appointment_time: '10:00 AM',
      source: 'agent_call',
    });
    const r2 = await cached.createAppointmentFast({
      patient_name: 'Patient Two',
      age: 31,
      phone: '9876500002',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. Sunita Rao',
      appointment_date: '2026-12-17',
      appointment_time: '10:00 AM',
      source: 'agent_call',
    });
    const rNoDoc = await cached.createAppointmentFast({
      patient_name: 'Patient Three',
      age: 32,
      phone: '9876500003',
      service_or_problem: 'General',
      doctor_name: '',
      appointment_date: '2026-12-17',
      appointment_time: '11:00 AM',
      source: 'portal_manual',
    });

    assert.equal(r1.booking?.id, '20261217-01-001');
    assert.equal(r2.booking?.id, '20261217-02-002');
    assert.equal(rNoDoc.booking?.id, '20261217-00-003');
    assert.equal(extractSeqFromAppointmentId('20261217-01-006'), 6);
    assert.equal(formatSpokenAppointmentNumber('20261217-01-006', 'hindi'), 'आपका अपॉइंटमेंट नंबर छह है।');
    assert.equal(formatSpokenAppointmentNumber('20261217-01-006', 'english'), 'Your appointment number is six.');

    // Cancel #2 — serial STILL increments to 004 on next booking, never reuses 002
    await cached.updateAppointmentStatus(r2.booking!.id, 'cancelled');
    const r4 = await cached.createAppointmentFast({
      patient_name: 'Patient Four',
      age: 33,
      phone: '9876500004',
      service_or_problem: 'Tooth Pain',
      doctor_name: 'Dr. Meera Deshmukh',
      appointment_date: '2026-12-17',
      appointment_time: '11:30 AM',
      source: 'portal_manual',
    });
    assert.equal(r4.booking?.id, '20261217-01-004');
    await cached.waitForPendingWrites();
    assert.equal(bookings.length, 4);
  });

  it('Part B: WebSocket 1006 abnormal close finalizes call cleanly with end_reason connection_lost, transcript preserved, and rejects blank session_id', async () => {
    const emitter = new EventEmitter() as unknown as import('ws').default;
    Object.assign(emitter, {
      readyState: 1,
      send: () => {},
      close: () => {},
    });
    const browserTransport = new BrowserWebSocketTransport(emitter);
    let closedInfo: { code?: number; abnormal?: boolean } | undefined;
    browserTransport.onClose((_r, info) => {
      closedInfo = info;
    });
    emitter.emit('close', 1006, Buffer.from(''));
    assert.equal(closedInfo?.code, 1006);
    assert.equal(closedInfo?.abnormal, true);

    const fakeTransport = createMockTransport();
    const { repo, callLogs } = createInMemoryRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((m: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();
    let onStoppedCalled = false;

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
      settings: OPAL_SETTINGS,
      now: DEC_16_2026,
      onStopped: () => {
        onStoppedCalled = true;
      },
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    await session.start();
    emitServerMsg.fn?.({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
        outputTranscription: { text: 'नमस्ते, Opal Care Clinic में आपका स्वागत है।' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    fakeTransport.emitPlaybackDone();
    emitServerMsg.fn?.({
      serverContent: { inputTranscription: { text: 'मेरा नाम कृष्णा है' } },
    } as LiveServerMessage);
    fakeTransport.emitSpeechEnd();
    await new Promise((r) => setTimeout(r, 30));

    // Active in-progress row written early (after greeting playback)
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].end_reason, 'in_progress');

    // Simulate abnormal WS 1006 drop immediately even before settle timer expires
    fakeTransport.emitAbnormalClose(1006, 'code 1006');
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(onStoppedCalled, true);
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].end_reason, 'connection_lost');
    assert.ok((callLogs[0].full_transcript?.length ?? 0) >= 2);
    assert.equal(callLogs[0].captured_details?.name, 'कृष्णा');

    // Blank session_id guard never stores or returns blank entries
    await repo.saveCallLog?.({
      ...callLogs[0],
      session_id: '   ',
    });
    const listed = await repo.listCallLogs?.();
    assert.equal(listed?.length, 1);
  });

  it('CALL-0CD1B1EA (1): matches bare unique first name & Devanagari doctor names ("Rohan", "रोहन", "रोहन कुलकर्णी") without breaking caller name intro', () => {
    const doctorsWithRohan: DoctorRecord[] = [
      ...DOCTORS,
      {
        id: 'doc-rohan',
        code: '04',
        doctor_name: 'Dr. Rohan Kulkarni',
        specializations_text: 'Orthopedics, Bone & Joint',
        specialization_tags: ['orthopedics', 'bone', 'joint'],
        consultation_days: 'Mon-Sat',
        consultation_timings: '5:00 PM - 9:00 PM',
        consultation_fee: '₹700',
        active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ];

    assert.equal(findActiveDoctorByName(doctorsWithRohan, 'Rohan')?.doctor_name, 'Dr. Rohan Kulkarni');
    assert.equal(findActiveDoctorByName(doctorsWithRohan, 'रोहन')?.doctor_name, 'Dr. Rohan Kulkarni');
    assert.equal(findActiveDoctorByName(doctorsWithRohan, 'रोहन कुलकर्णी')?.doctor_name, 'Dr. Rohan Kulkarni');
    assert.equal(findMentionedActiveDoctors('Rohan', doctorsWithRohan).length, 1);
    assert.equal(findMentionedActiveDoctors('रोहन', doctorsWithRohan)[0]?.doctor_name, 'Dr. Rohan Kulkarni');

    // Caller self-name "Mera naam Rohan hai" at name step MUST NOT auto-lock Dr. Rohan Kulkarni
    const stateCallerRohan = new CallCollectedState();
    stateCallerRohan.ingestCallerUtterance('Mera naam Rohan hai', 'name', doctorsWithRohan, DEC_16_2026);
    assert.equal(stateCallerRohan.getDetails().name, 'Rohan');
    assert.equal(stateCallerRohan.getDetails().doctor_name, '');

    // At doctor step, bare "Rohan" or "रोहन" immediately locks Dr. Rohan Kulkarni & advances to date
    const stateDocChoice = new CallCollectedState({
      intent: 'booking',
      name: 'Amit Verma',
      age: '30',
      phone: '98765 43210',
      service: 'Knee pain',
    });
    stateDocChoice.ingestCallerUtterance('Rohan', 'doctor', doctorsWithRohan, DEC_16_2026);
    assert.equal(stateDocChoice.getDetails().doctor_name, 'Dr. Rohan Kulkarni');
    assert.equal(stateDocChoice.getNextUnlockedField(true), 'date');
  });

  it('CALL-0CD1B1EA (2 & 3): rejects "Bla Bla Bla" as name and blocks off-task meta narration from storing as service', () => {
    assert.equal(cleanPersonName('Bla Bla Bla'), '');
    assert.equal(isNameUncertainOrGarbled('Test Test', 'Test Test'), true);

    const state = new CallCollectedState();
    state.ingestCallerUtterance('bla bla bla', 'name', DOCTORS, DEC_16_2026);
    assert.equal(state.getDetails().name, '');
    assert.equal(state.getPendingNameConfirmation(), '');

    // Also via tool patch
    state.applyToolPatch({ name: 'Bla Bla Bla' });
    assert.equal(state.getDetails().name, '');

    // Real name works cleanly, then advance to service and reject off-task meta narration
    state.ingestCallerUtterance('Vikram Mehta', 'name', DOCTORS, DEC_16_2026);
    state.ingestCallerUtterance('34', 'age', DOCTORS, DEC_16_2026);
    state.ingestCallerUtterance('9410460640', 'phone', DOCTORS, DEC_16_2026);
    state.ingestCallerUtterance(
      'तुम्हें अभी मेरी बात समझनी है और सही नंबर नोट करना है असिस्टेंट',
      'service',
      DOCTORS,
      DEC_16_2026
    );
    assert.equal(state.getDetails().service, '');

    state.ingestCallerUtterance('Daant mein dard hai', 'service', DOCTORS, DEC_16_2026);
    assert.equal(state.getDetails().service, 'Daant mein dard');
  });

  it('CALL-0CD1B1EA (4): phone change 9410460500 -> 9410460640 triggers one digit-by-digit readback and never loops 3x', async () => {
    const state = new CallCollectedState({
      intent: 'booking',
      name: 'Amit Verma',
      age: '30',
    });
    // First spoken/word phone sets pending readback for 94104 60500
    state.ingestCallerUtterance(
      'nau char ek shunya char chhe shunya paanch shunya shunya',
      'phone',
      DOCTORS,
      DEC_16_2026
    );
    assert.equal(state.getDetails().phone, '94104 60500');
    assert.equal(state.getPendingPhoneReadbackConfirm(), '94104 60500');

    // Caller replaces with numeric 9410460640 -> MUST set pending readback ONCE for 94104 60640
    state.ingestCallerUtterance('nahi 9410460640', 'phone', DOCTORS, DEC_16_2026);
    assert.equal(state.getDetails().phone, '94104 60640');
    assert.equal(state.getPendingPhoneReadbackConfirm(), '94104 60640');

    // Verify VoiceAgentSession triggers readback for 9-4-1-0-4, 6-0-6-4-0 once, not 3x
    const fakeTransport = createMockTransport();
    const { repo } = createInMemoryRepo();
    const syncHub = new RealtimeSyncHub();
    const clientPrompts: string[] = [];
    const emitServerMsg = { fn: null as ((m: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();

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
      settings: OPAL_SETTINGS,
      now: DEC_16_2026,
      callerSettleMs: 1,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const text = c.turns?.[0]?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'नमस्ते, Opal Care Clinic में आपका स्वागत है।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      for (const [caller, agent] of [
        ['Amit Verma', 'आपकी उम्र कितनी है?'],
        ['30', 'कृपया अपना 10 अंकों का मोबाइल नंबर बताइए।'],
      ] as const) {
        emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: caller } } } as LiveServerMessage);
        fakeTransport.emitSpeechEnd();
        await new Promise((r) => setTimeout(r, 10));
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Invalid 8-digit phone must trigger FIELD_NOT_HEARD_HI.phone ("मैं आपका नंबर सुन नहीं पाई...")
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: '94104605' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(session.getCollectedDetails().phone, '');
      assert.ok(
        clientPrompts.some(
          (p) =>
            p.includes('सिर्फ़ आखिरी 2 अंक बोल दीजिए') ||
            p.includes('मैं आपका नंबर सुन नहीं पाई, कृपया दोबारा बता दीजिए।')
        )
      );

      // Spoken 10 digits for 9410460500
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'nau char ek shunya char chhe shunya paanch shunya shunya' },
        },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(
        clientPrompts.filter((p) => p.includes('9-4-1-0-4, 6-0-5-0-0')).length,
        1
      );

      // Agent speaks readback -> MUST be ALLOWED (never blocked as locked_field_reask!)
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Aapka mobile number 9-4-1-0-4, 6-0-5-0-0 hai, kya ye sahi hai?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();
      assert.ok(
        fakeTransport.events.some(
          (e) => e.type === 'transcript' && e.entry.text.includes('9-4-1-0-4, 6-0-5-0-0')
        )
      );
      assert.equal(
        fakeTransport.events.some((e) => e.type === 'transcript_remove'),
        false
      );

      // Caller corrects to 9410460640 -> MUST emit ONE digit-by-digit readback for 9-4-1-0-4, 6-0-6-4-0
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'nahi 9410460640' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(session.getCollectedDetails().phone, '94104 60640');
      assert.equal(
        clientPrompts.filter((p) => p.includes('9-4-1-0-4, 6-0-6-4-0')).length,
        1
      );

      // Agent speaks corrected readback -> ALLOWED cleanly, then caller confirms "haan sahi hai"
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Aapka mobile number 9-4-1-0-4, 6-0-6-4-0 hai, kya ye sahi hai?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'haan sahi hai' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(session.getCollectedDetails().phone, '94104 60640');
      assert.equal(
        clientPrompts.filter((p) => p.includes('9-4-1-0-4, 6-0-6-4-0')).length,
        1
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('CALL-0CD1B1EA (5 & 6): emits transcript_remove for suppressed live drafts so Live UI matches saved transcript 1:1 and TranscriptModal avoids Pending badge', async () => {
    const fakeTransport = createMockTransport();
    const { repo, callLogs } = createInMemoryRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((m: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();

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
      settings: OPAL_SETTINGS,
      now: DEC_16_2026,
      callerSettleMs: 1,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    await session.start();
    emitServerMsg.fn?.({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
        outputTranscription: { text: 'नमस्ते, Opal Care Clinic में आपका स्वागत है।' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    fakeTransport.emitPlaybackDone();

    // Caller answers name
    emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'Rahul Verma' } } } as LiveServerMessage);
    fakeTransport.emitSpeechEnd();
    await new Promise((r) => setTimeout(r, 15));

    // Agent starts streaming a turn that passes chunk 1, then gets blocked on turnComplete (incomplete / out-of-order)
    emitServerMsg.fn?.({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
        outputTranscription: { text: 'Ji' },
      },
    } as LiveServerMessage);
    emitServerMsg.fn?.({
      serverContent: {
        outputTranscription: { text: ' aapka number 9876543210 sahi hai?' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 20));

    // Stop and verify Live UI events (after applying transcript + transcript_remove) match saved CallLogRecord 1:1
    await session.stop('Caller ended', 'caller_ended');
    const simulatedLiveList = new Map<string, string>();
    for (const ev of fakeTransport.events) {
      if (ev.type === 'transcript' && ev.entry.text.trim()) {
        simulatedLiveList.set(ev.entry.id, ev.entry.text);
      } else if (ev.type === 'transcript_remove') {
        simulatedLiveList.delete(ev.id);
      }
    }
    assert.equal(callLogs.length, 1);
    assert.equal(simulatedLiveList.size, callLogs[0].full_transcript?.length ?? -1);
    assert.ok(fakeTransport.events.some((ev) => ev.type === 'transcript_remove'));

    // TranscriptModal must show "Appointment Booked" instead of "Pending" next to Call Transcript
    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/TranscriptModal.tsx'),
      'utf8'
    );
    assert.match(modalSrc, /Appointment Booked/);
  });
});
