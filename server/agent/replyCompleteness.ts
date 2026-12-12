import type { ConversationIntent } from '../../shared/types.ts';
import type { IntakeFieldKey } from './conversationController.ts';

export interface ReplyCompletenessResult {
  complete: boolean;
  reason: string;
}

const UNEXPECTED_CANCEL_REPLY_PATTERN =
  /(?:cancel\s+(?:the\s+|your\s+|an?\s+)?(?:appointment|booking)|to\s+cancel\s+(?:the\s+|your\s+)?(?:appointment|booking)|(?:appointment|booking)\s+cancel\s+karne|(?:बुकिंग|अपॉइंटमेंट|अपाइंटमेंट)\s+(?:कैंसल|कैंसिल|कॅन्सल|कॅन्सिल|केंसल|केंसिल|रद्द)\s+करने)/iu;

/**
 * Returns true if the agent's spoken reply attempts to jump into the cancellation
 * flow (e.g., asking for the caller's name "to cancel the booking") when the caller
 * has NOT explicitly requested cancellation.
 */
export function isUnexpectedCancellationReply(
  rawText: string,
  intent: ConversationIntent
): boolean {
  if (intent === 'cancel' || intent === 'followup') return false;
  const text = String(rawText || '').trim();
  if (!text) return false;
  // Ignore the fixed opening greeting ("schedule, reschedule or cancel an appointment")
  if (/schedule,\s*reschedule\s+or\s+cancel/i.test(text)) return false;
  return UNEXPECTED_CANCEL_REPLY_PATTERN.test(text);
}

