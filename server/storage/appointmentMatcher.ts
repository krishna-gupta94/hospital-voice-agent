import type { BookingRecord, BookingStatus } from '../../shared/types.ts';
import { normalizePhoneDigits } from '../agent/detailExtractor.ts';
import { normalizeDateKey, parseTimeToMinutes } from './slotUtils.ts';

const ACTIVE_BOOKING_STATUSES = new Set<BookingStatus>([
  'booked',
  'rescheduled',
  'no_show',
]);

export function isActiveBookingStatus(status: BookingStatus | string): boolean {
  return ACTIVE_BOOKING_STATUSES.has(status as BookingStatus);
}

// Lightweight deterministic Devanagari -> Roman phonetic transliterator for Indian names
// so DB records stored in English ("Krishna Kanak") match Hindi ASR queries ("कृष्ण कनक") and vice versa.
const DEVANAGARI_INDEPENDENT_VOWELS: Record<string, string> = {
  'अ': 'a',
  'आ': 'aa',
  'इ': 'i',
  'ई': 'ee',
  'उ': 'u',
  'ऊ': 'oo',
  'ऋ': 'ri',
  'ए': 'e',
  'ऐ': 'ai',
  'ओ': 'o',
  'औ': 'au',
};

const DEVANAGARI_MATRAS: Record<string, string> = {
  'ा': 'a',
  'ि': 'i',
  'ी': 'i',
  'ु': 'u',
  'ू': 'u',
  'ृ': 'ri',
  'े': 'e',
  'ै': 'ai',
  'ो': 'o',
  'ौ': 'au',
  'ं': 'n',
  'ँ': 'n',
  'ः': 'h',
  '़': '',
};

const DEVANAGARI_CONSONANTS: Record<string, string> = {
  'क': 'k',
  'ख': 'kh',
  'ग': 'g',
  'घ': 'gh',
  'ङ': 'n',
  'च': 'ch',
  'छ': 'chh',
  'ज': 'j',
  'झ': 'jh',
  'ञ': 'n',
  'ट': 't',
  'ठ': 'th',
  'ड': 'd',
  'ढ': 'dh',
  'ण': 'n',
  'त': 't',
  'थ': 'th',
  'द': 'd',
  'ध': 'dh',
  'न': 'n',
  'प': 'p',
  'फ': 'ph',
  'ब': 'b',
  'भ': 'bh',
  'म': 'm',
  'य': 'y',
  'र': 'r',
  'ल': 'l',
  'ळ': 'l',
  'व': 'v',
  'श': 'sh',
  'ष': 'sh',
  'स': 's',
  'ह': 'h',
  'क़': 'k',
  'ख़': 'kh',
  'ग़': 'g',
  'ज़': 'z',
  'ड़': 'd',
  'ढ़': 'dh',
  'फ़': 'f',
};

const HALANT = '्';

export function transliterateDevanagariToRoman(input: string): string {
  const chars = Array.from(String(input || ''));
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch in DEVANAGARI_CONSONANTS) {
      const base = DEVANAGARI_CONSONANTS[ch];
      const next = chars[i + 1];
      if (next === HALANT) {
        out += base;
        i += 1;
      } else if (next && next in DEVANAGARI_MATRAS) {
        out += base + DEVANAGARI_MATRAS[next];
        i += 1;
      } else {
        // Inherent schwa 'a' except at word end (approximated later during phonetic folding)
        out += base + 'a';
      }
      continue;
    }
    if (ch in DEVANAGARI_INDEPENDENT_VOWELS) {
      out += DEVANAGARI_INDEPENDENT_VOWELS[ch];
      continue;
    }
    if (ch in DEVANAGARI_MATRAS) {
      out += DEVANAGARI_MATRAS[ch];
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Produces a script-agnostic phonetic key for Indian personal names so
 * "कृष्ण कनक", "कृष्णा कनक", "Krishna Kanak", "Krishn Kanak",
 * "मीनू गुप्ता", "Meenu Gupta", "Minu Gupta", "राहुल वर्मा", "Rahul Sharma"
 * match reliably across Devanagari and Roman scripts.
 */
export function normalizeNamePhonetic(raw: string): string {
  const roman = /[\u0900-\u097F]/.test(raw)
    ? transliterateDevanagariToRoman(raw)
    : String(raw || '');

  return roman
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(?:mr|mrs|ms|shri|smt|ji|jee|dr|doctor)\b/g, ' ')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/ph/g, 'f')
    .replace(/w/g, 'v')
    .replace(/z/g, 'j')
    .replace(/q/g, 'k')
    .replace(/sh/g, 's')
    .replace(/ksh/g, 'ks')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function phoneticConsonantSkeleton(token: string): string {
  // Collapse medial/trailing 'a' (Hindi schwa deletion: "krishna" vs "krishn", "verma" vs "varma")
  return token
    .replace(/^a+/, 'a')
    .replace(/a/g, '')
    .replace(/[iy]/g, 'i')
    .replace(/[uo]/g, 'u');
}

