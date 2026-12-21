import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { CallMode, PortalWsEvent } from './shared/types.ts';
import { loadConfig } from './server/config/env.ts';
import {
  connectToMongoDB,
  getMongoStatus,
  isMongoConnected,
} from './server/db/mongooseConnection.ts';
import { DemoDatabaseManager } from './server/db/demoDatabase.ts';
import { MongoClinicRepository } from './server/db/clinicRepository.ts';
import { CachedClinicDataStore } from './server/db/clinicCache.ts';
import { LocalOnlySyncHook } from './server/integrations/sync/syncHook.ts';
import { BrowserWebSocketTransport } from './server/integrations/telephony/browserWsTransport.ts';
import { ExotelMediaStreamTransport } from './server/integrations/telephony/exotelStreamTransport.ts';
import { BrowserTestOutboundBridge } from './server/integrations/telephony/outboundBridge.ts';
import { SipBridgeService } from './server/integrations/sip/sipBridge.ts';
import type { AudioTransport } from './server/integrations/telephony/transport.ts';
import { RealtimeSyncHub } from './server/realtime/syncHub.ts';
import { NoShowAutoCallScheduler } from './server/scheduler/noShowScheduler.ts';
import { VoiceAgentSession } from './server/agent/voiceSession.ts';
import { computeCallCostSummary } from './server/agent/geminiCostTracker.ts';
import { createBookingsRouter } from './server/routes/bookingsRouter.ts';
import {
  createPortalAuthRouter,
  PortalAuthService,
} from './server/routes/portalAuth.ts';
import { createPortalRouter } from './server/routes/portalRouter.ts';
import { createDemoWsHandler } from './server/routes/demoWsHandler.ts';
import { MetaWhatsAppClient } from './server/integrations/whatsapp/whatsappClient.ts';
import { MongoWhatsAppStore } from './server/integrations/whatsapp/whatsappStore.ts';
import { WhatsAppService } from './server/integrations/whatsapp/whatsappService.ts';
import { createWhatsAppWebhookRouter } from './server/integrations/whatsapp/whatsappWebhookRouter.ts';

