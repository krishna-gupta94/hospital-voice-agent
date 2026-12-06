import type { WebSocket } from 'ws';
import type {
  ActiveCallSnapshot,
  BookingRecord,
  CallCostSummary,
  CallLogRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  PortalWsEvent,
} from '../../shared/types';

type DoctorChangeListener = (doctors: DoctorRecord[]) => void;

/**
 * RealtimeSyncHub bridges Voice Agent sessions, Admin Portal REST routes,
 * the Automatic No-Show Scheduler, and connected Admin Portal WebSocket clients
 * for this hospital instance.
 */
export class RealtimeSyncHub {
  private readonly portalClients = new Set<WebSocket>();
  private readonly activeCalls = new Map<string, ActiveCallSnapshot>();
  private readonly doctorListeners = new Set<DoctorChangeListener>();
  private lastDoctorSyncAt: string = new Date().toISOString();

  registerPortalClient(ws: WebSocket): () => void {
    this.portalClients.add(ws);

    const cleanup = () => {
      this.portalClients.delete(ws);
    };

    ws.once('close', cleanup);
    ws.once('error', cleanup);
    return cleanup;
  }

  sendToClient(ws: WebSocket, event: PortalWsEvent): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(event));
    }
  }

  broadcast(event: PortalWsEvent): number {
    const payload = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.portalClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
        delivered += 1;
      }
    }
    return delivered;
  }

  listActiveCalls(): ActiveCallSnapshot[] {
    return Array.from(this.activeCalls.values());
  }

  getLastDoctorSyncAt(): string {
    return this.lastDoctorSyncAt;
  }

  onDoctorsChanged(listener: DoctorChangeListener): () => void {
    this.doctorListeners.add(listener);
    return () => {
      this.doctorListeners.delete(listener);
    };
  }

  notifyBookingCreated(booking: BookingRecord): number {
    const delivered = this.broadcast({
      type: 'booking_created',
      booking,
    });
    console.info(
      `[RealtimeSyncHub] Broadcasted booking_created (${booking.id}, date=${booking.appointment_date}) to ${delivered} portal client(s)`
    );
    return delivered;
  }

  notifyAppointmentsChanged(appointments: BookingRecord[]): number {
    return this.broadcast({
      type: 'appointments_changed',
      appointments,
    });
  }

  notifyDoctorsChanged(doctors: DoctorRecord[]): string {
    const syncedAt = new Date().toISOString();
    this.lastDoctorSyncAt = syncedAt;

    this.broadcast({
      type: 'doctors_changed',
      doctors,
      syncedAt,
    });

    for (const listener of this.doctorListeners) {
      try {
        listener(doctors);
      } catch (error) {
        console.error('[RealtimeSyncHub] Doctor listener error:', error);
      }
    }

    return syncedAt;
  }

  notifyFollowupsChanged(followups: FollowupCallTask[]): void {
    this.broadcast({
      type: 'followups_changed',
      followups,
    });
  }

  notifyCallLogsChanged(
    callLogs: CallLogRecord[],
    costSummary: CallCostSummary
  ): void {
    this.broadcast({
      type: 'call_logs_changed',
      callLogs,
      costSummary,
    });
  }

  notifySettingsChanged(settings: HospitalSettings): void {
    this.broadcast({
      type: 'settings_changed',
      settings,
    });
  }

  notifyCallStarted(snapshot: ActiveCallSnapshot): void {
    this.activeCalls.set(snapshot.sessionId, snapshot);
    this.broadcast({
      type: 'call_started',
      call: snapshot,
    });
  }

  notifyCallUpdated(snapshot: ActiveCallSnapshot): void {
    this.activeCalls.set(snapshot.sessionId, snapshot);
    this.broadcast({
      type: 'call_updated',
      call: snapshot,
    });
  }

  notifyCallDetailsUpdated(snapshot: ActiveCallSnapshot): void {
    this.activeCalls.set(snapshot.sessionId, snapshot);
    this.broadcast({
      type: 'call_details_update',
      call: snapshot,
    });
  }

  notifyCallEnded(sessionId: string): void {
    this.activeCalls.delete(sessionId);
    this.broadcast({
      type: 'call_ended',
      sessionId,
    });
  }
}
