import crypto from 'node:crypto';
import type {
  BookingRecord,
  CouponRecord,
  DoctorNoticePreview,
  DoctorNoticeType,
  WhatsAppFlowType,
  WhatsAppMessageRecord,
  WhatsAppMessageStatus,
  WhatsAppOptOutRecord,
} from '../../../shared/types.ts';
import type { WhatsAppConfig } from '../../config/env.ts';
import type { ClinicDataStore } from '../../db/clinicRepository.ts';
import type { RealtimeSyncHub } from '../../realtime/syncHub.ts';
import {
  formatLocalDateIso,
  normalizeDateKey,
  parseTimeToMinutes,
} from '../../storage/slotUtils.ts';
import {
  buildConfirmationTemplatePayload,
  buildCouponTemplatePayload,
  buildDoctorAbsentTemplatePayload,
  buildDoctorDelayTemplatePayload,
  buildLocationTemplatePayload,
  buildMetaTemplateSubmissionCatalog,
  buildReminderTemplatePayload,
  buildReviewTemplatePayload,
  buildTextReplyPayload,
  generateCouponCode,
  isValidHttpsReviewUrl,
  isWhatsAppOptOutText,
  maskPhoneNumber,
  normalizeIndianPhone10,
  normalizePhoneForMeta,
  REMINDER_BUTTON_CONFIRM_ID,
  REMINDER_BUTTON_CONFIRM_TITLE,
  REMINDER_BUTTON_CANCEL_ID,
  REMINDER_BUTTON_CANCEL_TITLE,
  WHATSAPP_TEMPLATE_NAMES,
} from './templates.ts';
import { hasValidCoordinates } from '../../agent/locationHelper.ts';
import type { WhatsAppSender } from './whatsappClient.ts';
import { computeCouponStatus, type WhatsAppStore } from './whatsappStore.ts';

const DEFAULT_RETRY_DELAY_MS = 60_000;
const SCHEDULER_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export interface WhatsAppServiceOptions {
  config: WhatsAppConfig;
  repo: ClinicDataStore;
  store: WhatsAppStore;
  sender: WhatsAppSender;
  syncHub: RealtimeSyncHub;
  timezone?: string;
  /** Override clock for deterministic tests. */
  nowFn?: () => Date;
  /** Override 60-second single retry delay for tests. */
  retryDelayMs?: number;
  /** Override scheduler interval (default 5 min). */
  schedulerIntervalMs?: number;
}

function makeMessageId(): string {
  return `WA-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

function formatReadableDateShort(isoDate: string): string {
  const m = normalizeDateKey(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function parseMinutesToTime12h(totalMins: number): string {
  const wrapped = ((Math.round(totalMins) % 1440) + 1440) % 1440;
  const h24 = Math.floor(wrapped / 60);
  const min = wrapped % 60;
  const meridiem = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(min).padStart(2, '0')} ${meridiem}`;
}

/**
 * Parse an appointment's local date (`YYYY-MM-DD`) and time (e.g. `10:30 AM`)
 * into a UTC epoch timestamp respecting the clinic timezone (default Asia/Kolkata +05:30).
 */
