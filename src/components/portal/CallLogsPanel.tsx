import { Fragment, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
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

function getEffectiveInputTokens(log: CallLogRecord): number | null {
  if (typeof log.input_tokens === 'number') return log.input_tokens;
  if (typeof log.text_input_tokens === 'number') return log.text_input_tokens;
  return null;
}

function getEffectiveOutputTokens(log: CallLogRecord): number | null {
  if (typeof log.output_tokens === 'number') return log.output_tokens;
  if (typeof log.text_output_tokens === 'number') return log.text_output_tokens;
  return null;
}

function getEffectiveCostInr(log: CallLogRecord): number | null {
  if (typeof log.brain_cost_inr === 'number') return log.brain_cost_inr;
  if (typeof log.gemini_cost_inr === 'number') return log.gemini_cost_inr;
  return null;
}

function getEffectiveNeurons(log: CallLogRecord): number | null {
  if (typeof log.neurons_used === 'number' && Number.isFinite(log.neurons_used)) {
    return Math.round(log.neurons_used);
  }
  return null;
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
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(
    null
  );

  const toggleExpand = (sessionId: string) => {
    setExpandedSessionId((prev) => (prev === sessionId ? null : sessionId));
  };

  return (
    <div className="space-y-5">
      <CallCostSummaryBar summary={costSummary} />

      <section
        aria-label="Per-Call Brain API Cost History"
        className="bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Call Logs &amp; Per-Call Brain API Cost
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              Real token usage captured from every Brain API response in MongoDB{' '}
              <code className="font-mono">call_logs</code>. Self-hosted STT
              (faster-whisper) &amp; TTS (Kokoro) cost ₹0. Click any call to
              inspect per-turn token &amp; Neuron usage.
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
                duration, input/output tokens, Neurons, per-turn usage, and API
                cost in ₹.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                  <th className="py-3 px-4">Call &amp; Time</th>
                  <th className="py-3 px-4">Patient / Model</th>
                  <th className="py-3 px-4">Duration</th>
                  <th className="py-3 px-4 text-right">Input Tokens</th>
                  <th className="py-3 px-4 text-right">Output Tokens</th>
                  <th className="py-3 px-4 text-right">Neurons</th>
                  <th className="py-3 px-4">End Reason</th>
                  <th className="py-3 px-4 text-right">API Cost (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {callLogs.map((log, idx) => {
                  const inputTokens = getEffectiveInputTokens(log);
                  const outputTokens = getEffectiveOutputTokens(log);
                  const neuronsUsed = getEffectiveNeurons(log);
                  const costInr = getEffectiveCostInr(log);
                  const hasUsage = costInr !== null;
                  const isTest = Boolean(
                    log.is_test_provider || log.llm_provider === 'nvidia-test'
                  );
                  const perTurn = log.per_turn_usage ?? [];
                  const rowKey = `${log.session_id || 'call'}-${idx}`;
                  const isExpanded = expandedSessionId === rowKey;

                  return (
                    <Fragment key={rowKey}>
                      <tr
                        onClick={() => toggleExpand(rowKey)}
                        className="hover:bg-slate-50/70 transition-colors cursor-pointer"
                      >
                        <td className="py-3.5 px-4 align-top">
                          <div className="flex items-center gap-1.5">
                            {isExpanded ? (
                              <ChevronDown
                                className="w-3.5 h-3.5 text-slate-500 shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronRight
                                className="w-3.5 h-3.5 text-slate-400 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span className="font-mono font-medium text-slate-900">
                              {log.session_id}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 pl-5">
                            {formatDateTime(log.started_at)}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-top">
                          <div className="font-medium text-slate-900 flex flex-wrap items-center gap-1.5">
                            <span>
                              {log.patient_name || 'Unidentified caller'}
                            </span>
                            {isTest && (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-amber-100 text-amber-900 rounded">
                                TEST
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {log.mode === 'followup'
                              ? 'No-Show Follow-Up'
                              : 'Inbound Call'}
                            {log.model_name ? ` · ${log.model_name}` : ''}
                            {perTurn.length > 0
                              ? ` · ${perTurn.length} turn${perTurn.length === 1 ? '' : 's'}`
                              : ''}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-top font-mono text-slate-800 tabular-nums whitespace-nowrap">
                          {formatDuration(log.duration_seconds)}
                        </td>
                        <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {formatTokens(inputTokens)}
                        </td>
                        <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {formatTokens(outputTokens)}
                        </td>
                        <td className="py-3.5 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {formatTokens(neuronsUsed)}
                        </td>
                        <td className="py-3.5 px-4 align-top text-slate-700">
                          {END_REASON_LABELS[log.end_reason] ?? log.end_reason}
                        </td>
                        <td className="py-3.5 px-4 align-top text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                          <span
                            className={
                              isTest
                                ? 'text-amber-800'
                                : hasUsage
                                  ? 'text-teal-800'
                                  : 'text-slate-400'
                            }
                          >
                            {isTest ? '₹0.00' : formatInr(costInr)}
                          </span>
                          {isTest && (
                            <span className="block text-[10px] font-sans font-medium text-amber-700">
                              TEST (nvidia-test)
                            </span>
                          )}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50/80">
                          <td colSpan={8} className="px-6 py-4">
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="font-semibold text-slate-800">
                                  Per-Turn Brain API Usage ({log.session_id})
                                </div>
                                <div className="text-[11px] text-slate-600 flex flex-wrap items-center gap-3 font-mono tabular-nums">
                                  <span>
                                    Provider:{' '}
                                    {log.llm_provider || 'deepinfra'}
                                  </span>
                                  {neuronsUsed !== null && (
                                    <span>
                                      Neurons: {formatTokens(neuronsUsed)}
                                    </span>
                                  )}
                                  <span>STT (faster-whisper): ₹0.00</span>
                                  <span>TTS (Kokoro-82M): ₹0.00</span>
                                  <span>
                                    Brain API:{' '}
                                    {isTest
                                      ? '₹0.00 (TEST)'
                                      : formatInr(costInr)}
                                  </span>
                                </div>
                              </div>

                              {perTurn.length === 0 ? (
                                <p className="text-xs text-slate-500">
                                  No per-turn Brain API token breakdown recorded
                                  for this call.
                                </p>
                              ) : (
                                <div className="overflow-x-auto border border-slate-200 rounded-lg bg-white">
                                  <table className="w-full text-left border-collapse text-xs">
                                    <thead>
                                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                                        <th className="py-2 px-3">Turn</th>
                                        <th className="py-2 px-3">Model</th>
                                        <th className="py-2 px-3 text-right">
                                          Input Tokens
                                        </th>
                                        <th className="py-2 px-3 text-right">
                                          Output Tokens
                                        </th>
                                        <th className="py-2 px-3 text-right">
                                          Total Tokens
                                        </th>
                                        <th className="py-2 px-3 text-right">
                                          Neurons
                                        </th>
                                        <th className="py-2 px-3 text-right">
                                          Latency
                                        </th>
                                        <th className="py-2 px-3 text-right">
                                          Turn Cost (₹)
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                                      {perTurn.map((turn) => (
                                        <tr key={turn.turn_index}>
                                          <td className="py-2 px-3 text-slate-700">
                                            #{turn.turn_index}
                                          </td>
                                          <td className="py-2 px-3 font-sans text-slate-600">
                                            {turn.model || log.model_name}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-700">
                                            {formatTokens(turn.prompt_tokens)}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-700">
                                            {formatTokens(
                                              turn.completion_tokens
                                            )}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-900">
                                            {formatTokens(turn.total_tokens)}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-700">
                                            {formatTokens(turn.neurons_used)}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-600">
                                            {turn.latency_ms !== null
                                              ? `${turn.latency_ms}ms`
                                              : '—'}
                                          </td>
                                          <td className="py-2 px-3 text-right font-semibold text-teal-800">
                                            {isTest
                                              ? '₹0.00'
                                              : `₹${turn.cost_inr.toFixed(4)}`}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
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
