import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import type {
  BookingRecord,
  BookingStatus,
  CouponRecord,
  DashboardCounts,
  DoctorRecord,
  FollowupCallTask,
  FollowupTaskStatus,
  FollowupTrigger,
  HospitalSettings,
  TranscriptEntry,
  WhatsAppFlowType,
  WhatsAppMessageRecord,
  WhatsAppOptOutRecord,
} from '../../../shared/types.ts';
import { loadConfig, type WhatsAppConfig } from '../../config/env.ts';
import {
  buildDefaultHospitalSettings,
  computeDashboardCounts,
  type ClinicDataStore,
  type CreateAppointmentInput,
  type CreateDoctorInput,
  type UpdateDoctorInput,
  type UpdateHospitalSettingsInput,
} from '../../db/clinicRepository.ts';
import { RealtimeSyncHub } from '../../realtime/syncHub.ts';
import { executeAgentTool } from '../../agent/tools.ts';
import { validateOutboundSpeech } from '../../agent/outboundSpeechGuard.ts';
import { LocalOnlySyncHook } from '../sync/syncHook.ts';
import {
  buildMetaTemplateSubmissionCatalog,
  isCallerWhatsAppObjection,
  isValidHttpsReviewUrl,
  isWhatsAppOptOutText,
  maskPhoneNumber,
  normalizePhoneForMeta,
  REMINDER_BUTTON_CANCEL_ID,
  REMINDER_BUTTON_CANCEL_TITLE,
  REMINDER_BUTTON_CONFIRM_ID,
  REMINDER_BUTTON_CONFIRM_TITLE,
  WHATSAPP_CONSENT_LINE_HI,
  WHATSAPP_COUPON_FORBIDDEN_WORDS,
  WHATSAPP_REVIEW_FORBIDDEN_WORDS,
} from './templates.ts';
import { MetaWhatsAppClient, type WhatsAppSendResult, type WhatsAppSender } from './whatsappClient.ts';
import {
  parseAppointmentTimestampMs,
  WhatsAppService,
} from './whatsappService.ts';
import { computeCouponStatus, type WhatsAppStore } from './whatsappStore.ts';
import { createWhatsAppWebhookRouter } from './whatsappWebhookRouter.ts';

class InMemoryClinicStore implements ClinicDataStore {
  settings: HospitalSettings = {
    ...buildDefaultHospitalSettings(),
    hospital_name: 'Rohilkhand Hospital',
    address: 'Civil Lines, Bareilly',
    hospitalAddress: 'Civil Lines, Bareilly',
    googleReviewLink: 'https://g.page/r/rohilkhand-example/review',
    whatsappConfirmationEnabled: true,
    whatsappReminderEnabled: true,
    whatsappReviewEnabled: true,
    whatsappDoctorNoticeEnabled: true,
    reminderHoursBefore: 2,
    reviewDelayMinutes: 60,
    returnCouponEnabled: false,
    returnCouponPercent: 5,
    returnCouponValidityDays: 90,
  };
  doctors: DoctorRecord[] = [];
  appointments: BookingRecord[] = [];
  followups: FollowupCallTask[] = [];
  private seq = 1;

