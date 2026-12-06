import type { CollectedDetails } from '../../shared/types';

/**
 * Strips non-digit characters and removes common Indian leading country/trunk
 * prefixes (+91 or leading 0) when more than 10 digits are present.
 */
export function normalizePhoneDigits(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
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
  return digits.length >= 10 && digits.length <= 15;
}

export function formatPhoneDisplay(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  if (digits.length === 10) {
    return `${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  return digits || raw.trim();
}

export function isFullName(raw: string): boolean {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
  const parts = cleaned.split(' ').filter((p) => p.length >= 2);
  return parts.length >= 2;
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
  const fmtIso = (d: Date): string => {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const fmtReadable = (d: Date): string =>
    d.toLocaleDateString('en-IN', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const dayAfter = new Date(today);
  dayAfter.setDate(today.getDate() + 2);

  return {
    todayIso: fmtIso(today),
    todayReadable: fmtReadable(today),
    tomorrowIso: fmtIso(tomorrow),
    tomorrowReadable: fmtReadable(tomorrow),
    dayAfterIso: fmtIso(dayAfter),
    dayAfterReadable: fmtReadable(dayAfter),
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
