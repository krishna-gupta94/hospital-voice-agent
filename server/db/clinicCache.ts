import crypto from 'node:crypto';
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
  TranscriptEntry,
} from '../../shared/types.ts';
import {
  buildAppointmentId,
  computeDashboardCounts,
  extractSeqFromAppointmentId,
  findDoctorCode,
  type ClinicDataStore,
  type CreateAppointmentInput,
  type CreateDoctorInput,
  type UpdateDoctorInput,
  type UpdateHospitalSettingsInput,
} from './clinicRepository.ts';
import {
  findActiveDoctorByName,
  matchActiveDoctorsForProblem,
} from '../storage/doctorMatcher.ts';
import {
  doctorsConflictForSlot,
  formatLocalDateIso,
  normalizeDateKey,
  normalizeSlotTimeKey,
  parseTimeToMinutes,
} from '../storage/slotUtils.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { normalizePhoneDigits } from '../agent/detailExtractor.ts';

export interface BackgroundWriteFailure {
  bookingId: string;
  operation: 'create' | 'reschedule' | 'cancel' | 'no_show_reason';
  error: string;
}

function sortAppointments(records: BookingRecord[]): BookingRecord[] {
  return [...records].sort((a, b) => {
    const d = normalizeDateKey(a.appointment_date).localeCompare(
      normalizeDateKey(b.appointment_date)
    );
    if (d !== 0) return d;
    const ma = parseTimeToMinutes(a.appointment_time);
    const mb = parseTimeToMinutes(b.appointment_time);
    if (ma !== null && mb !== null && ma !== mb) return ma - mb;
    return a.created_at.localeCompare(b.created_at);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * In-memory prefetch cache + async write-behind queue sitting in front of MongoClinicRepository.
 *
 * - Call start prefetches active doctors, hospital settings, and appointments once (if not warm).
 * - All read tools (`get_doctors_for_problem`, `get_doctor_schedule`, `get_hospital_info`,
 *   `find_booking`, slot-conflict checks) serve straight from RAM in < 5ms (target < 50ms).
 * - Portal WebSocket sync immediately updates/invalidates the cache on doctor/settings/booking edits.
 * - During a live voice call, `createAppointmentFast` validates & checks slot conflict against RAM,
 *   reserves the slot optimistically, returns in < 5ms so Gemini never stalls, and persists to MongoDB
 *   via a retryable background queue (notifying the Admin Portal on persistent error).
 */
export class CachedClinicDataStore implements ClinicDataStore {
  private readonly base: ClinicDataStore;
  private readonly onBackgroundError?: (failure: BackgroundWriteFailure) => void;
  private readonly onCacheMutated?: (kind: 'appointments' | 'doctors' | 'settings') => void;

  private settingsCache: HospitalSettings | null = null;
  private doctorsCache: DoctorRecord[] | null = null;
  private appointmentsCache: BookingRecord[] | null = null;
  private hydratedAtMs = 0;
  private prefetchPromise: Promise<void> | null = null;
  private readonly pendingWrites = new Set<Promise<void>>();
  private readonly dateSeqCounters = new Map<string, number>();

  constructor(
    base: ClinicDataStore,
    hooks?: {
      onBackgroundError?: (failure: BackgroundWriteFailure) => void;
      onCacheMutated?: (kind: 'appointments' | 'doctors' | 'settings') => void;
    }
  ) {
    this.base = base;
    this.onBackgroundError = hooks?.onBackgroundError;
    this.onCacheMutated = hooks?.onCacheMutated;
  }

  isWarm(): boolean {
    return (
      this.settingsCache !== null &&
      this.doctorsCache !== null &&
      this.appointmentsCache !== null
    );
  }

  private syncDateCountersFromAppointments(appointments: BookingRecord[]): void {
    const countByDate = new Map<string, number>();
    const maxSeqByDate = new Map<string, number>();
    for (const appt of appointments) {
      const dKey = normalizeDateKey(appt.appointment_date);
      countByDate.set(dKey, (countByDate.get(dKey) ?? 0) + 1);
      const seq = extractSeqFromAppointmentId(appt.id);
      if (seq > (maxSeqByDate.get(dKey) ?? 0)) {
        maxSeqByDate.set(dKey, seq);
      }
    }
    for (const [dKey, count] of countByDate.entries()) {
      const floor = Math.max(
        this.dateSeqCounters.get(dKey) ?? 0,
        maxSeqByDate.get(dKey) ?? 0,
        count
      );
      this.dateSeqCounters.set(dKey, floor);
    }
  }

  private allocateAppointmentIdInMemory(
    normalizedDate: string,
    doctorName: string
  ): string {
    const docCode = findDoctorCode(this.doctorsCache ?? [], doctorName);
    let floor = this.dateSeqCounters.get(normalizedDate) ?? 0;
    let countOnDate = 0;
    for (const existing of this.appointmentsCache ?? []) {
      if (normalizeDateKey(existing.appointment_date) !== normalizedDate) {
        continue;
      }
      countOnDate += 1;
      const existingSeq = extractSeqFromAppointmentId(existing.id);
      if (existingSeq > floor) {
        floor = existingSeq;
      }
    }
    if (countOnDate > floor) {
      floor = countOnDate;
    }
    const nextSeq = floor + 1;
    this.dateSeqCounters.set(normalizedDate, nextSeq);
    return buildAppointmentId(normalizedDate, docCode, nextSeq);
  }

  /** Prefetches settings, doctors, and appointments into RAM in a single parallel round-trip. */
  async prefetch(force = false): Promise<void> {
    const staleMs = 5 * 60 * 1000; // 5 minutes safety TTL (portal mutations update immediately)
    if (!force && this.isWarm() && Date.now() - this.hydratedAtMs < staleMs) {
      return;
    }
    if (this.prefetchPromise) {
      return this.prefetchPromise;
    }
    this.prefetchPromise = (async () => {
      try {
        const [settings, doctors, appointments] = await Promise.all([
          this.base.getSettings(),
          this.base.listDoctors(),
          this.base.listAppointments(),
        ]);
        this.settingsCache = settings;
        this.doctorsCache = doctors;
        this.appointmentsCache = sortAppointments(appointments);
        this.syncDateCountersFromAppointments(this.appointmentsCache);
        this.hydratedAtMs = Date.now();
      } finally {
        this.prefetchPromise = null;
      }
    })();
    return this.prefetchPromise;
  }

  /** Instant cache invalidation/update hooks called by RealtimeSyncHub on portal mutations. */
  syncDoctorsFromExternal(doctors: DoctorRecord[]): void {
    this.doctorsCache = [...doctors];
    this.hydratedAtMs = Date.now();
  }

  syncAppointmentsFromExternal(appointments: BookingRecord[]): void {
    this.appointmentsCache = sortAppointments(appointments);
    this.syncDateCountersFromAppointments(this.appointmentsCache);
    this.hydratedAtMs = Date.now();
  }

  syncSettingsFromExternal(settings: HospitalSettings): void {
    this.settingsCache = { ...settings };
    this.hydratedAtMs = Date.now();
  }

  invalidateAll(): void {
    this.settingsCache = null;
    this.doctorsCache = null;
    this.appointmentsCache = null;
    this.dateSeqCounters.clear();
    this.hydratedAtMs = 0;
  }

  /** Returns booked time slots for today + tomorrow (grouped by doctor) straight from RAM (<1ms). */
  getBookedSlotsTodayAndTomorrow(doctorName?: string): Array<{
    doctor_name: string;
    date: string;
    time: string;
  }> {
    if (!this.appointmentsCache) return [];
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
    const validDates = new Set([
      formatLocalDateIso(today),
      formatLocalDateIso(tomorrow),
    ]);
    const docFilter = (doctorName || '').trim().toLowerCase();

    return this.appointmentsCache
      .filter((a) => {
        if (a.status === 'cancelled') return false;
        const dKey = normalizeDateKey(a.appointment_date);
        if (!validDates.has(dKey)) return false;
        if (docFilter && a.doctor_name.toLowerCase() !== docFilter) {
          return false;
        }
        return true;
      })
      .map((a) => ({
        doctor_name: a.doctor_name,
        date: normalizeDateKey(a.appointment_date),
        time: a.appointment_time,
      }));
  }

  async waitForPendingWrites(): Promise<void> {
    await Promise.allSettled(Array.from(this.pendingWrites));
  }

  private enqueueBackgroundWrite(
    bookingId: string,
    operation: BackgroundWriteFailure['operation'],
    task: () => Promise<void>,
    onRollback?: () => void
  ): void {
    const run = (async () => {
      const delays = [0, 400, 1200];
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt] > 0) {
          await sleep(delays[attempt]);
        }
        try {
          await task();
          return;
        } catch (err) {
          lastErr = err;
          console.error(
            `[ClinicCache] Background DB ${operation} failed for ${bookingId} (attempt ${attempt + 1}/${delays.length}):`,
            err instanceof Error ? err.message : err
          );
        }
      }
      if (onRollback) onRollback();
      const message =
        lastErr instanceof Error
          ? lastErr.message
          : `Failed persisting booking ${bookingId} to MongoDB`;
      this.onBackgroundError?.({ bookingId, operation, error: message });
    })();

    this.pendingWrites.add(run);
    void run.finally(() => {
      this.pendingWrites.delete(run);
    });
  }

  /**
   * Fast non-blocking booking save for live voice calls:
   * Checks slot conflict in RAM (<2ms), adds optimistically to cache, and persists
   * to MongoDB asynchronously with retry + rollback on failure.
   */
  async createAppointmentFast(
    input: CreateAppointmentInput
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }> {
    if (!this.isWarm()) {
      await this.prefetch();
    }

    const normalizedDate = normalizeDateKey(input.appointment_date);
    const cleanTime = String(input.appointment_time || '').trim().slice(0, 40);
    const cleanDoctor = String(input.doctor_name || '').trim().slice(0, 120);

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
    const optimisticId = input.id
      ? String(input.id).trim()
      : this.allocateAppointmentIdInMemory(normalizedDate, cleanDoctor);
    const optimisticRecord: BookingRecord = {
      id: optimisticId,
      patient_name: String(input.patient_name || '').trim().slice(0, 120),
      age: Number.isFinite(parsedAge) ? parsedAge : null,
      phone:
        normalizePhoneDigits(input.phone) ||
        String(input.phone || '').trim().slice(0, 30),
      service_or_problem: String(input.service_or_problem || '')
        .trim()
        .slice(0, 240),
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

    // Optimistic insert into RAM cache immediately
    if (this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache,
        optimisticRecord,
      ]);
    }

    // Persist to underlying store (MongoDB) asynchronously with 3x retry so model voice is NEVER stalled
    this.enqueueBackgroundWrite(
      optimisticId,
      'create',
      async () => {
        const res = await this.base.createAppointment({
          ...input,
          id: optimisticId,
          appointment_date: normalizedDate,
          appointment_time: cleanTime,
          doctor_name: cleanDoctor,
        });
        if (res.conflict || !res.booking) {
          throw new Error(
            res.conflict
              ? `Slot conflict detected while persisting ${optimisticId}`
              : `Failed creating booking ${optimisticId}`
          );
        }
        if (this.appointmentsCache) {
          this.appointmentsCache = sortAppointments([
            ...this.appointmentsCache.filter((b) => b.id !== optimisticId),
            res.booking,
          ]);
        }
        this.onCacheMutated?.('appointments');
      },
      () => {
        if (this.appointmentsCache) {
          this.appointmentsCache = this.appointmentsCache.filter(
            (b) => b.id !== optimisticId
          );
        }
        this.onCacheMutated?.('appointments');
      }
    );

    return { booking: optimisticRecord };
  }

  // ---- ClinicDataStore methods (RAM-first reads, cache-coherent writes) ----

  async getSettings(): Promise<HospitalSettings> {
    if (this.settingsCache) return { ...this.settingsCache };
    const settings = await this.base.getSettings();
    this.settingsCache = settings;
    return { ...settings };
  }

  async updateSettings(
    patch: UpdateHospitalSettingsInput
  ): Promise<HospitalSettings> {
    const updated = await this.base.updateSettings(patch);
    this.settingsCache = updated;
    return { ...updated };
  }

  async listDoctors(options?: { activeOnly?: boolean }): Promise<DoctorRecord[]> {
    if (!this.doctorsCache) {
      this.doctorsCache = await this.base.listDoctors();
    }
    const list = options?.activeOnly
      ? this.doctorsCache.filter((d) => d.active)
      : this.doctorsCache;
    return [...list];
  }

  async getDoctorById(doctorId: string): Promise<DoctorRecord | null> {
    if (this.doctorsCache) {
      return this.doctorsCache.find((d) => d.id === doctorId) ?? null;
    }
    return this.base.getDoctorById(doctorId);
  }

  async createDoctor(input: CreateDoctorInput): Promise<DoctorRecord> {
    const created = await this.base.createDoctor(input);
    this.doctorsCache = await this.base.listDoctors();
    return created;
  }

  async updateDoctor(
    doctorId: string,
    patch: UpdateDoctorInput
  ): Promise<DoctorRecord | null> {
    const updated = await this.base.updateDoctor(doctorId, patch);
    if (updated) {
      this.doctorsCache = await this.base.listDoctors();
    }
    return updated;
  }

  async deleteDoctor(doctorId: string): Promise<boolean> {
    const deleted = await this.base.deleteDoctor(doctorId);
    if (deleted) {
      this.doctorsCache = await this.base.listDoctors();
    }
    return deleted;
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
    if (!this.appointmentsCache) {
      this.appointmentsCache = sortAppointments(
        await this.base.listAppointments()
      );
    }
    let records = [...this.appointmentsCache];
    if (filter?.date) {
      const target = normalizeDateKey(filter.date);
      records = records.filter(
        (r) => normalizeDateKey(r.appointment_date) === target
      );
    }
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
    return sortAppointments(records);
  }

  async getAppointmentById(id: string): Promise<BookingRecord | null> {
    if (this.appointmentsCache) {
      const found = this.appointmentsCache.find((b) => b.id === id);
      if (found) return found;
    }
    return this.base.getAppointmentById(id);
  }

  async findAppointments(query: {
    id?: string;
    phone?: string;
    name?: string;
    includeCancelled?: boolean;
  }): Promise<BookingRecord[]> {
    if (!this.appointmentsCache) {
      this.appointmentsCache = sortAppointments(
        await this.base.listAppointments()
      );
    }
    return filterAndSortAppointments(this.appointmentsCache, query);
  }

  async checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }): Promise<BookingRecord | null> {
    if (!this.appointmentsCache) {
      return this.base.checkSlotConflict(input);
    }
    const dateKey = normalizeDateKey(input.date);
    const timeKey = normalizeSlotTimeKey(input.time);
    const candidateDoctor = String(input.doctor_name || '').trim();

    for (const existing of this.appointmentsCache) {
      if (existing.status === 'cancelled') continue;
      if (input.excludeId && existing.id === input.excludeId) continue;
      if (normalizeDateKey(existing.appointment_date) !== dateKey) continue;
      if (normalizeSlotTimeKey(existing.appointment_time) !== timeKey) continue;
      if (doctorsConflictForSlot(existing.doctor_name, candidateDoctor)) {
        return existing;
      }
    }
    return null;
  }

  async createAppointment(
    input: CreateAppointmentInput
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }> {
    const res = await this.base.createAppointment(input);
    if (res.booking && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== res.booking!.id),
        res.booking,
      ]);
      this.syncDateCountersFromAppointments(this.appointmentsCache);
    }
    return res;
  }

  async rescheduleAppointment(
    id: string,
    input: {
      new_date: string;
      new_time: string;
      doctor_name?: string;
      transcript?: TranscriptEntry[];
      source?: import('../../shared/types.ts').BookingSource;
    }
  ): Promise<{
    booking?: BookingRecord;
    conflict?: BookingRecord;
    notFound?: boolean;
  }> {
    const res = await this.base.rescheduleAppointment(id, input);
    if (res.booking && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== res.booking!.id),
        res.booking,
      ]);
    }
    return res;
  }

  async updateAppointmentStatus(
    id: string,
    status: BookingStatus
  ): Promise<BookingRecord | null> {
    const updated = await this.base.updateAppointmentStatus(id, status);
    if (updated && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== updated.id),
        updated,
      ]);
    }
    return updated;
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
    const updated = this.base.updateAppointmentFields
      ? await this.base.updateAppointmentFields(id, patch)
      : null;
    if (updated && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== updated.id),
        updated,
      ]);
    }
    return updated;
  }

  async cancelAppointment(
    id: string,
    transcript?: TranscriptEntry[]
  ): Promise<BookingRecord | null> {
    const cancelled = await this.base.cancelAppointment(id, transcript);
    if (cancelled && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== cancelled.id),
        cancelled,
      ]);
    }
    return cancelled;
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
    const updated = this.base.updateAppointmentMeta
      ? await this.base.updateAppointmentMeta(id, patch)
      : null;
    if (updated && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== updated.id),
        updated,
      ]);
    }
    return updated;
  }

  async saveNoShowReason(
    appointmentId: string,
    reason: string,
    options?: { followupId?: string; transcript?: TranscriptEntry[] }
  ): Promise<BookingRecord | null> {
    const updated = await this.base.saveNoShowReason(
      appointmentId,
      reason,
      options
    );
    if (updated && this.appointmentsCache) {
      this.appointmentsCache = sortAppointments([
        ...this.appointmentsCache.filter((b) => b.id !== updated.id),
        updated,
      ]);
    }
    return updated;
  }

  async getDashboardCounts(
    date: string = formatLocalDateIso()
  ): Promise<DashboardCounts> {
    const list = await this.listAppointments({ date });
    return computeDashboardCounts(list, date);
  }

  async listFollowups(filter?: {
    statuses?: FollowupTaskStatus[];
  }): Promise<FollowupCallTask[]> {
    return this.base.listFollowups(filter);
  }

  async getFollowupById(followupId: string): Promise<FollowupCallTask | null> {
    return this.base.getFollowupById(followupId);
  }

  async enqueueFollowup(
    appointmentId: string,
    trigger: FollowupTrigger
  ): Promise<{
    task?: FollowupCallTask;
    alreadyActive?: boolean;
    error?: string;
  }> {
    const res = await this.base.enqueueFollowup(appointmentId, trigger);
    // Refresh cached appointments so followup_status stays in sync
    if (res.task && this.appointmentsCache) {
      const updated = await this.base.getAppointmentById(appointmentId);
      if (updated) {
        this.appointmentsCache = sortAppointments([
          ...this.appointmentsCache.filter((b) => b.id !== updated.id),
          updated,
        ]);
      }
    }
    return res;
  }

  async updateFollowupStatus(
    followupId: string,
    status: FollowupTaskStatus,
    reason?: string | null
  ): Promise<FollowupCallTask | null> {
    const updated = await this.base.updateFollowupStatus(
      followupId,
      status,
      reason
    );
    if (updated && this.appointmentsCache) {
      const appt = await this.base.getAppointmentById(updated.appointment_id);
      if (appt) {
        this.appointmentsCache = sortAppointments([
          ...this.appointmentsCache.filter((b) => b.id !== appt.id),
          appt,
        ]);
      }
    }
    return updated;
  }

  async countAppointments(): Promise<number> {
    if (this.appointmentsCache) {
      return this.appointmentsCache.length;
    }
    return this.base.countAppointments();
  }

  async upsertActiveCallLog(entry: CallLogRecord): Promise<void> {
    if (!entry.session_id || !entry.session_id.trim()) return;
    if (this.base.upsertActiveCallLog) {
      await this.base.upsertActiveCallLog(entry);
    } else if (this.base.saveCallLog) {
      await this.base.saveCallLog(entry);
    }
  }

  async saveCallLog(entry: CallLogRecord): Promise<void> {
    if (!entry.session_id || !entry.session_id.trim()) return;
    if (this.base.saveCallLog) {
      await this.base.saveCallLog(entry);
    }
  }

  async listCallLogs(options?: { limit?: number }): Promise<CallLogRecord[]> {
    const rows = this.base.listCallLogs
      ? await this.base.listCallLogs(options)
      : [];
    return rows.filter((r) => Boolean(r.session_id && r.session_id.trim()));
  }
}