  async getSettings(): Promise<HospitalSettings> {
    return { ...this.settings };
  }
  async updateSettings(patch: UpdateHospitalSettingsInput): Promise<HospitalSettings> {
    this.settings = { ...this.settings, ...patch, updated_at: new Date().toISOString() };
    return { ...this.settings };
  }
  async listDoctors(options?: { activeOnly?: boolean }): Promise<DoctorRecord[]> {
    return options?.activeOnly ? this.doctors.filter((d) => d.active) : [...this.doctors];
  }
  async getDoctorById(doctorId: string): Promise<DoctorRecord | null> {
    return this.doctors.find((d) => d.id === doctorId) ?? null;
  }
  async createDoctor(input: CreateDoctorInput): Promise<DoctorRecord> {
    const now = new Date().toISOString();
    const doc: DoctorRecord = {
      id: `DOC-${this.seq++}`,
      code: String(this.seq).padStart(2, '0'),
      doctor_name: input.doctor_name,
      specializations_text: input.specializations_text || '',
      specialization_tags: input.specialization_tags || [],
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
  async updateDoctor(id: string, patch: UpdateDoctorInput): Promise<DoctorRecord | null> {
    const idx = this.doctors.findIndex((d) => d.id === id);
    if (idx < 0) return null;
    this.doctors[idx] = { ...this.doctors[idx], ...patch, updated_at: new Date().toISOString() };
    return this.doctors[idx];
  }
  async deleteDoctor(id: string): Promise<boolean> {
    const before = this.doctors.length;
    this.doctors = this.doctors.filter((d) => d.id !== id);
    return this.doctors.length < before;
  }
  async findDoctorsForProblem(): Promise<DoctorRecord[]> {
    return this.doctors.filter((d) => d.active);
  }
  async findDoctorByName(name: string): Promise<DoctorRecord | null> {
    return (
      this.doctors.find((d) => d.doctor_name.toLowerCase() === name.toLowerCase()) ??
      null
    );
  }
  async listAppointments(filter?: { date?: string; search?: string }): Promise<BookingRecord[]> {
    let rows = [...this.appointments];
    if (filter?.date) rows = rows.filter((a) => a.appointment_date === filter.date);
    return rows;
  }
  async getAppointmentById(id: string): Promise<BookingRecord | null> {
    return this.appointments.find((a) => a.id === id) ?? null;
  }
  async findAppointments(): Promise<BookingRecord[]> {
    return [...this.appointments];
  }
  async checkSlotConflict(input: {
    date: string;
    time: string;
    doctor_name?: string;
    excludeId?: string;
  }): Promise<BookingRecord | null> {
    return (
      this.appointments.find(
        (a) =>
          a.status !== 'cancelled' &&
          a.id !== input.excludeId &&
          a.appointment_date === input.date &&
          a.appointment_time === input.time &&
          (!input.doctor_name || a.doctor_name === input.doctor_name)
      ) ?? null
    );
  }
  async createAppointment(input: CreateAppointmentInput): Promise<{ booking?: BookingRecord; conflict?: BookingRecord }> {
    const conflict = await this.checkSlotConflict({
      date: input.appointment_date,
      time: input.appointment_time,
      doctor_name: input.doctor_name,
    });
    if (conflict) return { conflict };
    const now = new Date().toISOString();
    const id = input.id || `20261222-01-${String(this.seq++).padStart(3, '0')}`;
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
      source: input.source ?? 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: now,
      updated_at: now,
      full_transcript: input.full_transcript ?? [],
    };
    this.appointments.push(booking);
    return { booking };
  }
  async rescheduleAppointment(
    id: string,
    input: { new_date: string; new_time: string; doctor_name?: string }
  ): Promise<{ booking?: BookingRecord; conflict?: BookingRecord; notFound?: boolean }> {
    const idx = this.appointments.findIndex((a) => a.id === id);
    if (idx < 0) return { notFound: true };
    const updated: BookingRecord = {
      ...this.appointments[idx],
      appointment_date: input.new_date,
      appointment_time: input.new_time,
      doctor_name: input.doctor_name ?? this.appointments[idx].doctor_name,
      status: 'rescheduled',
      updated_at: new Date().toISOString(),
    };
    this.appointments[idx] = updated;
    return { booking: updated };
  }
  async updateAppointmentStatus(id: string, status: BookingStatus): Promise<BookingRecord | null> {
    const idx = this.appointments.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    this.appointments[idx] = {
      ...this.appointments[idx],
      status,
      updated_at: new Date().toISOString(),
    };
    return this.appointments[idx];
  }
  async cancelAppointment(id: string, _transcript?: TranscriptEntry[]): Promise<BookingRecord | null> {
    return this.updateAppointmentStatus(id, 'cancelled');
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
    const idx = this.appointments.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    this.appointments[idx] = {
      ...this.appointments[idx],
      ...patch,
      updated_at: new Date().toISOString(),
    };
    return this.appointments[idx];
  }
  async saveNoShowReason(): Promise<BookingRecord | null> {
    return null;
  }
  async getDashboardCounts(date?: string): Promise<DashboardCounts> {
    return computeDashboardCounts(this.appointments, date || '2026-12-22');
  }
  async listFollowups(_filter?: { statuses?: FollowupTaskStatus[] }): Promise<FollowupCallTask[]> {
    return [];
  }
  async getFollowupById(): Promise<FollowupCallTask | null> {
    return null;
  }
  async enqueueFollowup(_id: string, _trigger: FollowupTrigger) {
    return {};
  }
  async updateFollowupStatus(): Promise<FollowupCallTask | null> {
    return null;
  }
  async countAppointments(): Promise<number> {
    return this.appointments.length;
  }
}

class InMemoryWhatsAppStore implements WhatsAppStore {
  messages: WhatsAppMessageRecord[] = [];
  optOuts = new Map<string, WhatsAppOptOutRecord>();
  coupons = new Map<string, CouponRecord>();

