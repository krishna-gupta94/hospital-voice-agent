import { IndianRupee } from 'lucide-react';
import type { CallCostSummary } from '../../../shared/types';

interface CallCostSummaryBarProps {
  summary: CallCostSummary;
  onOpenCallLogs?: () => void;
}

const DAILY_FREE_NEURONS = 10_000;

export function formatInr(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `₹${value.toFixed(2)}`;
}

export function formatNeurons(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  return Math.max(0, Math.round(value)).toLocaleString('en-IN');
}

export function CallCostSummaryBar({
  summary,
  onOpenCallLogs,
}: CallCostSummaryBarProps) {
  const todayNeurons = summary.today_neurons ?? 0;

  return (
    <section
      aria-label="Brain API Cost Summary"
      className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <IndianRupee
            className="w-4 h-4 text-teal-700 shrink-0"
            aria-hidden="true"
          />
          <h2 className="text-sm font-semibold text-slate-900">
            Brain API Cost Summary
          </h2>
          <span className="text-[11px] text-slate-500">
            · Self-hosted STT &amp; TTS: ₹0
          </span>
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
            Today&apos;s Brain Cost
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <p
              data-testid="summary-today-cost"
              className="text-xl font-semibold text-teal-800 tabular-nums"
            >
              {formatInr(summary.today_cost_inr)}
            </p>
            <p
              data-testid="summary-today-neurons"
              className="text-xs font-medium text-slate-600 tabular-nums"
              title="Cloudflare Workers AI Neurons used today against 10,000 free Neurons/day allowance"
            >
              {formatNeurons(todayNeurons)} / {DAILY_FREE_NEURONS.toLocaleString('en-IN')} Neurons
            </p>
          </div>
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
            {summary.total_metered_calls} with real API usage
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
            API cost only (STT/TTS ₹0)
          </p>
        </div>
      </div>
    </section>
  );
}
