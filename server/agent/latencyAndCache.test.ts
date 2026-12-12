import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_COLLECTED_DETAILS,
  type BookingRecord,
  type BookingStatus,
  type CollectedDetails,
  type DashboardCounts,
  type DoctorRecord,
  type FollowupCallTask,
  type FollowupTaskStatus,
  type FollowupTrigger,
  type HospitalSettings,
} from '../../shared/types';
import type {
  ClinicDataStore,
  CreateAppointmentInput,
  CreateDoctorInput,
  UpdateDoctorInput,
  UpdateHospitalSettingsInput,
} from '../db/clinicRepository';
import {
  CachedClinicDataStore,
  type BackgroundWriteFailure,
} from '../db/clinicCache';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook';
import {
  doctorsConflictForSlot,
  formatLocalDateIso,
  normalizeDateKey,
  normalizeSlotTimeKey,
} from '../storage/slotUtils';
import {
  findActiveDoctorByName,
  matchActiveDoctorsForProblem,
} from '../storage/doctorMatcher';
import {
  extractDetailsFromTurn,
  normalizePhoneDigits,
} from './detailExtractor';
import { SessionLatencyTracker } from './latencyTracker';
import { buildSystemInstruction } from './systemPrompt';
import { executeAgentTool } from './tools';

const BASE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'multi-specialty hospital',
  services: ['General Consultation', 'Dermatology', 'Dental Care'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '42 MG Road, Indore',
  human_callback_number: '+91-731-400-2200',
  default_language: 'English',
  autocall_enabled: true,
  autocall_grace_minutes: 0,
  updated_at: '2026-12-05T08:00:00.000Z',
};

class InMemoryBaseStore implements ClinicDataStore {
  settings: HospitalSettings = { ...BASE_SETTINGS };
  doctors: DoctorRecord[] = [];
  appointments: BookingRecord[] = [];
  followups: FollowupCallTask[] = [];
  failCreate = false;
  createAttempts = 0;
  readCount = 0;