function nameTokensMatch(queryTok: string, recordTok: string): boolean {
  if (!queryTok || !recordTok) return false;
  if (recordTok === queryTok) return true;
  if (
    queryTok.length >= 3 &&
    (recordTok.startsWith(queryTok) || queryTok.startsWith(recordTok))
  ) {
    return true;
  }
  const qSkel = phoneticConsonantSkeleton(queryTok);
  const rSkel = phoneticConsonantSkeleton(recordTok);
  if (qSkel.length >= 3 && rSkel.length >= 3) {
    if (qSkel === rSkel) return true;
    if (rSkel.startsWith(qSkel) || qSkel.startsWith(rSkel)) return true;
  }
  return false;
}

export function patientNameMatchesQuery(
  recordPatientName: string,
  queryName: string
): boolean {
  const rawQuery = String(queryName || '').trim().toLowerCase();
  const rawRecord = String(recordPatientName || '').trim().toLowerCase();
  if (!rawQuery || rawQuery.length < 2 || !rawRecord) return false;

  // Fast direct substring match (same script)
  if (rawRecord.includes(rawQuery) || rawQuery.includes(rawRecord)) {
    return true;
  }

  const qNorm = normalizeNamePhonetic(rawQuery);
  const rNorm = normalizeNamePhonetic(rawRecord);
  if (!qNorm || !rNorm) return false;

  if (rNorm.includes(qNorm) || qNorm.includes(rNorm)) {
    return true;
  }

  const qTokens = qNorm.split(' ').filter((t) => t.length >= 2);
  const rTokens = rNorm.split(' ').filter((t) => t.length >= 2);
  if (qTokens.length === 0 || rTokens.length === 0) return false;

  // Every query token must match a record token (or for 2+ token queries,
  // matching all tokens when possible, or first+last overlap when ASR added/dropped middle word)
  let matchedCount = 0;
  for (const qt of qTokens) {
    if (rTokens.some((rt) => nameTokensMatch(qt, rt))) {
      matchedCount += 1;
    }
  }

  if (qTokens.length === 1) {
    return matchedCount === 1;
  }
  return matchedCount >= Math.min(2, qTokens.length);
}

export interface AppointmentLookupQuery {
  id?: string;
  phone?: string;
  name?: string;
  includeCancelled?: boolean;
}

/**
 * Unified, cross-script appointment lookup & ranking used by both
 * `MongoClinicRepository` and `CachedClinicDataStore`.
 *
 * - Supports exact/case-insensitive `id`, Devanagari/ASCII `phone`, and
 *   Devanagari↔Roman phonetic `name`.
 * - Returns active (`booked`, `rescheduled`, `no_show`) appointments FIRST
 *   sorted chronologically by upcoming date & time, followed by past/cancelled
 *   records sorted by most recently updated.
 */
export function filterAndSortAppointments(
  records: readonly BookingRecord[],
  query: AppointmentLookupQuery
): BookingRecord[] {
  const idQuery = String(query.id || '').trim().toLowerCase();
  const phoneQuery = query.phone ? normalizePhoneDigits(query.phone) : '';
  const nameQuery = query.name ? query.name.trim() : '';

  const matched = records.filter((record) => {
    if (!query.includeCancelled && record.status === 'cancelled') {
      return false;
    }

    if (idQuery && record.id.trim().toLowerCase() === idQuery) {
      return true;
    }

    const recordPhoneDigits = normalizePhoneDigits(record.phone);
    const phoneMatches =
      phoneQuery.length >= 4 &&
      recordPhoneDigits.length >= 4 &&
      (recordPhoneDigits === phoneQuery ||
        recordPhoneDigits.endsWith(phoneQuery.slice(-10)) ||
        (phoneQuery.length >= 10 &&
          phoneQuery.endsWith(recordPhoneDigits.slice(-10))));

    const nameMatches =
      nameQuery.length >= 2 &&
      patientNameMatchesQuery(record.patient_name, nameQuery);

    if (idQuery && !phoneQuery && !nameQuery) return false;
    if (phoneQuery && nameQuery) return phoneMatches || nameMatches;
    if (phoneQuery) return phoneMatches;
    if (nameQuery) return nameMatches;
    return false;
  });

  return [...matched].sort((a, b) => {
    const aActive = isActiveBookingStatus(a.status) ? 0 : 1;
    const bActive = isActiveBookingStatus(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;

    // For active bookings, sort chronologically (earliest upcoming appointment first)
    if (aActive === 0) {
      const dateCmp = normalizeDateKey(a.appointment_date).localeCompare(
        normalizeDateKey(b.appointment_date)
      );
      if (dateCmp !== 0) return dateCmp;
      const minsA = parseTimeToMinutes(a.appointment_time);
      const minsB = parseTimeToMinutes(b.appointment_time);
      if (minsA !== null && minsB !== null && minsA !== minsB) {
        return minsA - minsB;
      }
    }

    return b.updated_at.localeCompare(a.updated_at);
  });
}