async function bootstrap() {
  const config = loadConfig();
  const app = express();
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        if ((req as express.Request).originalUrl?.startsWith('/webhook/whatsapp')) {
          (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
        }
      },
    })
  );

  // Phase 1: Single-Hospital MongoDB ONLY (via Mongoose) + RAM Prefetch Cache for <50ms live tool lookups.
  const mongoRepo = new MongoClinicRepository();
  const syncHook = new LocalOnlySyncHook();
  const outboundBridge = new BrowserTestOutboundBridge();
  const syncHub = new RealtimeSyncHub();
  const demoDb = new DemoDatabaseManager(config.mongodbUri, config.demoDbName);
  const auth = new PortalAuthService(config.adminPasscode);
  const repo = new CachedClinicDataStore(mongoRepo, {
    onBackgroundError: (failure) => {
      syncHub.notifySyncError(
        `Background MongoDB ${failure.operation} failed for booking ${failure.bookingId}: ${failure.error}`,
        failure.bookingId
      );
    },
  });

  // Meta WhatsApp Cloud API (outbound notifications & webhook — disabled cleanly when env vars missing)
  const whatsappConfig = config.whatsapp ?? {
    enabled: false,
    phoneNumberId: '',
    accessToken: '',
    verifyToken: '',
    appSecret: '',
    apiVersion: 'v21.0',
    reviewTemplateCategory: 'UTILITY' as const,
  };
  const whatsappClient = new MetaWhatsAppClient(whatsappConfig);
  const whatsappStore = new MongoWhatsAppStore();
  const whatsappService = new WhatsAppService({
    config: whatsappConfig,
    repo,
    store: whatsappStore,
    sender: whatsappClient,
    syncHub,
    timezone: config.timezone,
  });
  whatsappClient.logStartupStatus();

  // Keep RAM cache immediately consistent whenever Admin Portal edits doctors, appointments, or settings
  syncHub.onDoctorsChanged((doctors) => repo.syncDoctorsFromExternal(doctors));
  syncHub.onAppointmentsChanged((appointments) =>
    repo.syncAppointmentsFromExternal(appointments)
  );
  syncHub.onSettingsChanged((settings) =>
    repo.syncSettingsFromExternal(settings)
  );

  // Connect to MongoDB asynchronously so HTTP server binds immediately for Cloud Run health checks
  const initMongo = async () => {
    const mongoResult = await connectToMongoDB(config.mongodbUri);
    if (!mongoResult.connected) {
      console.error(
        '[ClinicVoice] Start MongoDB (or check MONGODB_URI / Atlas IP whitelist) and click "Retry Connection" or restart the server.'
      );
      return;
    }
    try {
      const recovered = await mongoRepo.markInterruptedCallLogsAsServerRestart();
      if (recovered > 0) {
        console.info(
          `[ClinicVoice] Recovered ${recovered} orphaned in-progress call log(s) as server_restart`
        );
      }
    } catch (err) {
      console.error('[ClinicVoice] Startup call log recovery failed:', err);
    }
    try {
      const backfill = await mongoRepo.backfillDoctorCodesAndAppointmentIds();
      if (backfill.doctorsUpdated > 0 || backfill.appointmentsUpdated > 0) {
        console.info(
          `[ClinicVoice] Backfilled doctor codes=${backfill.doctorsUpdated}, appointment IDs=${backfill.appointmentsUpdated}`
        );
      }
    } catch (err) {
      console.error('[ClinicVoice] Startup ID backfill failed:', err);
    }
    try {
      const t0 = Date.now();
      await repo.prefetch(true);
      console.info(
        `[ClinicVoice] In-memory cache prefetched from MongoDB in ${Date.now() - t0}ms`
      );
      const [settings, apptCount, doctors] = await Promise.all([
        repo.getSettings(),
        repo.countAppointments(),
        repo.listDoctors({ activeOnly: true }),
      ]);
      console.info(
        `[ClinicVoice] Single-Hospital Mode | Hospital: ${settings.hospital_name || '(not set yet — configure in Admin Portal)'} | Active Doctors: ${doctors.length} | Appointments: ${apptCount}`
      );
      whatsappService.startScheduler();
    } catch (err) {
      console.error('[ClinicVoice] Initial cache prefetch failed:', err);
    }
  };

  const initDemoMongo = async () => {
    const demoResult = await demoDb.connectAndSeed();
    if (demoResult.connected) {
      demoDb.startCleanupSchedule();
    } else if (demoResult.error) {
      console.warn(`[DemoDB] ${demoResult.error}`);
    }
  };

  // Automatic No-Show Follow-Up Background Scheduler (runs every 30s when MongoDB is online)
  const scheduler = new NoShowAutoCallScheduler({
    repo,
    syncHub,
    outboundBridge,
  });
  scheduler.start();

  // Meta WhatsApp webhook (mounted before Vite/SPA catch-all)
  app.use('/webhook/whatsapp', createWhatsAppWebhookRouter(whatsappService));

  // REST APIs (100% MongoDB-backed, single hospital)
  app.use('/api/portal/auth', createPortalAuthRouter(auth));
  app.use(
    '/api/portal',
    createPortalRouter({
      repo,
      auth,
      syncHub,
      outboundBridge,
      whatsappService,
    })
  );
  let sipBridge: SipBridgeService | null = null;
  app.use(
    '/api',
    createBookingsRouter(repo, config, () => sipBridge?.getStatus() ?? null)
  );

  // Create HTTP server so Express and WebSockets share port 3000 cleanly
  const server = http.createServer(app);

  // WebSocket endpoints:
  //   /ws/voice?mode=inbound|followup&followup_id=<id> (browser mic test)
  //   /ws/demo (public website demo call -> isolated demo DB, 1 caller, 180s cap)
  //   /ws/exotel (Exotel Voicebot-applet inbound media stream)
  //   /ws/portal (real-time Admin Portal sync; auth via initial Bearer token frame)
  const voiceWss = new WebSocketServer({ noServer: true });
  const demoWss = new WebSocketServer({ noServer: true });
  const exotelWss = new WebSocketServer({ noServer: true });
  const portalWss = new WebSocketServer({ noServer: true });

  const demoWsHandler = createDemoWsHandler({
    isDemoDbConnected: () => demoDb.isConnected(),
    getDemoStore: () => demoDb.getStore(),
    getDemoDbError: () => demoDb.getLastError(),
    demoSyncHub: demoDb.getSyncHub(),
    config,
  });

  server.on('upgrade', (request, socket, head) => {
    const urlPath = (request.url || '').split('?')[0];
    if (urlPath === '/ws/voice') {
      voiceWss.handleUpgrade(request, socket, head, (ws) => {
        voiceWss.emit('connection', ws, request);
      });
    } else if (urlPath === '/ws/demo') {
      demoWss.handleUpgrade(request, socket, head, (ws) => {
        demoWss.emit('connection', ws, request);
      });
    } else if (urlPath === '/ws/exotel') {
      exotelWss.handleUpgrade(request, socket, head, (ws) => {
        exotelWss.emit('connection', ws, request);
      });
    } else if (urlPath === '/ws/portal') {
      portalWss.handleUpgrade(request, socket, head, (ws) => {
        portalWss.emit('connection', ws, request);
      });
    }
  });

  const activeVoiceSessions = new Set<VoiceAgentSession>();

  const startVoiceSession = async (
    transport: AudioTransport,
    options: { mode: CallMode; followupId: string | null }
  ) => {
    if (!isMongoConnected()) {
      transport.sendEvent({
        type: 'error',
        message:
          getMongoStatus().error ||
          'MongoDB is not connected. Connect MongoDB before starting a voice call.',
      });
      transport.close();
      return;
    }

    const settings = await repo.getSettings();

    let followupTask = null;
    let followupAppointment = null;
    if (options.mode === 'followup' && options.followupId) {
      followupTask = await repo.getFollowupById(options.followupId);
      if (!followupTask) {
        transport.sendEvent({
          type: 'error',
          message: `Follow-up task "${options.followupId}" was not found.`,
        });
        transport.close();
        return;
      }
      followupAppointment = await repo.getAppointmentById(
        followupTask.appointment_id
      );
    }

    let session!: VoiceAgentSession;
    session = new VoiceAgentSession({
      transport,
      repo,
      syncHook,
      syncHub,
      config,
      settings,
      mode: options.mode,
      followupTask,
      followupAppointment,
      whatsappService,
      onStopped: () => {
        activeVoiceSessions.delete(session);
      },
    });
    activeVoiceSessions.add(session);
    void session.start().catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        `[ClinicVoice] Unhandled voice session error (${session.sessionId}):`,
        err
      );
      void session.stop(`Unhandled session error: ${errMsg}`, 'error').catch(() => {
        activeVoiceSessions.delete(session);
        try {
          transport.close();
        } catch {
          // Ignore transport close error
        }
      });
    });
  };

  voiceWss.on('connection', async (ws, request) => {
    const transport = new BrowserWebSocketTransport(ws);
    const parsedUrl = new URL(
      request.url || '/ws/voice',
      `http://localhost:${config.port}`
    );
    const modeParam = (parsedUrl.searchParams.get('mode') || 'inbound').trim();
    const mode: CallMode = modeParam === 'followup' ? 'followup' : 'inbound';
    const followupId =
      (parsedUrl.searchParams.get('followup_id') || '').trim() || null;

    try {
      await startVoiceSession(transport, { mode, followupId });
    } catch (err) {
      console.error('[ClinicVoice] Failed to start browser voice session:', err);
      transport.close();
    }
  });

  demoWss.on('connection', (ws, request) => {
    void demoWsHandler.handleConnection(ws, request);
  });

  exotelWss.on('connection', async (ws) => {
    const transport = new ExotelMediaStreamTransport(ws);
    console.info('[ExotelTransport] Incoming WebSocket connection on /ws/exotel');
    try {
      await startVoiceSession(transport, { mode: 'inbound', followupId: null });
    } catch (err) {
      console.error('[ExotelTransport] Failed to start Exotel voice session:', err);
      transport.close();
    }
  });

  if (config.telephony.sip) {
    sipBridge = new SipBridgeService({
      sipConfig: config.telephony.sip,
      onIncomingCall: async (transport) => {
        await startVoiceSession(transport, { mode: 'inbound', followupId: null });
      },
    });
  }

  portalWss.on('connection', (ws) => {
    let authenticated = false;
    let unregister: (() => void) | null = null;

    const authTimeout = setTimeout(() => {
      if (!authenticated) {
        ws.close(4001, 'Authentication timeout');
      }
    }, 8_000);

    ws.on('message', async (raw) => {
      if (authenticated) return;
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          token?: string;
        };
        if (msg.type !== 'auth' || !msg.token) {
          ws.close(4001, 'Invalid auth message');
          return;
        }
        const payload = auth.verifyToken(msg.token);
        if (!payload) {
          ws.close(4001, 'Invalid or expired token');
          return;
        }
        if (!isMongoConnected()) {
          ws.close(4003, 'MongoDB not connected');
          return;
        }

        authenticated = true;
        clearTimeout(authTimeout);
        unregister = syncHub.registerPortalClient(ws);

        const [settings, appointments, doctors, followups, callLogs] =
          await Promise.all([
            repo.getSettings(),
            repo.listAppointments(),
            repo.listDoctors(),
            repo.listFollowups(),
            repo.listCallLogs(),
          ]);

        const initEvent: PortalWsEvent = {
          type: 'portal_init',
          settings,
          appointments,
          doctors,
          followups,
          callLogs,
          costSummary: computeCallCostSummary(callLogs),
          activeCalls: syncHub.listActiveCalls(),
          lastDoctorSyncAt: syncHub.getLastDoctorSyncAt(),
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(initEvent));
        }
      } catch {
        ws.close(4000, 'Malformed auth payload');
      }
    });

    ws.once('close', () => {
      clearTimeout(authTimeout);
      if (unregister) unregister();
    });
  });

  // Frontend serving: Vite middleware in development, static dist/ in production
  if (config.nodeEnv !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(
      `[ClinicVoice] Received ${signal}, finalizing ${activeVoiceSessions.size} active voice session(s)...`
    );
    try {
      await Promise.race([
        Promise.allSettled([
          ...Array.from(activeVoiceSessions).map((session) =>
            session.stop(`Server shutting down (${signal})`, 'server_restart')
          ),
          demoWsHandler.stopActiveSession(
            `Server shutting down (${signal})`,
            'server_restart'
          ),
        ]),
        new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
      ]);
      await Promise.allSettled([
        repo.waitForPendingWrites(),
        demoDb.close(),
        sipBridge?.stop() ?? Promise.resolve(),
      ]);
    } catch (err) {
      console.error('[ClinicVoice] Error finalizing sessions on shutdown:', err);
    }
    try {
      scheduler.stop();
      whatsappService.stop();
    } catch {
      // Ignore scheduler stop errors
    }
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1_500).unref();
  };

  process.once('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });

  server.listen(config.port, '0.0.0.0', () => {
    console.info(
      `[ClinicVoice] Server running on http://localhost:${config.port}`
    );
    console.info(
      `[ClinicVoice] Model: ${config.geminiLiveModel} | Voice: ${config.geminiLiveVoice} | History: FULL (no compaction) | Transports: /ws/voice, /ws/demo, /ws/exotel, SIP (${config.telephony.sip?.enabled ? config.telephony.sip.transport.toUpperCase() : 'disabled'}) | Env: ${config.nodeEnv}`
    );
    void initMongo();
    void initDemoMongo();
    void sipBridge?.start();
  });
}

bootstrap().catch((error) => {
  console.error('[ClinicVoice] Fatal startup error:', error);
  process.exit(1);
});
