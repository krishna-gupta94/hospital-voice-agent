import assert from 'node:assert/strict';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import type { LiveConnectParameters, LiveServerMessage, Session } from '@google/genai';
import mongoose from 'mongoose';
import WebSocket, { WebSocketServer } from 'ws';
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
  PortalWsEvent,
  ServerWsEvent,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import {
  buildAppointmentId,
  computeDashboardCounts,
  findDoctorCode,
  formatDoctorCode,
  isFormattedAppointmentId,
  type ClinicDataStore,
  type ClinicMongoModels,
  type CreateAppointmentInput,
  type CreateDoctorInput,
  type UpdateDoctorInput,
  type UpdateHospitalSettingsInput,
} from '../db/clinicRepository.ts';
import {
  buildDemoMongoUri,
  buildDemoSeedDoctors,
  cleanupExpiredDemoData,
  createDemoModels,
  DemoDatabaseManager,
  extractMongoDbName,
  seedDemoDatabase,
} from '../db/demoDatabase.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { matchActiveDoctorsForProblem } from '../storage/doctorMatcher.ts';
import {
  createDemoWsHandler,
  DEMO_MAX_CALL_DURATION_SECONDS,
} from './demoWsHandler.ts';

const TEST_NOW = new Date('2026-12-17T12:00:00+05:30');

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-demo-key',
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
    mongodbUri: 'mongodb://127.0.0.1:27017/enova_prod',
    demoDbName: 'dociscan_demo',
    adminPasscode: 'prod-secret',
    adminPortalPassword: 'prod-secret',
    portalSessionSecret: 'prod-jwt-secret',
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

function makeFakePcmBase64(): string {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < buf.length / 2; i += 1) {
    buf.writeInt16LE(1200, i * 2);
  }
  return buf.toString('base64');
}

