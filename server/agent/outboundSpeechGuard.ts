import type { BookingRecord, CollectedDetails } from '../../shared/types.ts';
import type { IntakeFieldKey } from './conversationController.ts';
import type { LockableField } from './collectedState.ts';
import { resolveDateFromSpeech } from './collectedState.ts';
import { normalizePhoneDigits } from './detailExtractor.ts';
import {
  detectAskedFieldInAgentText,
  isConfirmationSummaryRequest,
  sanitizeAgentUtterance,
} from './replyCompleteness.ts';
import type { ToolExecutionResult } from './tools.ts';

export const CLARIFICATION_LINE =
  'Sorry, sunai nahi diya — ek baar phir batayenge?';

export const SILENCE_BRIDGE_LINE = 'Ek second, check kar rahi hoon…';

/** Delay before emitting the single allowed bridging line when response/tool takes long (6-8s). */
export const SILENCE_BRIDGE_DELAY_MS = 6_500;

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
  name: 'Kripya apna poora naam batayein.',
  age: 'Kripya patient ki umar batayein.',
  phone: 'Kripya apna 10-digit mobile number batayein.',
  service: 'Aapko kis pareshani ya problem ke liye appointment chahiye?',
  doctor: 'Aap kis doctor se milna chahenge?',
  date: 'Aapko kis tareekh ya din ki appointment chahiye?',
  time: 'Aapko kis samay ka slot chahiye?',
  confirm: 'Kya ye saari details sahi hain? Kya main appointment confirm kar doon?',
};

export type OutboundGuardViolationReason =
  | 'invented_phone_readback'
  | 'mismatched_phone_readback'
  | 'invented_date_readback'
  | 'mismatched_date_readback'
  | 'invented_time_readback'
  | 'mismatched_time_readback'
  | 'confirmation_already_locked'
  | 'single_field_reconfirm_only'
  | 'locked_field_reask'
  | 'out_of_order_step'
  | 'step_question_already_asked';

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
  isSlotConflictTurn?: boolean;
  /** True while validating incremental streaming outputTranscription chunks (before turnComplete). */
  isStreaming?: boolean;
  /** Raw 6-12 digit invalid phone sequence the caller just spoke (e.g. accidental 9 digits). */
  lastCallerInvalidPhoneDigits?: string;
  now?: Date;
}

export interface OutboundSpeechGuardResult {
  allowed: boolean;
  reason?: OutboundGuardViolationReason;
  askedStep: IntakeFieldKey | null;
  replacement?: string;
  detail?: string;
}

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
  hospitalCallbackNumber = ''
): string[] {
  const ascii = toAsciiDigits(rawText);
  if (!ascii) return [];

  // Strip unambiguous non-phone tokens before scanning digit runs
  const scrubbed = ascii
    .replace(/\bAPT-[A-Z0-9]+\b/gi, ' ')
    .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\s*(?:a\.?m\.?|p\.?m\.?)\b/gi, ' ')
    .replace(/(?:rs\.?|₹|inr)\s*\d[\d,]*/gi, ' ');

  const allowedCallback = normalizePhoneDigits(toAsciiDigits(hospitalCallbackNumber));
  const rawCallbackDigits = toAsciiDigits(hospitalCallbackNumber).replace(/\D/g, '');

  const matches = scrubbed.match(/(?:\+?\d[\d\s\-.,]{4,}\d|\d{6,})/g) ?? [];
  const results: string[] = [];

  for (const m of matches) {
    const digitsOnly = m.replace(/\D/g, '');
    if (digitsOnly.length < 6) continue;
    // Ignore sequences that match the hospital's own callback/reception number
    if (
      (allowedCallback && normalizePhoneDigits(digitsOnly) === allowedCallback) ||
      (rawCallbackDigits.length >= 6 && digitsOnly === rawCallbackDigits)
    ) {
      continue;
    }
    results.push(digitsOnly);
  }
  return results;
}

