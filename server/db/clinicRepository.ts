import crypto from 'node:crypto';
import type {
  BookingRecord,
  BookingSource,
  BookingStatus,
  CallLogRecord,
  DashboardCounts,
  DoctorRecord,
  FollowupCallTask,
  FollowupStatus,
  FollowupTaskStatus,
  FollowupTrigger,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import {
  AppointmentModel,
  CallLogModel,
  DoctorModel,
  FollowupCallModel,
  HospitalSettingsModel,
} from './models.ts';
import {
  doctorsConflictForSlot,
  formatLocalDateIso,
  normalizeDateKey,
  normalizeSlotTimeKey,
  parseTimeToMinutes,
} from '../storage/slotUtils.ts';
import {
  findActiveDoctorByName,
  matchActiveDoctorsForProblem,
} from '../storage/doctorMatcher.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { normalizePhoneDigits } from '../agent/detailExtractor.ts';

const SETTINGS_KEY = 'default';

export interface CreateDoctorInput {
  doctor_name: string;
  specializations_text?: string;
  specialization_tags?: string[];
  consultation_days: string;
  consultation_timings: string;
  consultation_fee?: string | null;
  active?: boolean;
}

export interface UpdateDoctorInput {
  doctor_name?: string;
  specializations_text?: string;
  specialization_tags?: string[];
  consultation_days?: string;
  consultation_timings?: string;
  consultation_fee?: string | null;
  active?: boolean;
}

export interface UpdateHospitalSettingsInput {
  hospital_name?: string;
  hospital_type?: string;
  services?: string[];
  clinic_timings?: string;
  address?: string;
  human_callback_number?: string;
  default_language?: string;
  autocall_enabled?: boolean;
  autocall_grace_minutes?: number;
}

export interface CreateAppointmentInput {
  id?: string;
  patient_name: string;
  age: number | null;
  phone: string;
  service_or_problem: string;
  doctor_name?: string;
  appointment_date: string;
  appointment_time: string;
  source?: BookingSource;
  full_transcript?: TranscriptEntry[];
}

export interface ClinicDataStore {
  getSettings(): Promise<HospitalSettings>;
  updateSettings(patch: UpdateHospitalSettingsInput): Promise<HospitalSettings>;

  listDoctors(options?: { activeOnly?: boolean }): Promise<DoctorRecord[]>;
  getDoctorById(doctorId: string): Promise<DoctorRecord | null>;
  createDoctor(input: CreateDoctorInput): Promise<DoctorRecord>;
  updateDoctor(
    doctorId: string,
    patch: UpdateDoctorInput
  ): Promise<DoctorRecord | null>;
  deleteDoctor(doctorId: string): Promise<boolean>;
  findDoctorsForProblem(
    problemOrSpecialization: string
  ): Promise<DoctorRecord[]>;
  findDoctorByName(doctorName: string): Promise<DoctorRecord | null>;

  listAppointments(filter?: {
    date?: string;
    search?: string;
  }): Promise<BookingRecord[]>;
  getAppointmentById(id: string): Promise<BookingRecord | null>;
  findAppointments(query: {
    id?: string;
    phone?: string;
    name?: string;
    includeCancelled?: boolean;
  }): Promise<BookingRecord[]>;
  checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }): Promise<BookingRecord | null>;
  createAppointment(
    input: CreateAppointmentInput
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }>;
  rescheduleAppointment(
    id: string,
    input: {
      new_date: string;
      new_time: string;
      doctor_name?: string;
      transcript?: TranscriptEntry[];
      source?: BookingSource;
    }
  ): Promise<{
    booking?: BookingRecord;
    conflict?: BookingRecord;
    notFound?: boolean;
  }>;
  updateAppointmentStatus(
    id: string,
    status: BookingStatus
  ): Promise<BookingRecord | null>;
  cancelAppointment(
    id: string,
    transcript?: TranscriptEntry[]
  ): Promise<BookingRecord | null>;
  saveNoShowReason(
    appointmentId: string,
    reason: string,
    options?: { followupId?: string; transcript?: TranscriptEntry[] }
  ): Promise<BookingRecord | null>;
  getDashboardCounts(date?: string): Promise<DashboardCounts>;

  listFollowups(filter?: {
    statuses?: FollowupTaskStatus[];
  }): Promise<FollowupCallTask[]>;
  getFollowupById(followupId: string): Promise<FollowupCallTask | null>;
  enqueueFollowup(
    appointmentId: string,
    trigger: FollowupTrigger
  ): Promise<{
    task?: FollowupCallTask;
    alreadyActive?: boolean;
    error?: string;
  }>;
  updateFollowupStatus(
    followupId: string,
    status: FollowupTaskStatus,
    reason?: string | null
  ): Promise<FollowupCallTask | null>;
  countAppointments(): Promise<number>;
  saveCallLog?(entry: CallLogRecord): Promise<void>;
  listCallLogs?(options?: { limit?: number }): Promise<CallLogRecord[]>;
}

