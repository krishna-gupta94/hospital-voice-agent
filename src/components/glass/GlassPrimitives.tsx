import type { BookingStatus } from '../../../shared/types';
import { getInitials, statusDisplayLabel } from '../../utils/portalMetrics';

export function BrandWaveformEmblem({
  size = 'md',
  active = false,
}: {
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
}) {
  const dims =
    size === 'lg'
      ? 'w-16 h-16'
      : size === 'sm'
        ? 'w-9 h-9'
        : 'w-11 h-11';
  const barHeights =
    size === 'lg'
      ? [10, 20, 32, 22, 38, 26, 14]
      : size === 'sm'
        ? [6, 11, 18, 13, 20, 13, 8]
        : [8, 14, 22, 16, 26, 17, 10];

  return (
    <div
      className={`${dims} rounded-full relative flex items-center justify-center shrink-0 border border-white/25 dark:border-white/20`}
      style={{
        background:
          'radial-gradient(circle at 35% 30%, rgba(124,92,255,0.92), rgba(59,130,246,0.68) 65%, rgba(15,23,42,0.88) 100%)',
        boxShadow: active
          ? '0 0 28px rgba(124, 92, 255, 0.55), inset 0 1px 1px rgba(255,255,255,0.45)'
          : '0 8px 22px -6px rgba(99, 102, 241, 0.45), inset 0 1px 1px rgba(255,255,255,0.38)',
      }}
      aria-hidden="true"
    >
      <div className="flex items-center gap-[2.5px]">
        {barHeights.map((h, i) => (
          <span
            key={i}
            className={`w-[2.5px] rounded-full bg-white ${active ? 'wave-bar-live' : ''}`}
            style={{
              height: `${h}px`,
              animationDelay: active ? `${i * 110}ms` : undefined,
            }}
          />
        ))}
      </div>
    </div>
  );
}

const WAVE_WEIGHTS = [
  0.18, 0.28, 0.42, 0.65, 0.88, 0.52, 0.96, 0.72, 0.46, 0.84, 0.98, 0.64,
  0.48, 0.78, 0.54, 0.34, 0.62, 0.92, 0.7, 0.44, 0.82, 0.58, 0.36, 0.24,
];

export function WaveformVisualizer({
  isLive,
  inputLevel = 0,
  barCount = 24,
  height = 36,
}: {
  isLive: boolean;
  inputLevel?: number;
  barCount?: number;
  height?: number;
}) {
  const weights = WAVE_WEIGHTS.slice(0, barCount);

  return (
    <div
      className="flex items-center justify-center gap-[3px] select-none"
      style={{ height: `${height}px` }}
      aria-hidden="true"
      data-live={isLive ? 'true' : 'false'}
    >
      {weights.map((weight, idx) => {
        const dynamicScale = isLive
          ? Math.max(0.24, Math.min(1, weight * (0.65 + inputLevel * 0.75)))
          : 0.16;
        const colorClass = isLive
          ? idx % 3 === 0
            ? 'bg-violet-500 dark:bg-violet-400'
            : idx % 3 === 1
              ? 'bg-cyan-500 dark:bg-cyan-400'
              : 'bg-indigo-500 dark:bg-indigo-300'
          : 'bg-slate-400/50 dark:bg-white/20';

        return (
          <span
            key={idx}
            className={`w-[3px] rounded-full transition-colors duration-200 ${colorClass} ${
              isLive ? 'wave-bar-live' : ''
            }`}
            style={{
              height: `${Math.round(height * dynamicScale)}px`,
              animationDelay: isLive ? `${(idx % 8) * 95}ms` : undefined,
            }}
          />
        );
      })}
    </div>
  );
}

const STATUS_STYLES: Record<BookingStatus, string> = {
  completed:
    'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  booked:
    'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  rescheduled:
    'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
  no_show:
    'bg-orange-500/15 text-orange-800 dark:text-orange-300 border-orange-500/30',
  cancelled:
    'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
};

export function StatusBadge({ status }: { status: BookingStatus }) {
  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-medium border whitespace-nowrap ${STATUS_STYLES[status]}`}
    >
      {statusDisplayLabel(status)}
    </span>
  );
}

export function AvatarBadge({
  name,
  size = 'md',
}: {
  name: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const dims =
    size === 'lg'
      ? 'w-11 h-11 text-sm'
      : size === 'sm'
        ? 'w-7 h-7 text-[11px]'
        : 'w-9 h-9 text-xs';

  return (
    <div
      className={`${dims} rounded-full flex items-center justify-center font-display font-semibold shrink-0 bg-slate-900/8 dark:bg-white/10 text-slate-800 dark:text-white border border-slate-900/12 dark:border-white/15`}
      aria-hidden="true"
    >
      {getInitials(name)}
    </div>
  );
}
