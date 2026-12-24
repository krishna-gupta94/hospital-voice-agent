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
  doctorsConflictForSlot,
  formatLocalDateIso,
  normalizeDateKey,
  normalizeSlotTimeKey,
} from '../storage/slotUtils';
import {
  findActiveDoctorByName,
  matchActiveDoctorsForProblem,
} from '../storage/doctorMatcher';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook';
import { normalizePhoneDigits } from './detailExtractor';
import { executeAgentTool } from './tools';

const TEST_HOSPITAL_SETTINGS: HospitalSettings = {
  hospital_name: 'General Care Hospital',
  hospital_type: 'multi-specialty hospital',
  services: ['General Health Checkup', 'Specialist Consultation'],
  clinic_timings: 'Mon-Sun 8 AM - 9 PM',
  address: '14 Residency Enclave, Pune',
  human_callback_number: '+91-20-2614-5500',
  default_language: 'English',
  autocall_enabled: true,
  autocall_grace_minutes: 0,
  updated_at: '2026-12-05T08:00:00.000Z',
};

/**
 * Pure test double implementing single-hospital ClinicDataStore for deterministic
 * unit testing of agent tools without requiring an external MongoDB daemon.
 */
class MockClinicDataStore implements ClinicDataStore {
  settings: HospitalSettings = { ...TEST_HOSPITAL_SETTINGS };
  doctors: DoctorRecord[] = [];
  appointments: BookingRecord[] = [];
  followups: FollowupCallTask[] = [];
  private seq = 1000;

  async getSettings(): Promise<HospitalSettings> {
    return { ...this.settings };
  }