const REPEATED_GREETING_PATTERNS: RegExp[] = [
  /thank\s+you\s+for\s+calling/i,
  /schedule,\s*reschedule\s+or\s+cancel\s+an\s+appointment/i,
  /welcome\s+to\s+[\p{L}\p{M}\s]{2,40}\.\s*(?:how\s+can\s+i|i'?m\s+here\s+to\s+help)/iu,
  /(?:hello|namaste|namaskar|नमस्ते|नमस्कार)[^.!?।]{0,90}(?:how\s+can\s+i\s+(?:assist|help)\s+you\s+today|main\s+aapki\s+(?:kya|kaise)\s+madad\s+kar\s+sakti\s+hoon|आपका\s+स्वागत\s+है)/iu,
  /(?:call\s+karne\s+ke\s+liye\s+dhanyavaad|स्वागत\s+है|swagat\s+hai).{0,160}(?:madad|मदद|assist|help|appointment)/iu,
];

/**
 * Returns true if the agent's reply repeats the full opening greeting after the
 * greeting has already been spoken once in the call (e.g. after a compaction restart).
 */
export function isRepeatedGreetingUtterance(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return REPEATED_GREETING_PATTERNS.some((re) => re.test(text));
}

const FALSE_BOOKING_CONFIRMATION_PATTERN =
  /(?:(?:appointment|booking|slot)\s+(?:book|confirm|reschedule)\s+ho\s+(?:gayi|gaya|gai)\s+hai|confirm\s+kar\s+(?:raha|rahi|diya|di)\s+(?:hoon|hu|hun|hai)|book\s+kar\s+(?:diya|di)\s+hai|reschedule\s+kar\s+(?:diya|di)\s+hai|your\s+appointment\s+(?:is|has\s+been)\s+(?:booked|confirmed|rescheduled)|i\s+have\s+(?:booked|confirmed|rescheduled)\s+your\s+appointment|(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)\s+(?:कन्फर्म|बुक|रीशेड्यूल)\s+हो\s+(?:गई|गया)\s+है)/iu;

/**
 * Returns true if the agent verbally claims an appointment is booked, confirmed, or
 * rescheduled (used to enforce SAID = DONE when the underlying save/update tool
 * was blocked by a conflict or validation error).
 */
export function isFalseBookingConfirmationReply(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  // Ignore polite summary-check questions ("kya main confirm kar doon?" / "shall I confirm?")
  if (
    /\b(?:kar\s+(?:doon|dun|duun)|kya\s+(?:main|ye|yeh|saari|sari|sab)|shall\s+i|would\s+you\s+like\s+me\s+to|is\s+this\s+correct)\b/i.test(
      text
    ) &&
    /[?]\s*$/.test(text)
  ) {
    return false;
  }
  return FALSE_BOOKING_CONFIRMATION_PATTERN.test(text);
}

/**
 * Dangling trailing words that strongly indicate an utterance cut off mid-sentence
 * in Hindi, Hinglish, or English (e.g., "Bahut badhiya. Ab", "Dhanyavaad. Aapka",
 * "Oh, ye to pareshani ki baat").
 */
const DANGLING_END_WORDS = new Set([
  // Hindi / Hinglish connectors, possessives, pronouns, prepositions, incomplete verbs
  'ab',
  'aap',
  'aapka',
  'aapki',
  'aapke',
  'apna',
  'apni',
  'apne',
  'main',
  'mein',
  'me',
  'hum',
  'ye',
  'yeh',
  'woh',
  'wo',
  'to',
  'toh',
  'aur',
  'ya',
  'lekin',
  'par',
  'ki',
  'ka',
  'ke',
  'ko',
  'se',
  'liye',
  'baat',
  'kya',
  'kab',
  'kaun',
  'kitni',
  'kitna',
  'ek',
  'kar',
  'karwa',
  'bata',
  'kripya',
  'patient',
  'ji',
  // English connectors & articles that never validly end a sentence
  'and',
  'or',
  'but',
  'the',
  'a',
  'an',
  'your',
  'my',
  'our',
  'their',
  'for',
  'with',
  'of',
  'in',
  'on',
  'at',
  'from',
  'is',
  'are',
  'will',
  'can',
  'would',
  'could',
  'let',
]);

const DANGLING_PHRASE_PATTERNS: RegExp[] = [
  /(?:\.{3}|…)\s*$/,
  /[,;:\-–—]\s*$/,
  /\b(?:pareshani\s+ki\s+baat|bahut\s+badhiya\.?\s+ab|dhanyavaad\.?\s+aapka|thank\s+you\.?\s+your|main\s+aapki|main\s+aapka|aap\s+apna|aap\s+apni|ji,?\s*kripya\s+apna|ji,?\s*kripya\s+apni|kripya\s+apna|kripya\s+apni|kripya\s+aapka|kripya\s+aapki|kripya\s+patient\s+k(?:i|a|e)|patient\s+k(?:i|a|e)|ek\s+second|ek\s+minute)\s*$/i,
  /\b(?:ab|aapka|aapki|aapke|apna|apni|apne|mein|ki\s+baat|ke\s+liye|aur|ya|toh|lekin|your|the|for|with|and|or)\s*$/i,
  /^(?:ji,?\s*)?(?:kripya\s+)?(?:aapki\s+umar|apni\s+umar|aapka\s+naam|apna\s+naam|aapka\s+number|apna\s+number|kis\s+tareekh|kis\s+samay)\s*\.?\s*$/i,
];

const COMPLETE_SHORT_REPLIES =
  /\b(dhanyavaad|thank\s+you|shukriya|namaste|goodbye|bye|alvida|confirm\s+ho\s+gayi\s+hai|confirmed|booked|cancelled|rescheduled)\b/i;

/**
 * Strips stray Gemini Live ASR punctuation artifacts (e.g., "Kripya apni umar batayein. -"
 * -> "Kripya apni umar batayein.") while preserving real trailing cutoffs like "Bahut badhiya. Ab…".
 */
export function sanitizeAgentUtterance(rawText: string): string {
  let text = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // Remove stray trailing hyphens/dashes/bullets AFTER terminal sentence punctuation (". -", "? —", "। -")
  text = text.replace(/([.!?।])\s*[-–—•|]+\s*$/g, '$1').trim();
  // Remove stray leading hyphens/bullets
  text = text.replace(/^[-–—•|]+\s*/g, '').trim();
  return text;
}

export interface DeduplicateReplyResult {
  cleaned: string;
  hadDuplicate: boolean;
  duplicateCount: number;
}

function normalizeForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeForDedup(normalized: string): string[] {
  return normalized ? normalized.split(' ').filter(Boolean) : [];
}

function tokenJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap += 1;
  }
  return overlap / new Set([...setA, ...setB]).size;
}

function splitSentencesPreservingPunctuation(text: string): string[] {
  const matches = text.match(/[^.!?।]+[.!?।]*/g);
  if (!matches) return text.trim() ? [text.trim()] : [];
  return matches.map((s) => s.trim()).filter(Boolean);
}

/**
 * Outgoing reply deduplication guard (intra-turn):
 * Detects and strips any sentence (or repeated empathy + question block) that
 * appears more than once within a single reply, including streaming partial
 * repeats (catches 2nd/3rd repeat as soon as the first 3+ repeated words appear).
 */
