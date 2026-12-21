import { Router } from 'express';
import type { BookingStatus, DoctorNoticeType, WhatsAppFlowType } from '../../shared/types.ts';
import type {
  ClinicDataStore,
  UpdateHospitalSettingsInput,
} from '../db/clinicRepository.ts';
import { requireMongoMiddleware } from '../db/mongooseConnection.ts';
import type { OutboundCallBridge } from '../integrations/telephony/outboundBridge.ts';
import type { WhatsAppService } from '../integrations/whatsapp/whatsappService.ts';
import {
  isValidHttpsReviewUrl,
  maskPhoneNumber,
} from '../integrations/whatsapp/templates.ts';
import type { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { computeCallCostSummary } from '../agent/geminiCostTracker.ts';
import { formatLocalDateIso } from '../storage/slotUtils.ts';
import { sanitizeClosedDays } from '../../shared/closedDayGuard.ts';
import type { PortalAuthService } from './portalAuth.ts';

const ALLOWED_PORTAL_STATUSES: ReadonlySet<BookingStatus> = new Set([
  'booked',
  'completed',
  'no_show',
  'cancelled',
  'rescheduled',
]);

export interface PortalRouterOptions {
  repo: ClinicDataStore;
  auth: PortalAuthService;
  syncHub: RealtimeSyncHub;
  outboundBridge: OutboundCallBridge;
  whatsappService?: WhatsAppService | null;
}

export function createPortalRouter(options: PortalRouterOptions): Router {
  const { repo, auth, syncHub, outboundBridge, whatsappService } = options;
  const router = Router();

  // Every Admin Portal route strictly requires MongoDB + Bearer auth
  router.use(requireMongoMiddleware);
  router.use(auth.requireAuth);

  // Dashboard snapshot for this hospital instance
  router.get('/dashboard', async (req, res) => {
    const dateParam =
      typeof req.query.date === 'string' && req.query.date.trim()
        ? req.query.date.trim()
        : formatLocalDateIso();
    const searchParam =
      typeof req.query.search === 'string' ? req.query.search.trim() : '';

    try {
      const [
        settings,
        allAppointments,
        filteredAppointments,
        doctors,
        followups,
        counts,
        callLogs,
      ] = await Promise.all([
        repo.getSettings(),
        repo.listAppointments(),
        repo.listAppointments({
          date: dateParam === 'all' ? undefined : dateParam,
          search: searchParam || undefined,
        }),
        repo.listDoctors(),
        repo.listFollowups(),
        repo.getDashboardCounts(
          dateParam === 'all' ? formatLocalDateIso() : dateParam
        ),
        repo.listCallLogs ? repo.listCallLogs() : Promise.resolve([]),
      ]);

      const costSummary = computeCallCostSummary(callLogs);

      res.json({
        settings,
        date: dateParam,
        counts,
        appointments: filteredAppointments,
        allAppointments,
        doctors,
        followups,
        callLogs,
        costSummary,
        activeCalls: syncHub.listActiveCalls(),
        lastDoctorSyncAt: syncHub.getLastDoctorSyncAt(),
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load portal dashboard.',
      });
    }
  });

  // Call logs & per-call Gemini API cost summary
  router.get('/call-logs', async (_req, res) => {
    try {
      const callLogs = repo.listCallLogs ? await repo.listCallLogs() : [];
      const costSummary = computeCallCostSummary(callLogs);
      res.json({ callLogs, costSummary });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load call logs.',
      });
    }
  });

  // Manually create an appointment in the Admin Portal (source: portal_manual)
  router.post('/appointments', async (req, res) => {
    const patientName = String(req.body?.patient_name ?? '').trim();
    const age = Number(req.body?.age ?? 0);
    const phone = String(req.body?.phone ?? '').trim();
    const serviceOrProblem = String(req.body?.service_or_problem ?? '').trim();
    const doctorName = String(req.body?.doctor_name ?? '').trim();
    const appointmentDate = String(req.body?.appointment_date ?? '').trim();
    const appointmentTime = String(req.body?.appointment_time ?? '').trim();

    if (
      !patientName ||
      !phone ||
      !serviceOrProblem ||
      !appointmentDate ||
      !appointmentTime
    ) {
      res.status(400).json({
        error:
          'Patient name, phone, service/problem, date, and time are required.',
      });
      return;
    }

    if (!Number.isFinite(age) || age < 1 || age > 120) {
      res.status(400).json({ error: 'Age must be between 1 and 120.' });
      return;
    }

    try {
      const result = await repo.createAppointment({
        patient_name: patientName,
        age,
        phone,
        service_or_problem: serviceOrProblem,
        doctor_name: doctorName,
        appointment_date: appointmentDate,
        appointment_time: appointmentTime,
        source: 'portal_manual',
      });

      if (result.conflict) {
        res.status(409).json({
          error: `Slot conflict: ${result.conflict.patient_name} is already booked on ${result.conflict.appointment_date} at ${result.conflict.appointment_time}${result.conflict.doctor_name ? ` (${result.conflict.doctor_name})` : ''}.`,
          conflict: result.conflict,
        });
        return;
      }

      if (result.booking) {
        syncHub.notifyBookingCreated(result.booking);
        if (whatsappService) {
          void whatsappService
            .sendBookingConfirmation(result.booking, 'created')
            .catch(() => {});
        }
      }
      const allAppointments = await repo.listAppointments();
      syncHub.notifyAppointmentsChanged(allAppointments);

      res.status(201).json({ booking: result.booking });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to create appointment.',
      });
    }
  });

  // Reschedule an appointment (checks slot conflicts immediately)
  router.patch('/appointments/:id/reschedule', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const newDate = String(req.body?.appointment_date ?? '').trim();
    const newTime = String(req.body?.appointment_time ?? '').trim();
    const doctorName =
      req.body?.doctor_name !== undefined
        ? String(req.body.doctor_name).trim()
        : undefined;

    if (!newDate || !newTime) {
      res.status(400).json({
        error: 'New appointment_date and appointment_time are required.',
      });
      return;
    }

    try {
      const result = await repo.rescheduleAppointment(id, {
        new_date: newDate,
        new_time: newTime,
        doctor_name: doctorName,
      });

      if (result.notFound) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }

      if (result.conflict) {
        res.status(409).json({
          error: `Slot already booked by ${result.conflict.patient_name} at ${result.conflict.appointment_time} on ${result.conflict.appointment_date}.`,
          conflict: result.conflict,
        });
        return;
      }

      const [allAppointments, followups] = await Promise.all([
        repo.listAppointments(),
        repo.listFollowups(),
      ]);
      syncHub.notifyAppointmentsChanged(allAppointments);
      syncHub.notifyFollowupsChanged(followups);

      if (result.booking && whatsappService) {
        void whatsappService
          .sendBookingConfirmation(result.booking, 'rescheduled')
          .catch(() => {});
      }

      res.json({ booking: result.booking });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to reschedule appointment.',
      });
    }
  });

  // Update status (tick completed, revert to booked, mark no_show, soft-cancel)
  router.patch('/appointments/:id/status', async (req, res) => {
    const id = String(req.params.id || '').trim();
    const status = String(req.body?.status ?? '').trim() as BookingStatus;

    if (!ALLOWED_PORTAL_STATUSES.has(status)) {
      res.status(400).json({ error: `Invalid status "${status}".` });
      return;
    }

    try {
      const existingBefore = await repo.getAppointmentById(id);
      const updated =
        status === 'cancelled'
          ? await repo.cancelAppointment(id)
          : await repo.updateAppointmentStatus(id, status);

      if (!updated) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }

      if (status === 'cancelled' && repo.updateAppointmentMeta) {
        await repo.updateAppointmentMeta(id, { cancelledVia: 'admin' });
      }

      if (whatsappService) {
        void whatsappService
          .handleAppointmentStatusChanged(
            updated,
            status,
            existingBefore?.status
          )
          .catch(() => {});
      }

      const [allAppointments, followups] = await Promise.all([
        repo.listAppointments(),
        repo.listFollowups(),
      ]);
      syncHub.notifyAppointmentsChanged(allAppointments);
      syncHub.notifyFollowupsChanged(followups);

      res.json({ booking: updated });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to update appointment status.',
      });
    }
  });

  // One-click "Call karo" button (no form)
  router.post('/appointments/:id/followup', async (req, res) => {
    const id = String(req.params.id || '').trim();

    try {
      const result = await repo.enqueueFollowup(id, 'manual_click');

      if (result.error || !result.task) {
        res
          .status(400)
          .json({ error: result.error || 'Could not queue call.' });
        return;
      }

      const dispatch = await outboundBridge.dispatchFollowupCall(result.task);
      const [allAppointments, followups] = await Promise.all([
        repo.listAppointments(),
        repo.listFollowups(),
      ]);
      syncHub.notifyAppointmentsChanged(allAppointments);
      syncHub.notifyFollowupsChanged(followups);

      res.status(201).json({
        task: result.task,
        alreadyActive: Boolean(result.alreadyActive),
        dispatch,
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to trigger follow-up call.',
      });
    }
  });

  // Mark a follow-up call as not answered
  router.patch('/followups/:id/not-answered', async (req, res) => {
    const id = String(req.params.id || '').trim();

    try {
      const updated = await repo.updateFollowupStatus(id, 'not_answered');
      if (!updated) {
        res.status(404).json({ error: 'Follow-up task not found.' });
        return;
      }

      const [allAppointments, followups] = await Promise.all([
        repo.listAppointments(),
        repo.listFollowups(),
      ]);
      syncHub.notifyAppointmentsChanged(allAppointments);
      syncHub.notifyFollowupsChanged(followups);

      res.json({ task: updated });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to update follow-up status.',
      });
    }
  });

  // Doctors directory CRUD — live-synced immediately to the voice agent (zero restart)
  router.get('/doctors', async (_req, res) => {
    try {
      const doctors = await repo.listDoctors();
      res.json({
        doctors,
        lastDoctorSyncAt: syncHub.getLastDoctorSyncAt(),
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to list doctors.',
      });
    }
  });

  router.post('/doctors', async (req, res) => {
    const doctorName = String(req.body?.doctor_name ?? '').trim();
    const specializationsText = String(
      req.body?.specializations_text ?? ''
    ).trim();
    const consultationDays = String(req.body?.consultation_days ?? '').trim();
    const consultationTimings = String(
      req.body?.consultation_timings ?? ''
    ).trim();
    const rawTags = req.body?.specialization_tags;
    const specializationTags = Array.isArray(rawTags)
      ? rawTags.map((t: unknown) => String(t).trim()).filter(Boolean)
      : specializationsText
          .split(/[,/|]+/)
          .map((t) => t.trim())
          .filter(Boolean);
    const consultationFee =
      req.body?.consultation_fee === null ||
      req.body?.consultation_fee === undefined ||
      String(req.body?.consultation_fee).trim() === ''
        ? null
        : String(req.body.consultation_fee).trim();
    const active =
      typeof req.body?.active === 'boolean' ? req.body.active : true;

    if (!doctorName || !consultationDays || !consultationTimings) {
      res.status(400).json({
        error:
          'Doctor name, consultation days, and consultation timings are required.',
      });
      return;
    }

    try {
      const doctor = await repo.createDoctor({
        doctor_name: doctorName,
        specializations_text: specializationsText,
        specialization_tags: specializationTags,
        consultation_days: consultationDays,
        consultation_timings: consultationTimings,
        consultation_fee: consultationFee,
        active,
      });

      const doctors = await repo.listDoctors();
      const syncedAt = syncHub.notifyDoctorsChanged(doctors);

      res.status(201).json({ doctor, doctors, syncedAt });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to create doctor.',
      });
    }
  });

  router.patch('/doctors/:id', async (req, res) => {
    const doctorId = String(req.params.id || '').trim();

    const patch: Record<string, unknown> = {};
    if (req.body?.doctor_name !== undefined) {
      patch.doctor_name = String(req.body.doctor_name).trim();
    }
    if (req.body?.specializations_text !== undefined) {
      patch.specializations_text = String(req.body.specializations_text).trim();
    }
    if (Array.isArray(req.body?.specialization_tags)) {
      patch.specialization_tags = req.body.specialization_tags
        .map((t: unknown) => String(t).trim())
        .filter(Boolean);
    }
    if (req.body?.consultation_days !== undefined) {
      patch.consultation_days = String(req.body.consultation_days).trim();
    }
    if (req.body?.consultation_timings !== undefined) {
      patch.consultation_timings = String(req.body.consultation_timings).trim();
    }
    if (req.body?.consultation_fee !== undefined) {
      const feeStr =
        req.body.consultation_fee === null
          ? ''
          : String(req.body.consultation_fee).trim();
      patch.consultation_fee = feeStr || null;
    }
    if (typeof req.body?.active === 'boolean') {
      patch.active = req.body.active;
    }

    try {
      const updated = await repo.updateDoctor(doctorId, patch);
      if (!updated) {
        res.status(404).json({ error: 'Doctor not found.' });
        return;
      }

      const doctors = await repo.listDoctors();
      const syncedAt = syncHub.notifyDoctorsChanged(doctors);

      res.json({ doctor: updated, doctors, syncedAt });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to update doctor.',
      });
    }
  });

  router.delete('/doctors/:id', async (req, res) => {
    const doctorId = String(req.params.id || '').trim();

    try {
      const deleted = await repo.deleteDoctor(doctorId);
      if (!deleted) {
        res.status(404).json({ error: 'Doctor not found.' });
        return;
      }

      const doctors = await repo.listDoctors();
      const syncedAt = syncHub.notifyDoctorsChanged(doctors);

      res.json({ deleted: true, doctors, syncedAt });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to delete doctor.',
      });
    }
  });

  // Hospital profile & auto-call settings
  router.patch('/settings', async (req, res) => {
    const patch: UpdateHospitalSettingsInput = {};

    if (req.body?.hospital_name !== undefined) {
      patch.hospital_name = String(req.body.hospital_name).trim();
    }
    if (req.body?.hospital_type !== undefined) {
      patch.hospital_type = String(req.body.hospital_type).trim();
    }
    if (Array.isArray(req.body?.services)) {
      patch.services = req.body.services
        .map((s: unknown) => String(s).trim())
        .filter(Boolean);
    } else if (typeof req.body?.services === 'string') {
      patch.services = req.body.services
        .split(/[\n,]+/)
        .map((s: string) => s.trim())
        .filter(Boolean);
    }
    if (req.body?.clinic_timings !== undefined) {
      patch.clinic_timings = String(req.body.clinic_timings).trim();
    }
    if (req.body?.address !== undefined) {
      patch.address = String(req.body.address).trim();
    }
    if (req.body?.human_callback_number !== undefined) {
      patch.human_callback_number = String(
        req.body.human_callback_number
      ).trim();
    }
    if (req.body?.default_language !== undefined) {
      patch.default_language = String(req.body.default_language).trim();
    }
    if (typeof req.body?.autocall_enabled === 'boolean') {
      patch.autocall_enabled = req.body.autocall_enabled;
    }
    if (req.body?.autocall_grace_minutes !== undefined) {
      const parsed = Number(req.body.autocall_grace_minutes);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 180) {
        res.status(400).json({
          error: 'Grace minutes must be a number between 0 and 180.',
        });
        return;
      }
      patch.autocall_grace_minutes = parsed;
    }

    // WhatsApp & review & coupon settings (effective immediately without restart)
    if (req.body?.hospitalAddress !== undefined) {
      patch.hospitalAddress = String(req.body.hospitalAddress).trim().slice(0, 300);
    }
    if (req.body?.googleReviewLink !== undefined) {
      const link = String(req.body.googleReviewLink).trim().slice(0, 500);
      if (!isValidHttpsReviewUrl(link)) {
        res.status(400).json({
          error: 'Google review link must be a valid https:// URL.',
        });
        return;
      }
      patch.googleReviewLink = link;
    }
    if (typeof req.body?.whatsappConfirmationEnabled === 'boolean') {
      patch.whatsappConfirmationEnabled = req.body.whatsappConfirmationEnabled;
    }
    if (typeof req.body?.whatsappReminderEnabled === 'boolean') {
      patch.whatsappReminderEnabled = req.body.whatsappReminderEnabled;
    }
    if (typeof req.body?.whatsappReviewEnabled === 'boolean') {
      patch.whatsappReviewEnabled = req.body.whatsappReviewEnabled;
    }
    if (typeof req.body?.whatsappDoctorNoticeEnabled === 'boolean') {
      patch.whatsappDoctorNoticeEnabled = req.body.whatsappDoctorNoticeEnabled;
    }
    if (req.body?.reminderHoursBefore !== undefined) {
      const hours = Number(req.body.reminderHoursBefore);
      if (!Number.isFinite(hours) || hours < 1 || hours > 48) {
        res.status(400).json({
          error: 'Reminder hours before must be between 1 and 48.',
        });
        return;
      }
      patch.reminderHoursBefore = Math.round(hours);
    }
    if (req.body?.reviewDelayMinutes !== undefined) {
      const mins = Number(req.body.reviewDelayMinutes);
      if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
        res.status(400).json({
          error: 'Review delay minutes must be between 1 and 1440.',
        });
        return;
      }
      patch.reviewDelayMinutes = Math.round(mins);
    }
    if (typeof req.body?.returnCouponEnabled === 'boolean') {
      patch.returnCouponEnabled = req.body.returnCouponEnabled;
    }
    if (req.body?.returnCouponPercent !== undefined) {
      const pct = Number(req.body.returnCouponPercent);
      if (!Number.isFinite(pct) || pct < 1 || pct > 50) {
        res.status(400).json({
          error: 'Return coupon percent must be between 1 and 50.',
        });
        return;
      }
      patch.returnCouponPercent = Math.round(pct);
    }
    if (req.body?.returnCouponValidityDays !== undefined) {
      const days = Number(req.body.returnCouponValidityDays);
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        res.status(400).json({
          error: 'Coupon validity days must be between 1 and 365.',
        });
        return;
      }
      patch.returnCouponValidityDays = Math.round(days);
    }

    // Emergency number & closed-day guard settings (effective on very next call without restart)
    if (req.body?.emergencyNumber !== undefined) {
      patch.emergencyNumber = String(req.body.emergencyNumber).trim().slice(0, 40);
    }
    if (req.body?.closedDays !== undefined) {
      if (!Array.isArray(req.body.closedDays)) {
        res.status(400).json({ error: 'closedDays must be an array.' });
        return;
      }
      patch.closedDays = sanitizeClosedDays(req.body.closedDays);
    }

    // Location help settings (Prompt 3 of 3 — effective immediately without restart)
    if (req.body?.hospitalLandmark !== undefined) {
      patch.hospitalLandmark = String(req.body.hospitalLandmark).trim().slice(0, 200);
    }
    if (req.body?.hospitalLatitude !== undefined) {
      if (req.body.hospitalLatitude === null || req.body.hospitalLatitude === '') {
        patch.hospitalLatitude = null;
      } else {
        const lat = Number(req.body.hospitalLatitude);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
          res.status(400).json({
            error: 'Hospital latitude must be a valid number between -90 and 90.',
          });
          return;
        }
        patch.hospitalLatitude = lat;
      }
    }
    if (req.body?.hospitalLongitude !== undefined) {
      if (req.body.hospitalLongitude === null || req.body.hospitalLongitude === '') {
        patch.hospitalLongitude = null;
      } else {
        const lng = Number(req.body.hospitalLongitude);
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
          res.status(400).json({
            error: 'Hospital longitude must be a valid number between -180 and 180.',
          });
          return;
        }
        patch.hospitalLongitude = lng;
      }
    }
    if (req.body?.googleMapsLink !== undefined) {
      const mapsUrl = String(req.body.googleMapsLink).trim().slice(0, 500);
      if (mapsUrl && !isValidHttpsReviewUrl(mapsUrl)) {
        res.status(400).json({
          error: 'Google Maps link must be a valid https:// URL.',
        });
        return;
      }
      patch.googleMapsLink = mapsUrl;
    }
    if (typeof req.body?.whatsappLocationEnabled === 'boolean') {
      patch.whatsappLocationEnabled = req.body.whatsappLocationEnabled;
    }

    try {
      const updated = await repo.updateSettings(patch);
      syncHub.notifySettingsChanged(updated);
      res.json({ settings: updated });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to update settings.',
      });
    }
  });

  // ---- WhatsApp Logs, Opt-Outs, Coupons & Doctor Notice Broadcast (NO COSTS) ----

  router.get('/whatsapp/messages', async (req, res) => {
    if (!whatsappService) {
      res.json({
        configured: false,
        messages: [],
        summary: { sent: 0, delivered: 0, read: 0, failed: 0, pending: 0, skipped: 0 },
      });
      return;
    }
    try {
      const flowRaw = String(req.query.flowType || '').trim();
      const validFlows = new Set<WhatsAppFlowType>([
        'confirmation',
        'reminder',
        'review',
        'coupon',
        'doctor_notice',
        'location',
      ]);
      const flowType = validFlows.has(flowRaw as WhatsAppFlowType)
        ? (flowRaw as WhatsAppFlowType)
        : undefined;
      const apptId =
        typeof req.query.appointmentId === 'string' &&
        req.query.appointmentId.trim()
          ? req.query.appointmentId.trim().slice(0, 80)
          : undefined;
      const rawLimit = Number(req.query.limit ?? 150);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(500, Math.round(rawLimit)))
        : 150;

      const messages = await whatsappService.listMessages({
        limit,
        appointmentId: apptId,
        flowType,
      });

      const summary = {
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        pending: 0,
        skipped: 0,
      };
      const maskedMessages = messages.map((m) => {
        if (m.status === 'sent') summary.sent += 1;
        else if (m.status === 'delivered') summary.delivered += 1;
        else if (m.status === 'read') summary.read += 1;
        else if (m.status === 'failed') summary.failed += 1;
        else if (m.status === 'pending') summary.pending += 1;
        else if (m.status === 'skipped') summary.skipped += 1;

        return {
          id: m.id,
          appointmentId: m.appointmentId ?? null,
          phoneMasked: maskPhoneNumber(m.phone),
          flowType: m.flowType,
          templateName: m.templateName,
          status: m.status,
          scheduledFor: m.scheduledFor ?? null,
          sentAt: m.sentAt ?? null,
          deliveredAt: m.deliveredAt ?? null,
          readAt: m.readAt ?? null,
          failedAt: m.failedAt ?? null,
          error: m.error ?? null,
          metadata: m.metadata ?? null,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        };
      });

      res.json({
        configured: whatsappService.isConfigured(),
        messages: maskedMessages,
        summary,
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load WhatsApp message logs.',
      });
    }
  });

  router.get('/whatsapp/opt-outs', async (_req, res) => {
    if (!whatsappService) {
      res.json({ optOuts: [] });
      return;
    }
    try {
      const optOuts = await whatsappService.listOptOuts();
      res.json({
        optOuts: optOuts.map((o) => ({
          phoneMasked: maskPhoneNumber(o.phone),
          source: o.source,
          reason: o.reason ?? null,
          optedOutAt: o.optedOutAt,
        })),
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load WhatsApp opt-outs.',
      });
    }
  });

  router.get('/coupons', async (_req, res) => {
    if (!whatsappService) {
      res.json({ coupons: [] });
      return;
    }
    try {
      const coupons = await whatsappService.listCoupons({ limit: 200 });
      res.json({
        coupons: coupons.map((c) => ({
          ...c,
          phoneMasked: maskPhoneNumber(c.phone),
        })),
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to load coupons.',
      });
    }
  });

  router.post('/coupons/lookup', async (req, res) => {
    if (!whatsappService) {
      res.status(503).json({ error: 'WhatsApp coupon service is unavailable.' });
      return;
    }
    const code = String(req.body?.code ?? '').trim().toUpperCase();
    if (!code || !/^[A-Z0-9-]{4,24}$/.test(code)) {
      res.status(400).json({ error: 'Please enter a valid coupon code.' });
      return;
    }
    try {
      const coupon = await whatsappService.lookupCoupon(code);
      if (!coupon) {
        res.status(404).json({ error: `Coupon "${code}" not found.` });
        return;
      }
      res.json({
        coupon: {
          ...coupon,
          phoneMasked: maskPhoneNumber(coupon.phone),
        },
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to lookup coupon.',
      });
    }
  });

  router.post('/coupons/redeem', async (req, res) => {
    if (!whatsappService) {
      res.status(503).json({ error: 'WhatsApp coupon service is unavailable.' });
      return;
    }
    const code = String(req.body?.code ?? '').trim().toUpperCase();
    if (!code || !/^[A-Z0-9-]{4,24}$/.test(code)) {
      res.status(400).json({ error: 'Please enter a valid coupon code.' });
      return;
    }
    const redeemedBy = String(req.body?.redeemedBy ?? 'admin')
      .trim()
      .slice(0, 80);
    try {
      const result = await whatsappService.redeemCoupon(code, redeemedBy || 'admin');
      if (!result.ok) {
        res.status(400).json({
          error: result.error || 'Could not redeem coupon.',
          coupon: result.coupon,
        });
        return;
      }
      res.json({
        ok: true,
        coupon: result.coupon
          ? {
              ...result.coupon,
              phoneMasked: maskPhoneNumber(result.coupon.phone),
            }
          : null,
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to redeem coupon.',
      });
    }
  });

  router.post('/doctors/:id/notice/preview', async (req, res) => {
    if (!whatsappService) {
      res.status(503).json({ error: 'WhatsApp service is unavailable.' });
      return;
    }
    const doctorId = String(req.params.id || '').trim().slice(0, 80);
    const noticeTypeRaw = String(req.body?.noticeType || '').trim();
    if (noticeTypeRaw !== 'late' && noticeTypeRaw !== 'absent') {
      res.status(400).json({ error: 'noticeType must be "late" or "absent".' });
      return;
    }
    try {
      const preview = await whatsappService.previewDoctorNotice(
        doctorId,
        noticeTypeRaw as DoctorNoticeType
      );
      if (!preview) {
        res.status(404).json({ error: 'Doctor not found.' });
        return;
      }
      res.json({
        configured: whatsappService.isConfigured(),
        preview,
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to preview doctor notice.',
      });
    }
  });

  router.post('/doctors/:id/notice/send', async (req, res) => {
    if (!whatsappService) {
      res.status(503).json({ error: 'WhatsApp service is unavailable.' });
      return;
    }
    const doctorId = String(req.params.id || '').trim().slice(0, 80);
    const noticeTypeRaw = String(req.body?.noticeType || '').trim();
    if (noticeTypeRaw !== 'late' && noticeTypeRaw !== 'absent') {
      res.status(400).json({ error: 'noticeType must be "late" or "absent".' });
      return;
    }
    const delayMinutes =
      req.body?.delayMinutes !== undefined
        ? Number(req.body.delayMinutes)
        : undefined;
    const newStartTime =
      typeof req.body?.newStartTime === 'string'
        ? req.body.newStartTime.trim().slice(0, 40)
        : undefined;
    const confirmFollowUp = req.body?.confirmFollowUp === true;

    try {
      const result = await whatsappService.sendDoctorNotice({
        doctorId,
        noticeType: noticeTypeRaw as DoctorNoticeType,
        delayMinutes: Number.isFinite(delayMinutes) ? delayMinutes : undefined,
        newStartTime,
        confirmFollowUp,
      });
      if (!result.ok) {
        res.status(result.requiresFollowUpConfirm ? 409 : 400).json(result);
        return;
      }
      res.json(result);
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to send doctor notice.',
      });
    }
  });

  return router;
}