function stripMongoFields<T extends object>(
  doc: T & { _id?: unknown; key?: unknown; clinic_id?: unknown }
): T {
  const clone = { ...doc };
  delete clone._id;
  delete clone.key;
  delete clone.clinic_id;
  return clone as T;
}

function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function sanitizeString(value: unknown, maxLen = 400): string {
  return String(value ?? '')
    .trim()
    .slice(0, maxLen);
}

export function buildDefaultHospitalSettings(): HospitalSettings {
  return {
    hospital_name: '',
    hospital_type: 'hospital',
    services: [],
    clinic_timings: '',
    address: '',
    human_callback_number: '',
    default_language: 'English',
    autocall_enabled: true,
    autocall_grace_minutes: 0,
    updated_at: new Date().toISOString(),
  };
}

function sortAppointmentsByTime(records: BookingRecord[]): BookingRecord[] {
  return [...records].sort((a, b) => {
    const dateCmp = normalizeDateKey(a.appointment_date).localeCompare(
      normalizeDateKey(b.appointment_date)
    );
    if (dateCmp !== 0) return dateCmp;

    const minsA = parseTimeToMinutes(a.appointment_time);
    const minsB = parseTimeToMinutes(b.appointment_time);
    if (minsA !== null && minsB !== null && minsA !== minsB) {
      return minsA - minsB;
    }
    return a.created_at.localeCompare(b.created_at);
  });
}

export function computeDashboardCounts(
  appointments: BookingRecord[],
  date: string
): DashboardCounts {
  const dateKey = normalizeDateKey(date);
  const forDate = appointments.filter(
    (a) => normalizeDateKey(a.appointment_date) === dateKey
  );

  let completed = 0;
  let notArrived = 0;
  let rescheduled = 0;
  let followupPending = 0;
  let noShow = 0;
  let cancelled = 0;

  for (const appt of forDate) {
    if (appt.status === 'completed') {
      completed += 1;
    } else if (appt.status === 'rescheduled') {
      rescheduled += 1;
    } else if (appt.status === 'cancelled') {
      cancelled += 1;
    } else {
      notArrived += 1;
      if (appt.status === 'no_show') {
        noShow += 1;
      }
      const needsFollowup =
        appt.status === 'no_show' ||
        appt.followup_status === 'queued' ||
        appt.followup_status === 'calling' ||
        appt.followup_status === 'auto_triggered' ||
        appt.followup_status === 'not_answered';
      if (needsFollowup) {
        followupPending += 1;
      }
    }
  }

  return {
    date: dateKey,
    total: forDate.length,
    completed,
    not_arrived: notArrived,
    rescheduled,
    followup_pending: followupPending,
    no_show: noShow,
    cancelled,
  };
}

export class MongoClinicRepository implements ClinicDataStore {
  async getSettings(): Promise<HospitalSettings> {
    const doc = await HospitalSettingsModel.findOne({ key: SETTINGS_KEY })
      .lean()
      .exec();
    if (!doc) {
      return buildDefaultHospitalSettings();
    }
    const clean = stripMongoFields(doc);
    return {
      hospital_name: clean.hospital_name || '',
      hospital_type: clean.hospital_type || 'hospital',
      services: Array.isArray(clean.services) ? clean.services : [],
      clinic_timings: clean.clinic_timings || '',
      address: clean.address || '',
      human_callback_number: clean.human_callback_number || '',
      default_language: clean.default_language || 'English',
      autocall_enabled:
        typeof clean.autocall_enabled === 'boolean'
          ? clean.autocall_enabled
          : true,
      autocall_grace_minutes:
        typeof clean.autocall_grace_minutes === 'number'
          ? clean.autocall_grace_minutes
          : 0,
      updated_at: clean.updated_at || new Date().toISOString(),
    };
  }

