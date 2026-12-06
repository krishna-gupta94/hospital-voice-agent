/**
 * Pure date/time normalization and slot conflict utilities shared by
 * the MongoDB repository, voice tools, admin portal, and no-show scheduler.
 */

export function formatLocalDateIso(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parses common appointment time strings ("11:30 AM", "4:00 PM", "16:00", "4 PM", "09:05")
 * into minutes since midnight (0..1439), or null if unparseable.
 */
export function parseTimeToMinutes(raw: string): number | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\./g, ':')
    .replace(/\s+/g, ' ');
  if (!cleaned) return null;

  // 12-hour format with AM/PM (e.g. "4 PM", "4:00 PM", "11:30 am")
  const match12 = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (match12) {
    let hours = Number.parseInt(match12[1], 10);
    const minutes = match12[2] ? Number.parseInt(match12[2], 10) : 0;
    const period = match12[3].toLowerCase();
    if (hours < 1 || hours > 12 || minutes < 0 || minutes > 59) return null;
    if (period === 'am') {
      hours = hours === 12 ? 0 : hours;
    } else {
      hours = hours === 12 ? 12 : hours + 12;
    }
    return hours * 60 + minutes;
  }

  // 24-hour format (e.g. "16:00", "09:30")
  const match24 = cleaned.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const hours = Number.parseInt(match24[1], 10);
    const minutes = Number.parseInt(match24[2], 10);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  return null;
}

export function normalizeSlotTimeKey(raw: string): string {
  const mins = parseTimeToMinutes(raw);
  if (mins === null) {
    return String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatMinutesToDisplayTime(totalMinutes: number): string {
  const clamped = ((totalMinutes % 1440) + 1440) % 1440;
  const h24 = Math.floor(clamped / 60);
  const m = clamped % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}

export function normalizeDateKey(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return formatLocalDateIso(parsed);
  }
  return trimmed.toLowerCase();
}

export function normalizeDoctorKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^dr\.?\s+/i, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether two doctor labels refer to the same doctor, or if either is
 * clinic-wide/unassigned (so a clinic-level block conflicts with any booking
 * at that exact date+time, and a booked slot for the same doctor cannot be double-booked).
 */
export function doctorsConflictForSlot(
  existingDoctor: string,
  candidateDoctor: string
): boolean {
  const a = normalizeDoctorKey(existingDoctor);
  const b = normalizeDoctorKey(candidateDoctor);
  if (!a || !b || a === 'any' || b === 'any' || a === 'any available' || b === 'any available') {
    return true;
  }
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Builds a local Date object from an appointment_date (YYYY-MM-DD) and appointment_time ("4:00 PM").
 */
export function parseAppointmentDateTime(
  appointmentDate: string,
  appointmentTime: string
): Date | null {
  const dateKey = normalizeDateKey(appointmentDate);
  const matchDate = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!matchDate) return null;

  const mins = parseTimeToMinutes(appointmentTime);
  if (mins === null) return null;

  const year = Number.parseInt(matchDate[1], 10);
  const month = Number.parseInt(matchDate[2], 10) - 1;
  const day = Number.parseInt(matchDate[3], 10);
  const hours = Math.floor(mins / 60);
  const minutes = mins % 60;

  return new Date(year, month, day, hours, minutes, 0, 0);
}
