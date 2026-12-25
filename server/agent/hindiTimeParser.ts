const DEVANAGARI_DIGITS: Record<string, string> = {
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

export function toAsciiTimeDigits(text: string): string {
  return String(text || '').replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

export type TimePeriodBucket = 'morning' | 'afternoon' | 'evening' | 'night' | 'midnight' | '';

export interface ParsedHindiTime {
  status: 'resolved' | 'ambiguous_noon_midnight' | 'none';
  canonicalTime?: string;
  hour?: number;
  minute?: number;
  meridiem?: 'AM' | 'PM';
  isUnusualClinicHour?: boolean;
  ambiguityKind?: 'noon_midnight' | 'am_pm';
  clarificationHi?: string;
  clarificationEn?: string;
  matchedText?: string;
}

export interface AmbiguousQualifierResolution {
  canonicalTime: string;
  isUnusualClinicHour: boolean;
  explicitlyConfirmedUnusual: boolean;
}

const SPOKEN_HOUR_WORDS: Record<string, number> = {
  ek: 1,
  aik: 1,
  one: 1,
  'एक': 1,
  do: 2,
  two: 2,
  'दो': 2,
  teen: 3,
  tin: 3,
  three: 3,
  'तीन': 3,
  chaar: 4,
  char: 4,
  four: 4,
  'चार': 4,
  paanch: 5,
  panch: 5,
  five: 5,
  'पांच': 5,
  'पाँच': 5,
  chhah: 6,
  chhe: 6,
  che: 6,
  chah: 6,
  six: 6,
  'छह': 6,
  'छे': 6,
  'छः': 6,
  saat: 7,
  sat: 7,
  seven: 7,
  'सात': 7,
  aath: 8,
  ath: 8,
  eight: 8,
  'आठ': 8,
  nau: 9,
  nine: 9,
  'नौ': 9,
  das: 10,
  dus: 10,
  ten: 10,
  'दस': 10,
  gyarah: 11,
  gyara: 11,
  eleven: 11,
  'ग्यारह': 11,
  baarah: 12,
  barah: 12,
  bara: 12,
  twelve: 12,
  'बारह': 12,
};

const SPOKEN_HOUR_PATTERN = Object.keys(SPOKEN_HOUR_WORDS)
  .sort((a, b) => b.length - a.length)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const PERIOD_TOKEN_PATTERN =
  '(?:aadhi\\s+raat|adhi\\s+raat|आधी\\s+रात|अर्धरात्रि|midnight|midday|noon|subah|savere|sawere|morning|सुबह|सवेरे|dopahar|dophar|duphar|afternoon|दोपहर|shaam|sham|evening|शाम|raat|rat|night|रात)';

const LINKER_WORDS =
  '(?:(?:ke|ka|ki|ko|me|mein|par|pe|at|around|about|approx|karib|kareeb|lagbhag|in|the|के|का|की|को|में|पर|पे|करीब|लगभग)\\s+){0,3}';

const TRAILING_LINKER_WORDS =
  '(?:\\s+(?:ke|ka|ki|ko|me|mein|par|pe|in|the|के|का|की|को|में|पर|पे)){0,2}';

export function classifyTimePeriod(rawPeriod: string | undefined | null): TimePeriodBucket {
  const p = String(rawPeriod || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!p) return '';
  if (
    p === 'aadhi raat' ||
    p === 'adhi raat' ||
    p === 'midnight' ||
    p === 'आधी रात' ||
    p === 'अर्धरात्रि'
  ) {
    return 'midnight';
  }
  if (
    p === 'subah' ||
    p === 'savere' ||
    p === 'sawere' ||
    p === 'morning' ||
    p === 'सुबह' ||
    p === 'सवेरे'
  ) {
    return 'morning';
  }
  if (
    p === 'dopahar' ||
    p === 'dophar' ||
    p === 'duphar' ||
    p === 'afternoon' ||
    p === 'noon' ||
    p === 'midday' ||
    p === 'दोपहर'
  ) {
    return 'afternoon';
  }
  if (p === 'shaam' || p === 'sham' || p === 'evening' || p === 'शाम') {
    return 'evening';
  }
  if (p === 'raat' || p === 'rat' || p === 'night' || p === 'रात') {
    return 'night';
  }
  return '';
}

function formatCanonical12h(hour: number, minute: number, meridiem: 'AM' | 'PM'): string {
  const h = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
  const mm = String(minute).padStart(2, '0');
  return `${h}:${mm} ${meridiem}`;
}

/**
 * Returns true if the canonical time falls in unusual clinic hours: 12:00 AM – 5:59 AM.
 */
export function isUnusualClinicTime(canonicalTime: string): boolean {
  const m = String(canonicalTime || '')
    .trim()
    .match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return false;
  const h = Number(m[1]);
  const mer = m[3].toUpperCase();
  if (mer !== 'AM') return false;
  return h === 12 || (h >= 1 && h <= 5);
}

/**
 * Returns true if a canonical time falls outside OPD clinic hours (night time:
 * 9:01 PM – 11:59 PM or 12:00 AM – 6:59 AM), so night slots are never saved for OPD.
 */
export function isNightTimeForOpd(canonicalTime: string): boolean {
  const parsed = parseHindiTime(canonicalTime);
  const canonical = parsed.status === 'resolved' && parsed.canonicalTime
    ? parsed.canonicalTime
    : String(canonicalTime || '').trim();
  const m = canonical.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const mer = m[3].toUpperCase();
  if (mer === 'AM') {
    return h === 12 || (h >= 1 && h <= 6);
  }
  return (h >= 10 && h <= 11) || (h === 9 && min > 0);
}

function buildResolved(
  hour: number,
  minute: number,
  meridiem: 'AM' | 'PM',
  matchedText?: string
): ParsedHindiTime {
  const canonicalTime = formatCanonical12h(hour, minute, meridiem);
  return {
    status: 'resolved',
    canonicalTime,
    hour,
    minute,
    meridiem,
    isUnusualClinicHour: isUnusualClinicTime(canonicalTime),
    matchedText,
  };
}

function resolveHourMinuteWithPeriod(
  hour: number,
  minute: number,
  period: TimePeriodBucket,
  matchedText?: string
): ParsedHindiTime {
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return { status: 'none' };
  }

  if (period === 'midnight') {
    return buildResolved(12, minute, 'AM', matchedText);
  }

  if (period === 'afternoon') {
    // "dopahar ke 12 baje" = 12:00 PM; "dopahar 1..4 baje" = PM;
    // "dopahar 11 baje" is edge-case late morning (11:00 AM)
    const mer: 'AM' | 'PM' = hour === 12 || (hour >= 1 && hour <= 6) ? 'PM' : 'AM';
    return buildResolved(hour, minute, mer, matchedText);
  }

  if (period === 'evening') {
    return buildResolved(hour, minute, 'PM', matchedText);
  }

  if (period === 'morning') {
    if (hour === 12) {
      // "subah 12 baje" is ambiguous/unusual — clarify noon vs midnight
      return {
        status: 'ambiguous_noon_midnight',
        hour: 12,
        minute,
        clarificationHi: 'Dopahar ke 12 baje, ya raat ke?',
        clarificationEn: 'Do you mean 12 noon or 12 midnight?',
        matchedText,
      };
    }
    return buildResolved(hour, minute, 'AM', matchedText);
  }

  if (period === 'night') {
    // "raat ke 12 baje" = 12:00 AM; "raat ke 1..5 baje" = 1..5 AM; "raat ke 6..11 baje" = PM
    if (hour === 12 || (hour >= 1 && hour <= 5)) {
      return buildResolved(hour, minute, 'AM', matchedText);
    }
    return buildResolved(hour, minute, 'PM', matchedText);
  }

  // No period word given:
  if (hour === 12) {
    // Bare "12 baje" / "baarah baje" — NEVER silently assume 12:00 AM!
    return {
      status: 'ambiguous_noon_midnight',
      ambiguityKind: 'noon_midnight',
      hour: 12,
      minute,
      clarificationHi: 'Dopahar ke 12 baje, ya raat ke?',
      clarificationEn: 'Do you mean 12 noon or 12 midnight?',
      matchedText,
    };
  }

  if (hour === 11) {
    // Bare "11 baje" — clarify morning vs night ONCE so morning 11 never drifts to 11:00 PM
    return {
      status: 'ambiguous_noon_midnight',
      ambiguityKind: 'am_pm',
      hour: 11,
      minute,
      clarificationHi: 'सुबह 11 बजे या रात 11 बजे?',
      clarificationEn: 'Do you mean 11:00 AM or 11:00 PM?',
      matchedText,
    };
  }

  // Standard Indian clinic hours for bare hour: 1..7 -> PM, 8..10 -> AM
  const mer: 'AM' | 'PM' = hour >= 1 && hour <= 7 ? 'PM' : 'AM';
  return buildResolved(hour, minute, mer, matchedText);
}

/**
 * Strips doctor consultation schedule ranges (e.g. "10:00 AM - 6:00 PM",
 * "subah 10 baje se shaam 6 baje tak", "10 AM to 6 PM") so clinic hours
 * are never confused with a chosen appointment time.
 */
export function stripScheduleTimeRanges(text: string): string {
  const ascii = toAsciiTimeDigits(text);
  return ascii
    .replace(
      new RegExp(
        `(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})?\\b\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)\\s*(?:-|–|—|to|se|से)\\s*(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})?\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)\\b`,
        'giu'
      ),
      ' '
    )
    .replace(
      /\b\d{1,2}:\d{2}\s*(?:-|–|—|to|se|से)\s*\d{1,2}:\d{2}\b/giu,
      ' '
    )
    .replace(
      new RegExp(
        `(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})?(?:\\b\\d{1,2}(?::\\d{2})?|${SPOKEN_HOUR_PATTERN})\\s*(?:baje|बजे)?\\s*(?:se|से|to|-|–|—)\\s*(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})(?:\\d{1,2}(?::\\d{2})?|${SPOKEN_HOUR_PATTERN})(?:\\s*(?:baje|बजे))?(?:\\s*(?:tak|तक))?`,
        'giu'
      ),
      ' '
    )
    .replace(
      new RegExp(
        `(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})?(?:\\b\\d{1,2}(?::\\d{2})?|${SPOKEN_HOUR_PATTERN})\\s*(?:baje|बजे)?\\s*(?:se|से|to|-|–|—)\\s*(?:${PERIOD_TOKEN_PATTERN}\\s+${LINKER_WORDS})?(?:\\b\\d{1,2}(?::\\d{2})?|${SPOKEN_HOUR_PATTERN})\\s*(?:baje|बजे)(?:\\s*(?:tak|तक))?`,
        'giu'
      ),
      ' '
    );
}

/**
 * Single source of truth for parsing Hindi, Hinglish, Devanagari, and English
 * appointment times into canonical 12-hour format ("12:00 PM", "5:00 PM", etc.).
 */
export function parseHindiTime(raw: string): ParsedHindiTime {
  const low = stripScheduleTimeRanges(toAsciiTimeDigits(raw)).trim().toLowerCase();
  if (!low) return { status: 'none' };

  // 1. Explicit AM/PM: "12:00 PM", "5 pm", "12:30 a.m."
  //    If the caller explicitly says morning/subah/सुबह alongside an ASR-flipped "PM" for 1..11,
  //    honor the explicit morning period so morning times never become 11:00 PM.
  const ampm = low.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (ampm) {
    const h = Number(ampm[1]);
    const min = ampm[2] ? Number(ampm[2]) : 0;
    let mer: 'AM' | 'PM' = ampm[3].toLowerCase().startsWith('p') ? 'PM' : 'AM';
    const hasExplicitMorningWord =
      /(?:^|[\s,।.!?])(?:subah|savere|sawere|morning|सुबह|सवेरे)(?:$|[\s,।.!?])/iu.test(
        low
      );
    const hasExplicitAfternoonEveningWord =
      /(?:^|[\s,।.!?])(?:dopahar|dophar|duphar|afternoon|noon|midday|shaam|sham|evening|दोपहर|शाम)(?:$|[\s,।.!?])/iu.test(
        low
      );
    const hasExplicitNightWord =
      /(?:^|[\s,।.!?])(?:raat|rat|night|रात)(?:$|[\s,।.!?])/iu.test(low);
    if (
      hasExplicitMorningWord &&
      !hasExplicitAfternoonEveningWord &&
      !hasExplicitNightWord &&
      h >= 1 &&
      h <= 11
    ) {
      mer = 'AM';
    } else if (
      hasExplicitAfternoonEveningWord &&
      !hasExplicitMorningWord &&
      (h === 12 || (h >= 1 && h <= 10))
    ) {
      mer = 'PM';
    } else if (hasExplicitNightWord && !hasExplicitMorningWord && h >= 6 && h <= 11) {
      mer = 'PM';
    }
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      return buildResolved(h, min, mer, ampm[0]);
    }
  }

  // 2. Explicit 12 noon / 12 midnight / standalone noon / aadhi raat / midnight
  const explicitNoon = low.match(
    /\b(?:12(?::(\d{2}))?\s*(?:o'?clock\s+)?)?(?:noon|midday)\b/i
  );
  if (explicitNoon) {
    const min = explicitNoon[1] ? Number(explicitNoon[1]) : 0;
    return buildResolved(12, min, 'PM', explicitNoon[0]);
  }
  const explicitMidnight = low.match(
    /(?:(?:\b12(?::(\d{2}))?\s*(?:o'?clock\s+)?)?\b(?:midnight|aadhi\s+raat|adhi\s+raat)\b|आधी\s+रात|अर्धरात्रि)/iu
  );
  if (explicitMidnight) {
    const min = explicitMidnight[1] ? Number(explicitMidnight[1]) : 0;
    return buildResolved(12, min, 'AM', explicitMidnight[0]);
  }

  // 3. Special Indian half/quarter expressions: dedh (1:30), dhai (2:30), saadhe/sawa/paune X
  const dedhDhaiRe = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<![\\p{L}\\p{M}])(dedh|dhai|adhaai|डेढ़|ढाई)(?:\\s*(?:baje|बजे))?(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?(?![\\p{L}\\p{M}])`,
    'iu'
  );
  const dedhDhai = low.match(dedhDhaiRe);
  if (dedhDhai) {
    const period = classifyTimePeriod(dedhDhai[1] || dedhDhai[3]);
    const token = dedhDhai[2];
    const hour = token === 'dedh' || token === 'डेढ़' ? 1 : 2;
    return resolveHourMinuteWithPeriod(hour, 30, period, dedhDhai[0].trim());
  }

  const fracRe = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<![\\p{L}\\p{M}])(saadhe|sadhe|sawa|paune|साढ़े|साढे|सवा|पौने)\\s+(\\d{1,2}|${SPOKEN_HOUR_PATTERN})(?:\\s*(?:baje|बजे))?(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?(?![\\p{L}\\p{M}\\d])`,
    'iu'
  );
  const frac = low.match(fracRe);
  if (frac) {
    const period = classifyTimePeriod(frac[1] || frac[4]);
    const mod = frac[2];
    const rawHour = frac[3];
    const parsedHour = /^\d+$/.test(rawHour)
      ? Number(rawHour)
      : (SPOKEN_HOUR_WORDS[rawHour] ?? 0);
    if (parsedHour >= 1 && parsedHour <= 12) {
      let hour = parsedHour;
      let minute = 0;
      if (mod === 'saadhe' || mod === 'sadhe' || mod === 'साढ़े' || mod === 'साढे') {
        minute = 30;
      } else if (mod === 'sawa' || mod === 'सवा') {
        minute = 15;
      } else if (mod === 'paune' || mod === 'पौने') {
        hour = parsedHour === 1 ? 12 : parsedHour - 1;
        minute = 45;
      }
      return resolveHourMinuteWithPeriod(hour, minute, period, frac[0].trim());
    }
  }

  // 4. Numeric + baje / o'clock with optional period BEFORE or AFTER and linking words ("ke", "ko", "mein")
  //    e.g. "dopahar ke 12 baje", "12 baje dopahar", "shaam ke 5:30 baje", "12 baje", "12 o'clock"
  const numericBajeRe = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<!\\d)(\\d{1,2})(?::(\\d{2}))?\\s*(?:baje|बजे|o'?clock)(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?`,
    'iu'
  );
  const numBaje = low.match(numericBajeRe);
  if (numBaje) {
    const period = classifyTimePeriod(numBaje[1] || numBaje[4]);
    const h = Number(numBaje[2]);
    const min = numBaje[3] ? Number(numBaje[3]) : 0;
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      return resolveHourMinuteWithPeriod(h, min, period, numBaje[0].trim());
    }
  }

  // 5. Spoken Hindi/English hour word + baje / o'clock with optional period BEFORE or AFTER
  //    e.g. "dopahar ke baarah baje", "shaam ke paanch baje", "baarah baje"
  const spokenBajeRe = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<![\\p{L}\\p{M}])(${SPOKEN_HOUR_PATTERN})\\s*(?:baje|बजे|o'?clock)(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?`,
    'iu'
  );
  const spokenBaje = low.match(spokenBajeRe);
  if (spokenBaje) {
    const period = classifyTimePeriod(spokenBaje[1] || spokenBaje[3]);
    const h = SPOKEN_HOUR_WORDS[spokenBaje[2]];
    if (h >= 1 && h <= 12) {
      return resolveHourMinuteWithPeriod(h, 0, period, spokenBaje[0].trim());
    }
  }

  // 6. Period word + numeric/spoken hour WITHOUT "baje" (e.g. "dopahar ke 12", "shaam 5", "subah 10:30")
  //    Guards against matching dates like "12 December" or ages like "12 saal".
  const periodPlusHourRe = new RegExp(
    `(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS}(\\d{1,2})(?::(\\d{2}))?(?!\\s*(?:saal|sal|years?|yrs?|tareekh|tareek|tarikh|तारीख|साल|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|जनवरी|फरवरी|मार्च|अप्रैल|मई|जून|जुलाई|अगस्त|सितंबर|अक्टूबर|नवंबर|दिसंबर))\\b`,
    'iu'
  );
  const periodNum = low.match(periodPlusHourRe);
  if (periodNum) {
    const period = classifyTimePeriod(periodNum[1]);
    const h = Number(periodNum[2]);
    const min = periodNum[3] ? Number(periodNum[3]) : 0;
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      return resolveHourMinuteWithPeriod(h, min, period, periodNum[0].trim());
    }
  }

  // 7. Explicit colon time without AM/PM (24-hour or 12-hour): "17:00", "14:30", "12:00"
  const colonOnly = low.match(/\b(\d{1,2}):(\d{2})\b/);
  if (colonOnly) {
    const h = Number(colonOnly[1]);
    const min = Number(colonOnly[2]);
    if (min >= 0 && min <= 59) {
      if (h === 0) {
        return buildResolved(12, min, 'AM', colonOnly[0]);
      }
      if (h >= 13 && h <= 23) {
        return buildResolved(h - 12, min, 'PM', colonOnly[0]);
      }
      if (h >= 1 && h <= 12) {
        return resolveHourMinuteWithPeriod(h, min, '', colonOnly[0]);
      }
    }
  }

  return { status: 'none' };
}

