/**
 * Caller Speech, Goodbye, and Post-Playback Buffered Speech Evaluator.
 *
 * Used for:
 * 1. Bug 3 (Never pause agent voice on noise): After the agent finishes its
 *    short 1-2 sentence reply audibly, evaluate any caller transcript buffered
 *    during playback. Only real, intelligible speech or clear commands become
 *    the caller's next turn; horns, traffic, coughs, and noise are discarded.
 * 2. Bug 2 (Auto-closing window): During the 5-second CLOSING state, detect
 *    clear goodbyes (to hang up immediately) vs real follow-up questions (to
 *    cancel CLOSING and answer), while ignoring background noise.
 */

export const MIN_SUSTAINED_SPEECH_MS = 750;
export const MIN_COMMAND_SPEECH_MS = 220;

const NOISE_ONLY_TOKENS = new Set([
  'uh',
  'um',
  'umm',
  'hmm',
  'hm',
  'ah',
  'eh',
  'oh',
  'noise',
  'inaudible',
  'unintelligible',
  'cough',
  'coughing',
  'sigh',
  'laughter',
  'music',
  'applause',
  'beep',
  'horn',
]);

const CLEAR_INTERRUPT_COMMANDS: RegExp[] = [
  /\b(stop|wait|hold on|hello|excuse me|listen|one minute|one second|no wait)\b/i,
  /\b(ruko|rukiye|ruk ja|ruk jao|suno|suniye|ek minute|ek second|ek min|nahi ruko)\b/i,
  /(रुको|रुकिए|सुनो|सुनिए|एक मिनट|हैलो|हेलो|ठहरो|ठहरिए)/u,
];

const CLEAR_GOODBYE_PATTERNS: RegExp[] = [
  /\b(bye|bye bye|goodbye|good bye|see you|take care)\b/i,
  /\b(bas ho gaya|bas itna hi|bas thank you|bas dhanyavaad|ho gaya|ok bye|okay bye|theek hai bye|thik hai bye|chalo bye|alvida|khuda hafiz|namaste bye)\b/i,
  /\b(that'?s all|nothing else|no thanks|no thank you|all done|we'?re done|i'?m done|thank you so much|thanks a lot)\b/i,
  /(बाय|अलविदा|बस हो गया|बस इतना ही|हो गया धन्यवाद|ठीक है बाय|धन्यवाद बाय|और कुछ नहीं)/u,
];

export interface BargeInEvaluation {
  confirmed: boolean;
  reason:
    | 'clear_command'
    | 'sustained_intelligible_speech'
    | 'insufficient_duration'
    | 'no_intelligible_words';
  meaningfulWordCount: number;
}

export interface BufferedSpeechEvaluation {
  isRealSpeech: boolean;
  isClearGoodbye: boolean;
  reason:
    | 'clear_goodbye'
    | 'clear_command'
    | 'intelligible_speech'
    | 'noise_or_empty';
  cleanedText: string;
  meaningfulWordCount: number;
}

export function extractMeaningfulWords(rawTranscript: string): string[] {
  const cleaned = String(rawTranscript || '')
    // Remove bracketed non-speech ASR tags like [noise], (cough), <inaudible>
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return [];

  return cleaned
    .split(' ')
    .map((w) => w.trim())
    .filter((w) => {
      if (w.length < 2) return false;
      if (NOISE_ONLY_TOKENS.has(w.toLowerCase())) return false;
      return true;
    });
}

export function matchesInterruptCommand(rawTranscript: string): boolean {
  const cleaned = String(rawTranscript || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, ' ')
    .trim();
  if (!cleaned) return false;
  return CLEAR_INTERRUPT_COMMANDS.some((pattern) => pattern.test(cleaned));
}

export function matchesClearGoodbye(rawTranscript: string): boolean {
  const cleaned = String(rawTranscript || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return false;

  // If the caller asks a follow-up question even while saying "thank you"
  // (e.g., "thank you, ek aur sawaal hai fees kitni hai?"), do NOT treat it as goodbye!
  const hasQuestionIntent =
    /[?？]/.test(cleaned) ||
    /\b(question|sawaal|sawal|fee|fees|address|timing|timings|change|reschedule|another|ek aur|also|wait|ruko|one more)\b/i.test(
      cleaned
    ) ||
    /(सवाल|फीस|पता|टाइमिंग|एक और|रुको|बदलना)/u.test(cleaned);
  if (hasQuestionIntent) {
    return false;
  }

  return CLEAR_GOODBYE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

/**
 * Returns true if the transcript represents real, intelligible caller speech
 * (a clear command or at least 2 meaningful words — or 1 clear multi-letter word
 * when used in a real utterance), rather than background noise / fillers.
 */
export function isRealMeaningfulSpeech(rawTranscript: string): boolean {
  const words = extractMeaningfulWords(rawTranscript);
  if (words.length === 0) return false;
  if (matchesInterruptCommand(rawTranscript)) return true;
  if (words.length >= 2) return true;
  // Reject isolated short noise fragments; accept a single clear long word (e.g. "reschedule", "address")
  return words[0].length >= 5;
}

/**
 * Evaluates caller transcript buffered while the agent was speaking, AFTER
 * the agent's audio playback has completely finished.
 */
export function evaluateBufferedSpeechAfterPlayback(
  rawTranscript: string
): BufferedSpeechEvaluation {
  const cleanedText = String(rawTranscript || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = extractMeaningfulWords(cleanedText);

  if (matchesClearGoodbye(cleanedText)) {
    return {
      isRealSpeech: true,
      isClearGoodbye: true,
      reason: 'clear_goodbye',
      cleanedText,
      meaningfulWordCount: words.length,
    };
  }

  if (matchesInterruptCommand(cleanedText)) {
    return {
      isRealSpeech: true,
      isClearGoodbye: false,
      reason: 'clear_command',
      cleanedText,
      meaningfulWordCount: words.length,
    };
  }

  // Require at least 2 meaningful words for buffered speech during playback so
  // stray single-word ASR hallucinations from street noise are always discarded.
  if (words.length >= 2) {
    return {
      isRealSpeech: true,
      isClearGoodbye: false,
      reason: 'intelligible_speech',
      cleanedText,
      meaningfulWordCount: words.length,
    };
  }

  return {
    isRealSpeech: false,
    isClearGoodbye: false,
    reason: 'noise_or_empty',
    cleanedText: '',
    meaningfulWordCount: words.length,
  };
}

export function evaluateStage2BargeIn(
  transcript: string,
  sustainedSpeechMs: number
): BargeInEvaluation {
  const words = extractMeaningfulWords(transcript);

  if (
    sustainedSpeechMs >= MIN_COMMAND_SPEECH_MS &&
    matchesInterruptCommand(transcript)
  ) {
    return {
      confirmed: true,
      reason: 'clear_command',
      meaningfulWordCount: words.length,
    };
  }

  if (sustainedSpeechMs < MIN_SUSTAINED_SPEECH_MS) {
    return {
      confirmed: false,
      reason: 'insufficient_duration',
      meaningfulWordCount: words.length,
    };
  }

  const hasSubstantialWords =
    words.length >= 2 ||
    (words.length === 1 && words[0].length >= 4 && sustainedSpeechMs >= 850);

  if (hasSubstantialWords) {
    return {
      confirmed: true,
      reason: 'sustained_intelligible_speech',
      meaningfulWordCount: words.length,
    };
  }

  return {
    confirmed: false,
    reason: 'no_intelligible_words',
    meaningfulWordCount: words.length,
  };
}