function createInMemoryDemoStore(hospitalName = 'Dociscan Demo Hospital'): {
  store: ClinicDataStore;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
  doctors: DoctorRecord[];
} {
  const settings: HospitalSettings = {
    hospital_name: hospitalName,
    hospital_type: 'hospital',
    services: ['General Physician', 'Gastroenterology', 'Dentist'],
    clinic_timings: '10:00 AM - 8:00 PM (All Days)',
    address: 'Demo Virtual Reception Desk',
    human_callback_number: '',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 0,
    updated_at: TEST_NOW.toISOString(),
  };

  const doctors: DoctorRecord[] = buildDemoSeedDoctors(TEST_NOW.toISOString());
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  const followups: FollowupCallTask[] = [];
  const daySeq = new Map<string, number>();

  const store: ClinicDataStore = {
    async getSettings() {
      return { ...settings };
    },
    async updateSettings(input: UpdateHospitalSettingsInput) {
      Object.assign(settings, input, { updated_at: new Date().toISOString() });
      return { ...settings };
    },
    async listDoctors(opts) {
      return (opts?.activeOnly ? doctors.filter((d) => d.active) : doctors).map((d) => ({
        ...d,
      }));
    },
    async getDoctorById(doctorId: string) {
      return doctors.find((d) => d.id === doctorId) ?? null;
    },
    async createDoctor(input: CreateDoctorInput) {
      const code = formatDoctorCode(doctors.length + 1);
      const doc: DoctorRecord = {
        id: `DEMO-DOC-${code}`,
        code,
        doctor_name: input.doctor_name,
        specializations_text: input.specializations_text ?? '',
        specialization_tags: input.specialization_tags ?? [],
        consultation_days: input.consultation_days,
        consultation_timings: input.consultation_timings,
        consultation_fee: input.consultation_fee ?? null,
        active: input.active ?? true,
        created_at: TEST_NOW.toISOString(),
        updated_at: TEST_NOW.toISOString(),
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
    async findDoctorsForProblem(problemText: string) {
      return matchActiveDoctorsForProblem(doctors, problemText);
    },
    async findDoctorByName(name: string) {
      const lower = name.trim().toLowerCase();
      return (
        doctors.find((d) => d.doctor_name.trim().toLowerCase().includes(lower)) ?? null
      );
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
        created_at: TEST_NOW.toISOString(),
        updated_at: TEST_NOW.toISOString(),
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
      return found;
    },
    async updateAppointmentFields(id, updates) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      Object.assign(found, updates);
      return found;
    },
    async cancelAppointment(id) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.status = 'cancelled';
      return found;
    },
    async saveNoShowReason(id, reason) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.no_show_reason = reason;
      return found;
    },
    async getDashboardCounts(): Promise<DashboardCounts> {
      return computeDashboardCounts(bookings, '2026-12-17');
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
        patient_name: 'Demo Caller',
        patient_phone: '9876543210',
        appointment_date: '2026-12-18',
        appointment_time: '6:00 PM',
        service_or_problem: 'General',
        doctor_name: 'Dr. Meera Deshmukh',
        trigger,
        status: 'queued',
        no_show_reason: null,
        created_at: TEST_NOW.toISOString(),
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
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async saveCallLog(log: CallLogRecord) {
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async listCallLogs() {
      return callLogs.map((l) => ({ ...l }));
    },
  };

  return { store, bookings, callLogs, doctors };
}

async function startDemoTestServer(handler: ReturnType<typeof createDemoWsHandler>): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer();
  const demoWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const urlPath = (request.url || '').split('?')[0];
    if (urlPath === '/ws/demo') {
      demoWss.handleUpgrade(request, socket, head, (ws) => {
        demoWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  demoWss.on('connection', (ws, req) => {
    void handler.handleConnection(ws, req);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    close: async () => {
      await handler.stopActiveSession('test server shutdown', 'caller_ended');
      demoWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function connectWsClient(
  url: string,
  origin = 'https://dociscan.in'
): Promise<{
  ws: WebSocket;
  events: ServerWsEvent[];
  waitForEvent: (
    predicate: (ev: ServerWsEvent) => boolean,
    timeoutMs?: number
  ) => Promise<ServerWsEvent>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const events: ServerWsEvent[] = [];
    const waiters: Array<{
      predicate: (ev: ServerWsEvent) => boolean;
      resolve: (ev: ServerWsEvent) => void;
    }> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    const ws = new WebSocket(url, { headers: { Origin: origin } });

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as ServerWsEvent;
        events.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].predicate(parsed)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(parsed);
          }
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.on('close', (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf?.toString() || '' };
      while (closeWaiters.length > 0) {
        const cb = closeWaiters.shift();
        cb?.(closedInfo);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        events,
        waitForEvent: (predicate, timeoutMs = 4000) => {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise<ServerWsEvent>((res, rej) => {
            const timer = setTimeout(() => {
              rej(
                new Error(
                  `Timed out waiting for WS event after ${timeoutMs}ms. Received: ${JSON.stringify(events.map((e) => e.type))}`
                )
              );
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (ev) => {
                clearTimeout(timer);
                res(ev);
              },
            });
          });
        },
        waitForClose: (timeoutMs = 4000) => {
          if (closedInfo) return Promise.resolve(closedInfo);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out waiting for WS close after ${timeoutMs}ms`));
            }, timeoutMs);
            closeWaiters.push((info) => {
              clearTimeout(timer);
              res(info);
            });
          });
        },
      });
    });

    ws.once('error', (err) => reject(err));
  });
}

describe('Public Website Demo Mode (/ws/demo + dociscan_demo DB)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('Test 1 & 2: accepts cross-origin /ws/demo without auth, speaks Hindi greeting, completes Dr. Rohan Kulkarni booking via pet-dard problem, emits booking_confirmed, and keeps production isolated', async () => {
    const demoData = createInMemoryDemoStore('Dociscan Demo Hospital');
    const prodData = createInMemoryDemoStore('ENOVA HOSPITAL');
    const demoSyncHub = new RealtimeSyncHub();
    const prodSyncHub = new RealtimeSyncHub();
    const prodEvents: PortalWsEvent[] = [];
    prodSyncHub.registerPortalClient({
      readyState: WebSocket.OPEN,
      send: (payload: string) => {
        prodEvents.push(JSON.parse(payload) as PortalWsEvent);
      },
      once: () => {},
    } as unknown as WebSocket);

    const liveMsgRef: { fn: ((m: LiveServerMessage) => void) | null } = { fn: null };
    let capturedConnectParams: LiveConnectParameters | null = null;
    const clientPrompts: string[] = [];
    const fakeAudio = makeFakePcmBase64();

    const handler = createDemoWsHandler({
      isDemoDbConnected: () => true,
      getDemoStore: () => demoData.store,
      demoSyncHub,
      config: createTestConfig(),
      callerSettleMs: 1,
      now: TEST_NOW,
      liveConnectFn: async (params) => {
        capturedConnectParams = params;
        liveMsgRef.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          liveMsgRef.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: unknown) => {
            const text =
              (c as { turns?: Array<{ parts?: Array<{ text?: string }> }> })?.turns?.[0]
                ?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    const srv = await startDemoTestServer(handler);
    cleanups.push(srv.close);

    const client = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`, 'https://dociscan.in');
    const readyEv = await client.waitForEvent((e) => e.type === 'ready');
    assert.equal(readyEv.type, 'ready');
    if (readyEv.type === 'ready') {
      assert.equal(readyEv.hospitalName, 'Dociscan Demo Hospital');
      assert.equal(readyEv.model, 'gemini-3.8-live');
      assert.equal(readyEv.voice, 'Kore');
    }

    // Verify gemini-3.8-live + Kore + NO thinkingConfig
    assert.ok(capturedConnectParams);
    assert.equal((capturedConnectParams as LiveConnectParameters).model, 'gemini-3.8-live');
    assert.equal(
      (capturedConnectParams as { config?: { thinkingConfig?: unknown } }).config?.thinkingConfig,
      undefined
    );

    // Emit opening Hindi greeting with AI assistant & recording disclosure
    const greetingText =
      'नमस्ते, Dociscan Demo Hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। कृपया अपना पूरा नाम बताइए।';
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
        outputTranscription: { text: greetingText },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await client.waitForEvent(
      (e) => e.type === 'transcript' && e.entry.text.includes('Dociscan Demo Hospital')
    );
    client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));

    const sendCallerAndAgent = async (callerSpeech: string, agentReply: string) => {
      liveMsgRef.fn?.({
        serverContent: { inputTranscription: { text: callerSpeech } },
      } as LiveServerMessage);
      client.ws.send(JSON.stringify({ type: 'user_speech', active: false }));
      await new Promise((r) => setTimeout(r, 15));
      if (agentReply) {
        liveMsgRef.fn?.({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
            },
            outputTranscription: { text: agentReply },
            turnComplete: true,
          },
        } as LiveServerMessage);
        client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await sendCallerAndAgent('Mera naam Rahul Sharma hai', 'आपकी उम्र क्या है?');
    await sendCallerAndAgent('32 saal', 'आपका मोबाइल नंबर क्या है?');
    await sendCallerAndAgent(
      '9876543210',
      'आपका मोबाइल नंबर 9-8-7-6-5, 4-3-2-1-0 है, क्या यह सही है?'
    );
    await sendCallerAndAgent('haan sahi hai', 'आपको क्या समस्या है?');
    await sendCallerAndAgent(
      'पेट दर्द है',
      'पेट दर्द के लिए हमारे डॉक्टर Dr. Rohan Kulkarni उपलब्ध हैं। क्या आप उनसे अपॉइंटमेंट बुक करना चाहेंगे?'
    );
    await sendCallerAndAgent('Dr. Rohan Kulkarni', 'आप किस तारीख को आना चाहेंगे?');
    await sendCallerAndAgent('kal', 'आप किस समय आना चाहेंगे?');
    await sendCallerAndAgent(
      'sham 6 baje',
      'Rahul Sharma, 32 साल, नंबर 9-8-7-6-5, 4-3-2-1-0, पेट दर्द, Dr. Rohan Kulkarni, 18 December, शाम 6:00 बजे — क्या मैं इसे बुक कर दूँ?'
    );
    await sendCallerAndAgent('haan, sahi hai', '');

    // Gemini invokes save_booking tool after caller confirms
    liveMsgRef.fn?.({
      toolCall: {
        functionCalls: [
          {
            id: 'fc-demo-1',
            name: 'save_booking',
            args: {
              name: 'Rahul Sharma',
              age: 32,
              phone: '9876543210',
              service: 'पेट दर्द है',
              doctor_name: 'Dr. Rohan Kulkarni',
              date: '2026-12-18',
              time: '6:00 PM',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    const confirmedEv = await client.waitForEvent((e) => e.type === 'booking_confirmed');
    assert.equal(confirmedEv.type, 'booking_confirmed');
    if (confirmedEv.type === 'booking_confirmed') {
      assert.equal(confirmedEv.booking.id, '20261218-02-001');
      assert.equal(confirmedEv.booking.appointment_id, '20261218-02-001');
      assert.equal(confirmedEv.booking.patient_name, 'Rahul Sharma');
      assert.equal(confirmedEv.booking.age, 32);
      assert.equal(confirmedEv.booking.phone, '9876543210');
      assert.equal(confirmedEv.booking.doctor_name, 'Dr. Rohan Kulkarni');
      assert.equal(confirmedEv.booking.date, '2026-12-18');
      assert.equal(confirmedEv.booking.time, '6:00 PM');
    }

    // Disconnect caller -> check DB & syncHub isolation
    client.ws.send(JSON.stringify({ type: 'end_call' }));
    await client.waitForClose();

    assert.equal(demoData.bookings.length, 1);
    assert.equal(demoData.bookings[0].id, '20261218-02-001');
    assert.equal(demoData.callLogs.length, 1);
    assert.equal(prodData.bookings.length, 0);
    assert.equal(prodData.callLogs.length, 0);
    assert.equal(prodEvents.length, 0);
  });

  it('Test 3: enforces single concurrent demo call (busy + close for 2nd caller), frees slot after hangup, and fails closed when demo DB is down', async () => {
    const demoData = createInMemoryDemoStore('Dociscan Demo Hospital');
    let demoConnected = true;

    const handler = createDemoWsHandler({
      isDemoDbConnected: () => demoConnected,
      getDemoStore: () => (demoConnected ? demoData.store : null),
      getDemoDbError: () => 'Demo database offline',
      demoSyncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      liveConnectFn: async (params) => {
        params.callbacks?.onopen?.();
        setImmediate(() => {
          params.callbacks?.onmessage?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    const srv = await startDemoTestServer(handler);
    cleanups.push(srv.close);

    // Caller 1 occupies the single demo slot
    const caller1 = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    await caller1.waitForEvent((e) => e.type === 'ready');
    assert.equal(handler.isBusy(), true);

    // Caller 2 arrives while Caller 1 is active -> must receive { type: 'busy' } and close
    const caller2 = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    const busyEv = await caller2.waitForEvent((e) => e.type === 'busy');
    assert.deepEqual(busyEv, { type: 'busy' });
    const caller2Closed = await caller2.waitForClose();
    assert.equal(caller2Closed.code, 1000);

    // Caller 1 hangs up -> slot becomes free for Caller 3
    caller1.ws.close(1000, 'Caller done');
    await caller1.waitForClose();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(handler.isBusy(), false);

    const caller3 = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    const ready3 = await caller3.waitForEvent((e) => e.type === 'ready');
    assert.equal(ready3.type, 'ready');
    caller3.ws.close(1000, 'Done');
    await caller3.waitForClose();
    await new Promise((r) => setTimeout(r, 30));

    // When Demo DB is unreachable -> fail closed with error, never fall back to production DB
    demoConnected = false;
    const caller4 = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    const errEv = await caller4.waitForEvent((e) => e.type === 'error');
    assert.equal(errEv.type, 'error');
    const c4Close = await caller4.waitForClose();
    assert.equal(c4Close.code, 1013);
  });

  it('Test 4: enforces 180-second demo cap constant and emits closing line + demo_ended time_limit + closes socket cleanly', async () => {
    assert.equal(DEMO_MAX_CALL_DURATION_SECONDS, 180);

    const demoData = createInMemoryDemoStore('Dociscan Demo Hospital');
    const liveMsgRef: { fn: ((m: LiveServerMessage) => void) | null } = { fn: null };
    const clientPrompts: string[] = [];
    const fakeAudio = makeFakePcmBase64();

    const handler = createDemoWsHandler({
      isDemoDbConnected: () => true,
      getDemoStore: () => demoData.store,
      demoSyncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      maxCallDurationMs: 120,
      waitingWatchdogMs: 25,
      liveConnectFn: async (params) => {
        liveMsgRef.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          liveMsgRef.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: unknown) => {
            const text =
              (c as { turns?: Array<{ parts?: Array<{ text?: string }> }> })?.turns?.[0]
                ?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    const srv = await startDemoTestServer(handler);
    cleanups.push(srv.close);

    const client = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    await client.waitForEvent((e) => e.type === 'ready');

    // Emit opening greeting so controller transitions from AGENT_SPEAKING -> WAITING_FOR_CALLER
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: {
          text: 'नमस्ते, Dociscan Demo Hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है।',
        },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await client.waitForEvent((e) => e.type === 'transcript');
    client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));

    // Wait for max_duration prompt to fire after 120ms cap
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        if (clientPrompts.some((p) => p.includes('exact polite closing line'))) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Expected max_duration closing prompt'));
        }
      }, 15);
    });

    // Agent speaks closing line and playback finishes -> auto_hangup + demo_ended + close
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: { text: 'कॉल करने के लिए धन्यवाद, नमस्ते!' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));

    const demoEndedEv = await client.waitForEvent((e) => e.type === 'demo_ended');
    assert.deepEqual(demoEndedEv, { type: 'demo_ended', reason: 'time_limit' });
    await client.waitForEvent(
      (e) => e.type === 'auto_hangup' && e.reason === 'max_duration'
    );
    await client.waitForClose();

    assert.equal(demoData.callLogs.length, 1);
    assert.equal(demoData.callLogs[0].end_reason, 'max_duration');
  });

  it('Test 5: English caller speech switches agent to English, matches Dr. Priya Sharma for tooth pain, and uses English closing line on time limit', async () => {
    const demoData = createInMemoryDemoStore('Dociscan Demo Hospital');
    const liveMsgRef: { fn: ((m: LiveServerMessage) => void) | null } = { fn: null };
    const clientPrompts: string[] = [];
    const fakeAudio = makeFakePcmBase64();

    const handler = createDemoWsHandler({
      isDemoDbConnected: () => true,
      getDemoStore: () => demoData.store,
      demoSyncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      callerSettleMs: 1,
      maxCallDurationMs: 5000,
      waitingWatchdogMs: 25,
      now: TEST_NOW,
      liveConnectFn: async (params) => {
        liveMsgRef.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          liveMsgRef.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: unknown) => {
            const text =
              (c as { turns?: Array<{ parts?: Array<{ text?: string }> }> })?.turns?.[0]
                ?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    const srv = await startDemoTestServer(handler);
    cleanups.push(srv.close);

    const client = await connectWsClient(`ws://127.0.0.1:${srv.port}/ws/demo`);
    await client.waitForEvent((e) => e.type === 'ready');

    // Opening greeting finishes first
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: {
          text: 'नमस्ते, Dociscan Demo Hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है।',
        },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await client.waitForEvent((e) => e.type === 'transcript');
    client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));
    await new Promise((r) => setTimeout(r, 15));

    const sendEnglishTurn = async (callerSpeech: string, agentReply: string) => {
      liveMsgRef.fn?.({
        serverContent: { inputTranscription: { text: callerSpeech } },
      } as LiveServerMessage);
      client.ws.send(JSON.stringify({ type: 'user_speech', active: false }));
      await new Promise((r) => setTimeout(r, 15));
      if (agentReply) {
        liveMsgRef.fn?.({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
            },
            outputTranscription: { text: agentReply },
            turnComplete: true,
          },
        } as LiveServerMessage);
        client.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await sendEnglishTurn('My name is Ananya Verma', 'May I know your age?');
    await sendEnglishTurn('28', 'Please tell me your mobile number.');
    await sendEnglishTurn(
      '9876543210',
      'Your number is 9-8-7-6-5, 4-3-2-1-0, is that correct?'
    );
    await sendEnglishTurn('yes correct', 'What health problem are you facing?');
    await sendEnglishTurn(
      'tooth pain',
      'For tooth pain, Dr. Priya Sharma is available. Would you like to book with Dr. Priya Sharma?'
    );
    await sendEnglishTurn('Dr. Priya Sharma', 'Which date would you prefer?');
    await sendEnglishTurn('tomorrow', 'What time works for you?');
    await sendEnglishTurn(
      '5 pm',
      'Ananya Verma, age 28, number 9-8-7-6-5, 4-3-2-1-0, tooth pain, Dr. Priya Sharma, 18 December, 5:00 PM — shall I confirm this booking?'
    );
    await sendEnglishTurn('yes please book it', '');

    // Save booking for Dr. Priya Sharma (03)
    liveMsgRef.fn?.({
      toolCall: {
        functionCalls: [
          {
            id: 'fc-demo-en',
            name: 'save_booking',
            args: {
              name: 'Ananya Verma',
              age: 28,
              phone: '9876543210',
              service: 'tooth pain',
              doctor_name: 'Dr. Priya Sharma',
              date: '2026-12-18',
              time: '5:00 PM',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    const confirmedEv = await client.waitForEvent((e) => e.type === 'booking_confirmed');
    assert.equal(confirmedEv.type, 'booking_confirmed');
    if (confirmedEv.type === 'booking_confirmed') {
      assert.equal(confirmedEv.booking.id, '20261218-03-001');
      assert.equal(confirmedEv.booking.doctor_name, 'Dr. Priya Sharma');
    }

    assert.ok(clientPrompts.some((p) => p.includes('simple, clear Indian English')));
    client.ws.close(1000, 'Done');
    await client.waitForClose();
    await new Promise((r) => setTimeout(r, 25));

    // Also verify English caller hits English closing line on 180s max_duration
    const handlerShortEn = createDemoWsHandler({
      isDemoDbConnected: () => true,
      getDemoStore: () => demoData.store,
      demoSyncHub: new RealtimeSyncHub(),
      config: createTestConfig(),
      callerSettleMs: 1,
      maxCallDurationMs: 120,
      waitingWatchdogMs: 25,
      now: TEST_NOW,
      liveConnectFn: async (params) => {
        liveMsgRef.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          liveMsgRef.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (c: unknown) => {
            const text =
              (c as { turns?: Array<{ parts?: Array<{ text?: string }> }> })?.turns?.[0]
                ?.parts?.[0]?.text ?? '';
            if (text) clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });
    const srvEn = await startDemoTestServer(handlerShortEn);
    cleanups.push(srvEn.close);
    const clientEn = await connectWsClient(`ws://127.0.0.1:${srvEn.port}/ws/demo`);
    await clientEn.waitForEvent((e) => e.type === 'ready');
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: { text: 'Hello, welcome to Dociscan Demo Hospital.' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await clientEn.waitForEvent((e) => e.type === 'transcript');
    clientEn.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));
    liveMsgRef.fn?.({
      serverContent: { inputTranscription: { text: 'Hello please speak in English' } },
    } as LiveServerMessage);
    clientEn.ws.send(JSON.stringify({ type: 'user_speech', active: false }));

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        if (
          clientPrompts.some(
            (p) =>
              p.includes(
                'Our demo call time limit is complete, so I will wrap up the call now'
              ) && p.includes('simple, clear Indian English')
          )
        ) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Expected English max_duration closing line & English directive'));
        }
      }, 15);
    });

    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: { text: 'Thank you for calling. Goodbye!' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    clientEn.ws.send(JSON.stringify({ type: 'playback_state', playing: false }));

    await clientEn.waitForEvent((e) => e.type === 'demo_ended');
    await clientEn.waitForClose();
  });

  it('Test 6: demo DB URI rewriting, isolated Mongoose connection safety, idempotent seed, Hindi doctor matching, and 24-hour cleanup', async () => {
    assert.equal(
      extractMongoDbName('mongodb+srv://user:pass@cluster0.xyz.mongodb.net/enova_prod?retryWrites=true'),
      'enova_prod'
    );
    assert.equal(
      buildDemoMongoUri('mongodb+srv://user:pass@cluster0.xyz.mongodb.net/enova_prod?retryWrites=true', 'dociscan_demo'),
      'mongodb+srv://user:pass@cluster0.xyz.mongodb.net/dociscan_demo?retryWrites=true'
    );
    assert.equal(
      buildDemoMongoUri('mongodb://127.0.0.1:27017', 'dociscan_demo'),
      'mongodb://127.0.0.1:27017/dociscan_demo'
    );

    // Refuses to boot if prod DB name matches DEMO_DB_NAME
    const collidingMgr = new DemoDatabaseManager(
      'mongodb://127.0.0.1:27017/dociscan_demo',
      'dociscan_demo'
    );
    const refusal = await collidingMgr.connectAndSeed();
    assert.equal(refusal.connected, false);
    assert.match(refusal.error ?? '', /Refusing demo DB startup/);

    // Verify createDemoModels binds strictly to isolated connection (never global mongoose)
    const conn = mongoose.createConnection();
    const models = createDemoModels(conn);
    assert.equal(models.DoctorModel.db, conn);
    assert.equal(models.AppointmentModel.db, conn);
    assert.notEqual(models.DoctorModel.db, mongoose.connection);

    // Verify Hindi & English problem matching for seeded doctors 01, 02, 03
    const seededDoctors = buildDemoSeedDoctors(TEST_NOW.toISOString());
    assert.equal(seededDoctors.length, 3);
    assert.equal(seededDoctors[0].code, '01');
    assert.equal(seededDoctors[1].code, '02');
    assert.equal(seededDoctors[2].code, '03');
    assert.equal(matchActiveDoctorsForProblem(seededDoctors, 'बुखार है')[0]?.doctor_name, 'Dr. Meera Deshmukh');
    assert.equal(matchActiveDoctorsForProblem(seededDoctors, 'पेट दर्द है')[0]?.doctor_name, 'Dr. Rohan Kulkarni');
    assert.equal(matchActiveDoctorsForProblem(seededDoctors, 'दांत दर्द है')[0]?.doctor_name, 'Dr. Priya Sharma');

    // Verify idempotent seedDemoDatabase + 24-hour cleanup queries with mock ClinicMongoModels
    const storedSettingsRef: { val: { hospital_name?: string } | null } = { val: null };
    const storedDoctors: DoctorRecord[] = [];
    let counterMax = 0;
    const deletedFilters: Array<{ model: string; cutoff: string }> = [];

    const mockModels = {
      HospitalSettingsModel: {
        findOne: () => ({ lean: () => ({ exec: async () => storedSettingsRef.val }) }),
        create: async (doc: { hospital_name?: string }) => {
          storedSettingsRef.val = doc;
          return doc;
        },
      },
      DoctorModel: {
        find: () => ({ lean: () => ({ exec: async () => storedDoctors }) }),
        create: async (doc: DoctorRecord) => {
          storedDoctors.push(doc);
          return doc;
        },
      },
      CounterModel: {
        updateOne: (_q: unknown, u: { $max?: { seq?: number } }) => ({
          exec: async () => {
            counterMax = Math.max(counterMax, u.$max?.seq ?? 0);
            return { acknowledged: true };
          },
        }),
      },
      AppointmentModel: {
        deleteMany: (q: { created_at?: { $lt?: string } }) => ({
          exec: async () => {
            deletedFilters.push({ model: 'Appointment', cutoff: q.created_at?.$lt ?? '' });
            return { deletedCount: 2 };
          },
        }),
      },
      CallLogModel: {
        deleteMany: (q: { started_at?: { $lt?: string } }) => ({
          exec: async () => {
            deletedFilters.push({ model: 'CallLog', cutoff: q.started_at?.$lt ?? '' });
            return { deletedCount: 3 };
          },
        }),
      },
      FollowupCallModel: {
        deleteMany: (q: { created_at?: { $lt?: string } }) => ({
          exec: async () => {
            deletedFilters.push({ model: 'FollowupCall', cutoff: q.created_at?.$lt ?? '' });
            return { deletedCount: 0 };
          },
        }),
      },
    } as unknown as ClinicMongoModels;

    const firstSeed = await seedDemoDatabase(mockModels, TEST_NOW);
    assert.deepEqual(firstSeed, { seededSettings: true, seededDoctors: 3 });
    assert.equal(storedSettingsRef.val?.hospital_name, 'Dociscan Demo Hospital');
    assert.equal(counterMax, 3);

    // Second seed is strictly idempotent (adds 0 duplicates)
    const secondSeed = await seedDemoDatabase(mockModels, TEST_NOW);
    assert.deepEqual(secondSeed, { seededSettings: false, seededDoctors: 0 });
    assert.equal(storedDoctors.length, 3);

    // 24-hour cleanup targets only bookings, call logs, and followups older than 24h (never doctors/settings)
    const cleanupRes = await cleanupExpiredDemoData(mockModels, TEST_NOW);
    assert.deepEqual(cleanupRes, {
      deletedAppointments: 2,
      deletedCallLogs: 3,
      deletedFollowups: 0,
    });
    const expectedCutoff = new Date(TEST_NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
    assert.equal(deletedFilters.length, 3);
    assert.ok(deletedFilters.every((f) => f.cutoff === expectedCutoff));
  });
});