/**
 * Resolves a caller's follow-up qualifier reply when a previous turn had an ambiguous
 * "12 baje" or unusual early-morning clinic hour ("12:00 AM"–"5:59 AM").
 * Examples: "dopahar", "dopahar ke", "noon", "PM", "haan dopahar", "raat ke", "midnight", "AM".
 */
export function resolveAmbiguousTimeQualifier(
  raw: string,
  pendingHour: number,
  pendingMinute = 0,
  kind: 'ambiguous_12' | 'ambiguous_11' | 'unusual_early_am' = 'ambiguous_12'
): AmbiguousQualifierResolution | null {
  const low = toAsciiTimeDigits(raw).trim().toLowerCase();
  if (!low) return null;

  // First check if caller gave a brand-new full time (e.g. "dopahar ke 12 baje" or "shaam 5 baje")
  const full = parseHindiTime(low);
  if (full.status === 'resolved' && full.canonicalTime) {
    return {
      canonicalTime: full.canonicalTime,
      isUnusualClinicHour: Boolean(full.isUnusualClinicHour),
      explicitlyConfirmedUnusual: Boolean(full.isUnusualClinicHour),
    };
  }

  // Explicit afternoon / noon / PM qualifier
  if (
    /\b(?:dopahar|dophar|duphar|afternoon|noon|midday|din|p\.?m\.?)\b|दोपहर|दिन/iu.test(low)
  ) {
    const canonical = formatCanonical12h(pendingHour, pendingMinute, 'PM');
    return {
      canonicalTime: canonical,
      isUnusualClinicHour: false,
      explicitlyConfirmedUnusual: false,
    };
  }

  // Explicit evening qualifier
  if (/\b(?:shaam|sham|evening)\b|शाम/iu.test(low)) {
    const canonical = formatCanonical12h(pendingHour, pendingMinute, 'PM');
    return {
      canonicalTime: canonical,
      isUnusualClinicHour: false,
      explicitlyConfirmedUnusual: false,
    };
  }

  // Explicit night / midnight / AM qualifier
  if (
    /\b(?:raat|rat|night|midnight|aadhi\s+raat|adhi\s+raat|a\.?m\.?)\b|रात|आधी\s+रात/iu.test(low)
  ) {
    const mer: 'AM' | 'PM' = pendingHour === 12 || (pendingHour >= 1 && pendingHour <= 5) ? 'AM' : 'PM';
    const canonical = formatCanonical12h(pendingHour, pendingMinute, mer);
    return {
      canonicalTime: canonical,
      isUnusualClinicHour: isUnusualClinicTime(canonical),
      explicitlyConfirmedUnusual: true,
    };
  }

  // Explicit morning qualifier
  if (/\b(?:subah|savere|sawere|morning)\b|सुबह/iu.test(low)) {
    const mer: 'AM' | 'PM' = pendingHour === 12 ? 'PM' : 'AM';
    const canonical = formatCanonical12h(pendingHour, pendingMinute, mer);
    return {
      canonicalTime: canonical,
      isUnusualClinicHour: isUnusualClinicTime(canonical),
      explicitlyConfirmedUnusual: isUnusualClinicTime(canonical),
    };
  }

  // When we asked "Dopahar ke baarah baje?" for an unusual 12:00 AM capture,
  // a plain "haan / yes / ji haan / theek hai" confirms afternoon PM!
  if (
    kind === 'unusual_early_am' &&
    /\b(?:haan|han|yes|yeah|yep|ji|bilkul|sahi|correct|right|theek|thik)\b|हाँ|हां|जी|बिल्कुल|सही|ठीक/iu.test(
      low
    ) &&
    !/\b(?:nahi|nahin|no|nope)\b|नहीं/iu.test(low)
  ) {
    const canonical = formatCanonical12h(pendingHour, pendingMinute, 'PM');
    return {
      canonicalTime: canonical,
      isUnusualClinicHour: false,
      explicitlyConfirmedUnusual: false,
    };
  }

  return null;
}

