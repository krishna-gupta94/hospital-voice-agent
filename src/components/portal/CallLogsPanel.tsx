import type { CallCostSummary, CallLogRecord } from '../../../shared/types';
import { CallCostSummaryBar, formatInr } from './CallCostSummaryBar';

interface CallLogsPanelProps {
  callLogs: CallLogRecord[];
  costSummary: CallCostSummary;
}

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatTokens(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toLocaleString('en-IN');
}

const END_REASON_LABELS: Record<CallLogRecord['end_reason'], string> = {
  inactivity_timeout: 'Inactivity Timeout',
  max_duration: 'Max Duration',
  closing_clear_goodbye: 'Completed (Goodbye)',
  closing_silence_timeout: 'Completed (Auto-Close)',
  caller_ended: 'Caller Hung Up',
  transport_closed: 'Disconnected',
  gemini_closed: 'Session Closed',
  error: 'Error',
};

export function CallLogsPanel({ callLogs, costSummary }: CallLogsPanelProps) {
  return (
    <div className="space-y-5">
      <CallCostSummaryBar summary={costSummary} />

      <section
        aria-label="Per-Call Gemini Live Cost History"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Call Logs &amp; Per-Call Gemini Live Cost
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              Real audio and text token usage captured from Gemini Live{' '}
              <code className="font-mono">usageMetadata</code> in MongoDB{' '}
              <code className="font-mono">call_logs</code>.
            </p>
          </div>
          <span className="text-xs text-slate-500 tabular-nums">
            {callLogs.length} record{callLogs.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="overflow-x-auto">
          {callLogs.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm font-medium text-slate-700">
                No completed calls logged yet
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Completed voice calls will appear here automatically with
                duration, audio/text token counts, and Gemini Live cost in ₹.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  <th className="py-3 px-4">Call &amp; Time</th>
                  <th className="py-3 px-4">Patient / Model</th>
                  <th className="py-3 px-4">Duration</th>
                  <th className="py-3 px-4 text-right">Audio In</th>
                  <th className="py-3 px-4 text-right">Audio Out</th>
                  <th className="py-3 px-4 text-right">Text In / Out</th>
                  <th className="py-3 px-4">End Reason</th>
                  <th className="py-3 px-4 text-right">Gemini Cost (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {callLogs.map((log, idx) => {
                  const hasUsage =
                    typeof log.gemini_cost_inr === 'number' &&
                    Number.isFinite(log.gemini_cost_inr);
                  const rowKey = `${log.session_id || 'call'}-${idx}`;

                  return (
                    <tr
                      key={rowKey}
                      className="hover:bg-slate-50/70 transition-colors"
                    >
                      <td className="py-3.5 px-4 align-top">
                        <span className="font-mono font-medium text-slate-900">
                          {log.session_id}
                        </span>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {formatDateTime(log.started_at)}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 align-top">
                        <div className="font-medium text-slate-900">
                          {log.patient_name || 'Unidentified caller'}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {log.mode === 'followup'
                            ? 'No-Show Follow-Up'
                            : 'Inbound Call'}
                          {log.model_name ? ` · ${log.model_name}` : ''}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 align-top font-mono text-slate-800 tabular-nums whitespace-nowrap">
                        {formatDuration(log.duration_seconds)}
                      </td>
                      <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {formatTokens(log.audio_input_tokens)}
                      </td>
                      <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {formatTokens(log.audio_output_tokens)}
                      </td>
                      <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {formatTokens(log.text_input_tokens)} /{' '}
                        {formatTokens(log.text_output_tokens)}
                      </td>
                      <td className="py-3.5 px-4 align-top text-slate-700">
                        <div>
                          {END_REASON_LABELS[log.end_reason] ?? log.end_reason}
                        </div>
                        {log.recording_objection && (
                          <div
                            className="mt-1 text-[11px] font-medium text-amber-800"
                            title={log.recording_objection_note || undefined}
                          >
                            Recording objection noted
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 align-top text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                        <span
                          className={
                            hasUsage ? 'text-teal-800' : 'text-slate-400'
                          }
                        >
                          {formatInr(log.gemini_cost_inr)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
