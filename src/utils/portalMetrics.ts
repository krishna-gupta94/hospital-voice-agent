import type { BookingRecord, BookingStatus, CallLogRecord } from '../../shared/types';

export function getTodayIso(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatInr(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `₹${value.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatDurationCompact(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

export function formatDurationClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatReadableDate(isoDate: string): string {
  if (!isoDate) return '—';
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return isoDate;
  }
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function formatShortDate(isoDate: string): string {
  if (!isoDate) return '—';
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return isoDate;
  }
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
  });
}

export function formatTimestampShort(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatTimeOnly(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function computeDashboardStats(
  appointments: BookingRecord[],
  targetDateIso: string
) {
  const scoped = appointments.filter((a) => a.appointment_date === targetDateIso);
  const total = scoped.length;
  const completed = scoped.filter((a) => a.status === 'completed').length;
  const pending = scoped.filter(
    (a) => a.status === 'booked' || a.status === 'no_show'
  ).length;
  const rescheduled = scoped.filter((a) => a.status === 'rescheduled').length;
  const cancelled = scoped.filter((a) => a.status === 'cancelled').length;

  const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

  return {
    total,
    completed,
    pending,
    rescheduled,
    cancelled,
    completedPct: pct(completed),
    pendingPct: pct(pending),
    rescheduledPct: pct(rescheduled),
    scopedAppointments: scoped,
  };
}

export function computeCallLogAggregates(logs: CallLogRecord[]) {
  const totalCalls = logs.length;
  const totalDurationSeconds = logs.reduce(
    (acc, l) => acc + Math.max(0, Number(l.duration_seconds) || 0),
    0
  );
  let meteredCalls = 0;
  let totalCostInr = 0;
  for (const log of logs) {
    if (typeof log.gemini_cost_inr === 'number' && Number.isFinite(log.gemini_cost_inr)) {
      meteredCalls += 1;
      totalCostInr += log.gemini_cost_inr;
    }
  }
  const avgCostInr = meteredCalls > 0 ? totalCostInr / meteredCalls : null;
  return {
    totalCalls,
    totalDurationSeconds,
    totalCostInr,
    avgCostInr,
    meteredCalls,
  };
}

export function computeTotalTokens(log: CallLogRecord): number | null {
  const vals = [
    log.audio_input_tokens,
    log.audio_output_tokens,
    log.text_input_tokens,
    log.text_output_tokens,
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (vals.length === 0) return null;
  return vals.reduce((sum, v) => sum + v, 0);
}

export interface CalendarCell {
  iso: string;
  day: number;
  inCurrentMonth: boolean;
}

export function buildMonthCalendarGrid(year: number, monthIndex: number): CalendarCell[] {
  const firstDay = new Date(year, monthIndex, 1);
  const startWeekday = firstDay.getDay(); // 0 = Sun
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const prevMonthDays = new Date(year, monthIndex, 0).getDate();

  const cells: CalendarCell[] = [];

  const toIso = (y: number, mIdx: number, d: number) => {
    const dt = new Date(y, mIdx, d);
    return getTodayIso(dt);
  };

  for (let i = startWeekday - 1; i >= 0; i--) {
    const day = prevMonthDays - i;
    cells.push({
      iso: toIso(year, monthIndex - 1, day),
      day,
      inCurrentMonth: false,
    });
  }

  for (let day = 1; day <= daysInMonth; day++) {
    cells.push({
      iso: toIso(year, monthIndex, day),
      day,
      inCurrentMonth: true,
    });
  }

  let nextDay = 1;
  while (cells.length < 42) {
    cells.push({
      iso: toIso(year, monthIndex + 1, nextDay),
      day: nextDay,
      inCurrentMonth: false,
    });
    nextDay += 1;
  }

  return cells;
}

export function getNoShowStaffList(
  appointments: BookingRecord[],
  todayIso: string
): BookingRecord[] {
  return appointments.filter((a) => {
    if (a.status === 'no_show') return true;
    // Include past-date booked appointments that were never completed/cancelled
    if (a.status === 'booked' && a.appointment_date <= todayIso) return true;
    return false;
  });
}

export function getInitials(name: string): string {
  const clean = (name || '')
    .replace(/^(dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '')
    .trim();
  if (!clean) return 'NA';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function statusDisplayLabel(status: BookingStatus): string {
  switch (status) {
    case 'booked':
      return 'Pending';
    case 'completed':
      return 'Completed';
    case 'rescheduled':
      return 'Rescheduled';
    case 'no_show':
      return 'No Show';
    case 'cancelled':
      return 'Cancelled';
  }
}

export function sourceDisplayLabel(source: BookingRecord['source']): string {
  switch (source) {
    case 'agent_call':
      return 'Call';
    case 'sip_call':
      return 'SIP Call';
    case 'portal_manual':
      return 'Portal';
    case 'followup_call':
      return 'Follow-Up';
  }
}

export function normalizeTelHref(phone: string): string {
  const digits = (phone || '').replace(/[^\d+]/g, '');
  return digits ? `tel:${digits}` : '';
}