  async getSettings(): Promise<HospitalSettings> {
    this.readCount += 1;
    return { ...this.settings };
  }
  async updateSettings(patch: UpdateHospitalSettingsInput) {
    this.settings = {
      ...this.settings,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    return { ...this.settings };
  }
  async listDoctors(options?: { activeOnly?: boolean }) {
    this.readCount += 1;
    return this.doctors.filter((d) => !options?.activeOnly || d.active);
  }
  async getDoctorById(id: string) {
    return this.doctors.find((d) => d.id === id) ?? null;
  }
  async createDoctor(input: CreateDoctorInput): Promise<DoctorRecord> {
    const now = new Date().toISOString();
    const doc: DoctorRecord = {
      id: `DOC-${this.doctors.length + 1}`,
      doctor_name: input.doctor_name,
      specializations_text: input.specializations_text ?? '',
      specialization_tags: input.specialization_tags ?? [],
      consultation_days: input.consultation_days,
      consultation_timings: input.consultation_timings,
      consultation_fee: input.consultation_fee ?? null,
      active: input.active ?? true,
      created_at: now,
      updated_at: now,
    };
    this.doctors.push(doc);
    return doc;
  }
  async updateDoctor(id: string, patch: UpdateDoctorInput) {
    const d = this.doctors.find((x) => x.id === id);
    if (!d) return null;
    Object.assign(d, patch);
    return d;
  }
  async deleteDoctor(id: string) {
    const idx = this.doctors.findIndex((x) => x.id === id);
    if (idx === -1) return false;
    this.doctors.splice(idx, 1);
    return true;
  }
  async findDoctorsForProblem(q: string) {
    this.readCount += 1;
    return matchActiveDoctorsForProblem(this.doctors, q);
  }
  async findDoctorByName(n: string) {
    this.readCount += 1;
    return findActiveDoctorByName(this.doctors, n) ?? null;
  }
  async listAppointments() {
    this.readCount += 1;
    return [...this.appointments];
  }
  async getAppointmentById(id: string) {
    return this.appointments.find((a) => a.id === id) ?? null;
  }
  async findAppointments(query: {
    phone?: string;
    name?: string;
    includeCancelled?: boolean;
  }) {
    this.readCount += 1;
    return this.appointments.filter(
      (a) =>
        (query.includeCancelled || a.status !== 'cancelled') &&
        ((query.phone &&
          normalizePhoneDigits(a.phone).endsWith(
            normalizePhoneDigits(query.phone).slice(-10)
          )) ||
          (query.name &&
            a.patient_name.toLowerCase().includes(query.name.toLowerCase())))
    );
  }
  async checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }) {
    return (
      this.appointments.find(
        (a) =>
          a.status !== 'cancelled' &&
          a.id !== input.excludeId &&
          normalizeDateKey(a.appointment_date) === normalizeDateKey(input.date) &&
          normalizeSlotTimeKey(a.appointment_time) ===
            normalizeSlotTimeKey(input.time) &&
          doctorsConflictForSlot(a.doctor_name, input.doctor_name ?? '')
      ) ?? null
    );
  }
  async createAppointment(input: CreateAppointmentInput) {
    this.createAttempts += 1;
    if (this.failCreate) {
      throw new Error('Simulated MongoDB write failure');
    }
    const conflict = await this.checkSlotConflict({
      date: input.appointment_date,
      time: input.appointment_time,
      doctor_name: input.doctor_name,
    });
    if (conflict) return { conflict };
    const now = new Date().toISOString();
    const record: BookingRecord = {
      id: input.id || `APT-${this.appointments.length + 1}`,
      patient_name: input.patient_name,
      age: input.age ?? null,
      phone: normalizePhoneDigits(input.phone),
      service_or_problem: input.service_or_problem,
      doctor_name: input.doctor_name ?? '',
      appointment_date: normalizeDateKey(input.appointment_date),
      appointment_time: input.appointment_time,
      status: 'booked',
      source: input.source ?? 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: now,
      updated_at: now,
      full_transcript: input.full_transcript ?? [],
    };
    this.appointments.push(record);
    return { booking: record };
  }
  async rescheduleAppointment() {
    return { notFound: true };
  }
  async updateAppointmentStatus(_id: string, _status: BookingStatus) {
    return null;
  }
  async cancelAppointment() {
    return null;
  }
  async saveNoShowReason() {
    return null;
  }
  async getDashboardCounts(date = formatLocalDateIso()): Promise<DashboardCounts> {
    return {
      date,
      total: 0,
      completed: 0,
      not_arrived: 0,
      rescheduled: 0,
      followup_pending: 0,
      no_show: 0,
      cancelled: 0,
    };
  }
  async listFollowups(_filter?: { statuses?: FollowupTaskStatus[] }) {
    return this.followups;
  }
  async getFollowupById() {
    return null;
  }
  async enqueueFollowup(_id: string, _t: FollowupTrigger) {
    return {};
  }
  async updateFollowupStatus() {
    return null;
  }
  async countAppointments() {
    return this.appointments.length;
  }
}

