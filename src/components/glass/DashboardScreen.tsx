import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  BarChart3,
  CalendarDays,
  Check,
  Copy,
  Mic,
  Phone,
  PhoneCall,
  Radio,
  UserX,
} from 'lucide-react';
import type {
  ActiveCallSnapshot,
  BookingRecord,
  CallLogRecord,
  CallPhase,
  CollectedDetails,
  TranscriptEntry,
} from '../../../shared/types';
import {
  computeDashboardStats,
  formatDurationCompact,
  formatShortDate,
  getNoShowStaffList,
  getTodayIso,
  normalizeTelHref,
  sourceDisplayLabel,
} from '../../utils/portalMetrics';
import {
  AvatarBadge,
  BrandWaveformEmblem,
  StatusBadge,
  WaveformVisualizer,
} from './GlassPrimitives';
import type { PortalSection } from './AdminShell';

interface DashboardScreenProps {
  appointments: BookingRecord[];
  callLogs: CallLogRecord[];
  activeCalls: ActiveCallSnapshot[];
  localCallActive: boolean;
  localCallPhase: CallPhase;
  localCallDetails: CollectedDetails;
  localCallTranscript: TranscriptEntry[];
  localInputLevel: number;
  onNavigate: (section: PortalSection) => void;
  onSelectTranscript: (booking: BookingRecord) => void;
}