  async createMessage(record: WhatsAppMessageRecord): Promise<WhatsAppMessageRecord> {
    this.messages.push({ ...record });
    return record;
  }
  async updateMessage(
    id: string,
    patch: Partial<WhatsAppMessageRecord>
  ): Promise<WhatsAppMessageRecord | null> {
    const idx = this.messages.findIndex((m) => m.id === id);
    if (idx < 0) return null;
    this.messages[idx] = { ...this.messages[idx], ...patch };
    return { ...this.messages[idx] };
  }
  async findMessageById(id: string): Promise<WhatsAppMessageRecord | null> {
    const found = this.messages.find((m) => m.id === id);
    return found ? { ...found } : null;
  }
  async findMessageByProviderId(providerMessageId: string): Promise<WhatsAppMessageRecord | null> {
    const found = this.messages.find((m) => m.providerMessageId === providerMessageId);
    return found ? { ...found } : null;
  }
  async listMessages(options?: {
    limit?: number;
    appointmentId?: string;
    flowType?: WhatsAppFlowType;
  }): Promise<WhatsAppMessageRecord[]> {
    let rows = [...this.messages];
    if (options?.appointmentId) rows = rows.filter((m) => m.appointmentId === options.appointmentId);
    if (options?.flowType) rows = rows.filter((m) => m.flowType === options.flowType);
    return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async findDueScheduledMessages(nowIso: string): Promise<WhatsAppMessageRecord[]> {
    return this.messages.filter(
      (m) => m.status === 'pending' && Boolean(m.scheduledFor) && (m.scheduledFor as string) <= nowIso
    );
  }
  async cancelPendingMessagesForAppointment(
    appointmentId: string,
    flowTypes: WhatsAppFlowType[]
  ): Promise<number> {
    let count = 0;
    for (const m of this.messages) {
      if (m.appointmentId === appointmentId && flowTypes.includes(m.flowType) && m.status === 'pending') {
        m.status = 'cancelled';
        count += 1;
      }
    }
    return count;
  }
  async countDoctorNoticesOnDate(
    doctorId: string,
    date: string
  ): Promise<{
    count: number;
    lastNoticeAt: string | null;
    lastNoticeType: 'late' | 'absent' | null;
  }> {
    const matches = this.messages.filter((m) => {
      const meta = (m.metadata || {}) as Record<string, unknown>;
      return (
        m.flowType === 'doctor_notice' &&
        meta.doctorId === doctorId &&
        meta.noticeDate === date
      );
    });
    const batches = new Set<string>();
    for (const m of matches) {
      const meta = (m.metadata || {}) as Record<string, unknown>;
      batches.add(typeof meta.batchId === 'string' ? meta.batchId : m.id);
    }
    const latest = matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const latestMeta = (latest?.metadata || {}) as Record<string, unknown>;
    const lastNoticeType: 'late' | 'absent' | null =
      latestMeta.noticeType === 'late' || latestMeta.noticeType === 'absent'
        ? latestMeta.noticeType
        : null;
    return {
      count: batches.size,
      lastNoticeAt: latest?.createdAt ?? null,
      lastNoticeType,
    };
  }
  async upsertOptOut(record: WhatsAppOptOutRecord): Promise<WhatsAppOptOutRecord> {
    this.optOuts.set(record.phone, { ...record });
    return { ...record };
  }
  async isOptedOut(phone: string): Promise<boolean> {
    const ten = phone.replace(/\D/g, '').slice(-10);
    return this.optOuts.has(ten);
  }
  async listOptOuts(): Promise<WhatsAppOptOutRecord[]> {
    return Array.from(this.optOuts.values());
  }
  async listOptedOutPhonesSet(): Promise<Set<string>> {
    return new Set(this.optOuts.keys());
  }
  async createCoupon(record: CouponRecord): Promise<CouponRecord> {
    this.coupons.set(record.code.toUpperCase(), { ...record });
    return { ...record };
  }
  async findCouponByCode(code: string): Promise<CouponRecord | null> {
    const found = this.coupons.get(code.toUpperCase());
    return found ? { ...found } : null;
  }
  async findCouponByAppointmentId(appointmentId: string): Promise<CouponRecord | null> {
    return (
      Array.from(this.coupons.values()).find((c) => c.appointmentId === appointmentId) ??
      null
    );
  }
  async redeemCoupon(code: string, redeemedBy: string, redeemedAtIso: string): Promise<CouponRecord | null> {
    const existing = this.coupons.get(code.toUpperCase());
    if (!existing) return null;
    if (computeCouponStatus(existing, new Date(redeemedAtIso).getTime()) !== 'active') {
      return null;
    }
    const updated = { ...existing, redeemedAt: redeemedAtIso, redeemedBy };
    this.coupons.set(existing.code.toUpperCase(), updated);
    return updated;
  }
  async listCoupons(): Promise<CouponRecord[]> {
    return Array.from(this.coupons.values());
  }
}

class MockWhatsAppSender implements WhatsAppSender {
  configured = true;
  sentPayloads: Array<Record<string, unknown>> = [];
  nextResults: WhatsAppSendResult[] = [];
  private idSeq = 1;

  isConfigured(): boolean {
    return this.configured;
  }