export function deduplicateReplySentences(
  rawText: string
): DeduplicateReplyResult {
  const sanitized = sanitizeAgentUtterance(rawText);
  if (!sanitized) {
    return { cleaned: '', hadDuplicate: false, duplicateCount: 0 };
  }

  const segments = splitSentencesPreservingPunctuation(sanitized);
  if (segments.length <= 1) {
    // Also detect unpunctuated repeated phrase in a single segment (e.g. "Kripya naam batayein kripya naam batayein")
    const norm = normalizeForDedup(sanitized);
    const tokens = tokenizeForDedup(norm);
    if (tokens.length >= 6) {
      for (let half = Math.floor(tokens.length / 2); half >= 3; half--) {
        const prefix = tokens.slice(0, half).join(' ');
        const rest = tokens.slice(half).join(' ');
        if (rest.startsWith(prefix)) {
          // Slice original raw text at approximate half token boundary
          const words = sanitized.split(/\s+/);
          return {
            cleaned: words.slice(0, half).join(' ').trim(),
            hadDuplicate: true,
            duplicateCount: 1,
          };
        }
      }
    }
    return { cleaned: sanitized, hadDuplicate: false, duplicateCount: 0 };
  }

  const kept: string[] = [];
  const keptMeta: Array<{ norm: string; tokens: string[] }> = [];
  let duplicateCount = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const norm = normalizeForDedup(seg);
    const tokens = tokenizeForDedup(norm);
    const isLastSegment = i === segments.length - 1;
    const hasTerminalPunct = /[.!?।]\s*$/.test(seg);

    if (!norm) continue;

    let isDup = false;
    for (const prev of keptMeta) {
      // 1. Exact normalized sentence repeat (e.g. "Kripya umar batayein." x2)
      if (norm === prev.norm && norm.length >= 4) {
        isDup = true;
        break;
      }
      // 2. High lexical similarity (paraphrased or punctuation-drifted repeat)
      if (
        tokens.length >= 3 &&
        prev.tokens.length >= 3 &&
        tokenJaccard(tokens, prev.tokens) >= 0.72
      ) {
        isDup = true;
        break;
      }
      // 3. Streaming partial-sentence repeat at tail (e.g., model begins re-speaking sentence 1)
      if (
        isLastSegment &&
        !hasTerminalPunct &&
        tokens.length >= 3 &&
        prev.tokens.length >= tokens.length
      ) {
        const prevPrefix = prev.tokens.slice(0, tokens.length);
        if (
          prev.norm.startsWith(norm) ||
          tokenJaccard(tokens, prevPrefix) >= 0.85
        ) {
          isDup = true;
          break;
        }
      }
    }

    if (isDup) {
      duplicateCount += 1;
    } else {
      kept.push(seg);
      keptMeta.push({ norm, tokens });
    }
  }

  return {
    cleaned: kept.join(' ').trim(),
    hadDuplicate: duplicateCount > 0,
    duplicateCount,
  };
}

const POLITE_ACK_ONLY = new Set([
  'ji',
  'haan',
  'ok',
  'okay',
  'sure',
  'dhanyavaad',
  'shukriya',
  'thank you',
  'thanks',
  'bahut badhiya',
  'theek hai',
  'bilkul',
  'alright',
]);

/**
 * Outgoing reply deduplication guard (cross-turn):
 * Detects when a candidate reply repeats a substantive sentence or empathy+question
 * block from the immediately preceding agent reply. Ignores tiny acknowledgements
 * like "Dhanyavaad." or "Thank you." so normal politeness is never blocked.
 */
