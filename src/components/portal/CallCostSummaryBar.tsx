import { IndianRupee } from 'lucide-react';
import type { CallCostSummary } from '../../../shared/types';

interface CallCostSummaryBarProps {
  summary: CallCostSummary;
  onOpenCallLogs?: () => void;
}

export function formatInr(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `₹${value.toFixed(2)}`;
}

export function CallCostSummaryBar({
  summary,
  onOpenCallLogs,
}: CallCostSummaryBarProps) {
  return (
    <section
      aria-label="Gemini Live Call Cost Summary"
      className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <IndianRupee
            className="w-4 h-4 text-teal-700 shrink-0"
            aria-hidden="true"
          />
          <h2 className="text-sm font-semibold text-slate-900">
            Gemini Live Call Cost Summary
          </h2>
        </div>
        {onOpenCallLogs && (
          <button
            type="button"
            onClick={onOpenCallLogs}
            className="text-xs font-medium text-teal-800 hover:text-teal-950 underline underline-offset-2"
          >
            View per-call breakdown ({summary.total_calls})
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <p className="text-xs font-medium text-slate-600">
            Today&apos;s Gemini Cost
          </p>
          <p
            data-testid="summary-today-cost"
            className="mt-1 text-xl font-semibold text-teal-800 tabular-nums"
          >
            {formatInr(summary.today_cost_inr)}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {summary.today_calls} call{summary.today_calls === 1 ? '' : 's'} today
          </p>
        </div>

        <div className="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <p className="text-xs font-medium text-slate-600">
            This Month&apos;s Total
          </p>
          <p
            data-testid="summary-month-cost"
            className="mt-1 text-xl font-semibold text-slate-900 tabular-nums"
          >
            {formatInr(summary.month_cost_inr)}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {summary.month_calls} call{summary.month_calls === 1 ? '' : 's'} this
            month
          </p>
        </div>

        <div className="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <p className="text-xs font-medium text-slate-600">Total Calls</p>
          <p
            data-testid="summary-total-calls"
            className="mt-1 text-xl font-semibold text-slate-900 tabular-nums"
          >
            {summary.total_calls}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {summary.total_metered_calls} with real usage metadata
          </p>
        </div>

        <div className="rounded-lg bg-slate-50 border border-slate-100 p-3">
          <p className="text-xs font-medium text-slate-600">
            Avg Cost / Call
          </p>
          <p
            data-testid="summary-avg-cost"
            className="mt-1 text-xl font-semibold text-slate-900 tabular-nums"
          >
            {formatInr(summary.avg_cost_per_call_inr)}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Real Gemini Live usage only
          </p>
        </div>
      </div>
    </section>
  );
}
