import type http from 'node:http';
import WebSocket from 'ws';
import type { CallEndReason } from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import {
  VoiceAgentSession,
  type LiveConnectFn,
} from '../agent/voiceSession.ts';
import type { BookingSyncHook } from '../integrations/sync/syncHook.ts';
import { BrowserWebSocketTransport } from '../integrations/telephony/browserWsTransport.ts';
import type { RealtimeSyncHub } from '../realtime/syncHub.ts';

export const DEMO_MAX_CALL_DURATION_SECONDS = 180;

const DEMO_ISOLATED_NOOP_SYNC_HOOK: BookingSyncHook = {
  name: 'demo-isolated-noop',
  onBookingCreated: async () => {},
  onBookingRescheduled: async () => {},
  onBookingCancelled: async () => {},
};

export interface DemoWsHandlerOptions {
  isDemoDbConnected: () => boolean;
  getDemoStore: () => ClinicDataStore | null;
  getDemoDbError?: () => string | null;
  demoSyncHub: RealtimeSyncHub;
  config: AppConfig;
  liveConnectFn?: LiveConnectFn;
  waitingWatchdogMs?: number;
  callerSettleMs?: number;
  maxCallDurationMs?: number;
  now?: Date;
}

export interface DemoWsHandler {
  handleConnection: (
    ws: WebSocket,
    request?: http.IncomingMessage
  ) => Promise<void>;
  isBusy: () => boolean;
  getActiveSession: () => VoiceAgentSession | null;
  stopActiveSession: (reason?: string, endReason?: CallEndReason) => Promise<void>;
}

/**
 * Manages `/ws/demo` connections:
 * - Enforces single-concurrent-call limit (`{ type: 'busy' }` + close for 2nd caller)
 * - Uses ONLY the isolated demo database & demo syncHub (zero fallback to production)
 * - Enforces a 180-second max call duration (`{ type: 'demo_ended', reason: 'time_limit' }`)
 * - Never places or receives phone calls or triggers Exotel/external integrations
 */
export function createDemoWsHandler(
  options: DemoWsHandlerOptions
): DemoWsHandler {
  let activeSession: VoiceAgentSession | null = null;
  let starting = false;

  const releaseSlot = (sessionRef?: VoiceAgentSession) => {
    if (!sessionRef || activeSession === sessionRef) {
      activeSession = null;
    }
    starting = false;
  };

  const handleConnection = async (
    ws: WebSocket,
    _request?: http.IncomingMessage
  ): Promise<void> => {
    // Synchronous single-concurrent-demo guard so simultaneous handshakes never race
    if (activeSession || starting) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'busy' }));
        } catch {
          // Ignore send failure on closing socket
        }
      }
      try {
        ws.close(1000, 'Demo line is busy');
      } catch {
        // Ignore close errors
      }
      return;
    }

    starting = true;

    const demoStore = options.isDemoDbConnected()
      ? options.getDemoStore()
      : null;
    if (!demoStore) {
      starting = false;
      const errMsg =
        options.getDemoDbError?.() ||
        'Demo database is not connected right now. Please try again shortly.';
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'error', message: errMsg }));
        } catch {
          // Ignore send error
        }
      }
      try {
        ws.close(1013, 'Demo database unavailable');
      } catch {
        // Ignore close error
      }
      return;
    }

    const transport = new BrowserWebSocketTransport(ws);
    let session: VoiceAgentSession | null = null;

    try {
      const settings = await demoStore.getSettings();

      if (
        ws.readyState !== WebSocket.OPEN &&
        ws.readyState !== WebSocket.CONNECTING
      ) {
        starting = false;
        transport.close();
        return;
      }

      session = new VoiceAgentSession({
        transport,
        repo: demoStore,
        syncHook: DEMO_ISOLATED_NOOP_SYNC_HOOK,
        syncHub: options.demoSyncHub,
        config: {
          ...options.config,
          maxCallDurationSeconds: DEMO_MAX_CALL_DURATION_SECONDS,
        },
        settings,
        mode: 'inbound',
        demoMode: true,
        maxCallDurationMs:
          options.maxCallDurationMs ?? DEMO_MAX_CALL_DURATION_SECONDS * 1000,
        liveConnectFn: options.liveConnectFn,
        waitingWatchdogMs: options.waitingWatchdogMs,
        callerSettleMs: options.callerSettleMs,
        now: options.now,
        onStopped: () => {
          releaseSlot(session ?? undefined);
        },
      });

      activeSession = session;
      starting = false;

      await session.start();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[DemoWS] Failed to start demo voice session:', err);
      if (session) {
        await session
          .stop(`Unhandled demo session error: ${errMsg}`, 'error')
          .catch(() => {
            releaseSlot(session ?? undefined);
            transport.close();
          });
      } else {
        releaseSlot();
        transport.sendEvent({
          type: 'error',
          message: 'Could not start demo voice session.',
        });
        transport.close();
      }
    }
  };

  return {
    handleConnection,
    isBusy: () => Boolean(activeSession || starting),
    getActiveSession: () => activeSession,
    stopActiveSession: async (
      reason = 'Server shutting down',
      endReason: CallEndReason = 'server_restart'
    ) => {
      if (activeSession) {
        await activeSession.stop(reason, endReason);
      }
      activeSession = null;
      starting = false;
    },
  };
}