export function hasCrossTurnDuplicateSentence(
  previousReply: string,
  candidateReply: string
): boolean {
  const prevClean = sanitizeAgentUtterance(previousReply);
  const candClean = sanitizeAgentUtterance(candidateReply);
  if (!prevClean || !candClean) return false;

  const prevFullNorm = normalizeForDedup(prevClean);
  const candFullNorm = normalizeForDedup(candClean);
  if (!prevFullNorm || !candFullNorm) return false;

  if (prevFullNorm === candFullNorm && candFullNorm.length >= 8) {
    return true;
  }

  const prevFullTokens = tokenizeForDedup(prevFullNorm);
  const candFullTokens = tokenizeForDedup(candFullNorm);
  if (
    prevFullTokens.length >= 4 &&
    candFullTokens.length >= 4 &&
    tokenJaccard(prevFullTokens, candFullTokens) >= 0.78
  ) {
    return true;
  }

  const prevSentences = splitSentencesPreservingPunctuation(prevClean)
    .map((s) => {
      const norm = normalizeForDedup(s);
      return { norm, tokens: tokenizeForDedup(norm) };
    })
    .filter(
      (s) =>
        s.norm.length >= 16 &&
        s.tokens.length >= 4 &&
        !POLITE_ACK_ONLY.has(s.norm)
    );

  if (prevSentences.length === 0) return false;

  const candSentences = splitSentencesPreservingPunctuation(candClean);
  for (let i = 0; i < candSentences.length; i++) {
    const rawSeg = candSentences[i];
    const norm = normalizeForDedup(rawSeg);
    const tokens = tokenizeForDedup(norm);
    if (norm.length < 16 || tokens.length < 4 || POLITE_ACK_ONLY.has(norm)) {
      continue;
    }
    const isStreamingTail =
      i === candSentences.length - 1 && !/[.!?।]\s*$/.test(rawSeg);

    for (const prev of prevSentences) {
      if (norm === prev.norm) return true;
      if (tokenJaccard(tokens, prev.tokens) >= 0.8) return true;
      if (
        isStreamingTail &&
        tokens.length >= 4 &&
        prev.tokens.length >= tokens.length &&
        prev.norm.startsWith(norm)
      ) {
        return true;
      }
    }
  }

  return false;
}

const CONFIRMATION_SUMMARY_REQUEST_PATTERN =
  /\b(saari\s+details|sari\s+details|sab\s+sahi\s+hai|jaankari\s+sahi\s+hai|jankari\s+sahi\s+hai|sabhi\s+jaankari|details\s+sahi\s+hain|confirm\s+kar\s+(?:doon|dun|duun)|book\s+kar\s+(?:doon|dun|duun)|is\s+all\s+this\s+correct|confirm\s+these\s+details|shall\s+i\s+(?:book|confirm)|please\s+confirm\s+(?:your|the|these)\s+(?:appointment|booking|details)|ek\s+baar\s+confirm\s+kar\s+dijiye)\b|(?:सभी\s+जानकारी|सारी\s+डिटेल्स|जानकारी\s+सही\s+है|कन्फर्म\s+कर\s+(?:दूँ|दूं|दें|करूँ|करूं)|बुक\s+कर\s+(?:दूँ|दूं|दें|करूँ|करूं)|क्या\s+(?:यह|ये)\s+(?:सब\s+)?(?:सही|ठीक)\s+(?:है|हैं)|सब\s+(?:सही|ठीक)\s+(?:है|हैं)|डिटेल्स\s+(?:सही|ठीक)\s+(?:है|हैं)|एक\s+बार\s+कन्फर्म\s+कर\s+(?:दीजिए|दें))/iu;

const EXPLICIT_SUMMARY_CHECK_CUE =
  /\b(saari\s+details|sari\s+details|sab\s+sahi\s+hai|jaankari\s+sahi\s+hai|jankari\s+sahi\s+hai|sabhi\s+jaankari|details\s+sahi\s+hain|is\s+all\s+this\s+correct|confirm\s+these\s+details|ek\s+baar\s+confirm\s+kar\s+dijiye)\b|(?:सभी\s+जानकारी|सारी\s+डिटेल्स|जानकारी\s+सही\s+है|डिटेल्स\s+(?:सही|ठीक))/iu;

/**
 * Matches a doctor-selection permission question ("Dr. Vikram Patel ... available hain.
 * Kya main unke saath book kar doon?" / "Kya main Dr. Meera ke saath book kar doon?")
 * so it is classified as step `doctor` instead of premature final `confirm`.
 */
