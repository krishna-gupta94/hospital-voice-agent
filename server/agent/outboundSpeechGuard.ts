import type { BookingRecord, CollectedDetails } from '../../shared/types.ts';
import type { IntakeFieldKey } from './conversationController.ts';
import type { LockableField, PendingTimeClarification } from './collectedState.ts';
import {
  buildSpokenConfirmationSummary,
  formatPhoneDigitByDigit,
  resolveDateFromSpeech,
} from './collectedState.ts';
import {
  formatReadableCalendarDate,
  formatReadableCalendarDateWithWeekday,
  isFullName,
  isValidPhone,
  isValidRealIsoDate,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor.ts';
import {
  extractAllCanonicalTimesFromText,
  formatSpokenTimeEnglish,
  formatSpokenTimeHindi,
  isBareTwelveClarificationQuestion,
  parseHindiTime,
} from './hindiTimeParser.ts';
import {
  detectAskedFieldInAgentText,
  isConfirmationSummaryRequest,
  sanitizeAgentUtterance,
} from './replyCompleteness.ts';
import type { ToolExecutionResult } from './tools.ts';

export const FIELD_NOT_HEARD_HI: Record<IntakeFieldKey, string> = {
  greeting: 'मैं आपकी बात सुन नहीं पाई, कृपया फिर से बता दीजिए।',
  name: 'मैं आपका नाम नहीं सुन पाई, कृपया अपना नाम फिर से बता दीजिए।',
  age: 'मैं आपकी उम्र नहीं सुन पाई, कृपया अपनी उम्र फिर से बता दीजिए।',
  phone: 'मैं आपका नंबर सुन नहीं पाई, कृपया दोबारा बता दीजिए।',
  service: 'मैं आपकी तकलीफ़ नहीं सुन पाई, कृपया फिर से बता दीजिए।',
  doctor: 'मैं डॉक्टर का नाम नहीं सुन पाई, कृपया फिर से बता दीजिए।',
  date: 'मैं तारीख़ नहीं सुन पाई, कृपया फिर से बता दीजिए।',
  time: 'मैं समय नहीं सुन पाई, कृपया फिर से बता दीजिए।',
  confirm: 'मैं आपकी बात समझ नहीं पाई, क्या यह जानकारी सही है?',
};

export const FIELD_NOT_HEARD_EN: Record<IntakeFieldKey, string> = {
  greeting: 'I could not hear you clearly, please tell me again.',
  name: 'I could not hear your name clearly, please tell me your name again.',
  age: 'I could not hear your age clearly, please tell me your age again.',
  phone: 'I could not hear your number clearly, please tell me again.',
  service: 'I could not hear your health problem clearly, please tell me again.',
  doctor: 'I could not hear the doctor name clearly, please tell me again.',
  date: 'I could not hear the date clearly, please tell me again.',
  time: 'I could not hear the time clearly, please tell me again.',
  confirm: 'I could not hear you clearly, is this information correct?',
};

export function getFieldNotHeardLine(
  step: IntakeFieldKey,
  language: 'hindi' | 'english' = 'hindi'
): string {
  return language === 'english'
    ? FIELD_NOT_HEARD_EN[step]
    : FIELD_NOT_HEARD_HI[step];
}

export const CLARIFICATION_LINE = FIELD_NOT_HEARD_HI.phone;

export const SILENCE_BRIDGE_LINE = 'Ek second, check kar rahi hoon…';

/** Delay before emitting the single allowed bridging line when a DB tool takes long. */
export const SILENCE_BRIDGE_DELAY_MS = 6_500;

/** Max waiting silence before the server speaks the current step's short question once. */
export const WAITING_FOR_AGENT_WATCHDOG_MS = 3_000;

export const STRICT_STEP_ORDER: readonly IntakeFieldKey[] = [
  'name',
  'age',
  'phone',
  'service',
  'doctor',
  'date',
  'time',
  'confirm',
] as const;

export const PLAIN_STEP_QUESTION: Record<IntakeFieldKey, string> = {
  greeting: 'Namaste, main aapki kya madad kar sakti hoon?',
  name: 'Kripya apna naam batayein.',
  age: 'Aapki umar kitni hai?',
  phone: 'Kripya apna 10-digit mobile number batayein.',
  service: 'Aapko kis pareshani ya problem ke liye appointment chahiye?',
  doctor: 'Aap kis doctor se milna chahenge?',
  date: 'Aapko kis tareekh ya din ki appointment chahiye?',
  time: 'Aapko kis samay ka slot chahiye?',
  confirm: 'Kya ye jaankari sahi hai?',
};

export const SHORT_STEP_QUESTION: Record<IntakeFieldKey, string> = {
  greeting: 'Namaste, main aapki kya madad kar sakti hoon?',
  name: 'Kripya apna naam batayein.',
  age: 'Aapki umar kitni hai?',
  phone: 'Aapka 10-digit mobile number batayein.',
  service: 'Aapko kya pareshani hai?',
  doctor: 'Aap kis doctor se milna chahenge?',
  date: 'Kis tareekh ko aana chahenge?',
  time: 'Kis samay aana chahenge?',
  confirm: 'Kya ye jaankari sahi hai?',
};

export type OutboundGuardViolationReason =
  | 'invented_phone_readback'
  | 'mismatched_phone_readback'
  | 'invented_date_readback'
  | 'mismatched_date_readback'
  | 'invented_time_readback'
  | 'mismatched_time_readback'
  | 'invented_doctor_readback'
  | 'mismatched_doctor_readback'
  | 'confirmation_already_locked'
  | 'single_field_reconfirm_only'
  | 'locked_field_reask'
  | 'out_of_order_step'
  | 'step_question_already_asked'
  | 'third_person_address'
  | 'invented_doctor_praise'
  | 'unsent_confirmation_promise';

export interface OutboundSpeechGuardInput {
  text: string;
  details: CollectedDetails;
  savedBooking?: BookingRecord | null;
  /** Existing bookings returned by `find_booking` in this call (allowed for readback). */
  foundBookings?: readonly BookingRecord[];
  currentStep: IntakeFieldKey;
  stepQuestionsEmitted: ReadonlySet<IntakeFieldKey>;
  lockedFields: ReadonlySet<LockableField>;
  confirmationLocked: boolean;
  pendingChangeField?: LockableField | null;
  hospitalCallbackNumber?: string;
  hospitalEmergencyNumber?: string;
  isEmergencyTurn?: boolean;
  isLocationTurn?: boolean;
  isSlotConflictTurn?: boolean;
  /** True while validating incremental streaming outputTranscription chunks (before turnComplete). */
  isStreaming?: boolean;
  /** Raw 6-12 digit invalid phone sequence the caller just spoke (e.g. accidental 9 digits). */
  lastCallerInvalidPhoneDigits?: string;
  /** Steps for which "Sorry, sunai nahi diya" has already been spoken once (max 1 per step). */
  clarificationUsedForStep?: ReadonlySet<IntakeFieldKey>;
  /** Pending AM/PM or unusual early-morning time clarification before advancing to confirm. */
  pendingTimeClarification?: PendingTimeClarification | null;
  /** Non-empty when awaiting caller confirmation of digit-by-digit phone readback. */
  pendingPhoneReadbackConfirm?: string;
  /** True only when live WhatsApp booking confirmation is enabled and caller has not opted out. */
  whatsappConfirmationEnabled?: boolean;
  /** Active clinic doctor names for validating doctor readbacks against stored state. */
  activeDoctorNames?: readonly string[];
  now?: Date;
}

export interface OutboundSpeechGuardResult {
  allowed: boolean;
  reason?: OutboundGuardViolationReason;
  askedStep: IntakeFieldKey | null;
  replacement?: string;
  detail?: string;
}

export function isFieldValidlyCaptured(
  details: CollectedDetails,
  field: IntakeFieldKey
): boolean {
  switch (field) {
    case 'greeting':
      return true;
    case 'name':
      return isFullName(details.name);
    case 'age':
      return parseAge(details.age) !== null;
    case 'phone':
      return isValidPhone(details.phone);
    case 'service':
      return details.service.trim().length > 0;
    case 'doctor':
      return details.doctor_name.trim().length > 0;
    case 'date':
      return isValidRealIsoDate(details.date.trim());
    case 'time':
      return details.time.trim().length > 0;
    case 'confirm':
      return Boolean(details.confirmed);
    default:
      return false;
  }
}

/**
 * Builds an exact state-backed spoken readback line for phone (digit-for-digit),
 * date (readable calendar date), or time (canonical AM/PM wording) so mismatched
 * model readbacks are always repaired from state instead of leaving dead air.
 */
export function buildExactStateReadbackLine(
  kind: 'name' | 'phone' | 'doctor' | 'date' | 'time',
  details: CollectedDetails,
  language: 'hindi' | 'english' = 'hindi'
): string {
  if (kind === 'name' && details.name.trim()) {
    return language === 'english'
      ? `Your name is ${details.name.trim()}.`
      : `आपका नाम ${details.name.trim()} है।`;
  }
  if (kind === 'phone' && isValidPhone(details.phone)) {
    const digits = formatPhoneDigitByDigit(details.phone);
    return language === 'english'
      ? `Your mobile number is ${digits}.`
      : `आपका मोबाइल नंबर ${digits} है।`;
  }
  if (kind === 'doctor' && details.doctor_name.trim()) {
    return language === 'english'
      ? `Your appointment is with ${details.doctor_name.trim()}.`
      : `आपकी अपॉइंटमेंट ${details.doctor_name.trim()} के साथ है।`;
  }
  if (kind === 'date' && isValidRealIsoDate(details.date.trim())) {
    const readable = formatReadableCalendarDateWithWeekday(details.date.trim());
    return language === 'english'
      ? `Your appointment date is ${readable}.`
      : `आपकी अपॉइंटमेंट की तारीख़ ${readable} है।`;
  }
  if (kind === 'time' && details.time.trim()) {
    const spoken =
      language === 'english'
        ? formatSpokenTimeEnglish(details.time.trim())
        : formatSpokenTimeHindi(details.time.trim());
    return language === 'english'
      ? `Your appointment time is ${spoken}.`
      : `आपकी अपॉइंटमेंट का समय ${spoken} है।`;
  }
  return '';
}

export function getNextMissingStep(
  details: CollectedDetails,
  fallback: IntakeFieldKey = 'name'
): IntakeFieldKey {
  for (const step of STRICT_STEP_ORDER) {
    if (!isFieldValidlyCaptured(details, step)) {
      return step;
    }
  }
  return fallback;
}

/**
 * Always returns one clean, complete, second-person line for the caller.
 * Caps field-specific not-heard prompt to at most ONCE per step; after that, asks the
 * short step question directly.
 */
export function areCoreBookingFieldsValidlyCaptured(
  details: CollectedDetails
): boolean {
  return (
    isFieldValidlyCaptured(details, 'name') &&
    isFieldValidlyCaptured(details, 'age') &&
    isFieldValidlyCaptured(details, 'phone') &&
    isFieldValidlyCaptured(details, 'service') &&
    isFieldValidlyCaptured(details, 'doctor') &&
    isFieldValidlyCaptured(details, 'date') &&
    isFieldValidlyCaptured(details, 'time')
  );
}

/**
 * Returns the exact next missing step question, the pending AM/PM clarification,
 * or the full state-backed confirmation summary when all 7 core fields are captured.
 */
export function buildNextStepOrConfirmLine(
  details: CollectedDetails,
  fallbackStep: IntakeFieldKey = 'name',
  pendingTimeClarification?: PendingTimeClarification | null,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const nextStep = getNextMissingStep(details, fallbackStep);
  if (nextStep === 'confirm' && pendingTimeClarification) {
    return pendingTimeClarification.questionHi;
  }
  if (nextStep === 'confirm' && areCoreBookingFieldsValidlyCaptured(details)) {
    return buildSpokenConfirmationSummary(details, language);
  }
  return SHORT_STEP_QUESTION[nextStep] || PLAIN_STEP_QUESTION[nextStep];
}

export function pickCleanStepReplacement(
  currentStep: IntakeFieldKey,
  details: CollectedDetails,
  clarificationUsedForStep?: ReadonlySet<IntakeFieldKey>,
  preferClarification = false,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const targetStep = isFieldValidlyCaptured(details, currentStep)
    ? getNextMissingStep(details, currentStep)
    : currentStep;

  if (
    preferClarification &&
    targetStep === currentStep &&
    !clarificationUsedForStep?.has(currentStep)
  ) {
    return getFieldNotHeardLine(targetStep, language);
  }
  if (targetStep === 'confirm' && areCoreBookingFieldsValidlyCaptured(details)) {
    return buildSpokenConfirmationSummary(details, language);
  }
  return SHORT_STEP_QUESTION[targetStep] || PLAIN_STEP_QUESTION[targetStep];
}

const THIRD_PERSON_CALLER_ADDRESS_CUE =
  /\b(?:patient\s+k(?:i|a|e)\s+(?:umar|umr|age|naam|name|number|mobile|phone|pareshani|problem|samasya))\b|पेशेंट\s+क(?:ी|ा|े)\s+(?:उम्र|उमर|नाम|नंबर|मोबाइल|परेशानी|समस्या)/iu;

const INVENTED_DOCTOR_PRAISE_CUE =
  /\b(?:best\s+hain|sabse\s+(?:acche|achhe|badiya|badhiya|best)\s+(?:doctor|dr|hain)|top\s+doctor|highly\s+recommended|number\s+(?:1|one)\s+doctor|best\s+doctor)\b|सबसे\s+अच्छे\s+(?:डॉक्टर|हैं)|बेस्ट\s+(?:डॉक्टर|हैं)/iu;

const UNSENT_CONFIRMATION_PROMISE_CUE =
  /\b(?:(?:whatsapp|sms|message|msg|text)\s+(?:par|pe|mein|me|bhi)?\s*(?:confirmation|confirm|details|detail|bhej\s+(?:diya|denge|dungi|doongi|di)|aa\s+jayega|mil\s+jayega|send\s+kar)|confirmation\s+(?:message|sms|whatsapp)\s+(?:bhej|aa|mil|send))\b|(?:व्हाट्सऐप|व्हाट्सएप|एसएमएस|मैसेज)\s+(?:पर|पे|में)\s*(?:कन्फर्मेशन|मैसेज|डिटेल|भेज|आ\s+जाएगा|मिल\s+जाएगा)/iu;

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

function toAsciiDigits(text: string): string {
  return String(text || '').replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

export function mapIntakeStepToLockableField(
  step: IntakeFieldKey | null
): LockableField | null {
  if (!step || step === 'greeting' || step === 'confirm') return null;
  if (step === 'doctor') return 'doctor_name';
  return step;
}

export function mapLockableFieldToIntakeStep(
  field: LockableField | null | undefined
): IntakeFieldKey | null {
  if (!field) return null;
  if (field === 'doctor_name') return 'doctor';
  return field;
}

/**
 * Extracts all phone-like digit sequences (6+ digits, contiguous or separated by
 * spaces/hyphens/dots/commas, e.g. "1 2 3 4 5 6 7 8 0" or "94104 60640").
 * Excludes ISO dates, booking IDs (APT-...), and the configured hospital callback number.
 */
export function extractPhoneDigitSequences(
  rawText: string,
  hospitalCallbackNumber = '',
  hospitalEmergencyNumber = ''
): string[] {
  const ascii = toAsciiDigits(rawText);
  if (!ascii) return [];

  // Strip unambiguous non-phone tokens (booking IDs, ISO dates, times, fees, ages) before scanning digit runs
  const scrubbed = ascii
    .replace(/\b\d{8}-\d{2}-\d{3,}\b/g, ' ')
    .replace(/\bAPT-[A-Z0-9]+\b/gi, ' ')
    .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\s*(?:a\.?m\.?|p\.?m\.?)\b/gi, ' ')
    .replace(/(?:rs\.?|₹|inr)\s*\d[\d,]*/gi, ' ')
    .replace(
      /(?:umar|umr|age|उम्र|उमर)\s*:?\s*\d{1,3}(?:\s*(?:saal|sal|years?|yrs?|साल|वर्ष))?/giu,
      ' '
    )
    .replace(/\b\d{1,3}\s*(?:saal|sal|years?|yrs?|साल|वर्ष)\b/giu, ' ')
    // Never bridge across a comma into a standalone 6+ digit phone run (e.g. "29, 9876543210")
    .replace(/,\s*(?=\+?\d{6,})/g, ' | ');

  const allowedCallback = normalizePhoneDigits(toAsciiDigits(hospitalCallbackNumber));
  const rawCallbackDigits = toAsciiDigits(hospitalCallbackNumber).replace(/\D/g, '');
  const allowedEmergency = normalizePhoneDigits(toAsciiDigits(hospitalEmergencyNumber));
  const rawEmergencyDigits = toAsciiDigits(hospitalEmergencyNumber).replace(/\D/g, '');

  const matches = scrubbed.match(/(?:\+?\d[\d\s\-.,]{4,}\d|\d{6,})/g) ?? [];
  const results: string[] = [];

const SPOKEN_SINGLE_DIGIT_MAP: Record<string, string> = {
  zero: '0', oh: '0', shunya: '0', sunya: '0', 'शून्य': '0', 'सिफर': '0', 'ज़ीरो': '0', 'जीरो': '0',
  one: '1', ek: '1', 'एक': '1', 'वन': '1',
  two: '2', do: '2', 'दो': '2', 'टू': '2',
  three: '3', teen: '3', tin: '3', 'तीन': '3', 'थ्री': '3',
  four: '4', char: '4', chaar: '4', 'चार': '4', 'फोर': '4',
  five: '5', panch: '5', paanch: '5', 'पांच': '5', 'पाँच': '5', 'फाइव': '5',
  six: '6', chhe: '6', che: '6', chah: '6', chhah: '6', 'छह': '6', 'छे': '6', 'छः': '6', 'सिक्स': '6',
  seven: '7', saat: '7', sat: '7', 'सात': '7', 'सेवन': '7',
  eight: '8', aath: '8', ath: '8', 'आठ': '8', 'एट': '8',
  nine: '9', nau: '9', no: '9', 'नौ': '9', 'नाइन': '9',
};

function extractSpokenWordPhoneRuns(rawText: string): string[] {
  const tokens = toAsciiDigits(rawText)
    .toLowerCase()
    .split(/[\s,.\-–—।!?()[\]]+/)
    .filter(Boolean);
  const runs: string[] = [];
  let current = '';
  for (const tok of tokens) {
    if (/^\d$/.test(tok)) {
      current += tok;
      continue;
    }
    const mapped = SPOKEN_SINGLE_DIGIT_MAP[tok];
    if (mapped !== undefined && tok !== 'no') {
      current += mapped;
      continue;
    }
    if (current.length >= 6 && current.length <= 12) {
      runs.push(current);
    }
    current = '';
  }
  if (current.length >= 6 && current.length <= 12) {
    runs.push(current);
  }
  return runs;
}

  for (const m of matches) {
    const digitsOnly = m.replace(/\D/g, '');
    if (digitsOnly.length < 6) continue;
    // Ignore sequences that match the hospital's own callback/emergency numbers
    if (
      (allowedCallback && normalizePhoneDigits(digitsOnly) === allowedCallback) ||
      (rawCallbackDigits.length >= 6 && digitsOnly === rawCallbackDigits) ||
      (allowedEmergency && normalizePhoneDigits(digitsOnly) === allowedEmergency) ||
      (rawEmergencyDigits.length >= 6 && digitsOnly === rawEmergencyDigits)
    ) {
      continue;
    }
    results.push(digitsOnly);
  }
  // Also catch phone numbers read back as spoken Hindi/English/Devanagari single-digit words
  for (const run of extractSpokenWordPhoneRuns(scrubbed)) {
    if (
      (allowedCallback && normalizePhoneDigits(run) === allowedCallback) ||
      (rawCallbackDigits.length >= 6 && run === rawCallbackDigits) ||
      (allowedEmergency && normalizePhoneDigits(run) === allowedEmergency) ||
      (rawEmergencyDigits.length >= 6 && run === rawEmergencyDigits)
    ) {
      continue;
    }
    if (!results.includes(run)) {
      results.push(run);
    }
  }
  return results;
}

function normalizeTimeCanonical(raw: string): string {
  const parsed = parseHindiTime(raw);
  if (parsed.status === 'resolved' && parsed.canonicalTime) {
    return parsed.canonicalTime;
  }
  return toAsciiDigits(raw).trim().toUpperCase();
}

/**
 * Extracts explicit appointment times spoken in an agent line, ignoring
 * consultation schedule ranges (like "10:00 AM - 6:00 PM" or "subah 10 baje se shaam 6 baje tak").
 */
export function extractMentionedAppointmentTimes(rawText: string): string[] {
  return extractAllCanonicalTimesFromText(rawText);
}

const READBACK_CONTEXT_CUE =
  /\b(?:aapka|aapki|aapke|your|confirm|book(?:ed|ing)?|reschedul(?:e|ed)|slot|appointment|tareekh|tarikh|date|time|samay|details|sahi\s+hai|correct)\b|(?:आपका|आपकी|कन्फर्म|बुकिंग|अपॉइंटमेंट|तारीख|समय|सही\s+है)/iu;

/**
 * Matches explicit availability / unavailability / slot-offer statements
 * (e.g. "Dr. Vikram Patel 8 December shaam 7:00 baje available nahi hain",
 * "Kal subah 10 baje aur 11 baje available hai, kaunsa time theek rahega?")
 * so schedule explanations and conflict notices are NEVER killed as invented readbacks.
 */
const AVAILABILITY_OR_CONFLICT_STATEMENT_CUE =
  /\b(?:available\s+nahi|nahi\s+available|not\s+available|unavailable|already\s+booked|booked\s+hai|slot\s+nahi|slots?\s+available|available\s+(?:hai|hain)|free\s+(?:hai|hain)|mil\s+(?:jayenge|sakte|jaayenge)|baithte\s+hain|baithti\s+hain|doosra\s+(?:samay|time|slot|din|tareekh)|koi\s+aur\s+(?:samay|time|slot|din|tareekh)|kaunsa\s+(?:time|slot))\b|(?:अवेलेबल\s+नहीं|उपलब्ध\s+नहीं|स्लॉट\s+अवेलेबल\s+नहीं|बुक\s+है|अवेलेबल\s+है|उपलब्ध\s+हैं|मिल\s+जाएंगे|बैठते\s+हैं|दूसरा\s+(?:समय|स्लॉट|दिन)|कोई\s+और\s+(?:समय|स्लॉट|तारीख))/iu;

/**
 * Matches explicit phone-length validation messages (e.g. caller accidentally spoke
 * 9 digits and agent says "आपने 9 डिजिट का नंबर बताया है, कृपया 10 डिजिट का मोबाइल नंबर फिर से बताइए").
 */
const PHONE_DIGIT_COUNT_VALIDATION_CUE =
  /(?:\b(?:7|8|9|11|12)\s*(?:digit|digits|ank|number)\b|(?:सात|आठ|नौ|ग्यारह|बारह|7|8|9|11|12)\s*(?:डिजिट|अंक|अंकों)|(?:कम|ज़्यादा|ज्यादा|पूरा\s+नहीं|अधूरा|सही\s+नहीं|गलत)\s*(?:डिजिट|अंक|नंबर)?|(?:sirf|keval|only)\s*(?:7|8|9|11|12)|(?:सिर्फ|केवल)\s*(?:सात|आठ|नौ|7|8|9)|(?:10|दस)\s*(?:digit|digits|डिजिट|अंक|अंकों)\s*(?:का\s*)?(?:नहीं|होना\s+चाहिए|चाहिए|पूरा))/iu;

/**
 * Counts how many distinct booking fields are echoed inside an agent utterance
 * (used to detect a full multi-field confirmation recap when only a single-field
 * re-confirmation is permitted).
 */
function countRecappedFields(text: string, details: CollectedDetails): number {
  const low = toAsciiDigits(text).toLowerCase();
  let count = 0;
  if (details.name.trim()) {
    const first = details.name.trim().toLowerCase().split(/\s+/)[0];
    if (first && first.length >= 3 && low.includes(first)) count += 1;
  }
  if (details.age.trim() && new RegExp(`\\b${details.age.trim()}\\b`).test(low)) {
    count += 1;
  }
  if (details.phone.trim()) {
    const phoneDigits = normalizePhoneDigits(details.phone);
    if (phoneDigits && low.replace(/\D/g, '').includes(phoneDigits)) {
      count += 1;
    }
  }
  if (details.doctor_name.trim()) {
    const cleanDoc = details.doctor_name
      .toLowerCase()
      .replace(/^dr\.?\s*/i, '')
      .trim();
    const surname = cleanDoc.split(/\s+/).pop() || cleanDoc;
    if (surname && low.includes(surname)) count += 1;
  }
  if (details.date.trim() && resolveDateFromSpeech(text)) count += 1;
  if (details.time.trim() && extractMentionedAppointmentTimes(text).length > 0) {
    count += 1;
  }
  return count;
}

/**
 * Server-side Outbound Speech Guard (Fix Prompt #5):
 * Validates EVERY outgoing agent line against `collectedState` (and `savedBooking`),
 * per-step question lock, strict step order, and confirmation lock BEFORE it is spoken.
 */
export function validateOutboundSpeech(
  input: OutboundSpeechGuardInput
): OutboundSpeechGuardResult {
  const text = sanitizeAgentUtterance(input.text);
  if (!text) {
    return { allowed: true, askedStep: null };
  }

  // Emergency guidance and location help turns must NOT be blocked by booking step/readback guards
  if (input.isEmergencyTurn || input.isLocationTurn) {
    return { allowed: true, askedStep: null };
  }

  const askedStep = detectAskedFieldInAgentText(text);
  const now = input.now ?? new Date();
  const expectedPhone = normalizePhoneDigits(
    input.savedBooking?.phone || input.details.phone || ''
  );
  const expectedDate = (
    input.savedBooking?.appointment_date ||
    input.details.date ||
    ''
  ).trim();
  const expectedTimeRaw = (
    input.savedBooking?.appointment_time ||
    input.details.time ||
    ''
  ).trim();
  const expectedTime = expectedTimeRaw
    ? normalizeTimeCanonical(expectedTimeRaw)
    : '';

  const isExistingBookingFlow =
    input.details.intent === 'reschedule' ||
    input.details.intent === 'cancel' ||
    input.details.intent === 'inquiry' ||
    input.details.intent === 'followup';

  const foundList = input.foundBookings ?? [];
  const allowedPhones = new Set<string>();
  const allowedDates = new Set<string>();
  const allowedTimes = new Set<string>();

  if (expectedPhone) allowedPhones.add(expectedPhone);
  if (expectedDate) allowedDates.add(expectedDate);
  if (expectedTime) allowedTimes.add(expectedTime);

  // Only allow reading back dates/times/phones from `foundBookings` when checking,
  // rescheduling, or cancelling existing appointments (NEVER bleed old bookings into a NEW booking!)
  if (isExistingBookingFlow) {
    for (const b of foundList) {
      const bp = normalizePhoneDigits(b.phone || '');
      if (bp) allowedPhones.add(bp);
      if (b.appointment_date?.trim()) allowedDates.add(b.appointment_date.trim());
      if (b.appointment_time?.trim()) {
        allowedTimes.add(normalizeTimeCanonical(b.appointment_time.trim()));
      }
    }
  }

  // ── RULE 0: TONE, DB-FACTS ONLY & NO UNSENT SMS/WHATSAPP PROMISES ──
  if (THIRD_PERSON_CALLER_ADDRESS_CUE.test(text)) {
    return {
      allowed: false,
      reason: 'third_person_address',
      askedStep,
      replacement: SHORT_STEP_QUESTION[input.currentStep] || PLAIN_STEP_QUESTION[input.currentStep],
      detail: 'Spoke in third person ("patient ki umar/naam") instead of second person ("Aapki...")',
    };
  }

  if (INVENTED_DOCTOR_PRAISE_CUE.test(text)) {
    return {
      allowed: false,
      reason: 'invented_doctor_praise',
      askedStep,
      replacement: pickCleanStepReplacement(
        input.currentStep,
        input.details,
        input.clarificationUsedForStep,
        false
      ),
      detail: 'Invented subjective doctor praise ("best hain" / "sabse acche") not present in DB',
    };
  }

  if (
    UNSENT_CONFIRMATION_PROMISE_CUE.test(text) &&
    !(input.whatsappConfirmationEnabled && input.savedBooking)
  ) {
    return {
      allowed: false,
      reason: 'unsent_confirmation_promise',
      askedStep,
      replacement: pickCleanStepReplacement(
        input.currentStep,
        input.details,
        input.clarificationUsedForStep,
        false
      ),
      detail: 'Promised SMS/WhatsApp confirmation message that is not actually sent',
    };
  }

  // ── RULE 2: NO INVENTED / MISMATCHED READBACK (Phone, Date, Time) ──
  // 2a. Phone digit sequences
  const isPhoneValidationReply =
    input.currentStep === 'phone' && PHONE_DIGIT_COUNT_VALIDATION_CUE.test(text);
  const callerInvalidPhone = (input.lastCallerInvalidPhoneDigits || '').replace(
    /\D/g,
    ''
  );
  if (isPhoneValidationReply && callerInvalidPhone.length >= 6) {
    allowedPhones.add(callerInvalidPhone);
  }

  const spokenPhoneSeqs = extractPhoneDigitSequences(
    text,
    input.hospitalCallbackNumber,
    input.hospitalEmergencyNumber
  );
  if (spokenPhoneSeqs.length > 0) {
    if (allowedPhones.size === 0) {
      const nextStep = getNextMissingStep(input.details, input.currentStep);
      const replacement =
        nextStep === 'phone'
          ? pickCleanStepReplacement(
              'phone',
              input.details,
              input.clarificationUsedForStep,
              input.stepQuestionsEmitted.has('phone')
            )
          : buildNextStepOrConfirmLine(
              input.details,
              input.currentStep,
              input.pendingTimeClarification
            );
      return {
        allowed: false,
        reason: 'invented_phone_readback',
        askedStep,
        replacement,
        detail: `Spoke digits [${spokenPhoneSeqs.join(', ')}] while collectedState.phone is empty`,
      };
    }

    const asciiTrimmed = toAsciiDigits(text).trim();
    const endsWithDigitToken = /\d\s*[.,\-]*$/.test(asciiTrimmed);
    const mismatch = spokenPhoneSeqs.find((seq, idx) => {
      const normSeq = normalizePhoneDigits(seq);
      if (allowedPhones.has(normSeq) || allowedPhones.has(seq)) {
        return false;
      }
      // While streaming incremental chunks (e.g. "आपका मोबाइल नंबर 941046" on the way
      // to "9410460640"), NEVER kill a valid leading prefix of a captured 10-digit number!
      const isTrailingStreamingPrefix =
        Boolean(input.isStreaming) &&
        idx === spokenPhoneSeqs.length - 1 &&
        endsWithDigitToken &&
        seq.length < 10;
      if (isTrailingStreamingPrefix) {
        const strippedSeq = seq.replace(/^(?:91|0)/, '');
        for (const allowed of allowedPhones) {
          if (
            allowed.startsWith(seq) ||
            (strippedSeq.length >= 4 && allowed.startsWith(strippedSeq))
          ) {
            return false;
          }
        }
      }
      return true;
    });
    if (mismatch) {
      const allReadyForConfirm =
        input.currentStep === 'confirm' &&
        !input.pendingTimeClarification &&
        isFieldValidlyCaptured(input.details, 'name') &&
        isFieldValidlyCaptured(input.details, 'age') &&
        isFieldValidlyCaptured(input.details, 'phone') &&
        isFieldValidlyCaptured(input.details, 'service') &&
        isFieldValidlyCaptured(input.details, 'doctor') &&
        isFieldValidlyCaptured(input.details, 'date') &&
        isFieldValidlyCaptured(input.details, 'time');
      const statePhoneLine = expectedPhone
        ? buildExactStateReadbackLine(
            'phone',
            { ...input.details, phone: expectedPhone },
            'hindi'
          )
        : '';
      const replacement = allReadyForConfirm
        ? buildSpokenConfirmationSummary(input.details, 'hindi')
        : statePhoneLine ||
          pickCleanStepReplacement(
            input.currentStep,
            input.details,
            input.clarificationUsedForStep,
            false
          );
      return {
        allowed: false,
        reason: 'mismatched_phone_readback',
        askedStep,
        replacement,
        detail: `Spoke phone "${mismatch}" instead of captured "${expectedPhone || Array.from(allowedPhones).join('/')}"`,
      };
    }
  }

  const isAvailabilityOrConflictExplanation =
    Boolean(input.isSlotConflictTurn) ||
    AVAILABILITY_OR_CONFLICT_STATEMENT_CUE.test(text);

  // 2b. Date readback validation (skip during slot-conflict or availability explanations)
  if (!isAvailabilityOrConflictExplanation) {
    const mentionedDate = resolveDateFromSpeech(text, now);
    if (
      mentionedDate &&
      (READBACK_CONTEXT_CUE.test(text) ||
        input.currentStep === 'confirm' ||
        input.currentStep === 'date')
    ) {
      if (allowedDates.size === 0) {
        const replacement = buildNextStepOrConfirmLine(
          input.details,
          input.currentStep,
          input.pendingTimeClarification
        );
        return {
          allowed: false,
          reason: 'invented_date_readback',
          askedStep,
          replacement,
          detail: `Spoke date "${mentionedDate}" while collectedState.date is empty`,
        };
      }
      const hasExplicitYear = /\b20\d{2}\b/.test(text);
      const isExistingBookingReadback =
        input.details.intent === 'reschedule' ||
        input.details.intent === 'cancel' ||
        input.details.intent === 'inquiry';
      const mentionedMonthDay = mentionedDate.slice(5);
      const matchesExistingBookingMonthDay =
        isExistingBookingReadback &&
        !hasExplicitYear &&
        Array.from(allowedDates).some((d) => d.slice(5) === mentionedMonthDay);
      if (!allowedDates.has(mentionedDate) && !matchesExistingBookingMonthDay) {
        const allReadyForConfirm =
          input.currentStep === 'confirm' &&
          !input.pendingTimeClarification &&
          isFieldValidlyCaptured(input.details, 'name') &&
          isFieldValidlyCaptured(input.details, 'age') &&
          isFieldValidlyCaptured(input.details, 'phone') &&
          isFieldValidlyCaptured(input.details, 'service') &&
          isFieldValidlyCaptured(input.details, 'doctor') &&
          isFieldValidlyCaptured(input.details, 'date') &&
          isFieldValidlyCaptured(input.details, 'time');
        const stateDateLine = expectedDate
          ? buildExactStateReadbackLine(
              'date',
              { ...input.details, date: expectedDate },
              'hindi'
            )
          : '';
        const replacement = allReadyForConfirm
          ? buildSpokenConfirmationSummary(input.details, 'hindi')
          : stateDateLine ||
            pickCleanStepReplacement(
              input.currentStep,
              input.details,
              input.clarificationUsedForStep,
              false
            );
        return {
          allowed: false,
          reason: 'mismatched_date_readback',
          askedStep,
          replacement,
          detail: `Spoke date "${mentionedDate}" instead of captured "${expectedDate || Array.from(allowedDates).join('/')}"`,
        };
      }
    }
  }

  // 2c. Time readback validation (schedule ranges like "10:00 AM - 6:00 PM" are already stripped)
  const isTimeClarificationLine = isBareTwelveClarificationQuestion(text);
  if (!isAvailabilityOrConflictExplanation && !isTimeClarificationLine) {
    const mentionedTimes = extractMentionedAppointmentTimes(text);
    if (mentionedTimes.length > 0) {
      if (allowedTimes.size === 0) {
        const nextStep = getNextMissingStep(input.details, input.currentStep);
        const replacement =
          input.pendingTimeClarification &&
          (nextStep === 'time' || nextStep === 'confirm')
            ? input.pendingTimeClarification.questionHi
            : nextStep === 'time'
              ? 'Maaf kijiye, aap kis samay aana chahenge?'
              : buildNextStepOrConfirmLine(
                  input.details,
                  input.currentStep,
                  input.pendingTimeClarification
                );
        return {
          allowed: false,
          reason: 'invented_time_readback',
          askedStep,
          replacement,
          detail: `Spoke time [${mentionedTimes.join(', ')}] while collectedState.time is empty`,
        };
      }
      const mismatchTime = mentionedTimes.find((t) => {
        if (allowedTimes.has(t)) return false;
        // Bare ambiguous "12 baje" when 12:00 PM is already stored is acceptable in informal echo,
        // but NEVER when 12:00 AM is stored or another hour is stored.
        if (t.endsWith(' AMBIGUOUS')) {
          const prefix = t.replace(/\s+AMBIGUOUS$/, '');
          if (allowedTimes.has(`${prefix} PM`)) return false;
        }
        return true;
      });
      if (mismatchTime && (READBACK_CONTEXT_CUE.test(text) || input.currentStep === 'confirm' || input.currentStep === 'time')) {
        const allReadyForConfirm =
          input.currentStep === 'confirm' &&
          !input.pendingTimeClarification &&
          isFieldValidlyCaptured(input.details, 'name') &&
          isFieldValidlyCaptured(input.details, 'age') &&
          isFieldValidlyCaptured(input.details, 'phone') &&
          isFieldValidlyCaptured(input.details, 'service') &&
          isFieldValidlyCaptured(input.details, 'doctor') &&
          isFieldValidlyCaptured(input.details, 'date') &&
          isFieldValidlyCaptured(input.details, 'time');
        const stateTimeLine = expectedTime
          ? buildExactStateReadbackLine(
              'time',
              { ...input.details, time: expectedTime },
              'hindi'
            )
          : '';
        const replacement = allReadyForConfirm
          ? buildSpokenConfirmationSummary(input.details, 'hindi')
          : input.pendingTimeClarification
            ? input.pendingTimeClarification.questionHi
            : stateTimeLine || 'Maaf kijiye, aap kis samay aana chahenge?';
        return {
          allowed: false,
          reason: 'mismatched_time_readback',
          askedStep,
          replacement,
          detail: `Spoke time "${mismatchTime}" instead of captured "${expectedTime || Array.from(allowedTimes).join('/')}"`,
        };
      }
    }
  }

  // 2d. Doctor readback validation (on confirm step, only the stored doctor may be named)
  const expectedDoctor = (
    input.savedBooking?.doctor_name ||
    input.details.doctor_name ||
    ''
  ).trim();
  const activeDoctorList = (input.activeDoctorNames ?? [])
    .map((d) => String(d || '').trim())
    .filter(Boolean);
  if (
    !isExistingBookingFlow &&
    !isAvailabilityOrConflictExplanation &&
    activeDoctorList.length > 0 &&
    (input.currentStep === 'confirm' || Boolean(input.savedBooking))
  ) {
    const lowText = text.toLowerCase();
    const mentionsDoctor = (docName: string): boolean => {
      const stripped = docName.toLowerCase().replace(/^dr\.?\s*/i, '').trim();
      if (!stripped) return false;
      if (lowText.includes(stripped)) return true;
      const parts = stripped.split(/\s+/).filter((p) => p.length >= 4);
      const last = parts[parts.length - 1];
      return Boolean(last && new RegExp(`(?:dr\\.?|डॉ\\.?|doctor|डॉक्टर)\\s+[^,।.?!]{0,18}\\b${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'iu').test(lowText));
    };
    const mentionedDocs = activeDoctorList.filter((d) => mentionsDoctor(d));
    if (mentionedDocs.length > 0) {
      if (!expectedDoctor) {
        const replacement = buildNextStepOrConfirmLine(
          input.details,
          input.currentStep,
          input.pendingTimeClarification
        );
        return {
          allowed: false,
          reason: 'invented_doctor_readback',
          askedStep,
          replacement,
          detail: `Spoke doctor [${mentionedDocs.join(', ')}] while collectedState.doctor_name is empty`,
        };
      }
      const normExpected = expectedDoctor.toLowerCase().replace(/^dr\.?\s*/i, '').trim();
      const mismatchedDoc = mentionedDocs.find(
        (d) => d.toLowerCase().replace(/^dr\.?\s*/i, '').trim() !== normExpected
      );
      if (mismatchedDoc) {
        const replacement =
          input.currentStep === 'confirm' &&
          areCoreBookingFieldsValidlyCaptured(input.details)
            ? buildSpokenConfirmationSummary(input.details, 'hindi')
            : buildExactStateReadbackLine('doctor', { ...input.details, doctor_name: expectedDoctor }, 'hindi');
        return {
          allowed: false,
          reason: 'mismatched_doctor_readback',
          askedStep,
          replacement,
          detail: `Spoke doctor "${mismatchedDoc}" instead of captured "${expectedDoctor}"`,
        };
      }
    }
  }

  // Existing-appointment flows (reschedule, cancel, check/inquiry, no-show followup) do NOT
  // follow the 8-step NEW booking intake order (name -> age -> phone -> service -> doctor -> date -> time -> confirm).
  // Allow asking phone/name directly, listing all found appointments, and asking new date/time freely!
  if (isExistingBookingFlow) {
    return { allowed: true, askedStep };
  }

  // During a slot conflict / unavailable-slot resolution turn, the agent MUST be allowed
  // to ask the caller for an alternative date or time even if date/time were previously locked.
  const isResolvingSlotConflictDateOrTime =
    Boolean(input.isSlotConflictTurn) &&
    (askedStep === 'date' || askedStep === 'time');

  const pendingStep = mapLockableFieldToIntakeStep(input.pendingChangeField);

  // ── RULE 3: CONFIRMATION ONCE, THEN LOCKED + SINGLE-FIELD CHANGE FLOW ──
  if (isResolvingSlotConflictDateOrTime) {
    return { allowed: true, askedStep };
  }
  if (input.pendingChangeField && pendingStep) {
    // During a caller-volunteered single-field change, NEVER ask a different locked field
    // and NEVER recite a full multi-field confirmation recap (re-confirm ONLY that one field!).
    if (askedStep && askedStep !== pendingStep && askedStep !== 'confirm') {
      return {
        allowed: false,
        reason: 'single_field_reconfirm_only',
        askedStep,
        replacement: SHORT_STEP_QUESTION[pendingStep] || PLAIN_STEP_QUESTION[pendingStep],
        detail: `Asked "${askedStep}" during single-field change for "${pendingStep}"`,
      };
    }
    if (
      (askedStep === 'confirm' || isConfirmationSummaryRequest(text)) &&
      countRecappedFields(text, input.details) >= 3
    ) {
      return {
        allowed: false,
        reason: 'single_field_reconfirm_only',
        askedStep,
        replacement: SHORT_STEP_QUESTION[pendingStep] || PLAIN_STEP_QUESTION[pendingStep],
        detail: `Recited full multi-field confirmation summary instead of single changed field "${pendingStep}"`,
      };
    }
  } else if (input.confirmationLocked) {
    // Confirmation is hard-locked: NEVER emit a 2nd confirmation summary or re-ask ANY confirmed field!
    if (askedStep === 'confirm' || isConfirmationSummaryRequest(text)) {
      return {
        allowed: false,
        reason: 'confirmation_already_locked',
        askedStep: 'confirm',
        replacement: 'Dhanyavaad, main aapki appointment save kar rahi hoon.',
        detail: 'Confirmation already locked — second confirmation request blocked',
      };
    }
    if (askedStep && askedStep !== 'greeting') {
      return {
        allowed: false,
        reason: 'locked_field_reask',
        askedStep,
        replacement: 'Dhanyavaad, aapki saari jaankari darj ho chuki hai.',
        detail: `Cannot re-ask "${askedStep}" after confirmation is locked`,
      };
    }
  }

  const awaitingPhoneReadbackConfirm = Boolean(
    input.pendingPhoneReadbackConfirm && input.pendingPhoneReadbackConfirm.trim()
  );
  const normalizedPendingPhoneReadback = awaitingPhoneReadbackConfirm
    ? normalizePhoneDigits(input.pendingPhoneReadbackConfirm!)
    : '';
  const isPhoneReadbackConfirmLine =
    awaitingPhoneReadbackConfirm &&
    normalizedPendingPhoneReadback.length === 10 &&
    spokenPhoneSeqs.some((seq) => normalizePhoneDigits(seq) === normalizedPendingPhoneReadback);

  // ── RULE 4: STRICT STEP ORDER (name → age → phone → problem → doctor → date → time → confirm) ──
  if (
    input.pendingTimeClarification &&
    !isPhoneReadbackConfirmLine &&
    (askedStep === 'confirm' || isConfirmationSummaryRequest(text))
  ) {
    return {
      allowed: false,
      reason: 'out_of_order_step',
      askedStep: 'confirm',
      replacement: input.pendingTimeClarification.questionHi,
      detail: 'Cannot advance to confirm while AM/PM time clarification is still pending',
    };
  }

  if (
    askedStep &&
    askedStep !== 'greeting' &&
    input.currentStep !== 'greeting' &&
    !input.pendingChangeField &&
    !(isPhoneReadbackConfirmLine && askedStep === 'confirm')
  ) {
    const currentIdx = STRICT_STEP_ORDER.indexOf(input.currentStep);
    const askedIdx = STRICT_STEP_ORDER.indexOf(askedStep);
    if (currentIdx >= 0 && askedIdx > currentIdx) {
      const replacement =
        input.currentStep === 'confirm' ||
        isFieldValidlyCaptured(input.details, input.currentStep)
          ? buildNextStepOrConfirmLine(
              input.details,
              input.currentStep,
              input.pendingTimeClarification
            )
          : pickCleanStepReplacement(
              input.currentStep,
              input.details,
              input.clarificationUsedForStep,
              false
            );
      return {
        allowed: false,
        reason: 'out_of_order_step',
        askedStep,
        replacement,
        detail: `Step "${askedStep}" cannot be emitted before "${input.currentStep}" is captured`,
      };
    }
  }

  // ── RULE 3b: LOCKED FIELD RE-ASK BLOCK ──
  if (
    askedStep &&
    askedStep !== pendingStep &&
    !(askedStep === 'phone' && awaitingPhoneReadbackConfirm)
  ) {
    const lockable = mapIntakeStepToLockableField(askedStep);
    if (lockable && input.lockedFields.has(lockable)) {
      const replacement = buildNextStepOrConfirmLine(
        input.details,
        input.currentStep,
        input.pendingTimeClarification
      );
      return {
        allowed: false,
        reason: 'locked_field_reask',
        askedStep,
        replacement,
        detail: `Field "${askedStep}" is already captured and locked`,
      };
    }
  }

  // ── RULE 1: STEP QUESTION REPEAT GUARD (ONLY when a valid answer is ALREADY captured!) ──
  // If the field is still missing or invalid (e.g. age heard as fragment "sale" or date not yet
  // captured), re-asking in short form MUST be allowed — never trap the call in silence.
  if (
    askedStep &&
    askedStep !== 'greeting' &&
    askedStep !== pendingStep &&
    !(askedStep === 'phone' && (isPhoneValidationReply || awaitingPhoneReadbackConfirm)) &&
    input.stepQuestionsEmitted.has(askedStep) &&
    isFieldValidlyCaptured(input.details, askedStep)
  ) {
    const nextStep = getNextMissingStep(input.details, input.currentStep);
    const replacement = buildNextStepOrConfirmLine(
      input.details,
      input.currentStep,
      input.pendingTimeClarification
    );
    return {
      allowed: false,
      reason: 'step_question_already_asked',
      askedStep,
      replacement,
      detail: `Step "${askedStep}" is already validly captured — moving forward to "${nextStep}"`,
    };
  }

  return { allowed: true, askedStep };
}

const READ_ONLY_CACHEABLE_TOOLS = new Set([
  'get_hospital_info',
  'get_doctor_schedule',
  'get_doctors_for_problem',
]);

function stableNormalizeArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args || {})
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(([key, value]) => [
      key.trim().toLowerCase(),
      typeof value === 'string'
        ? value.trim().toLowerCase().replace(/\s+/g, ' ')
        : value,
    ] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/**
 * Per-call in-memory cache for read-only tool calls
 * (`get_hospital_info`, `get_doctor_schedule`, `get_doctors_for_problem`)
 * so identical lookups within the same call never repeat DB/repo work.
 */
export class SessionToolCache {
  private readonly store = new Map<string, ToolExecutionResult>();
  private hits = 0;
  private misses = 0;

  isCacheable(toolName: string): boolean {
    return READ_ONLY_CACHEABLE_TOOLS.has(toolName);
  }

  buildKey(toolName: string, args: Record<string, unknown>): string {
    return `${toolName}:${stableNormalizeArgs(args)}`;
  }

  get(
    toolName: string,
    args: Record<string, unknown>
  ): ToolExecutionResult | undefined {
    if (!this.isCacheable(toolName)) return undefined;
    const key = this.buildKey(toolName, args);
    const hit = this.store.get(key);
    if (!hit) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return {
      ...hit,
      response: { ...hit.response },
      cached: true,
    };
  }

  set(
    toolName: string,
    args: Record<string, unknown>,
    result: ToolExecutionResult
  ): void {
    if (!this.isCacheable(toolName)) return;
    if (result.response.ok !== true) return;
    const key = this.buildKey(toolName, args);
    this.store.set(key, {
      ...result,
      response: { ...result.response },
    });
  }

  /** Invalidates schedule entries if a booking mutation changes slot availability during the call. */
  invalidateSchedules(): void {
    for (const key of Array.from(this.store.keys())) {
      if (key.startsWith('get_doctor_schedule:')) {
        this.store.delete(key);
      }
    }
  }

  getStats(): { hits: number; misses: number; size: number } {
    return { hits: this.hits, misses: this.misses, size: this.store.size };
  }
}
