import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  FileText,
  RefreshCw,
} from 'lucide-react';
import type {
  BookingRecord,
  CallLogRecord,
} from '../../../shared/types';
import {
  formatDurationClock,
  formatDurationCompact,
  formatTimestampShort,
  getTodayIso,
} from '../../utils/portalMetrics';

interface CallLogsScreenProps {
  callLogs: CallLogRecord[];
  appointments: BookingRecord[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onSelectCallTranscript: (
    log: CallLogRecord,
    linkedBooking: BookingRecord | null
  ) => void;
}

const END_REASON_META: Record<
  CallLogRecord['end_reason'],
  { label: string; badgeClass: string }
> = {
  closing_clear_goodbye: {
    label: 'Completed',
    badgeClass:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  closing_silence_timeout: {
    label: 'Completed',
    badgeClass:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  },
  caller_ended: {
    label: 'Caller Ended',
    badgeClass:
      'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
  },
  inactivity_timeout: {
    label: 'Timeout',
    badgeClass:
      'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  },
  max_duration: {
    label: 'Max Duration',
    badgeClass:
      'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  },
  transport_closed: {
    label: 'Disconnected',
    badgeClass:
      'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
  },
  gemini_closed: {
    label: 'Session Closed',
    badgeClass:
      'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
  },
  in_progress: {
    label: 'In Progress',
    badgeClass:
      'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
  },
  connection_lost: {
    label: 'Connection Lost',
    badgeClass:
      'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  },
  server_restart: {
    label: 'Server Restart',
    badgeClass:
      'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  },
  error: {
    label: 'Error',
    badgeClass:
      'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
  },
};

const EMERGENCY_LABELS: Record<string, string> = {
  heart: 'Heart / Chest Pain',
  stroke_brain: 'Brain / Stroke / Unconscious',
  breathing_choking: 'Breathing / Choking',
  trauma_accident: 'Trauma / Accident',
  bleeding: 'Severe Bleeding',
  burns: 'Burns / Fire',
  poisoning_bites: 'Poisoning / Bite / Shock',
  fits: 'Fits / Seizures',
  pregnancy: 'Pregnancy Emergency',
  other_critical: 'Critical / Urgent',
  general_emergency: 'Emergency',
};

function formatEmergencyCategory(category?: string | null): string {
  if (!category) return 'Emergency';
  return EMERGENCY_LABELS[category] ?? category.replace(/_/g, ' ');
}

export function CallLogsScreen({
  callLogs,
  appointments,
  loading,
  onRefresh,
  onSelectCallTranscript,
}: CallLogsScreenProps) {
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'booked' | 'no_booking'>(
    'all'
  );
  const [periodFilter, setPeriodFilter] = useState<'all' | 'today' | 'month'>(
    'all'
  );
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    callLogs[0]?.session_id ?? null
  );

  const filteredLogs = useMemo(() => {
    const todayIso = getTodayIso();
    const monthPrefix = todayIso.slice(0, 7);
    return callLogs.filter((log) => {
      if (!log?.session_id || !log.session_id.trim()) return false;
      if (outcomeFilter === 'booked' && !log.matched_booking_id) return false;
      if (outcomeFilter === 'no_booking' && log.matched_booking_id) return false;
      if (periodFilter === 'today') {
        const logDate = getTodayIso(new Date(log.started_at));
        if (logDate !== todayIso) return false;
      } else if (periodFilter === 'month') {
        const logDate = getTodayIso(new Date(log.started_at));
        if (!logDate.startsWith(monthPrefix)) return false;
      }
      return true;
    });
  }, [callLogs, outcomeFilter, periodFilter]);

  const summary = useMemo(() => {
    const todayIso = getTodayIso();
    let todayCalls = 0;
    let totalDurationSeconds = 0;
    let bookedCalls = 0;
    for (const log of filteredLogs) {
      totalDurationSeconds += Math.max(0, Number(log.duration_seconds) || 0);
      if (getTodayIso(new Date(log.started_at)) === todayIso) {
        todayCalls += 1;
      }
      if (log.matched_booking_id) {
        bookedCalls += 1;
      }
    }
    return {
      totalCalls: filteredLogs.length,
      todayCalls,
      totalDurationSeconds,
      bookedCalls,
      noBookingCalls: filteredLogs.length - bookedCalls,
    };
  }, [filteredLogs]);

  const selectedLog =
    filteredLogs.find((l) => l.session_id === selectedSessionId) ??
    filteredLogs[0] ??
    null;

  useEffect(() => {
    if (selectedLog && selectedLog.session_id !== selectedSessionId) {
      setSelectedSessionId(selectedLog.session_id);
    }
  }, [selectedLog, selectedSessionId]);

  const appointmentsById = useMemo(() => {
    const map = new Map<string, BookingRecord>();
    for (const appt of appointments) {
      map.set(appt.id, appt);
    }
    return map;
  }, [appointments]);

  const linkedBooking = useMemo(() => {
    if (!selectedLog?.matched_booking_id) return null;
    return appointmentsById.get(selectedLog.matched_booking_id) ?? null;
  }, [appointmentsById, selectedLog]);

  const selectedMeta = selectedLog
    ? END_REASON_META[selectedLog.end_reason] ?? {
        label: selectedLog.end_reason,
        badgeClass:
          'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
      }
    : null;

  const captured = selectedLog?.captured_details ?? null;
  const resolvedName =
    selectedLog?.patient_name ||
    captured?.name ||
    linkedBooking?.patient_name ||
    '';
  const resolvedAge =
    captured?.age ||
    (linkedBooking?.age !== null && linkedBooking?.age !== undefined
      ? String(linkedBooking.age)
      : '');
  const resolvedPhone = captured?.phone || linkedBooking?.phone || '';
  const resolvedService =
    captured?.service || linkedBooking?.service_or_problem || '';
  const resolvedDoctor =
    captured?.doctor_name || linkedBooking?.doctor_name || '';
  const resolvedDate =
    captured?.date || linkedBooking?.appointment_date || '';
  const resolvedTime =
    captured?.time || linkedBooking?.appointment_time || '';

  const selectedTranscriptEntries =
    selectedLog?.full_transcript && selectedLog.full_transcript.length > 0
      ? selectedLog.full_transcript
      : linkedBooking?.full_transcript ?? [];

  return (
    <div className="space-y-4">
      {/* Top KPI Summary Bar + Filter Strip (Zero cost fields) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
        <section
          aria-label="Call Logs Summary"
          className="glass-panel rounded-[22px] p-4 sm:p-5 xl:col-span-8 grid grid-cols-2 sm:grid-cols-4 gap-4"
        >
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Total Calls
            </div>
            <div
              data-testid="logs-total-calls"
              className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white"
            >
              {summary.totalCalls}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              Logged sessions
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Today&apos;s Calls
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {summary.todayCalls}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              Calls today
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Total Duration
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {formatDurationCompact(summary.totalDurationSeconds)}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              All logged calls
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Booked Calls
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {summary.bookedCalls}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              {summary.noBookingCalls} without booking
            </div>
          </div>
        </section>

        <section
          aria-label="Call Logs Filters"
          className="glass-panel rounded-[22px] p-4 sm:p-5 xl:col-span-4 flex flex-wrap items-center justify-between gap-2.5"
        >
          <label htmlFor="logs-outcome-filter" className="sr-only">
            Filter by booking outcome
          </label>
          <select
            id="logs-outcome-filter"
            value={outcomeFilter}
            onChange={(e) =>
              setOutcomeFilter(
                e.target.value as 'all' | 'booked' | 'no_booking'
              )
            }
            className="glass-input flex-1 min-w-[120px] rounded-xl px-3 py-2 text-xs font-medium"
          >
            <option value="all">All Calls</option>
            <option value="booked">Booked Only</option>
            <option value="no_booking">No Booking</option>
          </select>

          <label htmlFor="logs-period-filter" className="sr-only">
            Filter by period
          </label>
          <select
            id="logs-period-filter"
            value={periodFilter}
            onChange={(e) =>
              setPeriodFilter(e.target.value as 'all' | 'today' | 'month')
            }
            className="glass-input flex-1 min-w-[110px] rounded-xl px-3 py-2 text-xs font-medium"
          >
            <option value="all">All Dates</option>
            <option value="today">Today</option>
            <option value="month">This Month</option>
          </select>

          <button
            type="button"
            onClick={() => void onRefresh()}
            aria-label="Refresh call logs"
            className="btn-secondary-glass w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
          >
            <RefreshCw
              className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
          </button>
        </section>
      </div>

      {/* Main Split: Call Logs Table + Right Call Details & Transcript Panel */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        <section
          aria-label="Call Logs Table"
          className="glass-panel rounded-[22px] xl:col-span-8 overflow-hidden"
        >
          <div className="overflow-x-auto">
            {filteredLogs.length === 0 ? (
              <div className="p-12 text-center">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  No call logs match this filter
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Every call will appear here automatically with its date,
                  duration, status, captured fields, and full transcript.
                </p>
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 pl-4 pr-2 whitespace-nowrap">
                      Call ID
                    </th>
                    <th className="py-3 px-2 whitespace-nowrap">
                      Date &amp; Time
                    </th>
                    <th className="py-3 px-2 whitespace-nowrap">Caller</th>
                    <th className="py-3 px-2 whitespace-nowrap">Duration</th>
                    <th className="py-3 px-2 whitespace-nowrap">Status</th>
                    <th className="py-3 px-2 whitespace-nowrap">Booking</th>
                    <th className="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                      Transcript
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-900/6 dark:divide-white/6 text-xs">
                  {filteredLogs.map((log, idx) => {
                    const meta = END_REASON_META[log.end_reason] ?? {
                      label: log.end_reason,
                      badgeClass:
                        'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
                    };
                    const isSelected = selectedLog?.session_id === log.session_id;
                    const rowBooking = log.matched_booking_id
                      ? appointmentsById.get(log.matched_booking_id) ?? null
                      : null;
                    const callerLabel =
                      log.patient_name ||
                      log.captured_details?.name ||
                      rowBooking?.patient_name ||
                      'Inbound Caller';
                    return (
                      <tr
                        key={`${log.session_id}-${idx}`}
                        onClick={() => setSelectedSessionId(log.session_id)}
                        className={`cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-violet-500/10 dark:bg-violet-500/15'
                            : 'hover:bg-slate-900/4 dark:hover:bg-white/5'
                        }`}
                      >
                        <td className="py-3 pl-4 pr-2 font-mono text-[11px] font-medium text-slate-950 dark:text-white whitespace-nowrap">
                          {log.session_id}
                        </td>
                        <td className="py-3 px-2 font-mono text-[11px] tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {formatTimestampShort(log.started_at)}
                        </td>
                        <td
                          title={callerLabel}
                          className="py-3 px-2 text-slate-800 dark:text-slate-200 max-w-[140px]"
                        >
                          <div className="truncate">{callerLabel}</div>
                          {log.call_source === 'sip' && (
                            <div className="text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                              SIP Call
                            </div>
                          )}
                          {log.call_source === 'exotel' && (
                            <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
                              Exotel
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-2 font-mono text-[11px] tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {formatDurationClock(log.duration_seconds)}
                        </td>
                        <td className="py-3 px-2 whitespace-nowrap">
                          <div className="flex flex-col items-start gap-1">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            {log.emergencyDetected && (
                              <span
                                data-testid={`emergency-badge-${log.session_id}`}
                                title={
                                  log.emergencyPhrase
                                    ? `Emergency (${formatEmergencyCategory(log.emergencyCategory)}): "${log.emergencyPhrase}"`
                                    : formatEmergencyCategory(log.emergencyCategory)
                                }
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-red-600/20 text-red-700 dark:text-red-300 border border-red-500/45"
                              >
                                <AlertTriangle
                                  className="w-3 h-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>
                                  Emergency · {formatEmergencyCategory(log.emergencyCategory)}
                                </span>
                              </span>
                            )}
                            {log.recording_objection && (
                              <span
                                title={log.recording_objection_note || undefined}
                                className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                              >
                                <AlertTriangle
                                  className="w-3 h-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>Recording objection noted</span>
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-2 font-mono text-[11px] whitespace-nowrap">
                          {log.matched_booking_id ? (
                            <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                              {log.matched_booking_id}
                            </span>
                          ) : (
                            <span className="text-slate-500 dark:text-slate-400">
                              No booking
                            </span>
                          )}
                        </td>
                        <td className="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedSessionId(log.session_id);
                              onSelectCallTranscript(log, rowBooking);
                            }}
                            aria-label={`View full transcript for ${log.session_id}`}
                            className="p-1.5 rounded-lg btn-secondary-glass inline-flex items-center justify-center"
                          >
                            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Right Panel: Call Details & Captured Fields */}
        <aside
          aria-label="Call Details"
          className="glass-panel-elevated rounded-[22px] p-5 sm:p-6 xl:col-span-4 space-y-4"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Call Details
              </h3>
              <p className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                {selectedLog ? selectedLog.session_id : 'Select a call row'}
              </p>
            </div>
            {selectedMeta && (
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border ${selectedMeta.badgeClass}`}
              >
                {selectedMeta.label}
              </span>
            )}
          </div>

          {!selectedLog ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-8 text-center">
              Click any call log on the left to inspect its captured details and
              full transcript.
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                <span>{formatTimestampShort(selectedLog.started_at)}</span>
                <span>{formatDurationClock(selectedLog.duration_seconds)}</span>
              </div>

              <dl className="space-y-2.5 text-xs sm:text-sm pt-2 border-t border-slate-900/8 dark:border-white/8">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Name</dt>
                  <dd className="font-medium text-right text-slate-950 dark:text-white truncate">
                    {resolvedName || '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Age</dt>
                  <dd className="font-mono font-medium text-right text-slate-950 dark:text-white">
                    {resolvedAge ? `${resolvedAge} yrs` : '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Phone</dt>
                  <dd className="font-mono font-medium text-right text-slate-950 dark:text-white">
                    {resolvedPhone || '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Problem / Service
                  </dt>
                  <dd className="font-medium text-right text-slate-950 dark:text-white truncate max-w-[190px]">
                    {resolvedService || '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Doctor</dt>
                  <dd className="font-medium text-right text-slate-950 dark:text-white truncate">
                    {resolvedDoctor || '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Date &amp; Time
                  </dt>
                  <dd className="font-mono font-medium text-right text-slate-950 dark:text-white">
                    {resolvedDate || resolvedTime
                      ? `${resolvedDate || '—'} ${resolvedTime || ''}`.trim()
                      : '—'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">Booking</dt>
                  <dd className="font-mono font-medium text-right text-slate-950 dark:text-white">
                    {selectedLog.matched_booking_id || 'No booking'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Transcript Turns
                  </dt>
                  <dd className="font-mono font-medium text-right text-slate-950 dark:text-white">
                    {selectedTranscriptEntries.length > 0
                      ? selectedTranscriptEntries.length
                      : selectedLog.transcript_count}
                  </dd>
                </div>
              </dl>

              {selectedLog.emergencyDetected && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-600/15 border border-red-500/40 text-xs text-red-800 dark:text-red-200 space-y-1"
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Emergency Detected — {formatEmergencyCategory(selectedLog.emergencyCategory)}
                    </span>
                  </div>
                  {selectedLog.emergencyPhrase && (
                    <div className="opacity-90">
                      Matched phrase: &ldquo;{selectedLog.emergencyPhrase}&rdquo;
                    </div>
                  )}
                  <div className="text-[11px] opacity-80">
                    Emergency guidance was spoken immediately. Manual staff follow-up recommended.
                  </div>
                </div>
              )}

              {selectedLog.recording_objection && (
                <div className="p-3 rounded-xl bg-amber-500/12 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200">
                  <div className="font-semibold">Recording objection noted</div>
                  {selectedLog.recording_objection_note && (
                    <div className="mt-1 opacity-90">
                      {selectedLog.recording_objection_note}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                data-testid="view-full-transcript-btn"
                onClick={() =>
                  onSelectCallTranscript(selectedLog, linkedBooking)
                }
                className="btn-primary-glass w-full py-3 px-4 rounded-xl text-xs font-semibold"
              >
                View Full Transcript
                {selectedLog.matched_booking_id
                  ? ` (${selectedLog.matched_booking_id})`
                  : selectedLog.session_id
                    ? ` (${selectedLog.session_id})`
                    : ''}
              </button>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