/**
 * Removes doctor consultation schedule ranges (e.g. "10:00 AM - 6:00 PM",
 * "10 AM to 6 PM", "10 baje se 6 baje tak") so schedule quotes are never
 * mistaken for an invented appointment time readback.
 */
function stripScheduleTimeRanges(text: string): string {
  return text
    .replace(
      /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*(?:-|–|—|to|se|से)\s*\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/giu,
      ' '
    )
    .replace(
      /\b\d{1,2}(?::\d{2})?\s*(?:baje|बजे)?\s*(?:se|से|to|-|–)\s*\d{1,2}(?::\d{2})?\s*(?:baje|बजे)\s*(?:tak|तक)?\b/giu,
      ' '
    );
}

function normalizeTimeCanonical(raw: string): string {
  const ascii = toAsciiDigits(raw).trim().toLowerCase();
  const m = ascii.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (m) {
    const h = Number(m[1]);
    const min = m[2] ?? '00';
    const mer = m[3].startsWith('p') ? 'PM' : 'AM';
    return `${h}:${min} ${mer}`;
  }
  const baje = ascii.match(
    /(?:(subah|morning|dopahar|afternoon|shaam|sham|evening|raat|night|सुबह|दोपहर|शाम|रात)\s+)?(\d{1,2})(?::(\d{2}))?\s*(?:baje|बजे)/iu
  );
  if (baje) {
    const period = (baje[1] || '').toLowerCase();
    const h = Number(baje[2]);
    const min = baje[3] ?? '00';
    let mer = 'AM';
    if (
      period === 'shaam' ||
      period === 'sham' ||
      period === 'evening' ||
      period === 'dopahar' ||
      period === 'afternoon' ||
      period === 'raat' ||
      period === 'night' ||
      period === 'दोपहर' ||
      period === 'शाम' ||
      period === 'रात' ||
      (h >= 1 && h <= 7 && period !== 'subah' && period !== 'morning' && period !== 'सुबह')
    ) {
      mer = 'PM';
    }
    return `${h}:${min} ${mer}`;
  }
  return ascii.toUpperCase();
}

/**
 * Extracts explicit appointment times spoken in an agent line, ignoring
 * consultation schedule ranges (like "10:00 AM - 6:00 PM").
 */
