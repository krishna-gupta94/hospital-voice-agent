import { Router } from 'express';
import type { BookingStatus } from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import {
  connectToMongoDB,
  getMongoError,
  isMongoConnected,
  requireMongoMiddleware,
} from '../db/mongooseConnection.ts';
import type { SipRegistrationStatus } from '../integrations/sip/sipBridge.ts';

const VALID_STATUSES: ReadonlySet<string> = new Set<BookingStatus>([
  'booked',
  'completed',
  'no_show',
  'rescheduled',
  'cancelled',
]);

export function createBookingsRouter(
  repo: ClinicDataStore,
  config: AppConfig,
  getSipStatus?: () => SipRegistrationStatus | null
): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    const geminiConfigured = Boolean(
      config.geminiApiKey && config.geminiApiKey !== 'MY_GEMINI_API_KEY'
    );
    const mongoConnected = isMongoConnected();
    let bookingCount = 0;
    let activeDoctorCount = 0;
    let hospitalName = '';

    if (mongoConnected) {
      try {
        const [count, doctors, settings] = await Promise.all([
          repo.countAppointments(),
          repo.listDoctors({ activeOnly: true }),
          repo.getSettings(),
        ]);
        bookingCount = count;
        activeDoctorCount = doctors.length;
        hospitalName = settings.hospital_name;
      } catch {
        bookingCount = 0;
      }
    }

    const sipStatus = getSipStatus?.() ?? null;
    res.json({
      ok: mongoConnected,
      phase: 2,
      storage: 'mongodb',
      mongoConnected,
      mongoError: getMongoError(),
      model: config.geminiLiveModel,
      voice: config.geminiLiveVoice,
      geminiConfigured,
      inactivityTimeoutSeconds: config.inactivityTimeoutSeconds,
      maxCallDurationSeconds: config.maxCallDurationSeconds,
      bookingCount,
      activeDoctorCount,
      hospitalName,
      sip: sipStatus
        ? {
            enabled: sipStatus.enabled,
            registered: sipStatus.registered,
            domain: sipStatus.domain,
            transport: sipStatus.transport,
            activeCallId: sipStatus.activeCallId,
            lastError: sipStatus.lastError,
          }
        : undefined,
    });
  });

  router.post('/health/reconnect', async (_req, res) => {
    const result = await connectToMongoDB(config.mongodbUri);
    if (!result.connected) {
      res.status(503).json({
        ok: false,
        mongoConnected: false,
        mongoError: result.error,
      });
      return;
    }
    res.json({
      ok: true,
      mongoConnected: true,
      mongoError: null,
    });
  });

  router.get('/settings', requireMongoMiddleware, async (_req, res) => {
    try {
      const settings = await repo.getSettings();
      res.json({ settings });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load hospital settings.',
      });
    }
  });

  // Live active doctor list for the Voice Desk summary
  router.get('/doctors', requireMongoMiddleware, async (_req, res) => {
    try {
      const doctors = await repo.listDoctors({ activeOnly: true });
      res.json({ doctors });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to load doctors.',
      });
    }
  });

  // Queued/auto-triggered follow-up calls available to run in Phase 1 browser test mode
  router.get('/followups/pending', requireMongoMiddleware, async (_req, res) => {
    try {
      const followups = await repo.listFollowups({
        statuses: ['queued', 'calling'],
      });
      res.json({ followups });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Failed to load follow-up tasks.',
      });
    }
  });

  router.get('/bookings', requireMongoMiddleware, async (req, res) => {
    const statusParam =
      typeof req.query.status === 'string'
        ? req.query.status.trim().toLowerCase()
        : '';
    const searchParam =
      typeof req.query.search === 'string'
        ? req.query.search.trim().toLowerCase()
        : '';

    try {
      let items = await repo.listAppointments();

      if (statusParam && VALID_STATUSES.has(statusParam)) {
        items = items.filter((b) => b.status === statusParam);
      }

      if (searchParam) {
        items = items.filter(
          (b) =>
            b.patient_name.toLowerCase().includes(searchParam) ||
            b.phone.toLowerCase().includes(searchParam) ||
            b.service_or_problem.toLowerCase().includes(searchParam) ||
            (b.doctor_name || '').toLowerCase().includes(searchParam) ||
            b.id.toLowerCase().includes(searchParam)
        );
      }

      res.json({ bookings: items });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error ? error.message : 'Failed to load bookings.',
      });
    }
  });

  router.get(
    '/bookings/export/json',
    requireMongoMiddleware,
    async (_req, res) => {
      const [settings, items] = await Promise.all([
        repo.getSettings(),
        repo.listAppointments(),
      ]);
      const safeSlug = (settings.hospital_name || 'hospital')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'hospital';

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeSlug}-appointments-export.json"`
      );
      res.send(
        JSON.stringify(
          {
            version: 3,
            source: 'mongodb',
            hospital_name: settings.hospital_name,
            bookings: items,
          },
          null,
          2
        )
      );
    }
  );

  router.get('/bookings/:id', requireMongoMiddleware, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const record = await repo.getAppointmentById(id);
    if (!record) {
      res.status(404).json({ error: `Booking ${id} not found` });
      return;
    }
    res.json({ booking: record });
  });

  return router;
}