  async updateSettings(
    patch: UpdateHospitalSettingsInput
  ): Promise<HospitalSettings> {
    this.settings = {
      ...this.settings,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    return { ...this.settings };
  }

  async listDoctors(options?: { activeOnly?: boolean }): Promise<DoctorRecord[]> {
    return this.doctors.filter((d) => !options?.activeOnly || d.active);
  }

  async getDoctorById(doctorId: string): Promise<DoctorRecord | null> {
    return this.doctors.find((d) => d.id === doctorId) ?? null;
  }

  async createDoctor(input: CreateDoctorInput): Promise<DoctorRecord> {
    const now = new Date().toISOString();
    const doc: DoctorRecord = {
      id: `DOC-${++this.seq}`,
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

  async updateDoctor(
    doctorId: string,
    patch: UpdateDoctorInput
  ): Promise<DoctorRecord | null> {
    const doc = this.doctors.find((d) => d.id === doctorId);
    if (!doc) return null;
    Object.assign(doc, patch, { updated_at: new Date().toISOString() });
    return doc;
  }

  async deleteDoctor(doctorId: string): Promise<boolean> {
    const idx = this.doctors.findIndex((d) => d.id === doctorId);
    if (idx === -1) return false;
    this.doctors.splice(idx, 1);
    return true;
  }

  async findDoctorsForProblem(
    problemOrSpecialization: string
  ): Promise<DoctorRecord[]> {
    return matchActiveDoctorsForProblem(this.doctors, problemOrSpecialization);
  }

  async findDoctorByName(doctorName: string): Promise<DoctorRecord | null> {
    return findActiveDoctorByName(this.doctors, doctorName) ?? null;
  }

  async listAppointments(filter?: {
    date?: string;
    search?: string;
  }): Promise<BookingRecord[]> {
    return this.appointments.filter((a) => {
      if (
        filter?.date &&
        normalizeDateKey(a.appointment_date) !== normalizeDateKey(filter.date)
      ) {
        return false;
      }
      return true;
    });
  }

  async getAppointmentById(id: string): Promise<BookingRecord | null> {
    return this.appointments.find((a) => a.id === id) ?? null;
  }

  async findAppointments(query: {
    phone?: string;
    name?: string;
    includeCancelled?: boolean;
  }): Promise<BookingRecord[]> {
    const phoneDigits = query.phone ? normalizePhoneDigits(query.phone) : '';
    const nameLower = query.name ? query.name.trim().toLowerCase() : '';
    return this.appointments.filter((a) => {
      if (!query.includeCancelled && a.status === 'cancelled') return false;
      const phoneMatch =
        phoneDigits &&
        normalizePhoneDigits(a.phone).endsWith(phoneDigits.slice(-10));
      const nameMatch =
        nameLower && a.patient_name.toLowerCase().includes(nameLower);
      return Boolean(phoneMatch || nameMatch);
    });
  }

  async checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }): Promise<BookingRecord | null> {
    const targetDate = normalizeDateKey(input.date);
    const targetTime = normalizeSlotTimeKey(input.time);
    return (
      this.appointments.find((a) => {
        if (input.excludeId && a.id === input.excludeId) return false;
        if (a.status === 'cancelled') return false;
        if (normalizeDateKey(a.appointment_date) !== targetDate) return false;
        if (normalizeSlotTimeKey(a.appointment_time) !== targetTime)
          return false;
        return doctorsConflictForSlot(a.doctor_name, input.doctor_name ?? '');
      }) ?? null
    );
  }

  async createAppointment(
    input: CreateAppointmentInput
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }> {
    const conflict = await this.checkSlotConflict({
      date: input.appointment_date,
      time: input.appointment_time,
      doctor_name: input.doctor_name,
    });
    if (conflict) return { conflict };

    const now = new Date().toISOString();
    const record: BookingRecord = {
      id: `APT-2026-${++this.seq}`,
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

  async rescheduleAppointment(
    id: string,
    input: {
      new_date: string;
      new_time: string;
      doctor_name?: string;
      transcript?: BookingRecord['full_transcript'];
    }
  ): Promise<{
    booking?: BookingRecord;
    conflict?: BookingRecord;
    notFound?: boolean;
  }> {
    const appt = await this.getAppointmentById(id);
    if (!appt) return { notFound: true };

    const targetDoctor =
      input.doctor_name !== undefined ? input.doctor_name : appt.doctor_name;
    const conflict = await this.checkSlotConflict({
      date: input.new_date,
      time: input.new_time,
      doctor_name: targetDoctor,
      excludeId: appt.id,
    });
    if (conflict) return { conflict };

    appt.appointment_date = normalizeDateKey(input.new_date);
    appt.appointment_time = input.new_time;
    appt.doctor_name = targetDoctor;
    appt.status = 'rescheduled';
    appt.updated_at = new Date().toISOString();
    if (input.transcript) appt.full_transcript = input.transcript;
    return { booking: appt };
  }

  async updateAppointmentStatus(
    id: string,
    status: BookingStatus
  ): Promise<BookingRecord | null> {
    const appt = await this.getAppointmentById(id);
    if (!appt) return null;
    appt.status = status;
    appt.updated_at = new Date().toISOString();
    return appt;
  }

  async cancelAppointment(
    id: string,
    transcript?: BookingRecord['full_transcript']
  ): Promise<BookingRecord | null> {
    const appt = await this.getAppointmentById(id);
    if (!appt) return null;
    appt.status = 'cancelled';
    appt.updated_at = new Date().toISOString();
    if (transcript) appt.full_transcript = transcript;
    return appt;
  }

  async saveNoShowReason(
    appointmentId: string,
    reason: string,
    options?: {
      followupId?: string;
      transcript?: BookingRecord['full_transcript'];
    }
  ): Promise<BookingRecord | null> {
    const appt = await this.getAppointmentById(appointmentId);
    if (!appt) return null;
    appt.no_show_reason = reason;
    appt.followup_status = 'done';
    if (appt.status === 'booked') appt.status = 'no_show';
    if (options?.transcript) appt.full_transcript = options.transcript;
    appt.updated_at = new Date().toISOString();

    if (options?.followupId) {
      const f = this.followups.find((t) => t.id === options.followupId);
      if (f) {
        f.status = 'done';
        f.no_show_reason = reason;
        f.completed_at = new Date().toISOString();
      }
    }
    return appt;
  }

  async getDashboardCounts(
    date: string = formatLocalDateIso()
  ): Promise<DashboardCounts> {
    const items = await this.listAppointments({ date });
    return {
      date,
      total: items.length,
      completed: items.filter((a) => a.status === 'completed').length,
      not_arrived: items.filter(
        (a) => a.status === 'booked' || a.status === 'no_show'
      ).length,
      rescheduled: items.filter((a) => a.status === 'rescheduled').length,
      followup_pending: items.filter(
        (a) =>
          a.status !== 'completed' &&
          a.status !== 'cancelled' &&
          ['queued', 'calling', 'auto_triggered', 'not_answered'].includes(
            a.followup_status
          )
      ).length,
      no_show: items.filter((a) => a.status === 'no_show').length,
      cancelled: items.filter((a) => a.status === 'cancelled').length,
    };
  }

  async listFollowups(filter?: {
    statuses?: FollowupTaskStatus[];
  }): Promise<FollowupCallTask[]> {
    return this.followups.filter(
      (f) => !filter?.statuses || filter.statuses.includes(f.status)
    );
  }

  async getFollowupById(followupId: string): Promise<FollowupCallTask | null> {
    return this.followups.find((f) => f.id === followupId) ?? null;
  }

  async enqueueFollowup(
    appointmentId: string,
    trigger: FollowupTrigger
  ): Promise<{
    task?: FollowupCallTask;
    alreadyActive?: boolean;
    error?: string;
  }> {
    const appt = await this.getAppointmentById(appointmentId);
    if (!appt) return { error: 'Appointment not found' };
    if (appt.status === 'completed' || appt.status === 'cancelled') {
      return { error: `Cannot follow up ${appt.status} appointment` };
    }
    const existing = this.followups.find(
      (f) =>
        f.appointment_id === appointmentId &&
        (f.status === 'queued' || f.status === 'calling')
    );
    if (existing) return { task: existing, alreadyActive: true };

    const task: FollowupCallTask = {
      id: `FUP-${++this.seq}`,
      appointment_id: appt.id,
      patient_name: appt.patient_name,
      patient_phone: appt.phone,
      appointment_date: appt.appointment_date,
      appointment_time: appt.appointment_time,
      service_or_problem: appt.service_or_problem,
      doctor_name: appt.doctor_name,
      trigger,
      status: 'queued',
      no_show_reason: null,
      created_at: new Date().toISOString(),
      completed_at: null,
    };
    this.followups.push(task);
    appt.followup_status =
      trigger === 'automatic_scheduler' ? 'auto_triggered' : 'queued';
    return { task };
  }

  async updateFollowupStatus(
    followupId: string,
    status: FollowupTaskStatus,
    reason?: string | null
  ): Promise<FollowupCallTask | null> {
    const task = await this.getFollowupById(followupId);
    if (!task) return null;
    task.status = status;
    if (reason !== undefined) task.no_show_reason = reason;
    if (status === 'done' || status === 'not_answered') {
      task.completed_at = new Date().toISOString();
    }
    const appt = await this.getAppointmentById(task.appointment_id);
    if (appt) appt.followup_status = status;
    return task;
  }

  async countAppointments(): Promise<number> {
    return this.appointments.length;
  }
}

test('agent tools validate fields, block double-booking, query live doctors, reschedule/cancel, and save no-show reasons', async () => {
  const repo = new MockClinicDataStore();

  // Seed live doctors (2 active, 1 inactive)
  await repo.createDoctor({
    doctor_name: 'Dr. Arvind Menon',
    specializations_text: 'General Medicine, Fever, Viral Checkup',
    specialization_tags: ['general', 'fever', 'viral'],
    consultation_days: 'Mon - Sat',
    consultation_timings: '9:00 AM - 2:00 PM',
    consultation_fee: '₹500',
    active: true,
  });
  await repo.createDoctor({
    doctor_name: 'Dr. Meera Iyer',
    specializations_text: 'Skin, Dermatology, Acne',
    specialization_tags: ['skin', 'dermatology', 'acne'],
    consultation_days: 'Tue, Thu, Sat',
    consultation_timings: '4:00 PM - 7:00 PM',
    consultation_fee: '₹600',
    active: true,
  });
  await repo.createDoctor({
    doctor_name: 'Dr. Retired Doctor',
    specializations_text: 'Cardiology, Heart',
    specialization_tags: ['cardiology', 'heart'],
    consultation_days: 'Mon',
    consultation_timings: '10:00 AM - 12:00 PM',
    active: false,
  });

  const syncHook = new LocalOnlySyncHook();
  let details: CollectedDetails = { ...INITIAL_COLLECTED_DETAILS };

  const ctx = {
    settings: TEST_HOSPITAL_SETTINGS,
    repo,
    syncHook,
    now: new Date('2026-12-05T10:00:00.000Z'),
    getTranscript: () => [
      {
        id: 't1',
        speaker: 'caller' as const,
        text: 'Haan, book kar dijiye.',
        timestamp: '2026-12-05T10:00:00.000Z',
      },
    ],
    getDetails: () => details,
    setDetails: (next: CollectedDetails) => {
      details = next;
    },
  };

  // 1. Live doctor lookup via Hindi symptom ("bukhaar") matches Dr. Arvind Menon only
  const feverLookup = await executeAgentTool(
    'get_doctors_for_problem',
    { problem_or_specialization: 'bukhaar aur viral' },
    ctx
  );
  assert.equal(feverLookup.response.ok, true);
  assert.equal(feverLookup.response.matched_count, 1);
  assert.equal(
    (feverLookup.response.doctors as { doctor_name: string }[])[0].doctor_name,
    'Dr. Arvind Menon'
  );

  // Inactive doctor is NEVER returned
  const inactiveLookup = await executeAgentTool(
    'get_doctors_for_problem',
    { problem_or_specialization: 'heart cardiology' },
    ctx
  );
  assert.equal(inactiveLookup.response.matched_count, 0);

  // Schedule lookup returns live fee & timings
  const scheduleLookup = await executeAgentTool(
    'get_doctor_schedule',
    { doctor_name: 'Meera' },
    ctx
  );
  assert.equal(scheduleLookup.response.found, true);
  assert.equal(
    (scheduleLookup.response.doctor as { consultation_fee: string })
      .consultation_fee,
    '₹600'
  );

  // 2. Rejects empty/invalid name and short phone
  const emptyNameRes = await executeAgentTool(
    'save_booking',
    {
      name: '',
      age: 28,
      phone: '9811122233',
      service: 'General Health Checkup',
      doctor_name: 'Dr. Arvind Menon',
      date: '2026-12-06',
      time: '11:30 AM',
    },
    ctx
  );
  assert.equal(emptyNameRes.response.ok, false);

  const shortPhoneRes = await executeAgentTool(
    'save_booking',
    {
      name: 'Kiran Joshi',
      age: 28,
      phone: '981112',
      service: 'General Health Checkup',
      doctor_name: 'Dr. Arvind Menon',
      date: '2026-12-06',
      time: '11:30 AM',
    },
    ctx
  );
  assert.equal(shortPhoneRes.response.ok, false);
  assert.equal(repo.appointments.length, 0);

  // 3. Saves valid booking with doctor_name
  const saveRes = await executeAgentTool(
    'save_booking',
    {
      name: 'Kiran Joshi',
      age: 28,
      phone: '9811122233',
      service: 'General Health Checkup',
      doctor_name: 'Dr. Arvind Menon',
      date: '2026-12-06',
      time: '11:30 AM',
    },
    ctx
  );
  assert.equal(saveRes.response.ok, true);
  assert.equal(saveRes.bookingsChanged, true);
  assert.ok(saveRes.booking);
  assert.equal(saveRes.booking.doctor_name, 'Dr. Arvind Menon');
  const bookingId = saveRes.booking.id;

  // 4. Prevents double-booking the same doctor+date+time (even in 24h format "11:30")
  const doubleBookRes = await executeAgentTool(
    'save_booking',
    {
      name: 'Neha Verma',
      age: 34,
      phone: '9822233344',
      service: 'Fever Checkup',
      doctor_name: 'Dr. Arvind Menon',
      date: '2026-12-06',
      time: '11:30',
    },
    ctx
  );
  assert.equal(doubleBookRes.response.ok, false);
  assert.equal(doubleBookRes.response.conflict, true);
  assert.equal(repo.appointments.length, 1);

  // Different doctor at the same time IS allowed
  const otherDoctorRes = await executeAgentTool(
    'save_booking',
    {
      name: 'Neha Verma',
      age: 34,
      phone: '9822233344',
      service: 'Skin Allergy',
      doctor_name: 'Dr. Meera Iyer',
      date: '2026-12-06',
      time: '11:30 AM',
    },
    ctx
  );
  assert.equal(otherDoctorRes.response.ok, true);
  assert.equal(repo.appointments.length, 2);

  // 5. Finds, reschedules, saves no-show reason, and cancels cleanly
  const findRes = await executeAgentTool(
    'find_booking',
    { phone: '+91 98111 22233' },
    ctx
  );
  assert.equal(findRes.response.count, 1);

  const updateRes = await executeAgentTool(
    'update_booking',
    {
      id: bookingId,
      new_date: '2026-12-09',
      new_time: '03:00 PM',
    },
    ctx
  );
  assert.equal(updateRes.response.ok, true);
  assert.equal(
    (await repo.getAppointmentById(bookingId))?.status,
    'rescheduled'
  );

  // 6. save_no_show_reason persists reason and closes follow-up
  const enq = await repo.enqueueFollowup(
    otherDoctorRes.booking!.id,
    'manual_click'
  );
  assert.ok(enq.task);
  const reasonRes = await executeAgentTool(
    'save_no_show_reason',
    {
      appointment_id: otherDoctorRes.booking!.id,
      reason: 'Stuck in traffic, wants evening slot',
    },
    {
      ...ctx,
      mode: 'followup',
      followupId: enq.task.id,
      followupAppointmentId: otherDoctorRes.booking!.id,
    }
  );
  assert.equal(reasonRes.response.ok, true);
  assert.equal(reasonRes.followupsChanged, true);
  assert.equal(
    (await repo.getAppointmentById(otherDoctorRes.booking!.id))?.no_show_reason,
    'Stuck in traffic, wants evening slot'
  );

  const cancelRes = await executeAgentTool(
    'cancel_booking',
    { id: bookingId },
    ctx
  );
  assert.equal(cancelRes.response.ok, true);
  assert.equal((await repo.getAppointmentById(bookingId))?.status, 'cancelled');
});