  async updateSettings(
    patch: UpdateHospitalSettingsInput
  ): Promise<HospitalSettings> {
    const current = await this.getSettings();
    const now = new Date().toISOString();

    const next: HospitalSettings = {
      hospital_name:
        patch.hospital_name !== undefined
          ? sanitizeString(patch.hospital_name, 160)
          : current.hospital_name,
      hospital_type:
        patch.hospital_type !== undefined
          ? sanitizeString(patch.hospital_type, 80) || 'hospital'
          : current.hospital_type,
      services:
        patch.services !== undefined
          ? patch.services.map((s) => sanitizeString(s, 100)).filter(Boolean)
          : current.services,
      clinic_timings:
        patch.clinic_timings !== undefined
          ? sanitizeString(patch.clinic_timings, 200)
          : current.clinic_timings,
      address:
        patch.address !== undefined
          ? sanitizeString(patch.address, 300)
          : current.address,
      human_callback_number:
        patch.human_callback_number !== undefined
          ? sanitizeString(patch.human_callback_number, 60)
          : current.human_callback_number,
      default_language:
        patch.default_language !== undefined
          ? sanitizeString(patch.default_language, 40) || 'English'
          : current.default_language,
      autocall_enabled:
        typeof patch.autocall_enabled === 'boolean'
          ? patch.autocall_enabled
          : current.autocall_enabled,
      autocall_grace_minutes:
        typeof patch.autocall_grace_minutes === 'number'
          ? Math.max(0, Math.min(180, Math.round(patch.autocall_grace_minutes)))
          : current.autocall_grace_minutes,
      updated_at: now,
    };

    await HospitalSettingsModel.updateOne(
      { key: SETTINGS_KEY },
      { $set: { key: SETTINGS_KEY, ...next } },
      { upsert: true }
    ).exec();

    return next;
  }

  async listDoctors(options?: {
    activeOnly?: boolean;
  }): Promise<DoctorRecord[]> {
    const query: Record<string, unknown> = {};
    if (options?.activeOnly) {
      query.active = true;
    }
    const docs = await DoctorModel.find(query)
      .sort({ active: -1, doctor_name: 1 })
      .lean()
      .exec();
    return docs.map((d) => stripMongoFields(d));
  }

  async getDoctorById(doctorId: string): Promise<DoctorRecord | null> {
    const doc = await DoctorModel.findOne({
      id: sanitizeString(doctorId, 80),
    })
      .lean()
      .exec();
    return doc ? stripMongoFields(doc) : null;
  }

  async createDoctor(input: CreateDoctorInput): Promise<DoctorRecord> {
    const now = new Date().toISOString();
    const specText = sanitizeString(input.specializations_text, 400);
    const tags = Array.isArray(input.specialization_tags)
      ? input.specialization_tags
          .map((t) => sanitizeString(t, 60))
          .filter(Boolean)
      : specText
          .split(/[,/|]+/)
          .map((t) => t.trim())
          .filter(Boolean);

    const feeRaw =
      input.consultation_fee === null || input.consultation_fee === undefined
        ? null
        : sanitizeString(input.consultation_fee, 80) || null;

    const record: DoctorRecord = {
      id: generateId('DOC'),
      doctor_name: sanitizeString(input.doctor_name, 120),
      specializations_text: specText,
      specialization_tags: tags,
      consultation_days: sanitizeString(input.consultation_days, 120),
      consultation_timings: sanitizeString(input.consultation_timings, 120),
      consultation_fee: feeRaw,
      active: input.active ?? true,
      created_at: now,
      updated_at: now,
    };

    await DoctorModel.create(record);
    return record;
  }