function isDoctorSelectionPermissionQuestion(text: string): boolean {
  if (EXPLICIT_SUMMARY_CHECK_CUE.test(text)) return false;
  // Never misclassify a completed booking confirmation ("Dr. X ke saath ... book ho gayi hai") as a doctor question
  if (
    /\b(?:book|confirm|reschedule)\s+ho\s+(?:gayi|gaya|gai)\s+hai\b|\b(?:book|confirm)\s+kar\s+(?:di|diya)\s+hai\b|(?:बुक|कन्फर्म)\s+हो\s+(?:गई|गया)\s+है/iu.test(
      text
    )
  ) {
    return false;
  }
  const mentionsDoctor = /\b(?:dr\.?|doctor)\b|डॉक्टर/iu.test(text);
  if (!mentionsDoctor) return false;
  const hasQuestionCue =
    /[?]|(?:\b(?:kya|kar\s+(?:doon|dun|duun)|chahenge|pasand\s+karenge|should\s+i|shall\s+i|would\s+you)\b|क्या)/iu.test(
      text
    );
  if (!hasQuestionCue) return false;
  const asksToBookWithDoctor =
    /\b(?:unke\s+saath|inke\s+saath|unse|inse|dr\.?[^?.!।]{1,40}ke\s+saath|doctor[^?.!।]{0,30}ke\s+saath)\b/iu.test(
      text
    ) && /\b(?:book|appointment|milna|dikhana|confirm|kar\s+(?:doon|dun|duun)|chahenge)\b|बुक|मिलना|दिखाना/iu.test(text);
  return asksToBookWithDoctor;
}

/**
 * Returns true if the agent utterance is asking the caller to confirm the
 * appointment summary (used to block repeated confirmations once locked).
 */
export function isConfirmationSummaryRequest(rawText: string): boolean {
  const text = sanitizeAgentUtterance(rawText).toLowerCase();
  if (!text) return false;
  if (isDoctorSelectionPermissionQuestion(text)) return false;
  return CONFIRMATION_SUMMARY_REQUEST_PATTERN.test(text);
}

/**
 * Detects which intake field an agent question is explicitly asking for.
 * Used to enforce strict forward-only gating (name -> age -> phone -> service -> doctor -> date -> time -> confirm)
 * and per-step once-only question locking.
 */
