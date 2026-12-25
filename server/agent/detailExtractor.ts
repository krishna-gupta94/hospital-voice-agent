import type { CollectedDetails } from '../../shared/types.ts';
import { parseHindiTime } from './hindiTimeParser.ts';

const DEVANAGARI_DIGIT_MAP: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

/**
 * Converts Devanagari digits, strips non-digit characters, and removes common
 * Indian leading country/trunk prefixes (+91 or leading 0) when >10 digits.
 */
export function normalizePhoneDigits(raw: string): string {
  const ascii = String(raw || '').replace(
    /[०-९]/g,
    (ch) => DEVANAGARI_DIGIT_MAP[ch] ?? ch
  );
  const digits = ascii.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

export function isValidPhone(raw: string): boolean {
  const digits = normalizePhoneDigits(raw);
  return digits.length === 10;
}

export function formatPhoneDisplay(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  if (digits.length === 10) {
    return `${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  return digits || raw.trim();
}

export const CLINIC_TIMEZONE = 'Asia/Kolkata';

export interface IstDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  weekday: string;
}

/**
 * Returns the calendar date parts (year, month 1..12, day 1..31, weekday)
 * for `now` in `Asia/Kolkata` regardless of host OS timezone.
 */
export function getIstDateParts(now: Date = new Date()): IstDateParts {
  const safeNow = Number.isNaN(now.getTime()) ? new Date() : now;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(safeNow);
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? safeNow.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? safeNow.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === 'day')?.value ?? safeNow.getUTCDate());
  const weekday = safeNow.toLocaleDateString('en-IN', {
    timeZone: CLINIC_TIMEZONE,
    weekday: 'long',
  });
  return { year, month, day, weekday };
}

/**
 * Formats an ISO calendar date (`YYYY-MM-DD`) into a clear spoken/readable form
 * like `"10 December 2026"` so the agent always reads back the exact resolved date.
 */
export function formatReadableCalendarDate(isoDate: string): string {
  const match = String(isoDate || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(isoDate || '').trim();
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, monthIdx, day));
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== monthIdx ||
    d.getUTCDate() !== day
  ) {
    return String(isoDate || '').trim();
  }
  return d.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/**
 * Formats an ISO calendar date (`YYYY-MM-DD`) with weekday and full year
 * like `"Thursday, 10 December 2026"` for spoken readbacks and confirmations.
 */
export function formatReadableCalendarDateWithWeekday(isoDate: string): string {
  const match = String(isoDate || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(isoDate || '').trim();
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, monthIdx, day));
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== monthIdx ||
    d.getUTCDate() !== day
  ) {
    return String(isoDate || '').trim();
  }
  return d.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/**
 * Verifies strict `YYYY-MM-DD` format AND real calendar validity (rejects symptom text,
 * freeform strings, hallucinated years, and impossible dates like `2026-02-31`).
 */
export function isValidRealIsoDate(isoDate: string): boolean {
  const match = String(isoDate || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  if (year < 2000 || year > 2100) return false;
  const d = new Date(Date.UTC(year, monthIdx, day));
  return (
    !Number.isNaN(d.getTime()) &&
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === monthIdx &&
    d.getUTCDate() === day
  );
}

/**
 * Verifies the value is a real `YYYY-MM-DD` calendar date and is NOT in the past
 * against `Asia/Kolkata` today (today or future is accepted; past dates and non-date strings are rejected).
 */
export function isValidFutureIsoDate(
  isoDate: string,
  now: Date = new Date()
): boolean {
  const trimmed = String(isoDate || '').trim();
  if (!isValidRealIsoDate(trimmed)) return false;
  const { todayIso } = formatRelativeDates(now);
  return trimmed >= todayIso;
}

export function isFullName(raw: string): boolean {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
  const parts = cleaned
    .split(' ')
    .filter((p) => p.replace(/[^a-zA-Z\p{L}\p{M}]/gu, '').length >= 2);
  return parts.length >= 1;
}

export function parseAge(raw: string | number): number | null {
  const match = String(raw ?? '').match(/\d{1,3}/);
  if (!match) return null;
  const num = Number(match[0]);
  if (!Number.isInteger(num) || num < 1 || num > 120) return null;
  return num;
}

export interface RelativeDateContext {
  todayIso: string;
  todayReadable: string;
  tomorrowIso: string;
  tomorrowReadable: string;
  dayAfterIso: string;
  dayAfterReadable: string;
}

export function formatRelativeDates(now: Date = new Date()): RelativeDateContext {
  const fmtIsoUtc = (d: Date): string => {
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const fmtReadableUtc = (d: Date): string =>
    d.toLocaleDateString('en-IN', {
      timeZone: 'UTC',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

  const ist = getIstDateParts(now);
  const today = new Date(Date.UTC(ist.year, ist.month - 1, ist.day));
  const tomorrow = new Date(Date.UTC(ist.year, ist.month - 1, ist.day + 1));
  const dayAfter = new Date(Date.UTC(ist.year, ist.month - 1, ist.day + 2));

  return {
    todayIso: fmtIsoUtc(today),
    todayReadable: fmtReadableUtc(today),
    tomorrowIso: fmtIsoUtc(tomorrow),
    tomorrowReadable: fmtReadableUtc(tomorrow),
    dayAfterIso: fmtIsoUtc(dayAfter),
    dayAfterReadable: fmtReadableUtc(dayAfter),
  };
}

export function mergeCollectedDetails(
  current: CollectedDetails,
  patch: Partial<CollectedDetails>
): CollectedDetails {
  const next: CollectedDetails = { ...current };

  if (patch.intent && patch.intent !== 'unknown') {
    next.intent = patch.intent;
  }
  if (typeof patch.name === 'string' && patch.name.trim()) {
    next.name = patch.name.trim();
  }
  if (patch.age !== undefined && patch.age !== null && String(patch.age).trim()) {
    next.age = String(patch.age).trim();
  }
  if (typeof patch.phone === 'string' && patch.phone.trim()) {
    const normalized = normalizePhoneDigits(patch.phone);
    next.phone =
      normalized.length >= 6 ? formatPhoneDisplay(normalized) : patch.phone.trim();
  }
  if (typeof patch.service === 'string' && patch.service.trim()) {
    next.service = patch.service.trim();
  }
  if (typeof patch.doctor_name === 'string' && patch.doctor_name.trim()) {
    next.doctor_name = patch.doctor_name.trim();
  }
  if (typeof patch.date === 'string' && patch.date.trim()) {
    next.date = patch.date.trim();
  }
  if (typeof patch.time === 'string' && patch.time.trim()) {
    next.time = patch.time.trim();
  }
  if (typeof patch.matchedBookingId === 'string' && patch.matchedBookingId.trim()) {
    next.matchedBookingId = patch.matchedBookingId.trim();
  }
  if (typeof patch.noShowReason === 'string' && patch.noShowReason.trim()) {
    next.noShowReason = patch.noShowReason.trim();
  }
  if (typeof patch.confirmed === 'boolean') {
    next.confirmed = patch.confirmed;
  }

  return next;
}

/**
 * Lightweight deterministic server-side extraction of patient details from a
 * finalized caller utterance so the receptionist UI & Admin Portal update live
 * without forcing Gemini to invoke `update_collected_details` on every turn.
 */
export function extractDetailsFromTurn(
  current: CollectedDetails,
  callerText: string,
  currentField: string
): Partial<CollectedDetails> {
  const text = String(callerText || '').trim();
  if (!text) return {};
  const patch: Partial<CollectedDetails> = {};

  if (current.intent === 'unknown') {
    if (/reschedule|badal|shift|change\s+(?:my\s+)?appointment/i.test(text)) {
      patch.intent = 'reschedule';
    } else if (/cancel|radd/i.test(text)) {
      patch.intent = 'cancel';
    } else if (/book|appointment|slot|milna|dikha/i.test(text)) {
      patch.intent = 'booking';
    }
  }

  // Phone: detect 10-digit Indian mobile numbers anywhere in speech
  const digitsOnly = normalizePhoneDigits(text);
  if (
    !current.phone &&
    (currentField === 'phone' || digitsOnly.length === 10) &&
    isValidPhone(digitsOnly)
  ) {
    patch.phone = formatPhoneDisplay(digitsOnly);
  }

  // Age: detect age when prompted or explicitly stated ("32 saal", "age 32", "32 years")
  if (!current.age) {
    const explicitAge = text.match(
      /(?:umar|umr|age(?:\s+is)?|i\s*am|main)\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:saal|years?|yrs?)\b/i
    );
    const candidateAge = explicitAge
      ? parseAge(explicitAge[1] || explicitAge[2])
      : currentField === 'age'
        ? parseAge(text)
        : null;
    if (candidateAge !== null) {
      patch.age = String(candidateAge);
    }
  }

  // Name: extract full name when prompted for name or explicitly stated ("mera naam X Y hai" / "my name is X Y")
  if (!current.name) {
    const stripTrailingCopula = (value: string): string =>
      value
        .replace(/[.!?,।]+$/g, '')
        .replace(
          /(?:\s+(?:hai|he|hain|hoon|hu|hun|ji|jee|sir|mam|madam|है|हैं|हूँ|हूं|जी))+[.!?,।]*$/iu,
          ''
        )
        .trim();

    const explicitName = text.match(
      /(?:mera\s+(?:poora\s+|pura\s+)?naam|my\s+(?:full\s+)?name\s+is|i\s+am|this\s+is)\s+([a-zA-Z]+(?:\s+[a-zA-Z]+){1,3})/i
    );
    if (explicitName?.[1]) {
      const candidate = stripTrailingCopula(explicitName[1]);
      if (isFullName(candidate)) {
        patch.name = candidate;
      }
    } else if (currentField === 'name') {
      const cleaned = stripTrailingCopula(
        text
          .replace(/^(?:ji|haan|yes|hello|namaste)[,\s]+/i, '')
          .replace(/[^a-zA-Z\s]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      );
      if (isFullName(cleaned) && cleaned.split(' ').length <= 4) {
        patch.name = cleaned;
      }
    }
  }

  // Time: detect explicit Hindi/English time via unified parser (never silently storing ambiguous bare "12 baje" or early-AM)
  if (!current.time) {
    const parsedTime = parseHindiTime(text);
    if (
      parsedTime.status === 'resolved' &&
      parsedTime.canonicalTime &&
      !parsedTime.isUnusualClinicHour
    ) {
      patch.time = parsedTime.canonicalTime;
    }
  }

  return patch;
}