export function DashboardScreen({
  appointments,
  callLogs,
  activeCalls,
  localCallActive,
  localCallPhase,
  localCallDetails,
  localCallTranscript,
  localInputLevel,
  onNavigate,
  onSelectTranscript,
}: DashboardScreenProps) {
  const todayIso = getTodayIso();
  const [tableScope, setTableScope] = useState<'today' | 'all'>('today');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const todayStats = useMemo(
    () => computeDashboardStats(appointments, todayIso),
    [appointments, todayIso]
  );

  const callStats = useMemo(() => {
    let todayCount = 0;
    let totalDurationSeconds = 0;
    for (const log of callLogs) {
      totalDurationSeconds += Math.max(0, Number(log.duration_seconds) || 0);
      if (getTodayIso(new Date(log.started_at)) === todayIso) {
        todayCount += 1;
      }
    }
    return {
      totalCalls: callLogs.length,
      todayCalls: todayCount,
      totalDurationSeconds,
    };
  }, [callLogs, todayIso]);

  // If today has 0 appointments, allow one-click toggle to recent all appointments
  const displayedAppointments = useMemo(() => {
    if (tableScope === 'today' && todayStats.scopedAppointments.length > 0) {
      return todayStats.scopedAppointments.slice(0, 6);
    }
    if (tableScope === 'all') {
      return appointments.slice(0, 6);
    }
    return [];
  }, [appointments, tableScope, todayStats.scopedAppointments]);

  const noShowList = useMemo(
    () => getNoShowStaffList(appointments, todayIso).slice(0, 4),
    [appointments, todayIso]
  );

  // Determine real active call (either broadcast via /ws/portal or local browser call)
  const primaryRemoteCall = activeCalls[0] ?? null;
  const isLive = Boolean(primaryRemoteCall) || localCallActive;
  const liveDetails = primaryRemoteCall?.details ?? (localCallActive ? localCallDetails : null);
  const liveTranscript =
    primaryRemoteCall?.transcript ?? (localCallActive ? localCallTranscript : []);
  const latestLine =
    liveTranscript.length > 0
      ? liveTranscript[liveTranscript.length - 1]
      : null;

  async function handleCopyPhone(id: string, phone: string) {
    try {
      await navigator.clipboard.writeText(phone);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
  }

  return (
    <div className="space-y-4">
      {/* Row 1: 5 Liquid Glass Stat Cards */}
      <section
        aria-label="Daily Key Metrics"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5"
      >
        {/* 1. Total Appointments */}
        <button
          type="button"
          onClick={() => onNavigate('appointments')}
          className="glass-panel rounded-2xl p-4 sm:p-5 text-left hover:border-slate-900/20 dark:hover:border-white/25 group"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
              Total Appointments
            </span>
            <ArrowUpRight
              className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-900 dark:group-hover:text-white transition-colors"
              aria-hidden="true"
            />
          </div>
          <div
            data-testid="stat-total-today"
            className="mt-2.5 text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white"
          >
            {todayStats.total}
          </div>
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
            <span>Today</span>
            <span className="font-mono tabular-nums">
              {appointments.length} total
            </span>
          </div>
          <div className="mt-2 h-1 w-full rounded-full bg-slate-900/8 dark:bg-white/10 overflow-hidden">
            <div
              className="h-full rounded-full bg-cyan-500 dark:bg-cyan-400 transition-all duration-300"
              style={{ width: todayStats.total > 0 ? '100%' : '0%' }}
            />
          </div>
        </button>

        {/* 2. Completed */}
        <button
          type="button"
          onClick={() => onNavigate('appointments')}
          className="glass-panel rounded-2xl p-4 sm:p-5 text-left hover:border-emerald-500/35"
        >
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
            Completed
          </span>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <span className="text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {todayStats.completed}
            </span>
            <span className="text-xs font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {todayStats.completedPct}%
            </span>
          </div>
          <div className="mt-4 h-1 w-full rounded-full bg-slate-900/8 dark:bg-white/10 overflow-hidden">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${todayStats.completedPct}%` }}
            />
          </div>
        </button>

        {/* 3. Pending */}
        <button
          type="button"
          onClick={() => onNavigate('appointments')}
          className="glass-panel rounded-2xl p-4 sm:p-5 text-left hover:border-amber-500/35"
        >
          <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
            Pending
          </span>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <span className="text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {todayStats.pending}
            </span>
            <span className="text-xs font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-300">
              {todayStats.pendingPct}%
            </span>
          </div>
          <div className="mt-4 h-1 w-full rounded-full bg-slate-900/8 dark:bg-white/10 overflow-hidden">
            <div
              className="h-full rounded-full bg-amber-500 transition-all duration-300"
              style={{ width: `${todayStats.pendingPct}%` }}
            />
          </div>
        </button>

        {/* 4. Rescheduled */}
        <button
          type="button"
          onClick={() => onNavigate('appointments')}
          className="glass-panel rounded-2xl p-4 sm:p-5 text-left hover:border-violet-500/35"
        >
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
            Rescheduled
          </span>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <span className="text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {todayStats.rescheduled}
            </span>
            <span className="text-xs font-mono font-semibold tabular-nums text-violet-600 dark:text-violet-300">
              {todayStats.rescheduledPct}%
            </span>
          </div>
          <div className="mt-4 h-1 w-full rounded-full bg-slate-900/8 dark:bg-white/10 overflow-hidden">
            <div
              className="h-full rounded-full bg-violet-500 transition-all duration-300"
              style={{ width: `${todayStats.rescheduledPct}%` }}
            />
          </div>
        </button>

        {/* 5. Total Calls */}
        <button
          type="button"
          onClick={() => onNavigate('call_logs')}
          className="glass-panel rounded-2xl p-4 sm:p-5 text-left hover:border-violet-500/35 flex flex-col justify-between"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Total Calls
              </span>
              <div
                data-testid="stat-total-calls"
                className="mt-1.5 text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white"
              >
                {callStats.totalCalls}
              </div>
            </div>
            <div
              className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-500/30 flex items-center justify-center text-violet-600 dark:text-violet-300 shrink-0"
              aria-hidden="true"
            >
              <BarChart3 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>Today: {callStats.todayCalls}</span>
            <span className="text-slate-800 dark:text-slate-200 font-semibold">
              {formatDurationCompact(callStats.totalDurationSeconds)}
            </span>
          </div>
        </button>
      </section>

      {/* Row 2: 3 Frosted Glass Panels (Appointments, Live Calls, Manual No-Show List) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
        {/* Today's Appointments Panel */}
        <section
          aria-label="Today's Appointments"
          className="glass-panel rounded-[22px] xl:col-span-6 flex flex-col overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div
                className="w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-500/25 flex items-center justify-center text-violet-600 dark:text-violet-300"
                aria-hidden="true"
              >
                <CalendarDays className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
                {tableScope === 'today'
                  ? "Today's Appointments"
                  : 'Recent Appointments'}
              </h2>
            </div>

            <div className="flex items-center gap-1.5">
              <div className="inline-flex p-0.5 rounded-lg bg-slate-900/6 dark:bg-white/6 border border-slate-900/8 dark:border-white/8 text-[11px]">
                <button
                  type="button"
                  onClick={() => setTableScope('today')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    tableScope === 'today'
                      ? 'bg-white dark:bg-white/15 text-slate-950 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Today ({todayStats.total})
                </button>
                <button
                  type="button"
                  onClick={() => setTableScope('all')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    tableScope === 'all'
                      ? 'bg-white dark:bg-white/15 text-slate-950 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  All ({appointments.length})
                </button>
              </div>

              <button
                type="button"
                onClick={() => onNavigate('appointments')}
                className="text-xs font-medium text-violet-600 dark:text-violet-300 hover:underline px-2 py-1 whitespace-nowrap"
              >
                View all
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-x-auto">
            {displayedAppointments.length === 0 ? (
              <div className="p-10 text-center">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No appointments scheduled for today
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Switch to All Dates to view upcoming or past MongoDB bookings,
                  or create one now.
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setTableScope('all')}
                    className="btn-secondary-glass px-3.5 py-1.5 rounded-xl text-xs font-medium"
                  >
                    Show All ({appointments.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate('appointments')}
                    className="btn-primary-glass px-3.5 py-1.5 rounded-xl text-xs font-semibold"
                  >
                    + New Appointment
                  </button>
                </div>
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 pl-5 pr-3 whitespace-nowrap">Time</th>
                    <th className="py-3 px-3 whitespace-nowrap">Patient</th>
                    <th className="py-3 px-3 whitespace-nowrap">Doctor</th>
                    <th className="py-3 px-3 whitespace-nowrap">Status</th>
                    <th className="py-3 pl-3 pr-5 text-right whitespace-nowrap">
                      Source
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-900/6 dark:divide-white/6 text-xs">
                  {displayedAppointments.map((appt) => (
                    <tr
                      key={appt.id}
                      onClick={() => onSelectTranscript(appt)}
                      className="hover:bg-slate-900/4 dark:hover:bg-white/5 cursor-pointer transition-colors"
                    >
                      <td className="py-3 pl-5 pr-3 font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        <div>{appt.appointment_time}</div>
                        {tableScope === 'all' && (
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">
                            {formatShortDate(appt.appointment_date)}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3 font-medium text-slate-950 dark:text-white whitespace-nowrap">
                        <div>{appt.patient_name}</div>
                        <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                          {appt.id}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {appt.doctor_name || 'Any Available'}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <StatusBadge status={appt.status} />
                      </td>
                      <td className="py-3 pl-3 pr-5 text-right text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {sourceDisplayLabel(appt.source)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Live Calls Card */}
        <section
          aria-label="Live Calls Overview"
          className="glass-panel rounded-[22px] xl:col-span-3 flex flex-col justify-between overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div
                className={`w-8 h-8 rounded-xl flex items-center justify-center border ${
                  isLive
                    ? 'bg-red-500/15 border-red-500/30 text-red-600 dark:text-red-300'
                    : 'bg-cyan-500/15 border-cyan-500/25 text-cyan-700 dark:text-cyan-300'
                }`}
                aria-hidden="true"
              >
                <Radio className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
                Live Calls
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('live_calls')}
              className="text-xs font-medium text-violet-600 dark:text-violet-300 hover:underline whitespace-nowrap"
            >
              Monitor
            </button>
          </div>

          <div className="p-5 flex-1 flex flex-col justify-between gap-4">
            {isLive && liveDetails ? (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/30 text-[11px] font-mono font-semibold text-red-600 dark:text-red-300">
                      <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                      <span>LIVE</span>
                    </div>
                    <div className="font-mono text-sm font-semibold text-slate-950 dark:text-white truncate">
                      {liveDetails.phone || 'Inbound Caller'}
                    </div>
                    <div className="text-xs text-slate-700 dark:text-slate-300 truncate">
                      {liveDetails.name || 'Listening for name...'}
                      {liveDetails.age ? `, ${liveDetails.age} yrs` : ''}
                    </div>
                    {liveDetails.service && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {liveDetails.service}
                      </div>
                    )}
                    {liveDetails.doctor_name && (
                      <div className="text-xs text-cyan-700 dark:text-cyan-300 truncate">
                        {liveDetails.doctor_name}
                      </div>
                    )}
                  </div>
                  <BrandWaveformEmblem size="lg" active />
                </div>

                <div className="glass-subsurface rounded-2xl p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      Live Transcript
                    </span>
                    <span className="font-mono">
                      {localCallActive ? localCallPhase : 'streaming'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-700 dark:text-slate-200 line-clamp-2 min-h-[32px]">
                    {latestLine
                      ? `${latestLine.speaker === 'agent' ? 'Agent: ' : latestLine.speaker === 'caller' ? 'Caller: ' : ''}${latestLine.text}`
                      : 'Call connected — awaiting voice stream...'}
                  </p>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <WaveformVisualizer
                      isLive
                      inputLevel={localInputLevel}
                      barCount={16}
                      height={24}
                    />
                    <span className="w-7 h-7 rounded-full bg-violet-500/15 border border-violet-500/30 flex items-center justify-center text-violet-600 dark:text-violet-300 shrink-0">
                      <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                    </span>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-center py-4 gap-3">
                <BrandWaveformEmblem size="lg" active={false} />
                <div>
                  <p className="text-sm font-medium text-slate-900 dark:text-white">
                    No live call in progress
                  </p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-[220px]">
                    Incoming calls stream live here automatically over WebSocket.
                  </p>
                </div>
                <div className="w-full glass-subsurface rounded-2xl p-3 flex items-center justify-between gap-2">
                  <WaveformVisualizer isLive={false} barCount={14} height={22} />
                  <button
                    type="button"
                    onClick={() => onNavigate('live_calls')}
                    className="btn-primary-glass inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap"
                  >
                    <PhoneCall className="w-3 h-3" aria-hidden="true" />
                    <span>Test Call</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Manual Staff No-Show List Preview (INBOUND ONLY — ZERO auto-dial button) */}
        <section
          aria-label="No-Show Staff Follow-Up List"
          className="glass-panel rounded-[22px] xl:col-span-3 flex flex-col overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className="w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-300 shrink-0"
                aria-hidden="true"
              >
                <UserX className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-display font-semibold text-slate-950 dark:text-white truncate">
                  No-Show List
                </h2>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono text-xs px-2 py-0.5 rounded-md bg-slate-900/6 dark:bg-white/10 text-slate-700 dark:text-slate-200 tabular-nums">
                {noShowList.length}
              </span>
              <button
                type="button"
                onClick={() => onNavigate('no_show')}
                className="text-xs font-medium text-violet-600 dark:text-violet-300 hover:underline whitespace-nowrap"
              >
                Open
              </button>
            </div>
          </div>

          <div className="p-4 flex-1 flex flex-col justify-between gap-3">
            {noShowList.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center py-8 px-2">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No missed appointments
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Patients marked No-Show or pending past slot time appear here
                  for manual staff follow-up.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {noShowList.map((item) => {
                  const telHref = normalizeTelHref(item.phone);
                  return (
                    <div
                      key={item.id}
                      className="glass-subsurface rounded-2xl p-3 flex items-center justify-between gap-2.5"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <AvatarBadge name={item.patient_name} size="sm" />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-950 dark:text-white truncate">
                            {item.patient_name}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate tabular-nums">
                            {formatShortDate(item.appointment_date)} ·{' '}
                            {item.appointment_time}
                          </div>
                          <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 truncate tabular-nums">
                            {item.phone}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {telHref && (
                          <a
                            href={telHref}
                            aria-label={`Dial ${item.patient_name} manually`}
                            title="Dial from your phone"
                            className="p-1.5 rounded-lg btn-secondary-glass text-slate-700 dark:text-slate-200"
                          >
                            <Phone className="w-3.5 h-3.5" aria-hidden="true" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCopyPhone(item.id, item.phone)}
                          aria-label={`Copy phone number for ${item.patient_name}`}
                          title="Copy phone number"
                          className="p-1.5 rounded-lg btn-secondary-glass text-slate-700 dark:text-slate-200"
                        >
                          {copiedId === item.id ? (
                            <Check
                              className="w-3.5 h-3.5 text-emerald-500"
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-900/8 dark:border-white/8">
              Inbound-only receptionist · Staff dials manually from clinic phone.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