export function parseAppointmentTimestampMs(
  dateStr: string,
  timeStr: string,
  timezoneOffsetMinutes = 330
): number | null {
  const dKey = normalizeDateKey(dateStr);
  const match = dKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const mins = parseTimeToMinutes(timeStr);
  if (mins === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Math.floor(mins / 60);
  const minute = mins % 60;

  return Date.UTC(year, month, day, hour, minute) - timezoneOffsetMinutes * 60_000;
}

function getTimezoneOffsetMinutes(timezone?: string): number {
  const tz = (timezone || 'Asia/Kolkata').trim();
  if (tz === 'Asia/Kolkata' || tz === 'IST') return 330;
  if (tz === 'UTC') return 0;
  try {
    const now = new Date();
    const utcStr = now.toLocaleString('en-US', { timeZone: 'UTC' });
    const tzStr = now.toLocaleString('en-US', { timeZone: tz });
    return Math.round((new Date(tzStr).getTime() - new Date(utcStr).getTime()) / 60_000);
  } catch {
    return 330;
  }
}

export class WhatsAppService {
  private readonly config: WhatsAppConfig;
  private readonly repo: ClinicDataStore;
  private readonly store: WhatsAppStore;
  private readonly sender: WhatsAppSender;
  private readonly syncHub: RealtimeSyncHub;
  private readonly tzOffsetMinutes: number;
  private readonly nowFn: () => Date;
  private readonly retryDelayMs: number;
  private readonly schedulerIntervalMs: number;

  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  private sweepRunning = false;

  constructor(options: WhatsAppServiceOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.store = options.store;
    this.sender = options.sender;
    this.syncHub = options.syncHub;
    this.tzOffsetMinutes = getTimezoneOffsetMinutes(options.timezone);
    this.nowFn = options.nowFn ?? (() => new Date());
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.schedulerIntervalMs = options.schedulerIntervalMs ?? SCHEDULER_INTERVAL_MS;
  }

  isConfigured(): boolean {
    return this.sender.isConfigured();
  }

  getVerifyToken(): string {
    return this.config.verifyToken;
  }

  getAppSecret(): string {
    return this.config.appSecret;
  }

  getTemplateCatalog() {
    return buildMetaTemplateSubmissionCatalog(this.config.reviewTemplateCategory);
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    if (!this.isConfigured()) {
      return;
    }
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTick();
    }, this.schedulerIntervalMs);
    this.schedulerTimer.unref?.();
    console.info(
      `[WhatsApp] Background scheduler started (interval: ${Math.round(this.schedulerIntervalMs / 1000)}s).`
    );
  }

  stop(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    for (const timer of this.pendingRetryTimers) {
      clearTimeout(timer);
    }
    this.pendingRetryTimers.clear();
  }

  private todayClinicIso(): string {
    const shifted = new Date(this.nowFn().getTime() + this.tzOffsetMinutes * 60_000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  async isConfirmationActiveForVoice(phone?: string): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const settings = await this.repo.getSettings();
    if (settings.whatsappConfirmationEnabled === false) return false;
    if (phone && (await this.store.isOptedOut(phone))) return false;
    return true;
  }

  /**
   * Check whether live hospital location sending via WhatsApp is currently eligible.
   * Respects env configuration, whatsappLocationEnabled toggle, valid coordinates, and opt-outs.
   */
  async canSendLocationViaWhatsApp(phone?: string): Promise<{
    eligible: boolean;
    reason?:
      | 'not_configured'
      | 'disabled_in_settings'
      | 'missing_coordinates'
      | 'opted_out';
  }> {
    if (!this.isConfigured()) {
      return { eligible: false, reason: 'not_configured' };
    }
    const settings = await this.repo.getSettings();
    if (settings.whatsappLocationEnabled === false) {
      return { eligible: false, reason: 'disabled_in_settings' };
    }
    if (!hasValidCoordinates(settings.hospitalLatitude, settings.hospitalLongitude)) {
      return { eligible: false, reason: 'missing_coordinates' };
    }
    if (phone && (await this.store.isOptedOut(phone))) {
      return { eligible: false, reason: 'opted_out' };
    }
    return { eligible: true };
  }

  /**
   * Prompt 3 — Send the hospital location pin (`hospital_location` LOCATION-header UTILITY template).
   * Reuses Prompt 1's Meta transport, opt-out list, `whatsapp_messages` log, and single 60s retry.
   * Never throws and never blocks a voice call or booking.
   */
  async sendHospitalLocation(params: {
    phone: string;
    appointmentId?: string | null;
  }): Promise<{
    ok: boolean;
    skippedReason?: string;
    record?: WhatsAppMessageRecord | null;
  }> {
    try {
      if (!this.isConfigured()) {
        console.info(
          '[WhatsApp] Skipping hospital_location send: WhatsApp Cloud API is not configured.'
        );
        return { ok: false, skippedReason: 'not_configured', record: null };
      }

      const settings = await this.repo.getSettings();
      if (settings.whatsappLocationEnabled === false) {
        console.info(
          '[WhatsApp] Skipping hospital_location send: disabled in hospital settings.'
        );
        return { ok: false, skippedReason: 'disabled_in_settings', record: null };
      }

      if (!hasValidCoordinates(settings.hospitalLatitude, settings.hospitalLongitude)) {
        console.info(
          '[WhatsApp] Skipping hospital_location pin: hospitalLatitude/hospitalLongitude are missing.'
        );
        return { ok: false, skippedReason: 'missing_coordinates', record: null };
      }

      const cleanTen = normalizeIndianPhone10(params.phone);
      if (!/^[6-9]\d{9}$/.test(cleanTen)) {
        const skipped = await this.logSkipped({
          appointmentId: params.appointmentId ?? null,
          phone: params.phone,
          flowType: 'location',
          templateName: WHATSAPP_TEMPLATE_NAMES.location,
          reason: 'Invalid 10-digit Indian mobile number',
        });
        return { ok: false, skippedReason: 'invalid_phone', record: skipped };
      }

      if (await this.store.isOptedOut(cleanTen)) {
        const skipped = await this.logSkipped({
          appointmentId: params.appointmentId ?? null,
          phone: cleanTen,
          flowType: 'location',
          templateName: WHATSAPP_TEMPLATE_NAMES.location,
          reason: 'Recipient opted out',
        });
        return { ok: false, skippedReason: 'opted_out', record: skipped };
      }

      const to = `91${cleanTen}`;
      const hospitalName = (settings.hospital_name || 'Hospital').trim();
      const address = (settings.hospitalAddress || settings.address || '').trim() || '-';
      const mapsLink = (settings.googleMapsLink || '').trim();
      const payload = buildLocationTemplatePayload({
        to,
        latitude: settings.hospitalLatitude,
        longitude: settings.hospitalLongitude!,
        hospitalName,
        address,
        googleMapsLink: mapsLink,
      });

      const record = await this.sendAndLogTemplate({
        appointmentId: params.appointmentId ?? null,
        phone: cleanTen,
        flowType: 'location',
        templateName: WHATSAPP_TEMPLATE_NAMES.location,
        payload,
        metadata: {
          latitude: settings.hospitalLatitude,
          longitude: settings.hospitalLongitude,
          landmark: (settings.hospitalLandmark || '').trim() || undefined,
          googleMapsLink: mapsLink || undefined,
        },
      });

      return {
        ok: record.status === 'sent' || record.status === 'pending',
        record,
      };
    } catch (err) {
      console.error(
        '[WhatsApp] sendHospitalLocation unexpected error:',
        err instanceof Error ? err.message : err
      );
      return { ok: false, skippedReason: 'error', record: null };
    }
  }

  async optOutPhone(
    phone: string,
    source: WhatsAppOptOutRecord['source'],
    reason?: string
  ): Promise<WhatsAppOptOutRecord | null> {
    const ten = normalizeIndianPhone10(phone);
    if (!ten || ten.length < 10) return null;
    const record = await this.store.upsertOptOut({
      phone: ten,
      source,
      reason: reason ? reason.slice(0, 200) : null,
      optedOutAt: this.nowFn().toISOString(),
    });
    console.info(
      `[WhatsApp] Opt-out recorded for ${maskPhoneNumber(ten)} (source=${source})`
    );
    return record;
  }

  async isOptedOut(phone: string): Promise<boolean> {
    return this.store.isOptedOut(phone);
  }

  async listOptOuts(): Promise<WhatsAppOptOutRecord[]> {
    return this.store.listOptOuts();
  }

  async listMessages(options?: {
    limit?: number;
    appointmentId?: string;
    flowType?: WhatsAppFlowType;
  }): Promise<WhatsAppMessageRecord[]> {
    return this.store.listMessages(options);
  }

  async listCoupons(options?: { limit?: number }): Promise<CouponRecord[]> {
    const nowMs = this.nowFn().getTime();
    const rows = await this.store.listCoupons(options);
    return rows.map((c) => ({ ...c, status: computeCouponStatus(c, nowMs) }));
  }

  async lookupCoupon(code: string): Promise<CouponRecord | null> {
    const found = await this.store.findCouponByCode(code);
    if (!found) return null;
    return { ...found, status: computeCouponStatus(found, this.nowFn().getTime()) };
  }

  async redeemCoupon(
    code: string,
    redeemedBy = 'admin'
  ): Promise<{ ok: boolean; coupon?: CouponRecord; error?: string }> {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) {
      return { ok: false, error: 'Coupon code is required.' };
    }
    const existing = await this.store.findCouponByCode(clean);
    if (!existing) {
      return { ok: false, error: `Coupon "${clean}" was not found.` };
    }
    const nowIso = this.nowFn().toISOString();
    const currentStatus = computeCouponStatus(existing, this.nowFn().getTime());
    if (currentStatus === 'redeemed') {
      return {
        ok: false,
        coupon: { ...existing, status: 'redeemed' },
        error: `Coupon "${clean}" was already redeemed.`,
      };
    }
    if (currentStatus === 'expired') {
      return {
        ok: false,
        coupon: { ...existing, status: 'expired' },
        error: `Coupon "${clean}" has expired.`,
      };
    }
    const redeemed = await this.store.redeemCoupon(clean, redeemedBy, nowIso);
    if (!redeemed) {
      return {
        ok: false,
        error: `Coupon "${clean}" could not be redeemed (already redeemed or expired).`,
      };
    }
    return {
      ok: true,
      coupon: { ...redeemed, status: 'redeemed' },
    };
  }

  /**
   * Core send helper: persists record, sends via Meta Cloud API, retries ONCE after
   * 60s on failure (never throws into booking/call flows).
   */
  private async sendAndLogTemplate(params: {
    existingMessageId?: string;
    appointmentId?: string | null;
    phone: string;
    flowType: WhatsAppFlowType;
    templateName: string;
    payload: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    isRetry?: boolean;
  }): Promise<WhatsAppMessageRecord> {
    const nowIso = this.nowFn().toISOString();
    const tenPhone = normalizeIndianPhone10(params.phone);

    let record: WhatsAppMessageRecord;
    if (params.existingMessageId) {
      const existing = await this.store.findMessageById(params.existingMessageId);
      record = existing ?? {
        id: params.existingMessageId,
        appointmentId: params.appointmentId ?? null,
        phone: tenPhone,
        flowType: params.flowType,
        templateName: params.templateName,
        status: 'pending',
        retryCount: 0,
        metadata: params.metadata ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    } else {
      record = await this.store.createMessage({
        id: makeMessageId(),
        appointmentId: params.appointmentId ?? null,
        phone: tenPhone,
        flowType: params.flowType,
        templateName: params.templateName,
        providerMessageId: null,
        status: 'pending',
        scheduledFor: null,
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        error: null,
        retryCount: 0,
        metadata: params.metadata ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    const result = await this.sender.sendPayload(params.payload);
    const afterIso = this.nowFn().toISOString();

    if (result.ok) {
      const updated =
        (await this.store.updateMessage(record.id, {
          status: 'sent',
          providerMessageId: result.providerMessageId ?? null,
          sentAt: afterIso,
          error: null,
          retryCount: params.isRetry ? 1 : record.retryCount ?? 0,
          updatedAt: afterIso,
        })) ?? {
          ...record,
          status: 'sent' as WhatsAppMessageStatus,
          providerMessageId: result.providerMessageId ?? null,
          sentAt: afterIso,
          error: null,
          retryCount: params.isRetry ? 1 : record.retryCount ?? 0,
          updatedAt: afterIso,
        };
      return updated;
    }

    const errorMsg = (result.error || 'Unknown WhatsApp send error').slice(0, 300);
    console.warn(
      `[WhatsApp] ${params.flowType} send failed for ${maskPhoneNumber(tenPhone)} (attempt ${params.isRetry ? 2 : 1}/2): ${errorMsg}`
    );

    if (!params.isRetry) {
      await this.store.updateMessage(record.id, {
        retryCount: 1,
        error: errorMsg,
        updatedAt: afterIso,
      });

      const timer = setTimeout(() => {
        this.pendingRetryTimers.delete(timer);
        void this.executeRetry(record.id, params);
      }, this.retryDelayMs);
      timer.unref?.();
      this.pendingRetryTimers.add(timer);
      return (await this.store.findMessageById(record.id)) ?? record;
    }

    const failed =
      (await this.store.updateMessage(record.id, {
        status: 'failed',
        failedAt: afterIso,
        retryCount: 1,
        error: errorMsg,
        updatedAt: afterIso,
      })) ?? {
        ...record,
        status: 'failed' as WhatsAppMessageStatus,
        failedAt: afterIso,
        retryCount: 1,
        error: errorMsg,
        updatedAt: afterIso,
      };
    return failed;
  }

  private async executeRetry(
    messageId: string,
    params: {
      appointmentId?: string | null;
      phone: string;
      flowType: WhatsAppFlowType;
      templateName: string;
      payload: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    try {
      if (await this.store.isOptedOut(params.phone)) {
        await this.store.updateMessage(messageId, {
          status: 'skipped',
          error: 'Skipped retry: recipient opted out.',
          updatedAt: this.nowFn().toISOString(),
        });
        return;
      }
      await this.sendAndLogTemplate({
        ...params,
        existingMessageId: messageId,
        isRetry: true,
      });
    } catch (err) {
      console.error(
        `[WhatsApp] Retry error for message ${messageId}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  private async logSkipped(params: {
    appointmentId?: string | null;
    phone: string;
    flowType: WhatsAppFlowType;
    templateName: string;
    reason: string;
    metadata?: Record<string, unknown>;
  }): Promise<WhatsAppMessageRecord> {
    const nowIso = this.nowFn().toISOString();
    return this.store.createMessage({
      id: makeMessageId(),
      appointmentId: params.appointmentId ?? null,
      phone: normalizeIndianPhone10(params.phone),
      flowType: params.flowType,
      templateName: params.templateName,
      status: 'skipped',
      error: params.reason.slice(0, 300),
      retryCount: 0,
      metadata: params.metadata ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  /**
   * Function 1 — Booking Confirmation (sent on save and on reschedule).
   * Never throws; never blocks booking.
   */
  async sendBookingConfirmation(
    booking: BookingRecord,
    eventType: 'created' | 'rescheduled' = 'created'
  ): Promise<WhatsAppMessageRecord | null> {
    try {
      if (!this.isConfigured()) return null;
      const settings = await this.repo.getSettings();
      if (settings.whatsappConfirmationEnabled === false) return null;

      if (await this.store.isOptedOut(booking.phone)) {
        return this.logSkipped({
          appointmentId: booking.id,
          phone: booking.phone,
          flowType: 'confirmation',
          templateName: WHATSAPP_TEMPLATE_NAMES.confirmation,
          reason: 'Recipient opted out',
          metadata: { eventType },
        });
      }

      const to = normalizePhoneForMeta(booking.phone);
      if (!to) {
        return this.logSkipped({
          appointmentId: booking.id,
          phone: booking.phone,
          flowType: 'confirmation',
          templateName: WHATSAPP_TEMPLATE_NAMES.confirmation,
          reason: 'Invalid Indian 10-digit phone number',
          metadata: { eventType },
        });
      }

      // Deduplicate: send once per create event; allow one updated confirmation per reschedule
      if (eventType === 'created') {
        const existing = await this.store.listMessages({
          appointmentId: booking.id,
          flowType: 'confirmation',
          limit: 20,
        });
        if (
          existing.some(
            (m) =>
              (m.metadata as Record<string, unknown> | null)?.eventType === 'created' &&
              (m.status === 'sent' ||
                m.status === 'delivered' ||
                m.status === 'read' ||
                m.status === 'pending')
          )
        ) {
          return null;
        }
      }

      const addressLine =
        (settings.hospitalAddress || settings.address || '').trim() || '-';
      const payload = buildConfirmationTemplatePayload({
        to,
        patientName: booking.patient_name,
        appointmentId: booking.id,
        doctorName: booking.doctor_name || 'Available Doctor',
        date: formatReadableDateShort(booking.appointment_date),
        time: booking.appointment_time,
        hospitalName: settings.hospital_name || 'Hospital',
        address: addressLine,
      });

      return await this.sendAndLogTemplate({
        appointmentId: booking.id,
        phone: booking.phone,
        flowType: 'confirmation',
        templateName: WHATSAPP_TEMPLATE_NAMES.confirmation,
        payload,
        metadata: { eventType },
      });
    } catch (err) {
      console.error(
        '[WhatsApp] sendBookingConfirmation unexpected error:',
        err instanceof Error ? err.message : err
      );
      return null;
    }
  }

  /**
   * Function 2 — Reminder Scheduler Sweep (called every 5 minutes).
   */
  async processDueReminders(): Promise<number> {
    if (!this.isConfigured()) return 0;
    const settings = await this.repo.getSettings();
    if (settings.whatsappReminderEnabled === false) return 0;

    const hoursBefore = Math.max(1, Math.min(48, settings.reminderHoursBefore ?? 2));
    const windowMs = hoursBefore * 60 * 60 * 1000;
    const nowMs = this.nowFn().getTime();
    const appointments = await this.repo.listAppointments();
    let sentCount = 0;

    for (const appt of appointments) {
      if (
        appt.status === 'cancelled' ||
        appt.status === 'completed' ||
        appt.status === 'no_show'
      ) {
        continue;
      }
      if (appt.reminderSentAt) continue;

      const apptMs = parseAppointmentTimestampMs(
        appt.appointment_date,
        appt.appointment_time,
        this.tzOffsetMinutes
      );
      if (apptMs === null) continue;
      const diffMs = apptMs - nowMs;
      if (diffMs <= 0 || diffMs > windowMs) continue;

      if (await this.store.isOptedOut(appt.phone)) {
        await this.logSkipped({
          appointmentId: appt.id,
          phone: appt.phone,
          flowType: 'reminder',
          templateName: WHATSAPP_TEMPLATE_NAMES.reminder,
          reason: 'Recipient opted out',
        });
        await this.markAppointmentReminderSent(appt.id);
        continue;
      }

      const to = normalizePhoneForMeta(appt.phone);
      if (!to) continue;

      const payload = buildReminderTemplatePayload({
        to,
        patientName: appt.patient_name,
        appointmentId: appt.id,
        doctorName: appt.doctor_name || 'Doctor',
        time: appt.appointment_time,
        hospitalName: settings.hospital_name || 'Hospital',
      });

      const msg = await this.sendAndLogTemplate({
        appointmentId: appt.id,
        phone: appt.phone,
        flowType: 'reminder',
        templateName: WHATSAPP_TEMPLATE_NAMES.reminder,
        payload,
      });

      // Mark reminderSentAt immediately so it never repeats
      await this.markAppointmentReminderSent(appt.id);
      if (msg.status === 'sent' || msg.status === 'pending') {
        sentCount += 1;
      }
    }

    return sentCount;
  }

  private async markAppointmentReminderSent(appointmentId: string): Promise<void> {
    const nowIso = this.nowFn().toISOString();
    if (this.repo.updateAppointmentMeta) {
      await this.repo.updateAppointmentMeta(appointmentId, {
        reminderSentAt: nowIso,
      });
    }
  }

  /**
   * Function 3 & 4 — Called when admin changes appointment status.
   * - `completed`: schedules `review_request` (+reviewDelayMinutes) AND separate
   *   `return_visit_coupon` (if `returnCouponEnabled` is true).
   * - un-completed (any other status): cancels any pending scheduled review/coupon sends.
   */
  async handleAppointmentStatusChanged(
    appointment: BookingRecord,
    newStatus: BookingRecord['status'],
    previousStatus?: BookingRecord['status']
  ): Promise<void> {
    try {
      if (previousStatus === 'completed' && newStatus !== 'completed') {
        await this.store.cancelPendingMessagesForAppointment(appointment.id, [
          'review',
          'coupon',
        ]);
        return;
      }
      if (newStatus !== 'completed') {
        await this.store.cancelPendingMessagesForAppointment(appointment.id, [
          'review',
          'coupon',
        ]);
        return;
      }

      if (!this.isConfigured()) return;
      const settings = await this.repo.getSettings();
      const delayMins = Math.max(1, Math.min(1440, settings.reviewDelayMinutes ?? 60));
      const now = this.nowFn();
      const scheduledForIso = new Date(
        now.getTime() + delayMins * 60_000
      ).toISOString();

      // Function 3: Post-visit Google Review Request (sent equally to ALL completed patients)
      if (settings.whatsappReviewEnabled !== false) {
        const reviewLink = (settings.googleReviewLink || '').trim();
        if (!reviewLink) {
          console.info(
            `[WhatsApp] Skipping review request for ${appointment.id}: googleReviewLink is empty.`
          );
        } else if (!isValidHttpsReviewUrl(reviewLink)) {
          console.warn(
            `[WhatsApp] Skipping review request for ${appointment.id}: googleReviewLink must start with https://`
          );
        } else if (await this.store.isOptedOut(appointment.phone)) {
          await this.logSkipped({
            appointmentId: appointment.id,
            phone: appointment.phone,
            flowType: 'review',
            templateName: WHATSAPP_TEMPLATE_NAMES.review,
            reason: 'Recipient opted out',
          });
        } else {
          const existingReviews = await this.store.listMessages({
            appointmentId: appointment.id,
            flowType: 'review',
            limit: 10,
          });
          const alreadyScheduledOrSent = existingReviews.some(
            (m) =>
              m.status === 'pending' ||
              m.status === 'sent' ||
              m.status === 'delivered' ||
              m.status === 'read'
          );
          if (!alreadyScheduledOrSent) {
            await this.store.createMessage({
              id: makeMessageId(),
              appointmentId: appointment.id,
              phone: normalizeIndianPhone10(appointment.phone),
              flowType: 'review',
              templateName: WHATSAPP_TEMPLATE_NAMES.review,
              status: 'pending',
              scheduledFor: scheduledForIso,
              retryCount: 0,
              metadata: {
                patientName: appointment.patient_name,
                visitDate: formatReadableDateShort(appointment.appointment_date),
                doctorName: appointment.doctor_name || 'Doctor',
                reviewUrl: reviewLink,
                category: this.config.reviewTemplateCategory,
              },
              createdAt: now.toISOString(),
              updatedAt: now.toISOString(),
            });
          }
        }
      }

      // Function 4: Return-Visit Discount Coupon (completely separate from review)
      if (settings.returnCouponEnabled === true) {
        if (await this.store.isOptedOut(appointment.phone)) {
          await this.logSkipped({
            appointmentId: appointment.id,
            phone: appointment.phone,
            flowType: 'coupon',
            templateName: WHATSAPP_TEMPLATE_NAMES.coupon,
            reason: 'Recipient opted out',
          });
        } else {
          const existingCoupon = await this.store.findCouponByAppointmentId(
            appointment.id
          );
          if (!existingCoupon) {
            const percent = Math.max(
              1,
              Math.min(50, settings.returnCouponPercent ?? 5)
            );
            const validityDays = Math.max(
              1,
              Math.min(365, settings.returnCouponValidityDays ?? 90)
            );
            let code = generateCouponCode('DOC');
            while (await this.store.findCouponByCode(code)) {
              code = generateCouponCode('DOC');
            }
            const expiresAt = new Date(
              now.getTime() + validityDays * 24 * 60 * 60 * 1000
            ).toISOString();

            await this.store.createCoupon({
              code,
              phone: normalizeIndianPhone10(appointment.phone),
              patientName: appointment.patient_name,
              appointmentId: appointment.id,
              percent,
              issuedAt: now.toISOString(),
              expiresAt,
              redeemedAt: null,
              redeemedBy: null,
            });

            await this.store.createMessage({
              id: makeMessageId(),
              appointmentId: appointment.id,
              phone: normalizeIndianPhone10(appointment.phone),
              flowType: 'coupon',
              templateName: WHATSAPP_TEMPLATE_NAMES.coupon,
              status: 'pending',
              scheduledFor: scheduledForIso,
              retryCount: 0,
              metadata: {
                couponCode: code,
                percent,
                validUntil: formatReadableDateShort(expiresAt.slice(0, 10)),
                patientName: appointment.patient_name,
                hospitalName: settings.hospital_name || 'Hospital',
              },
              createdAt: now.toISOString(),
              updatedAt: now.toISOString(),
            });
          }
        }
      }
    } catch (err) {
      console.error(
        '[WhatsApp] handleAppointmentStatusChanged error:',
        err instanceof Error ? err.message : err
      );
    }
  }

  /**
   * Process pending scheduled messages (review_request & return_visit_coupon).
   */
  async processDueScheduledMessages(): Promise<number> {
    if (!this.isConfigured()) return 0;
    const nowIso = this.nowFn().toISOString();
    const due = await this.store.findDueScheduledMessages(nowIso);
    const settings = await this.repo.getSettings();
    let processed = 0;

    for (const msg of due) {
      if (msg.flowType !== 'review' && msg.flowType !== 'coupon') continue;

      // Double-check appointment is still completed before sending
      if (msg.appointmentId) {
        const appt = await this.repo.getAppointmentById(msg.appointmentId);
        if (!appt || appt.status !== 'completed') {
          await this.store.updateMessage(msg.id, {
            status: 'cancelled',
            error: 'Appointment is no longer completed.',
            updatedAt: nowIso,
          });
          continue;
        }
      }

      if (await this.store.isOptedOut(msg.phone)) {
        await this.store.updateMessage(msg.id, {
          status: 'skipped',
          error: 'Recipient opted out',
          updatedAt: nowIso,
        });
        continue;
      }

      const to = normalizePhoneForMeta(msg.phone);
      if (!to) {
        await this.store.updateMessage(msg.id, {
          status: 'skipped',
          error: 'Invalid phone number',
          updatedAt: nowIso,
        });
        continue;
      }

      const meta = (msg.metadata || {}) as Record<string, unknown>;
      if (msg.flowType === 'review') {
        if (settings.whatsappReviewEnabled === false) {
          await this.store.updateMessage(msg.id, {
            status: 'cancelled',
            error: 'Review flow disabled in settings.',
            updatedAt: nowIso,
          });
          continue;
        }
        const reviewUrl = String(meta.reviewUrl || settings.googleReviewLink || '').trim();
        if (!reviewUrl || !isValidHttpsReviewUrl(reviewUrl)) {
          await this.store.updateMessage(msg.id, {
            status: 'skipped',
            error: 'Missing or invalid googleReviewLink.',
            updatedAt: nowIso,
          });
          continue;
        }
        const payload = buildReviewTemplatePayload({
          to,
          patientName: String(meta.patientName || 'Patient'),
          visitDate: String(meta.visitDate || ''),
          doctorName: String(meta.doctorName || 'Doctor'),
          reviewUrl,
        });
        await this.sendAndLogTemplate({
          existingMessageId: msg.id,
          appointmentId: msg.appointmentId,
          phone: msg.phone,
          flowType: 'review',
          templateName: WHATSAPP_TEMPLATE_NAMES.review,
          payload,
          metadata: meta,
        });
        processed += 1;
      } else if (msg.flowType === 'coupon') {
        if (settings.returnCouponEnabled !== true) {
          await this.store.updateMessage(msg.id, {
            status: 'cancelled',
            error: 'Return coupon disabled in settings.',
            updatedAt: nowIso,
          });
          continue;
        }
        const payload = buildCouponTemplatePayload({
          to,
          patientName: String(meta.patientName || 'Patient'),
          hospitalName: String(meta.hospitalName || settings.hospital_name || 'Hospital'),
          percent: Number(meta.percent || settings.returnCouponPercent || 5),
          code: String(meta.couponCode || ''),
          validUntil: String(meta.validUntil || ''),
        });
        await this.sendAndLogTemplate({
          existingMessageId: msg.id,
          appointmentId: msg.appointmentId,
          phone: msg.phone,
          flowType: 'coupon',
          templateName: WHATSAPP_TEMPLATE_NAMES.coupon,
          payload,
          metadata: meta,
        });
        processed += 1;
      }
    }

    return processed;
  }

  async runSchedulerTick(): Promise<{ reminders: number; scheduled: number }> {
    if (this.sweepRunning) return { reminders: 0, scheduled: 0 };
    this.sweepRunning = true;
    try {
      const [reminders, scheduled] = await Promise.all([
        this.processDueReminders(),
        this.processDueScheduledMessages(),
      ]);
      return { reminders, scheduled };
    } catch (err) {
      console.error(
        '[WhatsApp] Scheduler tick failed:',
        err instanceof Error ? err.message : err
      );
      return { reminders: 0, scheduled: 0 };
    } finally {
      this.sweepRunning = false;
    }
  }

  /**
   * Function 5 — Preview exact recipient list & count for Doctor Late / Absent notice.
   */
  async previewDoctorNotice(
    doctorId: string,
    noticeType: DoctorNoticeType,
    dateOverride?: string
  ): Promise<DoctorNoticePreview | null> {
    const doctor = await this.repo.getDoctorById(doctorId);
    if (!doctor) return null;

    const targetDate = normalizeDateKey(dateOverride || this.todayClinicIso());
    const nowMs = this.nowFn().getTime();
    const todayAppts = await this.repo.listAppointments({ date: targetDate });
    const optOutSet = await this.store.listOptedOutPhonesSet();
    const prior = await this.store.countDoctorNoticesOnDate(doctor.id, targetDate);

    const doctorNameLower = doctor.doctor_name.trim().toLowerCase();
    const matching = todayAppts.filter((a) => {
      if (a.status !== 'booked' && a.status !== 'rescheduled') return false;
      if ((a.doctor_name || '').trim().toLowerCase() !== doctorNameLower) {
        return false;
      }
      const apptMs = parseAppointmentTimestampMs(
        a.appointment_date,
        a.appointment_time,
        this.tzOffsetMinutes
      );
      // Only upcoming appointments (if parseable)
      if (apptMs !== null && apptMs < nowMs) {
        return false;
      }
      return true;
    });

    const recipients = matching.map((a) => {
      const ten = normalizeIndianPhone10(a.phone);
      return {
        appointmentId: a.id,
        patientName: a.patient_name,
        appointmentTime: a.appointment_time,
        optedOut: optOutSet.has(ten),
      };
    });

    const optedOutSkippedCount = recipients.filter((r) => r.optedOut).length;
    return {
      doctorId: doctor.id,
      doctorName: doctor.doctor_name,
      date: targetDate,
      noticeType,
      totalMatchingAppointments: recipients.length,
      eligibleRecipientCount: recipients.length - optedOutSkippedCount,
      optedOutSkippedCount,
      alreadySentToday: prior.count > 0,
      previousNoticeCount: prior.count,
      lastNoticeAt: prior.lastNoticeAt,
      lastNoticeType: prior.lastNoticeType,
      recipients,
    };
  }

  /**
   * Function 5 — Broadcast Doctor Late / Absent notice to today's upcoming confirmed patients.
   */
  async sendDoctorNotice(params: {
    doctorId: string;
    noticeType: DoctorNoticeType;
    delayMinutes?: number;
    newStartTime?: string;
    dateOverride?: string;
    confirmFollowUp?: boolean;
  }): Promise<{
    ok: boolean;
    error?: string;
    requiresFollowUpConfirm?: boolean;
    preview?: DoctorNoticePreview;
    sentCount?: number;
    skippedCount?: number;
    failedCount?: number;
    isFollowUp?: boolean;
  }> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        error: 'WhatsApp Cloud API is not configured in environment variables.',
      };
    }
    const settings = await this.repo.getSettings();
    if (settings.whatsappDoctorNoticeEnabled === false) {
      return {
        ok: false,
        error: 'Doctor delay/absent WhatsApp notices are disabled in Settings.',
      };
    }

    const preview = await this.previewDoctorNotice(
      params.doctorId,
      params.noticeType,
      params.dateOverride
    );
    if (!preview) {
      return { ok: false, error: 'Doctor not found.' };
    }

    if (preview.alreadySentToday && !params.confirmFollowUp) {
      return {
        ok: false,
        requiresFollowUpConfirm: true,
        preview,
        error:
          'A notice was already sent for this doctor today. Please confirm to send as a follow-up update.',
      };
    }

    const isFollowUp = preview.alreadySentToday;
    const batchId = `NOTICE-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const targetDate = preview.date;
    const todayAppts = await this.repo.listAppointments({ date: targetDate });
    const recipientIds = new Set(preview.recipients.map((r) => r.appointmentId));

    const delayMins =
      typeof params.delayMinutes === 'number' && Number.isFinite(params.delayMinutes)
        ? Math.max(5, Math.min(480, Math.round(params.delayMinutes)))
        : 30;
    const delayLabel = `${delayMins} मिनट`;
    const explicitStart = (params.newStartTime || '').trim();
    const templateName =
      params.noticeType === 'late'
        ? WHATSAPP_TEMPLATE_NAMES.doctorDelay
        : WHATSAPP_TEMPLATE_NAMES.doctorAbsent;

    let sentCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let appointmentsMutated = false;

    for (const appt of todayAppts) {
      if (!recipientIds.has(appt.id)) continue;

      if (params.noticeType === 'absent' && this.repo.updateAppointmentMeta) {
        await this.repo.updateAppointmentMeta(appt.id, {
          needsReschedule: true,
        });
        appointmentsMutated = true;
      }

      if (await this.store.isOptedOut(appt.phone)) {
        await this.logSkipped({
          appointmentId: appt.id,
          phone: appt.phone,
          flowType: 'doctor_notice',
          templateName,
          reason: 'Recipient opted out',
          metadata: {
            doctorId: preview.doctorId,
            doctorName: preview.doctorName,
            noticeType: params.noticeType,
            noticeDate: targetDate,
            batchId,
            followUp: isFollowUp,
          },
        });
        skippedCount += 1;
        continue;
      }

      const to = normalizePhoneForMeta(appt.phone);
      if (!to) {
        await this.logSkipped({
          appointmentId: appt.id,
          phone: appt.phone,
          flowType: 'doctor_notice',
          templateName,
          reason: 'Invalid phone number',
          metadata: {
            doctorId: preview.doctorId,
            noticeType: params.noticeType,
            noticeDate: targetDate,
            batchId,
            followUp: isFollowUp,
          },
        });
        skippedCount += 1;
        continue;
      }

      const origMins = parseTimeToMinutes(appt.appointment_time);
      const estimatedTime =
        explicitStart ||
        (origMins !== null
          ? parseMinutesToTime12h(origMins + delayMins)
          : appt.appointment_time);

      const payload =
        params.noticeType === 'late'
          ? buildDoctorDelayTemplatePayload({
              to,
              patientName: appt.patient_name,
              hospitalName: settings.hospital_name || 'Hospital',
              doctorName: preview.doctorName,
              delayText: explicitStart ? 'थोड़ी' : delayLabel,
              newEstimatedTime: estimatedTime,
              appointmentId: appt.id,
            })
          : buildDoctorAbsentTemplatePayload({
              to,
              patientName: appt.patient_name,
              hospitalName: settings.hospital_name || 'Hospital',
              doctorName: preview.doctorName,
              date: formatReadableDateShort(targetDate),
              appointmentId: appt.id,
            });

      const logged = await this.sendAndLogTemplate({
        appointmentId: appt.id,
        phone: appt.phone,
        flowType: 'doctor_notice',
        templateName,
        payload,
        metadata: {
          doctorId: preview.doctorId,
          doctorName: preview.doctorName,
          noticeType: params.noticeType,
          noticeDate: targetDate,
          batchId,
          followUp: isFollowUp,
          delayMinutes: params.noticeType === 'late' ? delayMins : undefined,
          newStartTime: explicitStart || undefined,
        },
      });

      if (logged.status === 'sent' || logged.status === 'pending') {
        sentCount += 1;
      } else if (logged.status === 'failed') {
        failedCount += 1;
      } else {
        skippedCount += 1;
      }
    }

    if (appointmentsMutated) {
      const updatedList = await this.repo.listAppointments();
      this.syncHub.notifyAppointmentsChanged(updatedList);
    }

    return {
      ok: true,
      preview,
      sentCount,
      skippedCount,
      failedCount,
      isFollowUp,
    };
  }

  /**
   * Process inbound Meta WhatsApp webhook payload (status updates, STOP opt-outs,
   * and reminder quick-reply button taps matched strictly by `context.id`).
   */
  async handleWebhookPayload(body: unknown): Promise<{
    statusesUpdated: number;
    optOutsRecorded: number;
    buttonRepliesProcessed: number;
  }> {
    let statusesUpdated = 0;
    let optOutsRecorded = 0;
    let buttonRepliesProcessed = 0;

    if (!body || typeof body !== 'object') {
      return { statusesUpdated, optOutsRecorded, buttonRepliesProcessed };
    }

    const entries = Array.isArray((body as { entry?: unknown[] }).entry)
      ? ((body as { entry: Array<Record<string, unknown>> }).entry)
      : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes)
        ? (entry.changes as Array<Record<string, unknown>>)
        : [];
      for (const change of changes) {
        const value =
          change?.value && typeof change.value === 'object'
            ? (change.value as Record<string, unknown>)
            : null;
        if (!value) continue;

        // 1. Delivery status updates
        const statuses = Array.isArray(value.statuses)
          ? (value.statuses as Array<Record<string, unknown>>)
          : [];
        for (const st of statuses) {
          const providerId = typeof st?.id === 'string' ? st.id.trim() : '';
          const statusRaw =
            typeof st?.status === 'string' ? st.status.trim().toLowerCase() : '';
          if (!providerId) continue;
          const msg = await this.store.findMessageByProviderId(providerId);
          if (!msg) continue;

          const nowIso = this.nowFn().toISOString();
          const patch: Partial<WhatsAppMessageRecord> = { updatedAt: nowIso };
          if (statusRaw === 'sent') {
            patch.status = 'sent';
            patch.sentAt = msg.sentAt || nowIso;
          } else if (statusRaw === 'delivered') {
            patch.status = 'delivered';
            patch.deliveredAt = nowIso;
          } else if (statusRaw === 'read') {
            patch.status = 'read';
            patch.readAt = nowIso;
          } else if (statusRaw === 'failed') {
            patch.status = 'failed';
            patch.failedAt = nowIso;
            const errors = Array.isArray(st?.errors)
              ? (st.errors as Array<{ title?: string; message?: string }>)
              : [];
            patch.error =
              errors[0]?.message || errors[0]?.title || 'Delivery failed';
          } else {
            continue;
          }
          await this.store.updateMessage(msg.id, patch);
          statusesUpdated += 1;
        }

        // 2. Inbound messages (STOP opt-out & quick-reply button taps)
        const messages = Array.isArray(value.messages)
          ? (value.messages as Array<Record<string, unknown>>)
          : [];
        for (const inbound of messages) {
          const fromRaw =
            typeof inbound?.from === 'string' ? inbound.from.trim() : '';
          const fromTen = normalizeIndianPhone10(fromRaw);
          if (!fromTen) continue;

          const msgType = String(inbound?.type || '').toLowerCase();
          const textBody =
            msgType === 'text' &&
            inbound?.text &&
            typeof inbound.text === 'object'
              ? String((inbound.text as { body?: string }).body || '')
              : '';

          if (textBody && isWhatsAppOptOutText(textBody)) {
            await this.optOutPhone(fromTen, 'whatsapp_stop', textBody);
            optOutsRecorded += 1;
            continue;
          }

          // Quick-reply button tap
          let buttonId = '';
          let buttonTitle = '';
          if (
            msgType === 'interactive' &&
            inbound?.interactive &&
            typeof inbound.interactive === 'object'
          ) {
            const br = (inbound.interactive as Record<string, unknown>)
              .button_reply as { id?: string; title?: string } | undefined;
            if (br) {
              buttonId = String(br.id || '').trim();
              buttonTitle = String(br.title || '').trim();
            }
          } else if (
            msgType === 'button' &&
            inbound?.button &&
            typeof inbound.button === 'object'
          ) {
            const btn = inbound.button as { payload?: string; text?: string };
            buttonId = String(btn.payload || '').trim();
            buttonTitle = String(btn.text || '').trim();
          }

          if (!buttonId && !buttonTitle) continue;

          // Match EXACT appointment via context.id -> providerMessageId (NEVER guess)
          const contextObj =
            inbound?.context && typeof inbound.context === 'object'
              ? (inbound.context as { id?: string })
              : null;
          const contextMessageId =
            typeof contextObj?.id === 'string' ? contextObj.id.trim() : '';
          if (!contextMessageId) {
            console.warn(
              `[WhatsApp] Ignoring button tap from ${maskPhoneNumber(fromTen)}: missing context.id`
            );
            continue;
          }

          const origMsg = await this.store.findMessageByProviderId(contextMessageId);
          if (!origMsg || !origMsg.appointmentId) {
            console.warn(
              `[WhatsApp] Ignoring button tap: no appointment matched context.id`
            );
            continue;
          }

          const handled = await this.handleReminderButtonTap({
            appointmentId: origMsg.appointmentId,
            origMessageId: origMsg.id,
            fromMeta: normalizePhoneForMeta(fromTen) || fromRaw,
            buttonId,
            buttonTitle,
          });
          if (handled) buttonRepliesProcessed += 1;
        }
      }
    }

    return { statusesUpdated, optOutsRecorded, buttonRepliesProcessed };
  }

  private async handleReminderButtonTap(params: {
    appointmentId: string;
    origMessageId: string;
    fromMeta: string;
    buttonId: string;
    buttonTitle: string;
  }): Promise<boolean> {
    const appt = await this.repo.getAppointmentById(params.appointmentId);
    if (!appt) return false;

    const lowerTitle = params.buttonTitle.toLowerCase();
    const isConfirm =
      params.buttonId === REMINDER_BUTTON_CONFIRM_ID ||
      lowerTitle === REMINDER_BUTTON_CONFIRM_TITLE.toLowerCase() ||
      lowerTitle.includes('aa raha');
    const isCancel =
      params.buttonId === REMINDER_BUTTON_CANCEL_ID ||
      lowerTitle === REMINDER_BUTTON_CANCEL_TITLE.toLowerCase() ||
      lowerTitle.includes('cancel');

    if (!isConfirm && !isCancel) return false;

    // Polite no-op if already cancelled or completed
    if (appt.status === 'cancelled' || appt.status === 'completed') {
      await this.sendServiceReply(
        params.fromMeta,
        `आपका अपॉइंटमेंट (ID: ${appt.id}) पहले ही ${
          appt.status === 'cancelled' ? 'cancel' : 'complete'
        } हो चुका है।`
      );
      return true;
    }

    // Ignore safely if appointment time has already passed
    const apptMs = parseAppointmentTimestampMs(
      appt.appointment_date,
      appt.appointment_time,
      this.tzOffsetMinutes
    );
    if (apptMs !== null && apptMs < this.nowFn().getTime()) {
      console.info(
        `[WhatsApp] Ignoring late reminder button tap for past appointment ${appt.id}`
      );
      await this.sendServiceReply(
        params.fromMeta,
        `आपके अपॉइंटमेंट (ID: ${appt.id}) का समय निकल चुका है। नई जानकारी के लिए कृपया अस्पताल कॉल करें।`
      );
      return true;
    }

    const nowIso = this.nowFn().toISOString();

    if (isConfirm) {
      if (this.repo.updateAppointmentMeta) {
        await this.repo.updateAppointmentMeta(appt.id, {
          patientConfirmed: true,
          patientConfirmedAt: nowIso,
        });
      }
      await this.store.updateMessage(params.origMessageId, {
        metadata: {
          buttonReply: REMINDER_BUTTON_CONFIRM_TITLE,
          buttonRepliedAt: nowIso,
        },
        updatedAt: nowIso,
      });
      const updatedList = await this.repo.listAppointments();
      this.syncHub.notifyAppointmentsChanged(updatedList);
      await this.sendServiceReply(
        params.fromMeta,
        `धन्यवाद! आपका अपॉइंटमेंट (ID: ${appt.id}, ${appt.appointment_time}) confirm हो गया है।`
      );
      return true;
    }

    // Cancel path: soft-cancel exact appointment, free slot immediately, set cancelledVia='whatsapp'
    await this.repo.cancelAppointment(appt.id);
    if (this.repo.updateAppointmentMeta) {
      await this.repo.updateAppointmentMeta(appt.id, {
        cancelledVia: 'whatsapp',
      });
    }
    await this.store.cancelPendingMessagesForAppointment(appt.id, [
      'review',
      'coupon',
    ]);
    await this.store.updateMessage(params.origMessageId, {
      metadata: {
        buttonReply: REMINDER_BUTTON_CANCEL_TITLE,
        buttonRepliedAt: nowIso,
      },
      updatedAt: nowIso,
    });
    const updatedList = await this.repo.listAppointments();
    this.syncHub.notifyAppointmentsChanged(updatedList);
    await this.sendServiceReply(
      params.fromMeta,
      `आपका अपॉइंटमेंट (ID: ${appt.id}) cancel कर दिया गया है। नई appointment बुक करने के लिए कृपया हमें फिर से कॉल करें।`
    );
    return true;
  }

  private async sendServiceReply(toMeta: string, text: string): Promise<void> {
    if (!this.isConfigured()) return;
    if (await this.store.isOptedOut(toMeta)) return;
    const res = await this.sender.sendPayload(buildTextReplyPayload(toMeta, text));
    if (!res.ok) {
      console.warn(
        `[WhatsApp] Service text reply failed for ${maskPhoneNumber(toMeta)}: ${res.error || 'unknown'}`
      );
    }
  }
}

export { formatLocalDateIso };
