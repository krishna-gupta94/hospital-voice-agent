import type {
  BookingRecord,
  FollowupCallTask,
  HospitalSettings,
} from '../../shared/types.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import { isMongoConnected } from '../db/mongooseConnection.ts';
import type { OutboundCallBridge } from '../integrations/telephony/outboundBridge.ts';
import type { RealtimeSyncHub } from '../realtime/syncHub.ts';
import {
  formatLocalDateIso,
  normalizeDateKey,
  parseAppointmentDateTime,
} from '../storage/slotUtils.ts';

/**
 * Pure, deterministic evaluator for the Automatic No-Show Scheduler.
 *
 * Returns appointments that MUST be auto-called right now:
 *  - settings.autocall_enabled === true
 *  - appointment is for today
 *  - status === 'booked' (NEVER completed, NEVER cancelled, NEVER rescheduled)
 *  - followup_status === 'none' (NEVER auto-calls the same appointment twice)
 *  - now >= appointmentDateTime + settings.autocall_grace_minutes
 */
export function findDueNoShowAppointments(
  appointments: BookingRecord[],
  settings: Pick<
    HospitalSettings,
    'autocall_enabled' | 'autocall_grace_minutes'
  >,
  now: Date = new Date()
): BookingRecord[] {
  if (!settings.autocall_enabled) {
    return [];
  }

  const todayIso = formatLocalDateIso(now);
  const graceMs =
    Math.max(0, Number(settings.autocall_grace_minutes) || 0) * 60_000;
  const nowMs = now.getTime();

  return appointments.filter((appt) => {
    if (appt.status !== 'booked') return false;
    if (appt.followup_status !== 'none') return false;
    if (normalizeDateKey(appt.appointment_date) !== todayIso) return false;

    const scheduledAt = parseAppointmentDateTime(
      appt.appointment_date,
      appt.appointment_time
    );
    if (!scheduledAt) return false;

    return nowMs >= scheduledAt.getTime() + graceMs;
  });
}

export interface NoShowSchedulerOptions {
  repo: ClinicDataStore;
  syncHub: RealtimeSyncHub;
  outboundBridge: OutboundCallBridge;
  isDatabaseReady?: () => boolean;
  intervalMs?: number;
}

/**
 * Background scheduler running every 30 seconds for this hospital instance.
 * Automatically triggers no-show follow-up calls when autocall_enabled is true
 * and a booked appointment passes its scheduled time + grace window.
 */
export class NoShowAutoCallScheduler {
  private readonly repo: ClinicDataStore;
  private readonly syncHub: RealtimeSyncHub;
  private readonly outboundBridge: OutboundCallBridge;
  private readonly isDatabaseReady: () => boolean;
  private readonly intervalMs: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: NoShowSchedulerOptions) {
    this.repo = options.repo;
    this.syncHub = options.syncHub;
    this.outboundBridge = options.outboundBridge;
    this.isDatabaseReady = options.isDatabaseReady ?? isMongoConnected;
    this.intervalMs = options.intervalMs ?? 30_000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    setTimeout(() => {
      void this.tick();
    }, 3_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now: Date = new Date()): Promise<FollowupCallTask[]> {
    if (this.running || !this.isDatabaseReady()) {
      return [];
    }
    this.running = true;
    const triggeredTasks: FollowupCallTask[] = [];

    try {
      const settings = await this.repo.getSettings();
      if (!settings.autocall_enabled) {
        return [];
      }

      const todayIso = formatLocalDateIso(now);
      const todaysAppointments = await this.repo.listAppointments({
        date: todayIso,
      });
      const due = findDueNoShowAppointments(todaysAppointments, settings, now);

      for (const appt of due) {
        const result = await this.repo.enqueueFollowup(
          appt.id,
          'automatic_scheduler'
        );
        if (result.task && !result.alreadyActive) {
          await this.outboundBridge.dispatchFollowupCall(result.task);
          triggeredTasks.push(result.task);
        }
      }

      if (triggeredTasks.length > 0) {
        const [allAppointments, allFollowups] = await Promise.all([
          this.repo.listAppointments(),
          this.repo.listFollowups(),
        ]);
        this.syncHub.notifyAppointmentsChanged(allAppointments);
        this.syncHub.notifyFollowupsChanged(allFollowups);
      }
    } catch (error) {
      console.error(
        '[NoShowScheduler] Tick failed:',
        error instanceof Error ? error.message : error
      );
    } finally {
      this.running = false;
    }

    return triggeredTasks;
  }
}