const HINDI_HOUR_NAME: Record<number, string> = {
  1: 'ek',
  2: 'do',
  3: 'teen',
  4: 'chaar',
  5: 'paanch',
  6: 'chhe',
  7: 'saat',
  8: 'aath',
  9: 'nau',
  10: 'das',
  11: 'gyarah',
  12: 'baarah',
};

/**
 * Converts a canonical stored time ("12:00 PM", "5:00 PM", "11:30 AM", "12:00 AM")
 * into unambiguous spoken Hindi/Hinglish so spoken readbacks ALWAYS match state.
 * Example: "12:00 PM" -> "dopahar ke baarah baje".
 */
export function formatSpokenTimeHindi(canonicalTime: string): string {
  const parsed = parseHindiTime(canonicalTime);
  const canonical = parsed.canonicalTime || String(canonicalTime || '').trim();
  const m = canonical.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return canonical;

  const h = Number(m[1]);
  const min = Number(m[2]);
  const mer = m[3].toUpperCase() as 'AM' | 'PM';

  let periodHi = 'subah';
  if (mer === 'AM') {
    if (h === 12 || (h >= 1 && h <= 4)) {
      periodHi = 'raat';
    } else {
      periodHi = 'subah';
    }
  } else {
    if (h === 12 || (h >= 1 && h <= 3)) {
      periodHi = 'dopahar';
    } else if (h >= 4 && h <= 7) {
      periodHi = 'shaam';
    } else {
      periodHi = 'raat';
    }
  }

  const hourWord = HINDI_HOUR_NAME[h] ?? String(h);
  if (min === 0) {
    return `${periodHi} ke ${hourWord} baje`;
  }
  return `${periodHi} ${h}:${String(min).padStart(2, '0')} baje`;
}

