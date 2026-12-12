import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  FileText,
  RefreshCw,
} from 'lucide-react';
import type {
  BookingRecord,
  CallCostSummary,
  CallLogRecord,
} from '../../../shared/types';
import {
  computeCallLogAggregates,
  computeTotalTokens,
  formatDurationClock,
  formatDurationCompact,
  formatInr,
  formatTimeOnly,
  formatTimestampShort,
  getTodayIso,
} from '../../utils/portalMetrics';

interface CallLogsScreenProps {
  callLogs: CallLogRecord[];
  costSummary: CallCostSummary;
  appointments: BookingRecord[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onSelectTranscript: (booking: BookingRecord) => void;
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
  error: {
    label: 'Error',
    badgeClass:
      'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
  },
};

function formatTokens(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toLocaleString('en-IN');
}

export function CallLogsScreen({
  callLogs,
  costSummary,
  appointments,
  loading,
  onRefresh,
  onSelectTranscript,
}: CallLogsScreenProps) {
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [periodFilter, setPeriodFilter] = useState<'all' | 'today' | 'month'>(
    'all'
  );
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    callLogs[0]?.session_id ?? null
  );

  const uniqueModels = useMemo(() => {
    const set = new Set<string>();
    for (const log of callLogs) {
      if (log.model_name) set.add(log.model_name);
    }
    return Array.from(set);
  }, [callLogs]);

  const filteredLogs = useMemo(() => {
    const todayIso = getTodayIso();
    const monthPrefix = todayIso.slice(0, 7);
    return callLogs.filter((log) => {
      if (modelFilter !== 'all' && log.model_name !== modelFilter) return false;
      if (periodFilter === 'today') {
        const logDate = getTodayIso(new Date(log.started_at));
        if (logDate !== todayIso) return false;
      } else if (periodFilter === 'month') {
        const logDate = getTodayIso(new Date(log.started_at));
        if (!logDate.startsWith(monthPrefix)) return false;
      }
      return true;
    });
  }, [callLogs, modelFilter, periodFilter]);

  const aggregates = useMemo(
    () => computeCallLogAggregates(filteredLogs),
    [filteredLogs]
  );

  const selectedLog =
    filteredLogs.find((l) => l.session_id === selectedSessionId) ??
    filteredLogs[0] ??
    null;

  useEffect(() => {
    if (selectedLog && selectedLog.session_id !== selectedSessionId) {
      setSelectedSessionId(selectedLog.session_id);
    }
  }, [selectedLog, selectedSessionId]);

  const linkedBooking = useMemo(() => {
    if (!selectedLog?.matched_booking_id) return null;
    return (
      appointments.find((a) => a.id === selectedLog.matched_booking_id) ?? null
    );
  }, [appointments, selectedLog]);

  const totalTokens = selectedLog ? computeTotalTokens(selectedLog) : null;