  async updateDoctor(
    doctorId: string,
    patch: UpdateDoctorInput
  ): Promise<DoctorRecord | null> {
    const did = sanitizeString(doctorId, 80);
    const update: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (patch.doctor_name !== undefined) {
      update.doctor_name = sanitizeString(patch.doctor_name, 120);
    }
    if (patch.specializations_text !== undefined) {
      update.specializations_text = sanitizeString(
        patch.specializations_text,
        400
      );
    }
    if (patch.specialization_tags !== undefined) {
      update.specialization_tags = patch.specialization_tags
        .map((t) => sanitizeString(t, 60))
        .filter(Boolean);
    }
    if (patch.consultation_days !== undefined) {
      update.consultation_days = sanitizeString(patch.consultation_days, 120);
    }
    if (patch.consultation_timings !== undefined) {
      update.consultation_timings = sanitizeString(
        patch.consultation_timings,
        120
      );
    }
    if (patch.consultation_fee !== undefined) {
      update.consultation_fee =
        patch.consultation_fee === null
          ? null
          : sanitizeString(patch.consultation_fee, 80) || null;
    }
    if (typeof patch.active === 'boolean') {
      update.active = patch.active;
    }

    const updated = await DoctorModel.findOneAndUpdate(
      { id: did },
      { $set: update },
      { new: true }
    )
      .lean()
      .exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async deleteDoctor(doctorId: string): Promise<boolean> {
    const result = await DoctorModel.deleteOne({
      id: sanitizeString(doctorId, 80),
    }).exec();
    return (result.deletedCount ?? 0) > 0;
  }

  async findDoctorsForProblem(
    problemOrSpecialization: string
  ): Promise<DoctorRecord[]> {
    const activeDoctors = await this.listDoctors({ activeOnly: true });
    return matchActiveDoctorsForProblem(activeDoctors, problemOrSpecialization);
  }

  async findDoctorByName(doctorName: string): Promise<DoctorRecord | null> {
    const activeDoctors = await this.listDoctors({ activeOnly: true });
    return findActiveDoctorByName(activeDoctors, doctorName) ?? null;
  }

  async listAppointments(filter?: {
    date?: string;
    search?: string;
  }): Promise<BookingRecord[]> {
    const query: Record<string, unknown> = {};
    if (filter?.date) {
      query.appointment_date = normalizeDateKey(filter.date);
    }

    const docs = await AppointmentModel.find(query).lean().exec();
    let records = docs.map((d) => stripMongoFields(d));

    if (filter?.search && filter.search.trim()) {
      const needle = filter.search.trim().toLowerCase();
      const digits = normalizePhoneDigits(needle);
      records = records.filter((r) => {
        const nameMatch = r.patient_name.toLowerCase().includes(needle);
        const doctorMatch = (r.doctor_name || '').toLowerCase().includes(needle);
        const serviceMatch = r.service_or_problem
          .toLowerCase()
          .includes(needle);
        const phoneMatch =
          r.phone.toLowerCase().includes(needle) ||
          (digits.length >= 3 &&
            normalizePhoneDigits(r.phone).includes(digits));
        return nameMatch || doctorMatch || serviceMatch || phoneMatch;
      });
    }

    return sortAppointmentsByTime(records);
  }

  async getAppointmentById(id: string): Promise<BookingRecord | null> {
    const doc = await AppointmentModel.findOne({
      id: sanitizeString(id, 80),
    })
      .lean()
      .exec();
    return doc ? stripMongoFields(doc) : null;
  }

  async findAppointments(query: {
    id?: string;
    phone?: string;
    name?: string;
    includeCancelled?: boolean;
  }): Promise<BookingRecord[]> {
    const docs = await AppointmentModel.find({})
      .sort({ updated_at: -1 })
      .lean()
      .exec();

    const records = docs.map((d) => stripMongoFields(d));
    return filterAndSortAppointments(records, query);
  }

  async checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }): Promise<BookingRecord | null> {
    const dateKey = normalizeDateKey(input.date);
    const timeKey = normalizeSlotTimeKey(input.time);
    const candidateDoctor = sanitizeString(input.doctor_name, 120);

    const sameDayDocs = await AppointmentModel.find({
      appointment_date: dateKey,
      status: { $ne: 'cancelled' },
    })
      .lean()
      .exec();

    for (const rawDoc of sameDayDocs) {
      const existing = stripMongoFields(rawDoc);
      if (input.excludeId && existing.id === input.excludeId) {
        continue;
      }
      if (normalizeSlotTimeKey(existing.appointment_time) !== timeKey) {
        continue;
      }
      if (doctorsConflictForSlot(existing.doctor_name, candidateDoctor)) {
        return existing;
      }
    }

    return null;
  }

  async createAppointment(
    input: CreateAppointmentInput
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }> {
    const normalizedDate = normalizeDateKey(input.appointment_date);
    const cleanTime = sanitizeString(input.appointment_time, 40);
    const cleanDoctor = sanitizeString(input.doctor_name, 120);

    const conflict = await this.checkSlotConflict({
      date: normalizedDate,
      time: cleanTime,
      doctor_name: cleanDoctor,
    });
    if (conflict) {
      return { conflict };
    }

    const parsedAge =
      input.age !== null && input.age !== undefined
        ? Math.max(1, Math.min(120, Math.round(Number(input.age))))
        : null;

    const now = new Date().toISOString();
    const record: BookingRecord = {
      id: input.id ? sanitizeString(input.id, 80) : generateId('APT'),
      patient_name: sanitizeString(input.patient_name, 120),
      age: Number.isFinite(parsedAge) ? parsedAge : null,
      phone:
        normalizePhoneDigits(input.phone) || sanitizeString(input.phone, 30),
      service_or_problem: sanitizeString(input.service_or_problem, 240),
      doctor_name: cleanDoctor,
      appointment_date: normalizedDate,
      appointment_time: cleanTime,
      status: 'booked',
      source: input.source ?? 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: now,
      updated_at: now,
      full_transcript: input.full_transcript ?? [],
    };

    await AppointmentModel.create(record);
    return { booking: record };
  }

  async rescheduleAppointment(
    id: string,
    input: {
      new_date: string;
      new_time: string;
      doctor_name?: string;
      transcript?: TranscriptEntry[];
      source?: BookingSource;
    }
  ): Promise<{
    booking?: BookingRecord;
    conflict?: BookingRecord;
    notFound?: boolean;
  }> {
    const aid = sanitizeString(id, 80);
    const existing = await this.getAppointmentById(aid);
    if (!existing) {
      return { notFound: true };
    }

    const normalizedDate = normalizeDateKey(input.new_date);
    const cleanTime = sanitizeString(input.new_time, 40);
    const nextDoctor =
      input.doctor_name !== undefined
        ? sanitizeString(input.doctor_name, 120)
        : existing.doctor_name;

    const conflict = await this.checkSlotConflict({
      date: normalizedDate,
      time: cleanTime,
      doctor_name: nextDoctor,
      excludeId: aid,
    });
    if (conflict) {
      return { conflict };
    }

    const now = new Date().toISOString();
    const mergedTranscript =
      input.transcript && input.transcript.length > 0
        ? [...existing.full_transcript, ...input.transcript]
        : existing.full_transcript;

    const nextFollowupStatus: FollowupStatus =
      existing.followup_status !== 'none' ? 'done' : existing.followup_status;

    const updated = await AppointmentModel.findOneAndUpdate(
      { id: aid },
      {
        $set: {
          appointment_date: normalizedDate,
          appointment_time: cleanTime,
          doctor_name: nextDoctor,
          status: 'rescheduled',
          followup_status: nextFollowupStatus,
          full_transcript: mergedTranscript,
          updated_at: now,
        },
      },
      { new: true }
    )
      .lean()
      .exec();

    await FollowupCallModel.updateMany(
      {
        appointment_id: aid,
        status: { $in: ['queued', 'calling'] },
      },
      { $set: { status: 'done', completed_at: now } }
    ).exec();

    return { booking: updated ? stripMongoFields(updated) : undefined };
  }

  async updateAppointmentStatus(
    id: string,
    status: BookingStatus
  ): Promise<BookingRecord | null> {
    const aid = sanitizeString(id, 80);
    const now = new Date().toISOString();

    if (status === 'completed' || status === 'cancelled') {
      await FollowupCallModel.updateMany(
        {
          appointment_id: aid,
          status: { $in: ['queued', 'calling'] },
        },
        { $set: { status: 'done', completed_at: now } }
      ).exec();
    }

    const updated = await AppointmentModel.findOneAndUpdate(
      { id: aid },
      { $set: { status, updated_at: now } },
      { new: true }
    )
      .lean()
      .exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async cancelAppointment(
    id: string,
    transcript?: TranscriptEntry[]
  ): Promise<BookingRecord | null> {
    const aid = sanitizeString(id, 80);
    const existing = await this.getAppointmentById(aid);
    if (!existing) return null;

    const now = new Date().toISOString();
    const mergedTranscript =
      transcript && transcript.length > 0
        ? [...existing.full_transcript, ...transcript]
        : existing.full_transcript;

    const updated = await AppointmentModel.findOneAndUpdate(
      { id: aid },
      {
        $set: {
          status: 'cancelled',
          full_transcript: mergedTranscript,
          updated_at: now,
        },
      },
      { new: true }
    )
      .lean()
      .exec();

    await FollowupCallModel.updateMany(
      {
        appointment_id: aid,
        status: { $in: ['queued', 'calling'] },
      },
      { $set: { status: 'done', completed_at: now } }
    ).exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async saveNoShowReason(
    appointmentId: string,
    reason: string,
    options?: { followupId?: string; transcript?: TranscriptEntry[] }
  ): Promise<BookingRecord | null> {
    const aid = sanitizeString(appointmentId, 80);
    const cleanReason = sanitizeString(reason, 400);
    const existing = await this.getAppointmentById(aid);
    if (!existing) return null;

    const now = new Date().toISOString();
    const mergedTranscript =
      options?.transcript && options.transcript.length > 0
        ? [...existing.full_transcript, ...options.transcript]
        : existing.full_transcript;

    const nextStatus: BookingStatus =
      existing.status === 'booked' ? 'no_show' : existing.status;

    const updated = await AppointmentModel.findOneAndUpdate(
      { id: aid },
      {
        $set: {
          status: nextStatus,
          no_show_reason: cleanReason,
          followup_status: 'done',
          full_transcript: mergedTranscript,
          updated_at: now,
        },
      },
      { new: true }
    )
      .lean()
      .exec();

    const followupFilter: Record<string, unknown> = { appointment_id: aid };
    if (options?.followupId) {
      followupFilter.id = sanitizeString(options.followupId, 80);
    }

    await FollowupCallModel.updateMany(followupFilter, {
      $set: {
        no_show_reason: cleanReason,
        status: 'done',
        completed_at: now,
      },
    }).exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async getDashboardCounts(
    date: string = formatLocalDateIso()
  ): Promise<DashboardCounts> {
    const appointments = await this.listAppointments({ date });
    return computeDashboardCounts(appointments, date);
  }

  async listFollowups(filter?: {
    statuses?: FollowupTaskStatus[];
  }): Promise<FollowupCallTask[]> {
    const query: Record<string, unknown> = {};
    if (filter?.statuses && filter.statuses.length > 0) {
      query.status = { $in: filter.statuses };
    }
    const docs = await FollowupCallModel.find(query)
      .sort({ created_at: -1 })
      .lean()
      .exec();
    return docs.map((d) => stripMongoFields(d));
  }

  async getFollowupById(followupId: string): Promise<FollowupCallTask | null> {
    const doc = await FollowupCallModel.findOne({
      id: sanitizeString(followupId, 80),
    })
      .lean()
      .exec();
    return doc ? stripMongoFields(doc) : null;
  }

  async enqueueFollowup(
    appointmentId: string,
    trigger: FollowupTrigger
  ): Promise<{
    task?: FollowupCallTask;
    alreadyActive?: boolean;
    error?: string;
  }> {
    const aid = sanitizeString(appointmentId, 80);

    const appt = await this.getAppointmentById(aid);
    if (!appt) {
      return { error: 'Appointment not found.' };
    }
    if (appt.status === 'completed' || appt.status === 'cancelled') {
      return {
        error: `Cannot trigger follow-up call for a ${appt.status} appointment.`,
      };
    }

    if (trigger === 'automatic_scheduler' && appt.followup_status !== 'none') {
      return { alreadyActive: true };
    }

    const existingActive = await FollowupCallModel.findOne({
      appointment_id: aid,
      status: { $in: ['queued', 'calling'] },
    })
      .lean()
      .exec();
    if (existingActive) {
      return { task: stripMongoFields(existingActive), alreadyActive: true };
    }

    const now = new Date().toISOString();
    const task: FollowupCallTask = {
      id: generateId('FUP'),
      appointment_id: aid,
      patient_name: appt.patient_name,
      patient_phone: appt.phone,
      appointment_date: appt.appointment_date,
      appointment_time: appt.appointment_time,
      service_or_problem: appt.service_or_problem,
      doctor_name: appt.doctor_name,
      trigger,
      status: 'queued',
      no_show_reason: appt.no_show_reason,
      created_at: now,
      completed_at: null,
    };

    await FollowupCallModel.create(task);

    const nextApptFollowupStatus: FollowupStatus =
      trigger === 'automatic_scheduler' ? 'auto_triggered' : 'queued';

    await AppointmentModel.updateOne(
      { id: aid },
      {
        $set: {
          followup_status: nextApptFollowupStatus,
          updated_at: now,
        },
      }
    ).exec();

    return { task };
  }

  async updateFollowupStatus(
    followupId: string,
    status: FollowupTaskStatus,
    reason?: string | null
  ): Promise<FollowupCallTask | null> {
    const fid = sanitizeString(followupId, 80);
    const now = new Date().toISOString();

    const update: Record<string, unknown> = { status };
    if (status === 'done' || status === 'not_answered') {
      update.completed_at = now;
    }
    if (reason !== undefined) {
      update.no_show_reason = reason ? sanitizeString(reason, 400) : null;
    }

    const updated = await FollowupCallModel.findOneAndUpdate(
      { id: fid },
      { $set: update },
      { new: true }
    )
      .lean()
      .exec();

    if (!updated) return null;

    const apptUpdate: Record<string, unknown> = {
      followup_status: status,
      updated_at: now,
    };
    if (status === 'not_answered') {
      apptUpdate.status = 'no_show';
    }
    if (reason) {
      apptUpdate.no_show_reason = sanitizeString(reason, 400);
    }

    await AppointmentModel.updateOne(
      { id: updated.appointment_id },
      { $set: apptUpdate }
    ).exec();

    return stripMongoFields(updated);
  }

  async countAppointments(): Promise<number> {
    return AppointmentModel.countDocuments({}).exec();
  }

  async saveCallLog(entry: CallLogRecord): Promise<void> {
    await CallLogModel.updateOne(
      { session_id: entry.session_id },
      { $set: entry },
      { upsert: true }
    ).exec();
  }

  async listCallLogs(options?: { limit?: number }): Promise<CallLogRecord[]> {
    const limit =
      options?.limit && options.limit > 0 ? Math.min(options.limit, 500) : 200;
    const docs = await CallLogModel.find({})
      .sort({ started_at: -1 })
      .limit(limit)
      .lean()
      .exec();

    return docs.map((doc) => {
      const clean = stripMongoFields(doc);
      const inputTokens =
        typeof clean.input_tokens === 'number'
          ? clean.input_tokens
          : typeof clean.text_input_tokens === 'number'
            ? clean.text_input_tokens
            : null;
      const outputTokens =
        typeof clean.output_tokens === 'number'
          ? clean.output_tokens
          : typeof clean.text_output_tokens === 'number'
            ? clean.text_output_tokens
            : null;
      const brainCostInr =
        typeof clean.brain_cost_inr === 'number'
          ? clean.brain_cost_inr
          : typeof clean.gemini_cost_inr === 'number'
            ? clean.gemini_cost_inr
            : null;
      return {
        ...clean,
        model_name: clean.model_name ?? '',
        llm_provider: clean.llm_provider ?? 'deepinfra',
        is_test_provider: Boolean(clean.is_test_provider),
        patient_name: clean.patient_name ?? null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        neurons_used:
          typeof clean.neurons_used === 'number' ? clean.neurons_used : null,
        brain_cost_usd:
          typeof clean.brain_cost_usd === 'number' ? clean.brain_cost_usd : null,
        brain_cost_inr: brainCostInr,
        stt_cost_inr: typeof clean.stt_cost_inr === 'number' ? clean.stt_cost_inr : 0,
        tts_cost_inr: typeof clean.tts_cost_inr === 'number' ? clean.tts_cost_inr : 0,
        per_turn_usage: Array.isArray(clean.per_turn_usage)
          ? clean.per_turn_usage
          : [],
        audio_input_tokens:
          typeof clean.audio_input_tokens === 'number'
            ? clean.audio_input_tokens
            : null,
        audio_output_tokens:
          typeof clean.audio_output_tokens === 'number'
            ? clean.audio_output_tokens
            : null,
        text_input_tokens:
          typeof clean.text_input_tokens === 'number'
            ? clean.text_input_tokens
            : null,
        text_output_tokens:
          typeof clean.text_output_tokens === 'number'
            ? clean.text_output_tokens
            : null,
        gemini_cost_inr:
          typeof clean.gemini_cost_inr === 'number'
            ? clean.gemini_cost_inr
            : brainCostInr,
      };
    });
  }
}