/**
 * Converts a canonical stored time into unambiguous spoken English.
 * Example: "12:00 PM" -> "12:00 PM (noon)", "5:00 PM" -> "5:00 PM".
 */
export function formatSpokenTimeEnglish(canonicalTime: string): string {
  const parsed = parseHindiTime(canonicalTime);
  const canonical = parsed.canonicalTime || String(canonicalTime || '').trim();
  if (canonical === '12:00 PM') return '12:00 PM noon';
  if (canonical === '12:00 AM') return '12:00 AM midnight';
  return canonical;
}

/**
 * Recognizes our own single-line AM/PM clarification questions so the outbound
 * speech guard NEVER blocks the agent from asking the caller to clarify 12 noon vs 12 midnight.
 */
export function isBareTwelveClarificationQuestion(rawText: string): boolean {
  const low = toAsciiTimeDigits(rawText).trim().toLowerCase();
  if (!low) return false;
  return (
    /(?:dopahar|दोपहर)\s+(?:ke|के)?\s*(?:12|baarah|barah|बारह)\s*(?:baje|बजे)?[,\s]*(?:ya|या)\s*(?:raat|रात)/iu.test(
      low
    ) ||
    /(?:12\s*(?::00)?\s*(?:pm|noon)\s*(?:or|ya)\s*(?:12\s*(?::00)?\s*)?(?:am|midnight))/iu.test(
      low
    ) ||
    /(?:subah|सुबह)\s*(?:ke|के)?\s*(?:11|gyarah|ग्यारह)\s*(?:baje|बजे)?[,\s]*(?:ya|या)\s*(?:raat|रात)\s*(?:ke|के)?\s*(?:11|gyarah|ग्यारह)/iu.test(
      low
    ) ||
    /(?:11\s*(?::00)?\s*am\s*(?:or|ya)\s*(?:11\s*(?::00)?\s*)?pm)/iu.test(low) ||
    /^(?:kya\s+aapka\s+matlab\s+)?(?:dopahar|दोपहर)\s+(?:ke|के)?\s*(?:12|baarah|barah|बारह)\s*(?:baje|बजे)(?:\s+(?:hai|hain|है|हैं))?\??$/iu.test(
      low
    ) ||
    /^(?:kya\s+aapka\s+matlab\s+)?(?:dopahar|shaam|subah|दोपहर|शाम|सुबह)\s+(?:ke|के)?\s*(?:\d{1,2}|[a-z\u0900-\u097f]+)\s*(?:baje|बजे)\s*(?:hai|है)\??$/iu.test(
      low
    )
  );
}