  async sendPayload(payload: Record<string, unknown>): Promise<WhatsAppSendResult> {
    this.sentPayloads.push(payload);
    if (this.nextResults.length > 0) {
      return this.nextResults.shift()!;
    }
    return {
      ok: true,
      statusCode: 200,
      providerMessageId: `wamid.TEST_${this.idSeq++}`,
    };
  }
}

const ENABLED_CONFIG: WhatsAppConfig = {
  enabled: true,
  phoneNumberId: '1234567890',
  accessToken: 'test-token-do-not-log',
  verifyToken: 'verify-secret-123',
  appSecret: '',
  apiVersion: 'v21.0',
  reviewTemplateCategory: 'UTILITY',
};

function createTestHarness(opts?: {
  now?: Date;
  retryDelayMs?: number;
  config?: WhatsAppConfig;
}) {
  let currentNow = opts?.now ?? new Date('2026-12-22T04:00:00.000Z'); // 09:30 AM IST
  const repo = new InMemoryClinicStore();
  const store = new InMemoryWhatsAppStore();
  const sender = new MockWhatsAppSender();
  const syncHub = new RealtimeSyncHub();
  const service = new WhatsAppService({
    config: opts?.config ?? ENABLED_CONFIG,
    repo,
    store,
    sender,
    syncHub,
    timezone: 'Asia/Kolkata',
    nowFn: () => currentNow,
    retryDelayMs: opts?.retryDelayMs ?? 15,
  });
  return {
    repo,
    store,
    sender,
    syncHub,
    service,
    setNow: (d: Date) => {
      currentNow = d;
    },
  };
}

describe('WhatsApp Prompt 1 of 3 — All 5 Functions & Safety Rails', () => {
  it('1. Booking save confirmation sends exact template payload + reschedule sends updated confirmation', async () => {
    const { repo, store, sender, service } = createTestHarness();
    const { booking } = await repo.createAppointment({
      patient_name: 'Rahul Sharma',
      age: 32,
      phone: '9876543210',
      service_or_problem: 'Dental checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    });
    assert.ok(booking);

    const firstMsg = await service.sendBookingConfirmation(booking, 'created');
    assert.equal(firstMsg?.status, 'sent');
    assert.equal(sender.sentPayloads.length, 1);

    // Dedup on duplicate created event
    const dupMsg = await service.sendBookingConfirmation(booking, 'created');
    assert.equal(dupMsg, null);
    assert.equal(sender.sentPayloads.length, 1);

    const sent = sender.sentPayloads[0] as {
      to: string;
      template: { name: string; language: { code: string }; components: Array<{ parameters: Array<{ text: string }> }> };
    };
    assert.equal(sent.to, '919876543210');
    assert.equal(sent.template.name, 'appointment_confirmation');
    assert.equal(sent.template.language.code, 'hi');
    const bodyParams = sent.template.components[0].parameters.map((p) => p.text);
    assert.deepEqual(bodyParams, [
      'Rahul Sharma',
      booking.id,
      'Dr. Rajesh Verma',
      '22 Dec 2026',
      '11:00 AM',
      'Rohilkhand Hospital',
      'Civil Lines, Bareilly',
    ]);

    // Reschedule sends one updated confirmation
    const resch = await repo.rescheduleAppointment(booking.id, {
      new_date: '2026-12-23',
      new_time: '04:00 PM',
    });
    assert.ok(resch.booking);
    const secondMsg = await service.sendBookingConfirmation(resch.booking, 'rescheduled');
    assert.equal(secondMsg?.status, 'sent');
    assert.equal(sender.sentPayloads.length, 2);
    assert.equal(store.messages.length, 2);
    assert.equal(
      (sender.sentPayloads[1] as { template: { components: Array<{ parameters: Array<{ text: string }> }> } }).template.components[0].parameters[4].text,
      '04:00 PM'
    );
  });

  it('2. Reminder scheduler targets window only, sends once per appointment, skips cancelled/completed/past', async () => {
    // 09:30 AM IST on 2026-12-22
    const now = new Date('2026-12-22T04:00:00.000Z');
    const { repo, sender, service } = createTestHarness({ now });

    // Eligible: 11:00 AM IST (1.5 hrs ahead, within 2 hr window)
    const eligible = (await repo.createAppointment({
      patient_name: 'Eligible Patient',
      age: 30,
      phone: '9876500001',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;

    // Too far: 03:00 PM IST (5.5 hrs ahead)
    await repo.createAppointment({
      patient_name: 'Later Patient',
      age: 30,
      phone: '9876500002',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '03:00 PM',
    });

    // Past: 08:30 AM IST (1 hr ago)
    await repo.createAppointment({
      patient_name: 'Past Patient',
      age: 30,
      phone: '9876500003',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '08:30 AM',
    });

    // Cancelled within window
    const cancelled = (await repo.createAppointment({
      patient_name: 'Cancelled Patient',
      age: 30,
      phone: '9876500004',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '10:30 AM',
    })).booking!;
    await repo.cancelAppointment(cancelled.id);

    // Completed within window
    const completed = (await repo.createAppointment({
      patient_name: 'Completed Patient',
      age: 30,
      phone: '9876500005',
      service_or_problem: 'Fever',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '10:45 AM',
    })).booking!;
    await repo.updateAppointmentStatus(completed.id, 'completed');

    const sentFirst = await service.processDueReminders();
    assert.equal(sentFirst, 1);
    assert.equal(sender.sentPayloads.length, 1);
    assert.equal((sender.sentPayloads[0] as { to: string }).to, '919876500001');

    const refreshedEligible = await repo.getAppointmentById(eligible.id);
    assert.ok(refreshedEligible?.reminderSentAt, 'reminderSentAt must be recorded');

    // Second sweep must send 0 (never repeats)
    const sentSecond = await service.processDueReminders();
    assert.equal(sentSecond, 0);
    assert.equal(sender.sentPayloads.length, 1);
  });

  it('3. Reminder quick-reply buttons match exact appointment via context.id, update DB & syncHub, and handle cancelled/past safely', async () => {
    const now = new Date('2026-12-22T04:00:00.000Z'); // 09:30 AM IST
    const { repo, store, sender, syncHub, service, setNow } = createTestHarness({ now });

    let syncBroadcasts = 0;
    syncHub.onAppointmentsChanged(() => {
      syncBroadcasts += 1;
    });

    const appt1 = (await repo.createAppointment({
      patient_name: 'Confirm User',
      age: 29,
      phone: '9811111111',
      service_or_problem: 'Pain',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;

    const appt2 = (await repo.createAppointment({
      patient_name: 'Cancel User',
      age: 40,
      phone: '9822222222',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:15 AM',
    })).booking!;

    await service.processDueReminders();
    const msg1 = store.messages.find((m) => m.appointmentId === appt1.id)!;
    const msg2 = store.messages.find((m) => m.appointmentId === appt2.id)!;
    assert.ok(msg1.providerMessageId && msg2.providerMessageId);

    // Confirm button tap for appt1
    const confirmRes = await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '919811111111',
                    type: 'interactive',
                    context: { id: msg1.providerMessageId },
                    interactive: {
                      button_reply: {
                        id: REMINDER_BUTTON_CONFIRM_ID,
                        title: REMINDER_BUTTON_CONFIRM_TITLE,
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.equal(confirmRes.buttonRepliesProcessed, 1);
    const after1 = await repo.getAppointmentById(appt1.id);
    assert.equal(after1?.patientConfirmed, true);
    assert.ok(after1?.patientConfirmedAt);

    // Cancel button tap for appt2 -> soft-cancels & frees slot immediately
    const cancelRes = await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '919822222222',
                    type: 'interactive',
                    context: { id: msg2.providerMessageId },
                    interactive: {
                      button_reply: {
                        id: REMINDER_BUTTON_CANCEL_ID,
                        title: REMINDER_BUTTON_CANCEL_TITLE,
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.equal(cancelRes.buttonRepliesProcessed, 1);
    const after2 = await repo.getAppointmentById(appt2.id);
    assert.equal(after2?.status, 'cancelled');
    assert.equal(after2?.cancelledVia, 'whatsapp');
    // Slot is free now!
    assert.equal(
      await repo.checkSlotConflict({
        date: '2026-12-22',
        time: '11:15 AM',
        doctor_name: 'Dr. A',
      }),
      null
    );
    assert.ok(syncBroadcasts >= 2);

    // Repeated tap on already-cancelled appointment changes nothing
    await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '919822222222',
                    type: 'button',
                    context: { id: msg2.providerMessageId },
                    button: { payload: REMINDER_BUTTON_CONFIRM_ID, text: REMINDER_BUTTON_CONFIRM_TITLE },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.equal((await repo.getAppointmentById(appt2.id))?.status, 'cancelled');

    // Past appointment tap ignored safely
    setNow(new Date('2026-12-22T07:00:00.000Z')); // 12:30 PM IST (past 11:00 AM)
    const countBefore = sender.sentPayloads.length;
    await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '919811111111',
                    type: 'interactive',
                    context: { id: msg1.providerMessageId },
                    interactive: {
                      button_reply: {
                        id: REMINDER_BUTTON_CANCEL_ID,
                        title: REMINDER_BUTTON_CANCEL_TITLE,
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.equal((await repo.getAppointmentById(appt1.id))?.status, 'booked');
    assert.equal(sender.sentPayloads.length, countBefore + 1); // polite reply only

    // Missing context.id is NEVER guessed
    const noCtx = await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: '919811111111',
                    type: 'interactive',
                    interactive: {
                      button_reply: {
                        id: REMINDER_BUTTON_CANCEL_ID,
                        title: REMINDER_BUTTON_CANCEL_TITLE,
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.equal(noCtx.buttonRepliesProcessed, 0);
  });

  it('4. Doctor notice: late targets today upcoming confirmed only; absent marks needsReschedule without cancelling; repeat requires confirmFollowUp', async () => {
    const now = new Date('2026-12-22T04:00:00.000Z'); // 09:30 AM IST
    const { repo, store, service } = createTestHarness({ now });
    const drA = await repo.createDoctor({
      doctor_name: 'Dr. Rajesh Verma',
      consultation_days: 'Mon-Sat',
      consultation_timings: '09:00 AM - 05:00 PM',
    });
    await repo.createDoctor({
      doctor_name: 'Dr. Other',
      consultation_days: 'Mon-Sat',
      consultation_timings: '09:00 AM - 05:00 PM',
    });

    const a1 = (await repo.createAppointment({
      patient_name: 'Upcoming 1',
      age: 30,
      phone: '9800000001',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;
    const a2OptOut = (await repo.createAppointment({
      patient_name: 'Opted Out',
      age: 30,
      phone: '9800000002',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-22',
      appointment_time: '12:00 PM',
    })).booking!;
    await service.optOutPhone(a2OptOut.phone, 'whatsapp_stop');
    // Excluded: past today, cancelled today, tomorrow, different doctor
    await repo.createAppointment({
      patient_name: 'Past Today',
      age: 30,
      phone: '9800000003',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-22',
      appointment_time: '08:00 AM',
    });
    const canc = (await repo.createAppointment({
      patient_name: 'Cancelled Today',
      age: 30,
      phone: '9800000004',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-22',
      appointment_time: '01:00 PM',
    })).booking!;
    await repo.cancelAppointment(canc.id);
    await repo.createAppointment({
      patient_name: 'Tomorrow',
      age: 30,
      phone: '9800000005',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Rajesh Verma',
      appointment_date: '2026-12-23',
      appointment_time: '11:00 AM',
    });
    await repo.createAppointment({
      patient_name: 'Other Dr',
      age: 30,
      phone: '9800000006',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. Other',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    });

    const preview = await service.previewDoctorNotice(drA.id, 'late');
    assert.ok(preview);
    assert.equal(preview.totalMatchingAppointments, 2);
    assert.equal(preview.eligibleRecipientCount, 1);
    assert.equal(preview.optedOutSkippedCount, 1);
    assert.equal(preview.alreadySentToday, false);

    // Send late notice
    const lateRes = await service.sendDoctorNotice({
      doctorId: drA.id,
      noticeType: 'late',
      delayMinutes: 45,
    });
    assert.equal(lateRes.ok, true);
    assert.equal(lateRes.sentCount, 1);
    assert.equal(lateRes.skippedCount, 1);
    assert.equal((await repo.getAppointmentById(a1.id))?.status, 'booked');
    assert.equal((await repo.getAppointmentById(a1.id))?.needsReschedule, undefined);

    // Second notice without confirmFollowUp must pause and flag alreadySentToday
    const blocked = await service.sendDoctorNotice({
      doctorId: drA.id,
      noticeType: 'absent',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.requiresFollowUpConfirm, true);

    // Confirmed follow-up absent notice marks needsReschedule=true WITHOUT auto-cancelling
    const absentRes = await service.sendDoctorNotice({
      doctorId: drA.id,
      noticeType: 'absent',
      confirmFollowUp: true,
    });
    assert.equal(absentRes.ok, true);
    assert.equal(absentRes.isFollowUp, true);
    const afterAbsent = await repo.getAppointmentById(a1.id);
    assert.equal(afterAbsent?.status, 'booked', 'MUST NOT auto-cancel');
    assert.equal(afterAbsent?.needsReschedule, true);

    const noticeLogs = store.messages.filter((m) => m.flowType === 'doctor_notice');
    assert.equal(noticeLogs.length, 4); // 2 recipients x 2 broadcasts (1 sent, 1 skipped each)
    assert.ok(
      noticeLogs.some((m) => (m.metadata as Record<string, unknown>)?.followUp === true)
    );
  });

  it('5. Review flow schedules +60 min, un-complete cancels, opt-out blocks, empty link skips, zero incentive wording', async () => {
    const start = new Date('2026-12-22T05:00:00.000Z');
    const { repo, store, sender, service, setNow } = createTestHarness({ now: start });

    // Verify template catalog policy compliance
    const catalog = buildMetaTemplateSubmissionCatalog('UTILITY');
    const reviewTpl = catalog.find((t) => t.name === 'review_request')!;
    assert.equal(reviewTpl.category, 'UTILITY');
    const reviewText = JSON.stringify(reviewTpl.components);
    assert.equal(
      WHATSAPP_REVIEW_FORBIDDEN_WORDS.test(reviewText),
      false,
      'Review template MUST NOT contain discount/incentive/coupon/screenshot wording'
    );

    const a1 = (await repo.createAppointment({
      patient_name: 'Patient One',
      age: 35,
      phone: '9833333331',
      service_or_problem: 'Consultation',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '10:00 AM',
    })).booking!;
    const a2 = (await repo.createAppointment({
      patient_name: 'Patient Two',
      age: 28,
      phone: '9833333332',
      service_or_problem: 'Consultation',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '10:30 AM',
    })).booking!;
    const aOptOut = (await repo.createAppointment({
      patient_name: 'Opted Out',
      age: 42,
      phone: '9833333333',
      service_or_problem: 'Consultation',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;
    await service.optOutPhone(aOptOut.phone, 'whatsapp_stop');

    await repo.updateAppointmentStatus(a1.id, 'completed');
    await service.handleAppointmentStatusChanged(a1, 'completed', 'booked');
    await repo.updateAppointmentStatus(a2.id, 'completed');
    await service.handleAppointmentStatusChanged(a2, 'completed', 'booked');
    await repo.updateAppointmentStatus(aOptOut.id, 'completed');
    await service.handleAppointmentStatusChanged(aOptOut, 'completed', 'booked');

    const pendingA1 = store.messages.find((m) => m.appointmentId === a1.id && m.flowType === 'review')!;
    assert.equal(pendingA1.status, 'pending');
    assert.equal(
      new Date(pendingA1.scheduledFor!).getTime() - start.getTime(),
      60 * 60_000
    );

    // Un-complete a2 before send -> cancels scheduled review
    await repo.updateAppointmentStatus(a2.id, 'booked');
    await service.handleAppointmentStatusChanged(a2, 'booked', 'completed');
    assert.equal(
      store.messages.find((m) => m.appointmentId === a2.id && m.flowType === 'review')?.status,
      'cancelled'
    );

    // Opted out skipped immediately
    assert.equal(
      store.messages.find((m) => m.appointmentId === aOptOut.id && m.flowType === 'review')?.status,
      'skipped'
    );

    // Before +60 min: sends nothing
    setNow(new Date(start.getTime() + 30 * 60_000));
    assert.equal(await service.processDueScheduledMessages(), 0);

    // At +61 min: sends ONLY a1
    setNow(new Date(start.getTime() + 61 * 60_000));
    assert.equal(await service.processDueScheduledMessages(), 1);
    assert.equal(sender.sentPayloads.length, 1);
    assert.equal((sender.sentPayloads[0] as { to: string }).to, '919833333331');

    // Empty googleReviewLink silently skips
    await repo.updateSettings({ googleReviewLink: '' });
    const a4 = (await repo.createAppointment({
      patient_name: 'No Link',
      age: 30,
      phone: '9833333334',
      service_or_problem: 'Consultation',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '12:00 PM',
    })).booking!;
    await repo.updateAppointmentStatus(a4.id, 'completed');
    await service.handleAppointmentStatusChanged(a4, 'completed', 'booked');
    assert.equal(
      store.messages.filter((m) => m.appointmentId === a4.id && m.flowType === 'review').length,
      0
    );
  });

  it('6. Coupon flow: disabled generates nothing; enabled creates unique code, redeems once, rejects expired/redeemed, zero review wording', async () => {
    const start = new Date('2026-12-22T05:00:00.000Z');
    const { repo, store, service, setNow } = createTestHarness({ now: start });

    const catalog = buildMetaTemplateSubmissionCatalog('UTILITY');
    const couponTpl = catalog.find((t) => t.name === 'return_visit_coupon')!;
    assert.equal(couponTpl.category, 'MARKETING');
    assert.equal(
      WHATSAPP_COUPON_FORBIDDEN_WORDS.test(JSON.stringify(couponTpl.components)),
      false,
      'Coupon template MUST NOT contain review/rating/star/screenshot wording'
    );

    const aOff = (await repo.createAppointment({
      patient_name: 'Coupon Off',
      age: 26,
      phone: '9844444441',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '10:00 AM',
    })).booking!;
    // Disabled by default -> no coupon created, no message scheduled
    await service.handleAppointmentStatusChanged(aOff, 'completed', 'booked');
    assert.equal(store.coupons.size, 0);
    assert.equal(store.messages.filter((m) => m.flowType === 'coupon').length, 0);

    // Enable with 10% and 30 day validity
    await repo.updateSettings({
      returnCouponEnabled: true,
      returnCouponPercent: 10,
      returnCouponValidityDays: 30,
    });
    const aOn = (await repo.createAppointment({
      patient_name: 'Coupon On',
      age: 26,
      phone: '9844444442',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;
    await service.handleAppointmentStatusChanged(aOn, 'completed', 'booked');
    const coupon = await store.findCouponByAppointmentId(aOn.id);
    assert.ok(coupon);
    assert.match(coupon.code, /^DOC-[A-Z0-9]{6}$/);
    assert.equal(coupon.percent, 10);

    // Redeem once succeeds; second attempt fails
    const r1 = await service.redeemCoupon(coupon.code, 'reception');
    assert.equal(r1.ok, true);
    assert.equal(r1.coupon?.status, 'redeemed');
    const r2 = await service.redeemCoupon(coupon.code, 'reception');
    assert.equal(r2.ok, false);

    // Expired coupon rejected
    const aExp = (await repo.createAppointment({
      patient_name: 'Expired Coupon',
      age: 26,
      phone: '9844444443',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '12:00 PM',
    })).booking!;
    await service.handleAppointmentStatusChanged(aExp, 'completed', 'booked');
    const expCoupon = (await store.findCouponByAppointmentId(aExp.id))!;
    setNow(new Date(start.getTime() + 31 * 24 * 60 * 60 * 1000));
    const rExp = await service.redeemCoupon(expCoupon.code, 'reception');
    assert.equal(rExp.ok, false);
    assert.match(rExp.error || '', /expired/i);
  });

  it('7. STOP / बंद करो / band karo opts number out for ALL flows', async () => {
    const { repo, sender, service } = createTestHarness();
    for (const phrase of ['STOP', 'बंद करो', 'band karo']) {
      assert.equal(isWhatsAppOptOutText(phrase), true);
    }
    assert.equal(isWhatsAppOptOutText('haan sahi hai'), false);
    assert.equal(isCallerWhatsAppObjection('WhatsApp mat bhejna'), true);

    await service.handleWebhookPayload({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { from: '919855555551', type: 'text', text: { body: 'STOP' } },
                  { from: '919855555552', type: 'text', text: { body: 'बंद करो' } },
                  { from: '919855555553', type: 'text', text: { body: 'band karo' } },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.equal(await service.isOptedOut('9855555551'), true);
    assert.equal(await service.isOptedOut('9855555552'), true);
    assert.equal(await service.isOptedOut('9855555553'), true);

    const appt = (await repo.createAppointment({
      patient_name: 'Opted Out',
      age: 30,
      phone: '9855555552',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;

    const msg = await service.sendBookingConfirmation(appt, 'created');
    assert.equal(msg?.status, 'skipped');
    assert.equal(sender.sentPayloads.length, 0);
  });

  it('8. WhatsApp API failure never fails booking; retries once then logs failed status (and redacts token)', async () => {
    const { repo, store, sender, service } = createTestHarness({ retryDelayMs: 15 });
    sender.nextResults = [
      { ok: false, statusCode: 500, error: 'Meta API HTTP 500: temporary outage' },
      { ok: false, statusCode: 500, error: 'Meta API HTTP 500: still failing' },
    ];

    const appt = (await repo.createAppointment({
      patient_name: 'Retry Patient',
      age: 31,
      phone: '9866666666',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;

    await service.sendBookingConfirmation(appt, 'created');
    assert.equal(sender.sentPayloads.length, 1);

    // Wait for single retry
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sender.sentPayloads.length, 2);
    const logged = store.messages[0];
    assert.equal(logged.status, 'failed');
    assert.equal(logged.retryCount, 1);
    assert.ok(logged.failedAt);

    // Secret redaction check on MetaWhatsAppClient error path
    const client = new MetaWhatsAppClient(
      { ...ENABLED_CONFIG, accessToken: 'SUPER_SECRET_TOKEN_XYZ' },
      async () => {
        throw new Error('Failed with header SUPER_SECRET_TOKEN_XYZ');
      }
    );
    const errRes = await client.sendPayload({ to: '919866666666' });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.error?.includes('SUPER_SECRET_TOKEN_XYZ'), false);
    assert.equal(errRes.error?.includes('[REDACTED]'), true);
    service.stop();
  });

  it('9. Missing env vars disables module cleanly without affecting server/calls', async () => {
    const cfg = loadConfig({});
    assert.ok(cfg.whatsapp);
    assert.equal(cfg.whatsapp.enabled, false);
    const { service, repo, sender } = createTestHarness({ config: cfg.whatsapp });
    sender.configured = false;
    assert.equal(service.isConfigured(), false);
    service.startScheduler(); // no-op when disabled

    const appt = (await repo.createAppointment({
      patient_name: 'No WA',
      age: 30,
      phone: '9877777777',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;
    assert.equal(await service.sendBookingConfirmation(appt, 'created'), null);
    assert.equal(sender.sentPayloads.length, 0);
  });

  it('10. Webhook GET verification, delivery status updates, phone helpers, URL validation, and voice consent line', async () => {
    const { repo, store, service } = createTestHarness();
    const appt = (await repo.createAppointment({
      patient_name: 'Status User',
      age: 29,
      phone: '9888888888',
      service_or_problem: 'Checkup',
      doctor_name: 'Dr. A',
      appointment_date: '2026-12-22',
      appointment_time: '11:00 AM',
    })).booking!;
    const sent = (await service.sendBookingConfirmation(appt, 'created'))!;
    assert.ok(sent.providerMessageId);

    // Webhook HTTP GET verify + POST status update
    const app = express();
    app.use(express.json());
    app.use('/webhook/whatsapp', createWhatsAppWebhookRouter(service));
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const okVerify = await fetch(
        `http://127.0.0.1:${port}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=verify-secret-123&hub.challenge=CHALLENGE_OK`
      );
      assert.equal(okVerify.status, 200);
      assert.equal(await okVerify.text(), 'CHALLENGE_OK');

      const badVerify = await fetch(
        `http://127.0.0.1:${port}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=NO`
      );
      assert.equal(badVerify.status, 403);

      const postStatus = await fetch(`http://127.0.0.1:${port}/webhook/whatsapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: [
            {
              changes: [
                {
                  value: {
                    statuses: [
                      { id: sent.providerMessageId, status: 'delivered' },
                      { id: sent.providerMessageId, status: 'read' },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      });
      assert.equal(postStatus.status, 200);
      const updatedMsg = await store.findMessageById(sent.id);
      assert.equal(updatedMsg?.status, 'read');
      assert.ok(updatedMsg?.deliveredAt && updatedMsg?.readAt);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // Phone helpers & URL validation
    assert.equal(normalizePhoneForMeta('9876543210'), '919876543210');
    assert.equal(normalizePhoneForMeta('+91 98765 43210'), '919876543210');
    assert.equal(maskPhoneNumber('9876543210'), '98****3210');
    assert.equal(isValidHttpsReviewUrl('https://g.page/r/test/review'), true);
    assert.equal(isValidHttpsReviewUrl('javascript:alert(1)'), false);
    assert.equal(isValidHttpsReviewUrl('http://insecure.example.com'), false);
    assert.ok(parseAppointmentTimestampMs('2026-12-22', '10:30 AM', 330));

    // Voice save_booking includes Devanagari consent line ONLY when enabled
    let details = {
      intent: 'booking' as const,
      name: 'Ramesh Kumar',
      age: '35',
      phone: '9899999999',
      service: 'Checkup',
      doctor_name: 'Dr. A',
      date: '2026-12-24',
      time: '11:00 AM',
      matchedBookingId: '',
      noShowReason: '',
      confirmed: true,
    };
    const saveRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Ramesh Kumar',
        age: 35,
        phone: '9899999999',
        service: 'Checkup',
        doctor_name: 'Dr. A',
        date: '2026-12-24',
        time: '11:00 AM',
      },
      {
        settings: await repo.getSettings(),
        repo,
        syncHook: new LocalOnlySyncHook(),
        mode: 'inbound',
        whatsappConfirmationEnabled: true,
        getTranscript: () => [],
        getDetails: () => details,
        setDetails: (next) => {
          details = { ...details, ...next, intent: next.intent as 'booking' };
        },
      }
    );
    assert.equal(saveRes.response.ok, true);
    assert.ok(String(saveRes.response.instruction).includes(WHATSAPP_CONSENT_LINE_HI));

    // Outbound speech guard allows consent line ONLY when saved AND enabled
    const guardAllowed = validateOutboundSpeech({
      text: `आपका अपॉइंटमेंट बुक हो गया है। ${WHATSAPP_CONSENT_LINE_HI}`,
      details,
      savedBooking: saveRes.booking,
      currentStep: 'confirm',
      stepQuestionsEmitted: new Set(),
      lockedFields: new Set(),
      confirmationLocked: true,
      whatsappConfirmationEnabled: true,
    });
    assert.equal(guardAllowed.allowed, true);
  });
});
