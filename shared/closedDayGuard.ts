import type {
  BookingRecord,
  ClosedDayEntry,
  DoctorRecord,
  HospitalSettings,
} from './types.ts';

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Normalize a doctor code (e.g. "1" -> "01", "01" -> "01") for reliable leave matching. */
export function normalizeDoctorCode(raw: string | null | undefined): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (Number.isFinite(n) && n > 0) {
      return String(n).padStart(2, '0');
    }
  }
  return trimmed.toUpperCase();
}

/** Validate, sanitize, deduplicate, and chronologically sort a closedDays list. */
export function sanitizeClosedDays(raw: unknown): ClosedDayEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const cleaned: ClosedDayEntry[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const date = String(rec.date || '').trim();
    if (!ISO_DATE_RE.test(date)) continue;
    // Validate calendar date (reject e.g. 2026-02-31)
    const [y, m, d] = date.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      continue;
    }
    const doctorCode = normalizeDoctorCode(
      typeof rec.doctorCode === 'string' ? rec.doctorCode : ''
    );
    const reason = String(rec.reason || '').trim().slice(0, 160);
    const dedupKey = `${date}::${doctorCode}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const entry: ClosedDayEntry = { date };
    if (doctorCode) entry.doctorCode = doctorCode;
    if (reason) entry.reason = reason;
    cleaned.push(entry);
  }

  return cleaned.sort((a, b) => {
    const dc = a.date.localeCompare(b.date);
    if (dc !== 0) return dc;
    return (a.doctorCode || '').localeCompare(b.doctorCode || '');
  });
}

export function formatIsoDateLocal(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDaysToIsoDate(dateIso: string, deltaDays: number): string {
  if (!ISO_DATE_RE.test(dateIso)) return dateIso;
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Resolve a doctor's canonical code by name or code string from the doctor directory. */
export function resolveDoctorCodeFromDirectory(
  doctors: readonly DoctorRecord[],
  doctorNameOrCode?: string | null
): string {
  const raw = String(doctorNameOrCode || '').trim();
  if (!raw) return '';
  const normRawCode = normalizeDoctorCode(raw);
  const byCode = doctors.find(
    (d) => d.code && normalizeDoctorCode(d.code) === normRawCode
  );
  if (byCode?.code) return normalizeDoctorCode(byCode.code);

  const normName = (s: string) =>
    s
      .toLowerCase()
      .replace(/^dr\.?\s*/i, '')
      .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
      .trim();
  const target = normName(raw);
  if (!target) return '';

  const exact = doctors.find((d) => normName(d.doctor_name) === target);
  if (exact?.code) return normalizeDoctorCode(exact.code);

  const partial = doctors.find((d) => {
    const dn = normName(d.doctor_name);
    return dn && (dn.includes(target) || target.includes(dn));
  });
  return partial?.code ? normalizeDoctorCode(partial.code) : '';
}

export interface ClosedDayCheckResult {
  closed: boolean;
  scope: 'hospital' | 'doctor' | null;
  entry: ClosedDayEntry | null;
}

/**
 * Checks whether a date (YYYY-MM-DD) is closed hospital-wide or for a specific doctorCode.
 * A whole-hospital closure always takes precedence over doctor-specific leave.
 */
export function isDateClosed(
  dateIso: string,
  closedDays: readonly ClosedDayEntry[] | undefined,
  doctorCode?: string | null
): ClosedDayCheckResult {
  const targetDate = String(dateIso || '').trim();
  if (!ISO_DATE_RE.test(targetDate) || !Array.isArray(closedDays) || closedDays.length === 0) {
    return { closed: false, scope: null, entry: null };
  }

  // Whole-hospital closure first
  const hospitalEntry = closedDays.find(
    (e) => e.date === targetDate && !normalizeDoctorCode(e.doctorCode)
  );
  if (hospitalEntry) {
    return { closed: true, scope: 'hospital', entry: hospitalEntry };
  }

  // Per-doctor leave
  const normDoc = normalizeDoctorCode(doctorCode);
  if (normDoc) {
    const doctorEntry = closedDays.find(
      (e) =>
        e.date === targetDate &&
        normalizeDoctorCode(e.doctorCode) === normDoc
    );
    if (doctorEntry) {
      return { closed: true, scope: 'doctor', entry: doctorEntry };
    }
  }

  return { closed: false, scope: null, entry: null };
}

/**
 * Find the next open ISO date (`YYYY-MM-DD`) strictly after `afterDateIso`
 * (or starting at `afterDateIso` when `inclusive = true`).
 */
export function findNextOpenDate(
  afterDateIso: string,
  closedDays: readonly ClosedDayEntry[] | undefined,
  doctorCode?: string | null,
  options?: { inclusive?: boolean; maxLookaheadDays?: number }
): string {
  const maxDays = options?.maxLookaheadDays ?? 60;
  const startOffset = options?.inclusive ? 0 : 1;
  for (let i = startOffset; i <= maxDays; i += 1) {
    const candidate = addDaysToIsoDate(afterDateIso, i);
    if (!isDateClosed(candidate, closedDays, doctorCode).closed) {
      return candidate;
    }
  }
  return addDaysToIsoDate(afterDateIso, maxDays + 1);
}

const MONTH_NAMES_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function formatReadableDateSimple(dateIso: string): string {
  if (!ISO_DATE_RE.test(dateIso)) return dateIso;
  const [, m, d] = dateIso.split('-').map(Number);
  return `${d} ${MONTH_NAMES_EN[m - 1] ?? ''}`.trim();
}

/**
 * Natural day word relative to `now`:
 * - Hindi: "आज", "कल", "परसों", or "24 December"
 * - English: "today", "tomorrow", "day after tomorrow", or "24 December"
 */
export function formatRelativeDayWord(
  dateIso: string,
  language: 'hindi' | 'english',
  now: Date = new Date()
): string {
  const todayIso = formatIsoDateLocal(now);
  const tomorrowIso = addDaysToIsoDate(todayIso, 1);
  const dayAfterIso = addDaysToIsoDate(todayIso, 2);

  if (language === 'hindi') {
    if (dateIso === todayIso) return 'आज';
    if (dateIso === tomorrowIso) return 'कल';
    if (dateIso === dayAfterIso) return 'परसों';
    return formatReadableDateSimple(dateIso);
  }
  if (dateIso === todayIso) return 'today';
  if (dateIso === tomorrowIso) return 'tomorrow';
  if (dateIso === dayAfterIso) return 'day after tomorrow';
  return formatReadableDateSimple(dateIso);
}

/**
 * Build the plain spoken closed-day / doctor-leave message offering the next open day.
 * Example (hospital closed tomorrow, open day-after):
 * "कल अस्पताल बंद है। क्या मैं परसों का समय दे दूँ?"
 */
export function buildClosedDaySpokenMessage(params: {
  closedDateIso: string;
  nextOpenDateIso: string;
  scope: 'hospital' | 'doctor';
  doctorName?: string;
  reason?: string;
  alternativeDoctorName?: string;
  language?: 'hindi' | 'english';
  now?: Date;
}): string {
  const lang = params.language ?? 'hindi';
  const now = params.now ?? new Date();
  const closedWord = formatRelativeDayWord(params.closedDateIso, lang, now);
  const nextWord = formatRelativeDayWord(params.nextOpenDateIso, lang, now);
  const cleanReason = String(params.reason || '').trim();
  const cleanDoc = String(params.doctorName || '').trim() || 'Doctor';
  const cleanAlt = String(params.alternativeDoctorName || '').trim();

  if (lang === 'english') {
    if (params.scope === 'hospital') {
      const reasonSuffix = cleanReason ? ` (${cleanReason})` : '';
      return `The hospital is closed ${closedWord}${reasonSuffix}. Shall I book ${nextWord} instead?`;
    }
    const base = `${cleanDoc} is not available ${closedWord}${cleanReason ? ` (${cleanReason})` : ''}. Shall I book ${nextWord} instead?`;
    return cleanAlt
      ? `${base} If you need to be seen ${closedWord}, ${cleanAlt} is available.`
      : base;
  }

  if (params.scope === 'hospital') {
    const reasonSuffix = cleanReason ? ` (${cleanReason})` : '';
    return `${closedWord} अस्पताल बंद है${reasonSuffix}। क्या मैं ${nextWord} का समय दे दूँ?`;
  }
  const base = `${cleanDoc} ${closedWord} उपलब्ध नहीं हैं${cleanReason ? ` (${cleanReason})` : ''}। क्या मैं ${nextWord} का समय दे दूँ?`;
  return cleanAlt
    ? `${base} अगर आप ${closedWord} दिखाना चाहते हैं, तो ${cleanAlt} उपलब्ध हैं।`
    : base;
}

/**
 * Evaluate whether an existing appointment falls on a hospital-closed day or doctor-leave day.
 * Used in the admin panel to flag affected appointments WITHOUT ever auto-cancelling them.
 */
export function resolveClosedDayForAppointment(
  appt: Pick<BookingRecord, 'appointment_date' | 'doctor_name'>,
  settings: Pick<HospitalSettings, 'closedDays'> | undefined,
  doctors: readonly DoctorRecord[]
): ClosedDayCheckResult {
  const closedDays = settings?.closedDays;
  if (!Array.isArray(closedDays) || closedDays.length === 0) {
    return { closed: false, scope: null, entry: null };
  }
  const doctorCode = resolveDoctorCodeFromDirectory(doctors, appt.doctor_name);
  return isDateClosed(appt.appointment_date, closedDays, doctorCode);
}