/**
 * Extracts all canonical appointment times spoken in an agent line, ignoring
 * consultation schedule ranges (like "10:00 AM - 6:00 PM" or "subah 10 baje se shaam 6 baje tak").
 * Bare ambiguous "12 baje" is tagged as "12:00 AMBIGUOUS" so guards catch invented 12:00 readbacks.
 */
export function extractAllCanonicalTimesFromText(rawText: string): string[] {
  const stripped = stripScheduleTimeRanges(toAsciiTimeDigits(rawText)).toLowerCase();
  if (!stripped.trim()) return [];

  const found = new Set<string>();

  // 1. Explicit AM/PM
  const ampmRegex = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/gi;
  for (const m of stripped.matchAll(ampmRegex)) {
    const parsed = parseHindiTime(m[0]);
    if (parsed.status === 'resolved' && parsed.canonicalTime) {
      found.add(parsed.canonicalTime);
    }
  }

  // 2. Numeric + baje / o'clock (with optional period before or after)
  const numericBajeRegex = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<!\\d)(\\d{1,2})(?::(\\d{2}))?\\s*(?:baje|बजे|o'?clock)(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?`,
    'giu'
  );
  for (const m of stripped.matchAll(numericBajeRegex)) {
    const parsed = parseHindiTime(m[0]);
    if (parsed.status === 'resolved' && parsed.canonicalTime) {
      found.add(parsed.canonicalTime);
    } else if (parsed.status === 'ambiguous_noon_midnight') {
      const mm = String(parsed.minute ?? 0).padStart(2, '0');
      found.add(`12:${mm} AMBIGUOUS`);
    }
  }

  // 3. Spoken Hindi/English hour words + baje / o'clock (e.g. "dopahar ke baarah baje", "shaam ke paanch baje")
  const spokenBajeRegex = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<![\\p{L}\\p{M}])(${SPOKEN_HOUR_PATTERN})\\s*(?:baje|बजे|o'?clock)(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?`,
    'giu'
  );
  for (const m of stripped.matchAll(spokenBajeRegex)) {
    const parsed = parseHindiTime(m[0]);
    if (parsed.status === 'resolved' && parsed.canonicalTime) {
      found.add(parsed.canonicalTime);
    } else if (parsed.status === 'ambiguous_noon_midnight') {
      found.add('12:00 AMBIGUOUS');
    }
  }

  // 4. Special half/quarter words (dedh, dhai, saadhe, sawa, paune)
  const fracRegex = new RegExp(
    `(?:(?<![\\p{L}\\p{M}])(${PERIOD_TOKEN_PATTERN})\\s+${LINKER_WORDS})?(?<![\\p{L}\\p{M}])(?:(dedh|dhai|adhaai|डेढ़|ढाई)|(saadhe|sadhe|sawa|paune|साढ़े|साढे|सवा|पौने)\\s+(\\d{1,2}|${SPOKEN_HOUR_PATTERN}))(?:\\s*(?:baje|बजे))?(?:${TRAILING_LINKER_WORDS}\\s+(${PERIOD_TOKEN_PATTERN}))?`,
    'giu'
  );
  for (const m of stripped.matchAll(fracRegex)) {
    const parsed = parseHindiTime(m[0]);
    if (parsed.status === 'resolved' && parsed.canonicalTime) {
      found.add(parsed.canonicalTime);
    } else if (parsed.status === 'ambiguous_noon_midnight') {
      const mm = String(parsed.minute ?? 0).padStart(2, '0');
      found.add(`12:${mm} AMBIGUOUS`);
    }
  }

  // 5. Explicit standalone noon / midnight / aadhi raat
  if (/\b(?:noon|midday)\b/i.test(stripped)) {
    found.add('12:00 PM');
  }
  if (/\b(?:midnight|aadhi\s+raat|adhi\s+raat)\b|आधी\s+रात|अर्धरात्रि/iu.test(stripped)) {
    found.add('12:00 AM');
  }

  return Array.from(found);
}