test('CachedClinicDataStore serves prefetched tool lookups from RAM in <50ms and syncs portal edits immediately', async () => {
  const base = new InMemoryBaseStore();
  await base.createDoctor({
    doctor_name: 'Dr. Arvind Menon',
    specializations_text: 'General Medicine, Fever, Cold',
    specialization_tags: ['general', 'fever', 'cold'],
    consultation_days: 'Mon - Sat',
    consultation_timings: '9:00 AM - 2:00 PM',
    consultation_fee: '₹500',
    active: true,
  });

  const todayIso = formatLocalDateIso(new Date());
  await base.createAppointment({
    patient_name: 'Asha Rao',
    age: 40,
    phone: '9800011122',
    service_or_problem: 'Fever',
    doctor_name: 'Dr. Arvind Menon',
    appointment_date: todayIso,
    appointment_time: '10:00 AM',
  });

  const cache = new CachedClinicDataStore(base);
  await cache.prefetch(true);
  const readsAfterPrefetch = base.readCount;

  let details: CollectedDetails = { ...INITIAL_COLLECTED_DETAILS };
  const ctx = {
    settings: BASE_SETTINGS,
    repo: cache,
    syncHook: new LocalOnlySyncHook(),
    getTranscript: () => [],
    getDetails: () => details,
    setDetails: (next: CollectedDetails) => {
      details = next;
    },
  };

  const t0 = Date.now();
  const docRes = await executeAgentTool(
    'get_doctors_for_problem',
    { problem_or_specialization: 'bukhaar' },
    ctx
  );
  const infoRes = await executeAgentTool('get_hospital_info', {}, ctx);
  const elapsed = Date.now() - t0;

  assert.equal(docRes.response.ok, true);
  assert.equal(docRes.cached, true);
  assert.equal(
    (docRes.response.booked_slots_today_and_tomorrow as unknown[]).length,
    1
  );
  assert.equal(infoRes.response.ok, true);
  assert.equal(infoRes.response.hospital_name, 'Sunrise Health Hospital');
  assert.equal(infoRes.cached, true);
  assert.equal(base.readCount, readsAfterPrefetch, 'Zero DB hits after warm cache');
  assert.ok(elapsed < 50, `Expected <50ms from RAM cache, got ${elapsed}ms`);

  // Portal sync immediately reflects new doctor without DB round-trip
  cache.syncDoctorsFromExternal([
    ...base.doctors,
    {
      id: 'DOC-99',
      doctor_name: 'Dr. Kavita Shah',
      specializations_text: 'Dental, Toothache',
      specialization_tags: ['dental', 'toothache'],
      consultation_days: 'Mon - Fri',
      consultation_timings: '10:00 AM - 5:00 PM',
      consultation_fee: '₹400',
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ]);
  const dentalMatch = await cache.findDoctorsForProblem('toothache');
  assert.equal(dentalMatch.length, 1);
  assert.equal(dentalMatch[0].doctor_name, 'Dr. Kavita Shah');
});

test('createAppointmentFast checks RAM conflicts in <50ms, writes asynchronously, and rolls back with portal error on failure', async () => {
  const base = new InMemoryBaseStore();
  const failures: BackgroundWriteFailure[] = [];
  const cache = new CachedClinicDataStore(base, {
    onBackgroundError: (f) => failures.push(f),
  });
  await cache.prefetch(true);

  const t0 = Date.now();
  const created = await cache.createAppointmentFast({
    patient_name: 'Rahul Verma',
    age: 32,
    phone: '9876543210',
    service_or_problem: 'General Physician',
    doctor_name: 'Dr. Arvind Menon',
    appointment_date: '2026-12-07',
    appointment_time: '11:00 AM',
  });
  const fastMs = Date.now() - t0;

  assert.ok(created.booking);
  assert.ok(fastMs < 50, `Expected <50ms optimistic booking, got ${fastMs}ms`);

  // Immediate double-booking check hits RAM before background write even settles
  const dup = await cache.createAppointmentFast({
    patient_name: 'Other Patient',
    age: 29,
    phone: '9811111111',
    service_or_problem: 'General Physician',
    doctor_name: 'Dr. Arvind Menon',
    appointment_date: '2026-12-07',
    appointment_time: '11:00 AM',
  });
  assert.ok(dup.conflict);

  await cache.waitForPendingWrites();
  assert.equal(base.appointments.length, 1);
  assert.equal(base.appointments[0].id, created.booking.id);

  // Persistent DB failure triggers 3 retries, rollback from RAM, and error callback
  base.failCreate = true;
  const failing = await cache.createAppointmentFast({
    patient_name: 'Retry Patient',
    age: 45,
    phone: '9899999999',
    service_or_problem: 'Checkup',
    doctor_name: 'Dr. Arvind Menon',
    appointment_date: '2026-12-08',
    appointment_time: '12:00 PM',
  });
  assert.ok(failing.booking);
  await cache.waitForPendingWrites();

  assert.equal(failures.length, 1);
  assert.equal(failures[0].bookingId, failing.booking.id);
  const rolledBack = await cache.getAppointmentById(failing.booking.id);
  assert.equal(rolledBack, null, 'Failed write must roll back from RAM cache');
});

test('SessionLatencyTracker spans caller end -> tool -> first audio and formats [Latency] log', () => {
  const logs: string[] = [];
  const tracker = new SessionLatencyTracker('TEST-S1', (line) => logs.push(line));

  tracker.markCallerTurnEnded('service_doctor', 1000);
  tracker.recordToolCall('get_doctor_schedule', 3, true);
  // Intermediate tool-call turnComplete before audio must NOT flush early
  assert.equal(tracker.flushTurn(), null);

  const gap = tracker.markFirstModelAudio(2150);
  assert.equal(gap, 1150);
  tracker.recordContextTokens(3126);
  const entry = tracker.flushTurn();

  assert.ok(entry);
  assert.equal(entry.turnGapMs, 1150);
  assert.equal(entry.contextTokens, 3126);
  assert.equal(entry.tools[0].name, 'get_doctor_schedule');
  assert.equal(entry.tools[0].ms, 3);
  assert.match(
    logs[0],
    /\[Latency\] session=TEST-S1 turn=1 \(service_doctor\) turn_gap_ms=1150ms tool=get_doctor_schedule=3ms\(cache\) context_tokens=3126/
  );
});

test('Full uncompressed system prompt includes hospital name, Hindi greeting, live tools, and mandatory honesty rules', () => {
  const prompt = buildSystemInstruction(BASE_SETTINGS, []);
  assert.ok(
    prompt.length > 3500,
    `Expected full uncompressed system prompt >3500 chars, got ${prompt.length}`
  );
  assert.ok(prompt.includes('Sunrise Health Hospital'));
  assert.ok(
    prompt.includes(
      'नमस्ते, Sunrise Health Hospital में आपका स्वागत है। मैं अस्पताल की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद कर सकती हूँ?'
    )
  );
  assert.ok(prompt.includes('get_hospital_info'));
  assert.ok(prompt.includes('get_doctors_for_problem'));
  assert.ok(prompt.includes('get_doctor_schedule'));
  assert.ok(prompt.includes('save_booking'));
  assert.ok(prompt.includes('DIGIT BY DIGIT'));
  assert.ok(
    prompt.includes(
      'Iske baare me main reception se confirm karke batati hoon'
    )
  );
  assert.ok(
    prompt.includes(
      'Lagta hai aap abhi vyast hain, isliye main call yahin samapt kar rahi hoon.'
    )
  );
});

test('extractDetailsFromTurn extracts live patient details without extra Gemini tool calls', () => {
  let d: CollectedDetails = { ...INITIAL_COLLECTED_DETAILS };
  Object.assign(
    d,
    extractDetailsFromTurn(d, 'Namaste, mujhe appointment book karna hai', 'greeting')
  );
  assert.equal(d.intent, 'booking');

  Object.assign(
    d,
    extractDetailsFromTurn(d, 'Mera poora naam Rahul Verma hai.', 'name')
  );
  assert.equal(d.name, 'Rahul Verma');

  Object.assign(d, extractDetailsFromTurn(d, 'Meri umar 32 saal hai.', 'age'));
  assert.equal(d.age, '32');

  Object.assign(
    d,
    extractDetailsFromTurn(d, 'Mera phone number 9876543210 hai.', 'phone')
  );
  assert.equal(d.phone, '98765 43210');

  Object.assign(
    d,
    extractDetailsFromTurn(d, 'Subah 11:00 AM theek rahega.', 'time')
  );
  assert.equal(d.time, '11:00 AM');
});
