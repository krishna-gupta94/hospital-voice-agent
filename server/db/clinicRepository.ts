import crypto from 'node:crypto';
import type {
  BookingRecord,
  BookingSource,
  BookingStatus,
  CallLogRecord,
  ClosedDayEntry,
  DashboardCounts,
  DoctorRecord,
  FollowupCallTask,
  FollowupStatus,
  FollowupTaskStatus,
  FollowupTrigger,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import { sanitizeClosedDays } from '../../shared/closedDayGuard.ts';
import type { Model } from 'mongoose';
import {
  AppointmentModel,
  CallLogModel,
  CounterModel,
  DoctorModel,
  FollowupCallModel,
  HospitalSettingsModel,
  type CounterDoc,
  type HospitalSettingsDoc,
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
  hospitalAddress?: string;
  googleReviewLink?: string;
  whatsappConfirmationEnabled?: boolean;
  whatsappReminderEnabled?: boolean;
  whatsappReviewEnabled?: boolean;
  whatsappDoctorNoticeEnabled?: boolean;
  reminderHoursBefore?: number;
  reviewDelayMinutes?: number;
  returnCouponEnabled?: boolean;
  returnCouponPercent?: number;
  returnCouponValidityDays?: number;
  emergencyNumber?: string;
  closedDays?: ClosedDayEntry[];
  hospitalLandmark?: string;
  hospitalLatitude?: number | null;
  hospitalLongitude?: number | null;
  googleMapsLink?: string;
  whatsappLocationEnabled?: boolean;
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
  updateAppointmentFields?(
    id: string,
    patch: Partial<{
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
    }>
  ): Promise<BookingRecord | null>;
  cancelAppointment(
    id: string,
    transcript?: TranscriptEntry[]
  ): Promise<BookingRecord | null>;
  updateAppointmentMeta?(
    id: string,
    patch: Partial<{
      reminderSentAt: string | null;
      patientConfirmed: boolean;
      patientConfirmedAt: string | null;
      cancelledVia: 'voice' | 'admin' | 'whatsapp' | null;
      needsReschedule: boolean;
    }>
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
  upsertActiveCallLog?(entry: CallLogRecord): Promise<void>;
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

export function formatDoctorCode(seq: number): string {
  return String(Math.max(1, Math.floor(seq))).padStart(2, '0');
}

export function isFormattedAppointmentId(id: string): boolean {
  return /^\d{8}-\d{2}-\d{3,}$/.test(String(id || '').trim());
}

export function extractSeqFromAppointmentId(id: string): number {
  const m = String(id || '')
    .trim()
    .match(/^\d{8}-\d{2}-(\d{3,})$/);
  if (!m) return 0;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function findDoctorCode(
  doctors: readonly DoctorRecord[],
  doctorName?: string | null
): string {
  const cleanName = String(doctorName || '').trim();
  if (!cleanName || doctors.length === 0) return '00';
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/^dr\.?\s*/i, '')
      .replace(/[^a-z0-9\p{L}]+/gu, ' ')
      .trim();

  const exact = doctors.find(
    (d) => d.doctor_name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (exact?.code && /^\d{2,}$/.test(exact.code)) {
    return exact.code;
  }

  const targetNorm = norm(cleanName);
  const byNorm = doctors.find((d) => norm(d.doctor_name) === targetNorm);
  if (byNorm?.code && /^\d{2,}$/.test(byNorm.code)) {
    return byNorm.code;
  }

  const activeMatched = findActiveDoctorByName([...doctors], cleanName);
  if (activeMatched?.code && /^\d{2,}$/.test(activeMatched.code)) {
    return activeMatched.code;
  }

  return '00';
}

export function buildAppointmentId(
  appointmentDate: string,
  doctorCode: string,
  seq: number
): string {
  const normalizedDate = normalizeDateKey(appointmentDate);
  const yyyymmdd =
    normalizedDate.replace(/-/g, '').match(/^\d{8}$/)?.[0] ||
    formatLocalDateIso().replace(/-/g, '');
  const cleanDoc = /^\d{2,}$/.test(String(doctorCode || '').trim())
    ? String(doctorCode).trim()
    : '00';
  const seqStr = String(Math.max(1, Math.floor(seq))).padStart(3, '0');
  return `${yyyymmdd}-${cleanDoc}-${seqStr}`;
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
    hospitalAddress: '',
    googleReviewLink: '',
    whatsappConfirmationEnabled: true,
    whatsappReminderEnabled: true,
    whatsappReviewEnabled: true,
    whatsappDoctorNoticeEnabled: true,
    reminderHoursBefore: 2,
    reviewDelayMinutes: 60,
    returnCouponEnabled: false,
    returnCouponPercent: 5,
    returnCouponValidityDays: 90,
    emergencyNumber: '',
    closedDays: [],
    hospitalLandmark: '',
    hospitalLatitude: null,
    hospitalLongitude: null,
    googleMapsLink: '',
    whatsappLocationEnabled: true,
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

export interface ClinicMongoModels {
  HospitalSettingsModel: Model<HospitalSettingsDoc>;
  DoctorModel: Model<DoctorRecord>;
  AppointmentModel: Model<BookingRecord>;
  FollowupCallModel: Model<FollowupCallTask>;
  CallLogModel: Model<CallLogRecord>;
  CounterModel: Model<CounterDoc>;
}

const DEFAULT_PRODUCTION_MODELS: ClinicMongoModels = {
  HospitalSettingsModel,
  DoctorModel,
  AppointmentModel,
  FollowupCallModel,
  CallLogModel,
  CounterModel,
};

export class MongoClinicRepository implements ClinicDataStore {
  private readonly models: ClinicMongoModels;

  constructor(models: ClinicMongoModels = DEFAULT_PRODUCTION_MODELS) {
    this.models = models;
  }

  async getSettings(): Promise<HospitalSettings> {
    const doc = await this.models.HospitalSettingsModel.findOne({ key: SETTINGS_KEY })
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
      hospitalAddress: clean.hospitalAddress || clean.address || '',
      googleReviewLink: clean.googleReviewLink || '',
      whatsappConfirmationEnabled:
        typeof clean.whatsappConfirmationEnabled === 'boolean'
          ? clean.whatsappConfirmationEnabled
          : true,
      whatsappReminderEnabled:
        typeof clean.whatsappReminderEnabled === 'boolean'
          ? clean.whatsappReminderEnabled
          : true,
      whatsappReviewEnabled:
        typeof clean.whatsappReviewEnabled === 'boolean'
          ? clean.whatsappReviewEnabled
          : true,
      whatsappDoctorNoticeEnabled:
        typeof clean.whatsappDoctorNoticeEnabled === 'boolean'
          ? clean.whatsappDoctorNoticeEnabled
          : true,
      reminderHoursBefore:
        typeof clean.reminderHoursBefore === 'number' &&
        Number.isFinite(clean.reminderHoursBefore)
          ? clean.reminderHoursBefore
          : 2,
      reviewDelayMinutes:
        typeof clean.reviewDelayMinutes === 'number' &&
        Number.isFinite(clean.reviewDelayMinutes)
          ? clean.reviewDelayMinutes
          : 60,
      returnCouponEnabled:
        typeof clean.returnCouponEnabled === 'boolean'
          ? clean.returnCouponEnabled
          : false,
      returnCouponPercent:
        typeof clean.returnCouponPercent === 'number' &&
        Number.isFinite(clean.returnCouponPercent)
          ? clean.returnCouponPercent
          : 5,
      returnCouponValidityDays:
        typeof clean.returnCouponValidityDays === 'number' &&
        Number.isFinite(clean.returnCouponValidityDays)
          ? clean.returnCouponValidityDays
          : 90,
      emergencyNumber: clean.emergencyNumber || '',
      closedDays: sanitizeClosedDays(clean.closedDays),
      hospitalLandmark: clean.hospitalLandmark || '',
      hospitalLatitude:
        typeof clean.hospitalLatitude === 'number' &&
        Number.isFinite(clean.hospitalLatitude)
          ? clean.hospitalLatitude
          : null,
      hospitalLongitude:
        typeof clean.hospitalLongitude === 'number' &&
        Number.isFinite(clean.hospitalLongitude)
          ? clean.hospitalLongitude
          : null,
      googleMapsLink: clean.googleMapsLink || '',
      whatsappLocationEnabled:
        typeof clean.whatsappLocationEnabled === 'boolean'
          ? clean.whatsappLocationEnabled
          : true,
      updated_at: clean.updated_at || new Date().toISOString(),
    };
  }

  async updateSettings(
    patch: UpdateHospitalSettingsInput
  ): Promise<HospitalSettings> {
    const current = await this.getSettings();
    const now = new Date().toISOString();

    const nextAddress =
      patch.address !== undefined
        ? sanitizeString(patch.address, 300)
        : current.address;
    const nextHospitalAddress =
      patch.hospitalAddress !== undefined
        ? sanitizeString(patch.hospitalAddress, 300)
        : patch.address !== undefined
          ? nextAddress
          : current.hospitalAddress || current.address;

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
      address: nextAddress || nextHospitalAddress,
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
      hospitalAddress: nextHospitalAddress,
      googleReviewLink:
        patch.googleReviewLink !== undefined
          ? sanitizeString(patch.googleReviewLink, 500)
          : current.googleReviewLink || '',
      whatsappConfirmationEnabled:
        typeof patch.whatsappConfirmationEnabled === 'boolean'
          ? patch.whatsappConfirmationEnabled
          : (current.whatsappConfirmationEnabled ?? true),
      whatsappReminderEnabled:
        typeof patch.whatsappReminderEnabled === 'boolean'
          ? patch.whatsappReminderEnabled
          : (current.whatsappReminderEnabled ?? true),
      whatsappReviewEnabled:
        typeof patch.whatsappReviewEnabled === 'boolean'
          ? patch.whatsappReviewEnabled
          : (current.whatsappReviewEnabled ?? true),
      whatsappDoctorNoticeEnabled:
        typeof patch.whatsappDoctorNoticeEnabled === 'boolean'
          ? patch.whatsappDoctorNoticeEnabled
          : (current.whatsappDoctorNoticeEnabled ?? true),
      reminderHoursBefore:
        typeof patch.reminderHoursBefore === 'number' &&
        Number.isFinite(patch.reminderHoursBefore)
          ? Math.max(1, Math.min(48, Math.round(patch.reminderHoursBefore)))
          : (current.reminderHoursBefore ?? 2),
      reviewDelayMinutes:
        typeof patch.reviewDelayMinutes === 'number' &&
        Number.isFinite(patch.reviewDelayMinutes)
          ? Math.max(1, Math.min(1440, Math.round(patch.reviewDelayMinutes)))
          : (current.reviewDelayMinutes ?? 60),
      returnCouponEnabled:
        typeof patch.returnCouponEnabled === 'boolean'
          ? patch.returnCouponEnabled
          : (current.returnCouponEnabled ?? false),
      returnCouponPercent:
        typeof patch.returnCouponPercent === 'number' &&
        Number.isFinite(patch.returnCouponPercent)
          ? Math.max(1, Math.min(50, Math.round(patch.returnCouponPercent)))
          : (current.returnCouponPercent ?? 5),
      returnCouponValidityDays:
        typeof patch.returnCouponValidityDays === 'number' &&
        Number.isFinite(patch.returnCouponValidityDays)
          ? Math.max(1, Math.min(365, Math.round(patch.returnCouponValidityDays)))
          : (current.returnCouponValidityDays ?? 90),
      emergencyNumber:
        patch.emergencyNumber !== undefined
          ? sanitizeString(patch.emergencyNumber, 40)
          : current.emergencyNumber || '',
      closedDays:
        patch.closedDays !== undefined
          ? sanitizeClosedDays(patch.closedDays)
          : sanitizeClosedDays(current.closedDays),
      hospitalLandmark:
        patch.hospitalLandmark !== undefined
          ? sanitizeString(patch.hospitalLandmark, 200)
          : current.hospitalLandmark || '',
      hospitalLatitude:
        patch.hospitalLatitude !== undefined
          ? patch.hospitalLatitude === null
            ? null
            : typeof patch.hospitalLatitude === 'number' &&
                Number.isFinite(patch.hospitalLatitude) &&
                patch.hospitalLatitude >= -90 &&
                patch.hospitalLatitude <= 90
              ? patch.hospitalLatitude
              : current.hospitalLatitude ?? null
          : current.hospitalLatitude ?? null,
      hospitalLongitude:
        patch.hospitalLongitude !== undefined
          ? patch.hospitalLongitude === null
            ? null
            : typeof patch.hospitalLongitude === 'number' &&
                Number.isFinite(patch.hospitalLongitude) &&
                patch.hospitalLongitude >= -180 &&
                patch.hospitalLongitude <= 180
              ? patch.hospitalLongitude
              : current.hospitalLongitude ?? null
          : current.hospitalLongitude ?? null,
      googleMapsLink:
        patch.googleMapsLink !== undefined
          ? sanitizeString(patch.googleMapsLink, 500)
          : current.googleMapsLink || '',
      whatsappLocationEnabled:
        typeof patch.whatsappLocationEnabled === 'boolean'
          ? patch.whatsappLocationEnabled
          : (current.whatsappLocationEnabled ?? true),
      updated_at: now,
    };

    await this.models.HospitalSettingsModel.updateOne(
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
    const docs = await this.models.DoctorModel.find(query)
      .sort({ active: -1, doctor_name: 1 })
      .lean()
      .exec();
    return docs.map((d) => stripMongoFields(d));
  }

  async getDoctorById(doctorId: string): Promise<DoctorRecord | null> {
    const doc = await this.models.DoctorModel.findOne({
      id: sanitizeString(doctorId, 80),
    })
      .lean()
      .exec();
    return doc ? stripMongoFields(doc) : null;
  }

  private async allocateNextDoctorCode(): Promise<string> {
    const existingDocs = await this.models.DoctorModel.find({}, { code: 1 }).lean().exec();
    let maxExisting = 0;
    for (const d of existingDocs) {
      const parsed = Number.parseInt(String(d.code || ''), 10);
      if (Number.isFinite(parsed) && parsed > maxExisting) {
        maxExisting = parsed;
      }
    }
    if (existingDocs.length > maxExisting) {
      maxExisting = existingDocs.length;
    }

    await this.models.CounterModel.updateOne(
      { key: 'doctor_code' },
      { $max: { seq: maxExisting } },
      { upsert: true }
    ).exec();

    const counter = await this.models.CounterModel.findOneAndUpdate(
      { key: 'doctor_code' },
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    )
      .lean()
      .exec();

    return formatDoctorCode(counter?.seq ?? maxExisting + 1);
  }

  private async allocateNextAppointmentId(
    appointmentDate: string,
    doctorName: string
  ): Promise<string> {
    const dateKey = normalizeDateKey(appointmentDate);
    const yyyymmdd =
      dateKey.replace(/-/g, '').match(/^\d{8}$/)?.[0] ||
      formatLocalDateIso().replace(/-/g, '');

    const [doctors, sameDateDocs] = await Promise.all([
      this.listDoctors(),
      this.models.AppointmentModel.find({ appointment_date: dateKey }, { id: 1 })
        .lean()
        .exec(),
    ]);

    const docCode = findDoctorCode(doctors, doctorName);
    let minFloor = sameDateDocs.length;
    for (const appt of sameDateDocs) {
      const seq = extractSeqFromAppointmentId(String(appt.id || ''));
      if (seq > minFloor) {
        minFloor = seq;
      }
    }

    const counterKey = `apt_seq:${yyyymmdd}`;
    await this.models.CounterModel.updateOne(
      { key: counterKey },
      { $max: { seq: minFloor } },
      { upsert: true }
    ).exec();

    const counter = await this.models.CounterModel.findOneAndUpdate(
      { key: counterKey },
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    )
      .lean()
      .exec();

    const nextSeq = counter?.seq ?? minFloor + 1;
    return buildAppointmentId(dateKey, docCode, nextSeq);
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

    const code = await this.allocateNextDoctorCode();

    const record: DoctorRecord = {
      id: generateId('DOC'),
      code,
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

    await this.models.DoctorModel.create(record);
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

    const updated = await this.models.DoctorModel.findOneAndUpdate(
      { id: did },
      { $set: update },
      { new: true }
    )
      .lean()
      .exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async deleteDoctor(doctorId: string): Promise<boolean> {
    const result = await this.models.DoctorModel.deleteOne({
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

    const docs = await this.models.AppointmentModel.find(query).lean().exec();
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
    const doc = await this.models.AppointmentModel.findOne({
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
    const docs = await this.models.AppointmentModel.find({})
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

    const sameDayDocs = await this.models.AppointmentModel.find({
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
    const explicitId = input.id ? sanitizeString(input.id, 80) : '';
    const assignedId =
      explicitId ||
      (await this.allocateNextAppointmentId(normalizedDate, cleanDoctor));

    if (isFormattedAppointmentId(assignedId)) {
      const yyyymmdd = normalizedDate.replace(/-/g, '').match(/^\d{8}$/)?.[0];
      const seqNum = extractSeqFromAppointmentId(assignedId);
      if (yyyymmdd && seqNum > 0) {
        await this.models.CounterModel.updateOne(
          { key: `apt_seq:${yyyymmdd}` },
          { $max: { seq: seqNum } },
          { upsert: true }
        ).exec();
      }
    }

    const record: BookingRecord = {
      id: assignedId,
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

    try {
      await this.models.AppointmentModel.create(record);
    } catch (err: unknown) {
      const isDuplicateKey =
        Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: number }).code === 11000);
      if (!isDuplicateKey) throw err;
      record.id = await this.allocateNextAppointmentId(
        normalizedDate,
        cleanDoctor
      );
      await this.models.AppointmentModel.create(record);
    }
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

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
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

    await this.models.FollowupCallModel.updateMany(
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
      await this.models.FollowupCallModel.updateMany(
        {
          appointment_id: aid,
          status: { $in: ['queued', 'calling'] },
        },
        { $set: { status: 'done', completed_at: now } }
      ).exec();
    }

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
      { id: aid },
      { $set: { status, updated_at: now } },
      { new: true }
    )
      .lean()
      .exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async updateAppointmentFields(
    id: string,
    patch: Partial<{
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
    }>
  ): Promise<BookingRecord | null> {
    const aid = sanitizeString(id, 80);
    if (!aid) return null;
    const setFields: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.patient_name !== undefined) {
      const cleanName = sanitizeString(patch.patient_name, 120);
      if (cleanName) setFields.patient_name = cleanName;
    }
    if (patch.age !== undefined) {
      setFields.age = patch.age;
    }
    if (patch.phone !== undefined) {
      const cleanPhone = normalizePhoneDigits(patch.phone) || sanitizeString(patch.phone, 40);
      if (cleanPhone) setFields.phone = cleanPhone;
    }
    if (patch.service_or_problem !== undefined) {
      const cleanSvc = sanitizeString(patch.service_or_problem, 240);
      if (cleanSvc) setFields.service_or_problem = cleanSvc;
    }
    if (patch.doctor_name !== undefined) {
      setFields.doctor_name = sanitizeString(patch.doctor_name, 120);
    }
    if (patch.appointment_date !== undefined) {
      const normDate = normalizeDateKey(patch.appointment_date);
      if (normDate) setFields.appointment_date = normDate;
    }
    if (patch.appointment_time !== undefined) {
      const cleanTime = sanitizeString(patch.appointment_time, 40);
      if (cleanTime) setFields.appointment_time = cleanTime;
    }

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
      { id: aid },
      { $set: setFields },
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

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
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

    await this.models.FollowupCallModel.updateMany(
      {
        appointment_id: aid,
        status: { $in: ['queued', 'calling'] },
      },
      { $set: { status: 'done', completed_at: now } }
    ).exec();

    return updated ? stripMongoFields(updated) : null;
  }

  async updateAppointmentMeta(
    id: string,
    patch: Partial<{
      reminderSentAt: string | null;
      patientConfirmed: boolean;
      patientConfirmedAt: string | null;
      cancelledVia: 'voice' | 'admin' | 'whatsapp' | null;
      needsReschedule: boolean;
    }>
  ): Promise<BookingRecord | null> {
    const aid = sanitizeString(id, 80);
    if (!aid) return null;
    const setFields: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.reminderSentAt !== undefined) {
      setFields.reminderSentAt = patch.reminderSentAt;
    }
    if (patch.patientConfirmed !== undefined) {
      setFields.patientConfirmed = patch.patientConfirmed;
    }
    if (patch.patientConfirmedAt !== undefined) {
      setFields.patientConfirmedAt = patch.patientConfirmedAt;
    }
    if (patch.cancelledVia !== undefined) {
      setFields.cancelledVia = patch.cancelledVia;
    }
    if (patch.needsReschedule !== undefined) {
      setFields.needsReschedule = patch.needsReschedule;
    }

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
      { id: aid },
      { $set: setFields },
      { new: true }
    )
      .lean()
      .exec();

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

    const updated = await this.models.AppointmentModel.findOneAndUpdate(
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

    await this.models.FollowupCallModel.updateMany(followupFilter, {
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
    const docs = await this.models.FollowupCallModel.find(query)
      .sort({ created_at: -1 })
      .lean()
      .exec();
    return docs.map((d) => stripMongoFields(d));
  }

  async getFollowupById(followupId: string): Promise<FollowupCallTask | null> {
    const doc = await this.models.FollowupCallModel.findOne({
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

    const existingActive = await this.models.FollowupCallModel.findOne({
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

    await this.models.FollowupCallModel.create(task);

    const nextApptFollowupStatus: FollowupStatus =
      trigger === 'automatic_scheduler' ? 'auto_triggered' : 'queued';

    await this.models.AppointmentModel.updateOne(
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

    const updated = await this.models.FollowupCallModel.findOneAndUpdate(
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

    await this.models.AppointmentModel.updateOne(
      { id: updated.appointment_id },
      { $set: apptUpdate }
    ).exec();

    return stripMongoFields(updated);
  }

  async countAppointments(): Promise<number> {
    return this.models.AppointmentModel.countDocuments({}).exec();
  }

  async upsertActiveCallLog(entry: CallLogRecord): Promise<void> {
    await this.saveCallLog(entry);
  }

  async saveCallLog(entry: CallLogRecord): Promise<void> {
    const sid = sanitizeString(entry.session_id, 120);
    if (!sid) {
      console.warn('[ClinicRepo] Refusing to persist CallLog with blank session_id');
      return;
    }
    await this.models.CallLogModel.updateOne(
      { session_id: sid },
      { $set: { ...entry, session_id: sid } },
      { upsert: true }
    ).exec();
  }

  async listCallLogs(options?: { limit?: number }): Promise<CallLogRecord[]> {
    const limit =
      options?.limit && options.limit > 0 ? Math.min(options.limit, 500) : 200;
    const docs = await this.models.CallLogModel.find({
      session_id: { $exists: true, $type: 'string', $ne: '' },
    })
      .sort({ started_at: -1 })
      .limit(limit)
      .lean()
      .exec();

    return docs
      .map((doc) => {
        const clean = stripMongoFields(doc);
        return {
          ...clean,
          session_id: sanitizeString(clean.session_id, 120),
          model_name: clean.model_name ?? '',
          patient_name: clean.patient_name ?? null,
          end_category: clean.end_category ?? undefined,
          full_transcript: Array.isArray(clean.full_transcript)
            ? clean.full_transcript
            : [],
          captured_details:
            clean.captured_details && typeof clean.captured_details === 'object'
              ? clean.captured_details
              : null,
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
          thinking_tokens:
            typeof clean.thinking_tokens === 'number'
              ? clean.thinking_tokens
              : null,
          gemini_cost_usd:
            typeof clean.gemini_cost_usd === 'number'
              ? clean.gemini_cost_usd
              : null,
          gemini_cost_inr:
            typeof clean.gemini_cost_inr === 'number'
              ? clean.gemini_cost_inr
              : null,
          recording_objection: Boolean(clean.recording_objection),
          recording_objection_note: clean.recording_objection_note ?? null,
          emergencyDetected: Boolean(clean.emergencyDetected),
          emergencyCategory: clean.emergencyCategory ?? null,
          emergencyPhrase: clean.emergencyPhrase ?? null,
        };
      })
      .filter((log) => Boolean(log.session_id));
  }

  /**
   * Idempotent migration on live MongoDB data (NEVER wipes collections):
   * 1) Assigns permanent 2-digit doctor codes (01, 02, ...) in creation order for doctors missing one.
   * 2) Backfills any appointment lacking YYYYMMDD-DOC-SEQ ID chronologically per date and updates references.
   * 3) Seeds atomic counters >= max sequence so new bookings never collide or reuse numbers.
   */
  async backfillDoctorCodesAndAppointmentIds(): Promise<{
    doctorsUpdated: number;
    appointmentsUpdated: number;
  }> {
    let doctorsUpdated = 0;
    let appointmentsUpdated = 0;

    // Step 1: Doctor codes
    const allDoctors = await this.models.DoctorModel.find({})
      .sort({ created_at: 1, _id: 1 })
      .lean()
      .exec();

    const usedDocNums = new Set<number>();
    let maxDocNum = 0;
    for (const d of allDoctors) {
      const codeStr = String(d.code || '').trim();
      if (/^\d{2,}$/.test(codeStr)) {
        const parsed = Number.parseInt(codeStr, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          usedDocNums.add(parsed);
          if (parsed > maxDocNum) maxDocNum = parsed;
        }
      }
    }

    for (const d of allDoctors) {
      const codeStr = String(d.code || '').trim();
      if (/^\d{2,}$/.test(codeStr)) continue;
      let nextNum = maxDocNum + 1;
      while (usedDocNums.has(nextNum)) nextNum += 1;
      usedDocNums.add(nextNum);
      maxDocNum = nextNum;
      const newCode = formatDoctorCode(nextNum);
      await this.models.DoctorModel.updateOne(
        { _id: d._id },
        { $set: { code: newCode } }
      ).exec();
      d.code = newCode;
      doctorsUpdated += 1;
    }

    if (maxDocNum > 0) {
      await this.models.CounterModel.updateOne(
        { key: 'doctor_code' },
        { $max: { seq: maxDocNum } },
        { upsert: true }
      ).exec();
    }

    const cleanDoctors = allDoctors.map((d) => stripMongoFields(d));

    // Step 2: Appointments YYYYMMDD-DOC-SEQ backfill in chronological order
    const allAppts = await this.models.AppointmentModel.find({})
      .sort({ appointment_date: 1, created_at: 1, _id: 1 })
      .lean()
      .exec();

    const usedSeqByDate = new Map<string, Set<number>>();
    const maxSeqByDate = new Map<string, number>();

    for (const appt of allAppts) {
      const dateKey = normalizeDateKey(String(appt.appointment_date || ''));
      if (!usedSeqByDate.has(dateKey)) {
        usedSeqByDate.set(dateKey, new Set<number>());
      }
      if (isFormattedAppointmentId(String(appt.id || ''))) {
        const seq = extractSeqFromAppointmentId(String(appt.id));
        if (seq > 0) {
          usedSeqByDate.get(dateKey)!.add(seq);
          maxSeqByDate.set(
            dateKey,
            Math.max(maxSeqByDate.get(dateKey) ?? 0, seq)
          );
        }
      }
    }

    for (const appt of allAppts) {
      const oldId = String(appt.id || '').trim();
      if (isFormattedAppointmentId(oldId)) continue;

      const dateKey = normalizeDateKey(String(appt.appointment_date || ''));
      const usedSet = usedSeqByDate.get(dateKey) ?? new Set<number>();
      usedSeqByDate.set(dateKey, usedSet);

      let nextSeq = (maxSeqByDate.get(dateKey) ?? 0) + 1;
      while (usedSet.has(nextSeq)) nextSeq += 1;
      usedSet.add(nextSeq);
      maxSeqByDate.set(dateKey, nextSeq);

      const docCode = findDoctorCode(cleanDoctors, appt.doctor_name);
      const newId = buildAppointmentId(dateKey, docCode, nextSeq);

      await this.models.AppointmentModel.updateOne(
        { _id: appt._id },
        { $set: { id: newId } }
      ).exec();

      if (oldId) {
        await Promise.all([
          this.models.CallLogModel.updateMany(
            { matched_booking_id: oldId },
            { $set: { matched_booking_id: newId } }
          ).exec(),
          this.models.FollowupCallModel.updateMany(
            { appointment_id: oldId },
            { $set: { appointment_id: newId } }
          ).exec(),
        ]);
      }

      appointmentsUpdated += 1;
    }

    for (const [dateKey, maxSeq] of maxSeqByDate.entries()) {
      const yyyymmdd = dateKey.replace(/-/g, '').match(/^\d{8}$/)?.[0];
      if (yyyymmdd && maxSeq > 0) {
        await this.models.CounterModel.updateOne(
          { key: `apt_seq:${yyyymmdd}` },
          { $max: { seq: maxSeq } },
          { upsert: true }
        ).exec();
      }
    }

    return { doctorsUpdated, appointmentsUpdated };
  }

  /**
   * Startup orphan cleanup: marks any leftover `in_progress` CallLog rows
   * (interrupted by a hard server restart) as ended with `server_restart`,
   * and deletes malformed rows with blank session_id so UI never renders `undefined`.
   */
  async markInterruptedCallLogsAsServerRestart(): Promise<number> {
    await this.models.CallLogModel.deleteMany({
      $or: [{ session_id: null }, { session_id: '' }, { session_id: { $exists: false } }],
    }).exec();

    const orphaned = await this.models.CallLogModel.find({ end_reason: 'in_progress' })
      .lean()
      .exec();
    if (orphaned.length === 0) return 0;

    const nowIso = new Date().toISOString();
    let recovered = 0;

    for (const doc of orphaned) {
      const startedMs = new Date(doc.started_at || nowIso).getTime();
      const candidateEndIso =
        doc.ended_at && doc.ended_at > doc.started_at ? doc.ended_at : nowIso;
      const endedMs = new Date(candidateEndIso).getTime();
      const durationSeconds =
        Number.isFinite(startedMs) && Number.isFinite(endedMs)
          ? Math.max(0, Math.round((endedMs - startedMs) / 1000))
          : 0;

      await this.models.CallLogModel.updateOne(
        { _id: doc._id },
        {
          $set: {
            ended_at: candidateEndIso,
            duration_seconds: durationSeconds,
            end_reason: 'server_restart',
            end_category: 'server_restart',
            end_message:
              'Call ended because the server restarted while the session was active.',
          },
        }
      ).exec();
      recovered += 1;
    }

    return recovered;
  }
}