export function detectAskedFieldInAgentText(
  rawText: string
): IntakeFieldKey | null {
  const text = sanitizeAgentUtterance(rawText).toLowerCase();
  if (!text) return null;

  // Clarification line ("Sorry, sunai nahi diya — ek baar phir batayenge?") is NOT a full step question
  if (/sunai\s+nahi\s+diya|phir\s+batayenge|ek\s+baar\s+phir\s+batayein/i.test(text)) {
    const mentionsField =
      /\b(naam|name|umar|umr|age|phone|mobile|number|pareshani|problem|doctor|date|tareekh|time|samay|confirm)\b/i.test(
        text
      );
    if (!mentionsField) return null;
  }

  // Doctor suggestion permission ("Dr. X available hain. Kya main unke saath book kar doon?")
  // is asking for doctor choice, NOT final booking confirmation.
  if (isDoctorSelectionPermissionQuestion(text)) {
    return 'doctor';
  }

  // Confirmation summary asks whether all details are correct
  if (CONFIRMATION_SUMMARY_REQUEST_PATTERN.test(text)) {
    return 'confirm';
  }

  // Only classify as a field question if it contains a question/request cue
  const isPromptingCaller =
    /[?]|(?:batayein|bataiye|bata\s+dijiye|bata\s+dena|share|tell\s+me|what\s+is|which|when|please|kripya|chahenge|pasand\s+karenge|choose|select|बताएं|बताइए|बता\s+दीजिए|चाहेंगे)/i.test(
      text
    );
  if (!isPromptingCaller) return null;

  // Inspect the final sentence first (most accurate when reply has "Dhanyavaad Krishna ji. Ab umar batayein.")
  const sentences = text
    .split(/[.!?।]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tail = sentences[sentences.length - 1] || text;

  if (/\b(naam|name)\b|(?:नाम)/u.test(tail)) return 'name';
  if (/\b(umar|umr|age)\b|(?:उम्र|उमर)/u.test(tail)) return 'age';
  if (/\b(phone|mobile|10[\s-]?digit|contact\s+number|number)\b|(?:फोन|मोबाइल|नंबर)/u.test(tail)) {
    return 'phone';
  }
  if (
    /\b(pareshani|problem|bimari|health\s+concern|service|ilaaj|samasya|symptom|takleef)\b|(?:परेशानी|समस्या|बीमारी|इलाज)/u.test(
      tail
    )
  ) {
    return 'service';
  }
  if (
    /\b(kis\s+doctor|kaun\s*se?\s+doctor|which\s+doctor|doctor\s+(?:se\s+milna|choose|select|pasand|ke\s+paas|ko\s+dikhana)|dr\.?)\b|(?:किस\s+डॉक्टर|कौन\s+से\s+डॉक्टर|डॉक्टर\s+से\s+मिलना)/iu.test(
      tail
    )
  ) {
    return 'doctor';
  }
  if (/\b(date|tareekh|tarikh|kis\s+din|which\s+day|kaun\s*se?\s+din)\b|(?:तारीख|किस\s+दिन)/u.test(tail)) {
    return 'date';
  }
  if (/\b(time|samay|slot|kitne\s+baje|kis\s+samay|which\s+time)\b|(?:समय|बजे|स्लॉट)/u.test(tail)) {
    return 'time';
  }
  return null;
}

/**
 * Pure safeguard checking whether a Gemini Live utterance finished cleanly as a
 * complete response, or cut off mid-sentence / abandoned partway through.
 *
 * Used before accepting `turnComplete` so cut-off replies like
 * "Bahut badhiya. Ab…", "Dhanyavaad. Aapka…", or "Oh, ye to pareshani ki baat…"
 * trigger automatic same-step recovery instead of leaving the caller in silence.
 */
export function evaluateReplyCompleteness(
  rawText: string,
  _currentField: IntakeFieldKey,
  options?: {
    interruptedByServer?: boolean;
    hadAudio?: boolean;
  }
): ReplyCompletenessResult {
  const text = sanitizeAgentUtterance(rawText);

  if (options?.interruptedByServer) {
    return { complete: false, reason: 'server_interrupted_mid_generation' };
  }

  if (!text) {
    // If Gemini sent turnComplete with neither text nor audio, generation failed
    if (!options?.hadAudio) {
      return { complete: false, reason: 'empty_reply_no_audio' };
    }
    return { complete: true, reason: 'audio_only_turn' };
  }

  // Explicit ellipsis or trailing comma/dash/dangling clause -> definitely cut off
  for (const pattern of DANGLING_PHRASE_PATTERNS) {
    if (pattern.test(text)) {
      return { complete: false, reason: 'dangling_phrase_or_ellipsis' };
    }
  }

  // Extract words and inspect the final token
  const strippedTail = text.replace(/[.!?।]+$/g, '').trim();
  const words = strippedTail.split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return { complete: false, reason: 'no_words' };
  }

  const lastWord = words[words.length - 1]
    .toLowerCase()
    .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
  const endsWithTerminalPunct = /[.!?।]\s*$/.test(text);
  const isCompleteEnglishPrepositionQuestion =
    /\?\s*$/.test(text) &&
    words.length >= 4 &&
    /^(?:for|with|at|on|in|from)$/i.test(lastWord);

  // Even if ASR appended a stray period after a dangling word like "Dhanyavaad. Aapka."
  if (
    DANGLING_END_WORDS.has(lastWord) &&
    lastWord !== 'bataiye' &&
    lastWord !== 'batayein' &&
    !isCompleteEnglishPrepositionQuestion
  ) {
    return {
      complete: false,
      reason: `dangling_final_word:${lastWord}`,
    };
  }

  // Very short 1-2 word non-terminal fragment (e.g. "Bahut badhiya" without next question)
  if (!endsWithTerminalPunct && words.length <= 2 && !COMPLETE_SHORT_REPLIES.test(text)) {
    return { complete: false, reason: 'short_fragment_without_punctuation' };
  }

  // Check if the last sentence after the final period/exclamation is an incomplete stub
  // (e.g. "Bahut badhiya. Ab", "Dhanyavaad. Aapka", or "Kya ye sabhi jaankari" without verb/?)
  const sentences = text
    .split(/[.!?।]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length >= 2 && !endsWithTerminalPunct) {
    const trailingSentence = sentences[sentences.length - 1];
    const trailingWords = trailingSentence.split(/\s+/).filter(Boolean);
    const endsWithHindiQuestionVerb =
      /\b(hai|hain|hoon|hu|ho|kya|bataiye|batayein|dijiye|karenge|karoon|karun|sakte|sakti|chahiye|theek|sahi)\b$/i.test(
        trailingSentence
      );
    if (
      (trailingWords.length <= 3 ||
        (/^(?:kya|ab|aap|aapka|aapki|kripya)\b/i.test(trailingSentence) &&
          !endsWithHindiQuestionVerb)) &&
      !COMPLETE_SHORT_REPLIES.test(trailingSentence)
    ) {
      return { complete: false, reason: 'truncated_trailing_sentence' };
    }
  }

  return { complete: true, reason: 'complete' };
}