  return (
    <div className="space-y-4">
      {/* Top KPI Summary Bar + Filter Strip */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
        <section
          aria-label="Call Logs Cost Summary"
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
              {aggregates.totalCalls}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              {aggregates.meteredCalls} metered
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Total Duration
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {formatDurationCompact(aggregates.totalDurationSeconds)}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              All logged audio
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Total Cost
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {formatInr(
                periodFilter === 'all' && modelFilter === 'all'
                  ? costSummary.total_cost_inr
                  : aggregates.totalCostInr
              )}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              Today: {formatInr(costSummary.today_cost_inr)}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Avg. Cost / Call
            </div>
            <div className="mt-1.5 text-2xl sm:text-3xl font-display font-bold font-mono tabular-nums text-slate-950 dark:text-white">
              {formatInr(aggregates.avgCostInr)}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              Real Gemini usage
            </div>
          </div>
        </section>

        <section
          aria-label="Call Logs Filters"
          className="glass-panel rounded-[22px] p-4 sm:p-5 xl:col-span-4 flex flex-wrap items-center justify-between gap-2.5"
        >
          <label htmlFor="logs-model-filter" className="sr-only">
            Filter by model
          </label>
          <select
            id="logs-model-filter"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
            className="glass-input flex-1 min-w-[120px] rounded-xl px-3 py-2 text-xs font-medium"
          >
            <option value="all">All Models</option>
            {uniqueModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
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

      {/* Main Split: Call Logs Table + Right Token Breakdown Panel */}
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
                  Completed Gemini Live calls will appear here automatically
                  with real token counts and cost in ₹.
                </p>
              </div>
            ) : (
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 pl-4 pr-2 whitespace-nowrap">
                      Call ID
                    </th>
                    <th className="py-3 px-2 whitespace-nowrap">Time</th>
                    <th className="py-3 px-2 whitespace-nowrap">Caller</th>
                    <th className="py-3 px-2 whitespace-nowrap">Duration</th>
                    <th className="py-3 px-2 whitespace-nowrap">Status</th>
                    <th className="py-3 px-2 whitespace-nowrap">Model</th>
                    <th className="py-3 px-2 text-right whitespace-nowrap">
                      Cost (₹)
                    </th>
                    <th className="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                      Actions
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
                          {formatTimeOnly(log.started_at)}
                        </td>
                        <td
                          title={log.patient_name || 'Inbound Caller'}
                          className="py-3 px-2 text-slate-800 dark:text-slate-200 max-w-[118px] truncate"
                        >
                          {log.patient_name || 'Inbound Caller'}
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
                        <td
                          title={log.model_name || undefined}
                          className="py-3 px-2 font-mono text-[11px] text-slate-600 dark:text-slate-400 max-w-[120px] truncate"
                        >
                          {log.model_name || '—'}
                        </td>
                        <td className="py-3 px-2 text-right font-mono font-semibold tabular-nums text-slate-950 dark:text-white whitespace-nowrap">
                          {formatInr(log.gemini_cost_inr)}
                        </td>
                        <td className="py-3 pl-2 pr-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedSessionId(log.session_id);
                            }}
                            aria-label={`Inspect token breakdown for ${log.session_id}`}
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

        {/* Right Panel: Token Breakdown */}
        <aside
          aria-label="Token Breakdown"
          className="glass-panel-elevated rounded-[22px] p-5 sm:p-6 xl:col-span-4 space-y-4"
        >
          <div>
            <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white">
              Token Breakdown
            </h3>
            <p className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
              {selectedLog
                ? `(${selectedLog.session_id})`
                : 'Select a call row'}
            </p>
          </div>

          {!selectedLog ? (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-8 text-center">
              Click any call log on the left to inspect its Gemini Live token
              usage and cost breakdown.
            </p>
          ) : (
            <>
              <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                Started: {formatTimestampShort(selectedLog.started_at)}
              </div>

              <dl className="space-y-3 text-xs sm:text-sm pt-2 border-t border-slate-900/8 dark:border-white/8">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Audio Input Tokens
                  </dt>
                  <dd className="font-mono font-medium tabular-nums text-slate-950 dark:text-white">
                    {formatTokens(selectedLog.audio_input_tokens)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Audio Output Tokens
                  </dt>
                  <dd className="font-mono font-medium tabular-nums text-slate-950 dark:text-white">
                    {formatTokens(selectedLog.audio_output_tokens)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Text Input Tokens
                  </dt>
                  <dd className="font-mono font-medium tabular-nums text-slate-950 dark:text-white">
                    {formatTokens(selectedLog.text_input_tokens)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-600 dark:text-slate-400">
                    Text Output Tokens
                  </dt>
                  <dd className="font-mono font-medium tabular-nums text-slate-950 dark:text-white">
                    {formatTokens(selectedLog.text_output_tokens)}
                  </dd>
                </div>
              </dl>

              <div className="pt-3 border-t border-slate-900/10 dark:border-white/10 space-y-2.5">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-slate-700 dark:text-slate-300">
                    Total Tokens
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-slate-950 dark:text-white">
                    {formatTokens(totalTokens)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-base">
                  <span className="font-display font-semibold text-slate-900 dark:text-white">
                    Total Cost
                  </span>
                  <span className="font-mono font-bold tabular-nums text-slate-950 dark:text-white">
                    {formatInr(selectedLog.gemini_cost_inr)}
                  </span>
                </div>
              </div>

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

              {linkedBooking ? (
                <button
                  type="button"
                  onClick={() => onSelectTranscript(linkedBooking)}
                  className="btn-primary-glass w-full py-3 px-4 rounded-xl text-xs font-semibold"
                >
                  View Full Transcript ({linkedBooking.id})
                </button>
              ) : (
                <div className="glass-subsurface rounded-xl p-3 text-xs text-slate-500 dark:text-slate-400 text-center">
                  No linked booking transcript stored on this call log.
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
