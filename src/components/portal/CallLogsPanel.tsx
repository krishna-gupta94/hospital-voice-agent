import type { CallLogRecord } from '../../../shared/types';

interface CallLogsPanelProps {
  callLogs: CallLogRecord[];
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

const END_REASON_LABELS: Record<CallLogRecord['end_reason'], string> = {
  inactivity_timeout: 'Inactivity Timeout',
  max_duration: 'Max Duration',
  closing_clear_goodbye: 'Completed (Goodbye)',
  closing_silence_timeout: 'Completed (Auto-Close)',
  caller_ended: 'Caller Hung Up',
  transport_closed: 'Disconnected',
  gemini_closed: 'Session Closed',
  in_progress: 'In Progress',
  connection_lost: 'Connection Lost',
  server_restart: 'Server Restart',
  error: 'Error',
};

export function CallLogsPanel({ callLogs }: CallLogsPanelProps) {
  return (
    <div className="space-y-5">
      <section
        aria-label="Call Logs History"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Call Logs
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              Every call logged with date/time, duration, status, captured
              fields, and full transcript.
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
                duration, status, and transcript.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  <th className="py-3 px-4">Call &amp; Time</th>
                  <th className="py-3 px-4">Caller</th>
                  <th className="py-3 px-4">Duration</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Booking</th>
                  <th className="py-3 px-4 text-right">Transcript Turns</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {callLogs.map((log, idx) => {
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
                          {log.patient_name ||
                            log.captured_details?.name ||
                            'Unidentified caller'}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {log.mode === 'followup'
                            ? 'No-Show Follow-Up'
                            : log.call_source === 'sip'
                              ? 'Inbound Call (SIP)'
                              : log.call_source === 'exotel'
                                ? 'Inbound Call (Exotel)'
                                : 'Inbound Call'}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 align-top font-mono text-slate-800 tabular-nums whitespace-nowrap">
                        {formatDuration(log.duration_seconds)}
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
                      <td className="py-3.5 px-4 align-top font-mono text-slate-700">
                        {log.matched_booking_id || 'No booking'}
                      </td>
                      <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {log.full_transcript?.length ?? log.transcript_count}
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