export function extractMentionedAppointmentTimes(rawText: string): string[] {
  const stripped = stripScheduleTimeRanges(toAsciiDigits(rawText));
  const found = new Set<string>();

  const ampmRegex = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/gi;
  for (const m of stripped.matchAll(ampmRegex)) {
    const h = Number(m[1]);
    if (h >= 1 && h <= 12) {
      found.add(normalizeTimeCanonical(m[0]));
    }
  }

  const bajeRegex =
    /(?:(subah|morning|dopahar|afternoon|shaam|sham|evening|raat|night|सुबह|दोपहर|शाम|रात)\s+)?(\d{1,2})(?::(\d{2}))?\s*(?:baje|बजे)/giu;
  for (const m of stripped.matchAll(bajeRegex)) {
    const h = Number(m[2]);
    if (h >= 1 && h <= 12) {
      found.add(normalizeTimeCanonical(m[0]));
    }
  }

  return Array.from(found);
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
    input.hospitalCallbackNumber
  );
  if (spokenPhoneSeqs.length > 0) {
    if (allowedPhones.size === 0) {
      const replacement = input.stepQuestionsEmitted.has('phone')
        ? CLARIFICATION_LINE
        : PLAIN_STEP_QUESTION.phone;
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
      return {
        allowed: false,
        reason: 'mismatched_phone_readback',
        askedStep,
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
    if (mentionedDate && READBACK_CONTEXT_CUE.test(text)) {
      if (allowedDates.size === 0) {
        const replacement = input.stepQuestionsEmitted.has(input.currentStep)
          ? CLARIFICATION_LINE
          : PLAIN_STEP_QUESTION[input.currentStep];
        return {
          allowed: false,
          reason: 'invented_date_readback',
          askedStep,
          replacement,
          detail: `Spoke date "${mentionedDate}" while collectedState.date is empty`,
        };
      }
      if (!allowedDates.has(mentionedDate)) {
        return {
          allowed: false,
          reason: 'mismatched_date_readback',
          askedStep,
          detail: `Spoke date "${mentionedDate}" instead of captured "${expectedDate || Array.from(allowedDates).join('/')}"`,
        };
      }
    }
  }

  // 2c. Time readback validation (schedule ranges like "10:00 AM - 6:00 PM" are already stripped)
  if (!isAvailabilityOrConflictExplanation) {
    const mentionedTimes = extractMentionedAppointmentTimes(text);
    if (mentionedTimes.length > 0 && READBACK_CONTEXT_CUE.test(text)) {
      if (allowedTimes.size === 0) {
        const replacement = input.stepQuestionsEmitted.has(input.currentStep)
          ? CLARIFICATION_LINE
          : PLAIN_STEP_QUESTION[input.currentStep];
        return {
          allowed: false,
          reason: 'invented_time_readback',
          askedStep,
          replacement,
          detail: `Spoke time [${mentionedTimes.join(', ')}] while collectedState.time is empty`,
        };
      }
      const mismatchTime = mentionedTimes.find((t) => !allowedTimes.has(t));
      if (mismatchTime) {
        return {
          allowed: false,
          reason: 'mismatched_time_readback',
          askedStep,
          detail: `Spoke time "${mismatchTime}" instead of captured "${expectedTime || Array.from(allowedTimes).join('/')}"`,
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
        detail: 'Confirmation already locked — second confirmation request blocked',
      };
    }
    if (askedStep && askedStep !== 'greeting') {
      return {
        allowed: false,
        reason: 'locked_field_reask',
        askedStep,
        detail: `Cannot re-ask "${askedStep}" after confirmation is locked`,
      };
    }
  }

  // ── RULE 4: STRICT STEP ORDER (name → age → phone → problem → doctor → date → time → confirm) ──
  if (
    askedStep &&
    askedStep !== 'greeting' &&
    input.currentStep !== 'greeting' &&
    !input.pendingChangeField
  ) {
    const currentIdx = STRICT_STEP_ORDER.indexOf(input.currentStep);
    const askedIdx = STRICT_STEP_ORDER.indexOf(askedStep);
    if (currentIdx >= 0 && askedIdx > currentIdx) {
      const replacement = input.stepQuestionsEmitted.has(input.currentStep)
        ? CLARIFICATION_LINE
        : PLAIN_STEP_QUESTION[input.currentStep];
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
  if (askedStep && askedStep !== pendingStep) {
    const lockable = mapIntakeStepToLockableField(askedStep);
    if (lockable && input.lockedFields.has(lockable)) {
      const replacement = input.stepQuestionsEmitted.has(input.currentStep)
        ? CLARIFICATION_LINE
        : PLAIN_STEP_QUESTION[input.currentStep];
      return {
        allowed: false,
        reason: 'locked_field_reask',
        askedStep,
        replacement,
        detail: `Field "${askedStep}" is already captured and locked`,
      };
    }
  }

  // ── RULE 1: EACH QUESTION EXACTLY ONCE (Step Lock) ──
  // Allow an explicit digit-count validation reply on the phone step (e.g. caller spoke
  // 9 digits and agent politely asks for the full 10-digit number).
  if (
    askedStep &&
    askedStep !== 'greeting' &&
    askedStep !== pendingStep &&
    !(askedStep === 'phone' && isPhoneValidationReply) &&
    input.stepQuestionsEmitted.has(askedStep)
  ) {
    return {
      allowed: false,
      reason: 'step_question_already_asked',
      askedStep,
      replacement: CLARIFICATION_LINE,
      detail: `Full question for step "${askedStep}" was already emitted once — use clarification line instead`,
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
