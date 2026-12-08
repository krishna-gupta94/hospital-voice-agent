import {
  ActivityHandling,
  EndSensitivity,
  Modality,
  StartSensitivity,
  type FunctionDeclaration,
  type LiveConnectConfig,
} from '@google/genai';
import type { IntakeFieldKey } from './conversationController.ts';

export const DEFAULT_VOICE_MODEL = 'gemini-3.8-live';
export const DEFAULT_VOICE_NAME = 'Kore';

/**
 * Normalized 16-bit PCM RMS thresholds:
 * - VOICE_AUDIO_RMS_THRESHOLD: detects genuine caller speech while waiting/listening.
 * - VOICE_BARGE_IN_RMS_THRESHOLD + VOICE_BARGE_IN_MIN_SUSTAINED_MS: requires clear,
 *   sustained human voice over agent playback before interrupting, so background noise,
 *   fans, clicks, or brief street horns NEVER pause agent speech.
 */
export const VOICE_AUDIO_RMS_THRESHOLD = 0.018;
export const VOICE_BARGE_IN_RMS_THRESHOLD = 0.075;
export const VOICE_BARGE_IN_MIN_SUSTAINED_MS = 240;
export const AGENT_POST_PLAYBACK_ECHO_GUARD_MS = 500;

/**
 * Patient Hindi VAD settings:
 * Hindi speakers naturally pause 400-1100ms mid-sentence to breathe or recall 10-digit phone numbers.
 * END_SENSITIVITY_LOW + 1450ms Gemini VAD silenceDurationMs prevents premature half-listening cutoffs.
 */
export const HINDI_PREFIX_PADDING_MS = 160;
export const HINDI_PATIENT_SILENCE_DURATION_MS = 1150;
export const GEMINI_LIVE_SILENCE_DURATION_MS = 1450;

export interface BuildLiveConnectConfigParams {
  voiceName: string;
  systemInstruction: string;
  functionDeclarations: FunctionDeclaration[];
  resumptionHandle?: string | null;
}

/**
 * Builds the clean Gemini Live API connect config for `gemini-3.8-live`.
 *
 * Guarantees by construction:
 * - NO `thinkingConfig` (not supported / not sent for gemini-3.8-live)
 * - NO `contextWindowCompression` (full conversation history preserved end-to-end)
 * - Native `sessionResumption` enabled so 15+ min calls seamlessly carry full history
 * - Patient Hindi VAD (`END_SENSITIVITY_LOW`, `silenceDurationMs: 1150`)
 * - Real-speech barge-in (`START_OF_ACTIVITY_INTERRUPTS` paired with server noise gating)
 */
export function buildLiveConnectConfig(
  params: BuildLiveConnectConfigParams
): LiveConnectConfig {
  const voiceName = (params.voiceName || DEFAULT_VOICE_NAME).trim();
  const resumptionHandle = (params.resumptionHandle || '').trim();

  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName,
        },
      },
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
    realtimeInputConfig: {
      activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
        prefixPaddingMs: HINDI_PREFIX_PADDING_MS,
        silenceDurationMs: GEMINI_LIVE_SILENCE_DURATION_MS,
      },
    },
    systemInstruction: {
      parts: [{ text: params.systemInstruction }],
    },
    tools: [
      {
        functionDeclarations: params.functionDeclarations,
      },
    ],
  };
}

/**
 * Computes normalized RMS energy [0..1] for a base64-encoded 16-bit signed
 * little-endian PCM chunk.
 */
export function computePcm16Base64Rms(base64Pcm16: string): number {
  if (!base64Pcm16) return 0;
  const buf = Buffer.from(base64Pcm16, 'base64');
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Detects a repeat of the Hindi opening greeting ("Namaste, ... me aapka swagat hai.
 * Main aapki kya madad kar sakti hoon?") in addition to `isRepeatedGreetingUtterance`.
 */
export function isHindiOpeningGreetingRepeat(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return (
    /(?:me|mein|में)\s+(?:aapka|आपका)\s+(?:swagat|स्वागत)\s+(?:hai|है)[\s.!?।,]{0,20}(?:main\s+aapki|मैं\s+आपकी|madad|मदद|assist|help)/iu.test(
      text
    ) ||
    /(?:namaste|namaskar|नमस्ते|नमस्कार)[\s,!।.]{1,6}[^]{0,70}(?:swagat\s+hai|स्वागत\s+है)[^]{0,50}(?:madad\s+kar\s+sakti|मदद\s+कर\s+सकती)/iu.test(
      text
    )
  );
}

/**
 * Joins streaming Gemini Live transcription chunks without injecting stray spaces
 * inside Devanagari sub-word pieces (e.g. "कृ" + "ष्णा" -> "कृष्णा", "2" + "5" -> "25",
 * "आप" + "की" -> "आपकी"), while preserving Gemini's native word-boundary spaces.
 */
export function joinTranscriptionChunk(
  existing: string,
  rawChunk: string
): string {
  const chunk = String(rawChunk || '').replace(/[\r\n\t]+/g, ' ');
  if (!chunk || !chunk.trim()) {
    return existing;
  }
  if (!existing) {
    return chunk.replace(/\s+/g, ' ').trimStart();
  }
  const existingEndsWithSpace = /\s$/.test(existing);
  const chunkStartsWithSpace = /^\s/.test(chunk);
  if (existingEndsWithSpace || chunkStartsWithSpace) {
    return `${existing}${chunk}`.replace(/\s+/g, ' ');
  }
  // If two separate sentences were emitted without a leading space after punctuation, add one space
  if (/[.!?।]$/.test(existing) && /^[\p{L}\p{N}]/u.test(chunk)) {
    return `${existing} ${chunk}`.replace(/\s+/g, ' ');
  }
  return `${existing}${chunk}`.replace(/\s+/g, ' ');
}

const DEVANAGARI_DANGLING_END_WORDS = new Set([
  'अब',
  'आप',
  'आपका',
  'आपकी',
  'आपके',
  'अपना',
  'अपनी',
  'अपने',
  'मैं',
  'मेरा',
  'मेरी',
  'मेरे',
  'यह',
  'ये',
  'वो',
  'वह',
  'तो',
  'और',
  'या',
  'लेकिन',
  'पर',
  'कि',
  'की',
  'का',
  'के',
  'को',
  'से',
  'में',
  'मे',
  'लिए',
  'बात',
  'कृपया',
  'एक',
  'उम्र',
  'उमर',
  'डिजिट',
  'अंक',
  'मोबाइल',
  'नंबर',
  'फोन',
  'नाम',
  'पूरा',
  'तारीख',
  'समय',
  'स्लॉट',
  'डॉक्टर',
  'परेशानी',
  'समस्या',
  'बीमारी',
  'कितनी',
  'कितना',
  'क्या',
  'कब',
  'कौन',
  'किस',
  'कर',
  'बता',
  'माफी',
  'माफ़ी',
  'कहा',
  // Common Devanagari nouns, adjectives & loanwords that NEVER validly finish a Hindi sentence
  'एक्टिव',
  'रजिस्टर्ड',
  'अपॉइंटमेंट',
  'अपाइंटमेंट',
  'बुकिंग',
  'कैंसल',
  'कैंसिल',
  'कॅन्सल',
  'केंसिल',
  'रीशेड्यूल',
  'रिशेड्यूल',
  'कन्फर्म',
  'अवेलेबल',
  'उपलब्ध',
  'चेक',
  'कोई',
  'नई',
  'नया',
  'नए',
  'पुराना',
  'पुरानी',
  'पहली',
  'दूसरी',
  'तीसरी',
  'सारी',
  'सभी',
  'सिर्फ',
  'केवल',
  'अभी',
  'जल्दी',
  'थोड़ा',
  'बजे',
  'सुबह',
  'दोपहर',
  'शाम',
  'रात',
  'साल',
  'डिजिटल',
  'डिजिट्स',
  'अंकों',
  'दर्ज',
  'नोट',
  'सेव',
  'लिख',
]);

/**
 * Valid Hindi / Hinglish sentence-closing finite verbs, auxiliaries, imperatives,
 * and polite closers in Devanagari. A Devanagari utterance WITHOUT terminal punctuation
 * (`।`, `?`, `!`, `.`) that does NOT end with one of these closing forms is almost
 * always cut off mid-sentence (e.g., "आपके नाम से कोई एक्टिव", "आपकी अपॉइंटमेंट डॉक्टर विक्रम").
 */
const DEVANAGARI_VALID_SENTENCE_ENDINGS =
  /(?:है|हैं|हूँ|हूं|हो|था|थी|थे|गा|गी|गे|गया|गई|गए|गयी|गयीं|रहा|रही|रहे|दूँ|दूं|दें|दूँगी|दूंगी|दूँगा|दूंगा|दीजिए|दीजिये|कीजिए|कीजिये|लीजिए|लीजिये|बताइए|बताइये|बताएं|बतायें|बताये|बताएंगे|बताएंगी|करें|करना|करनी|करेंगे|करेंगी|सकती|सकते|सकता|चाहिए|चाहेंगे|चाहेंगी|पाऊँगी|पाऊंगी|पाएँगे|पाएंगे|पड़ेगा|पड़ेगी|होगा|होगी|होंगे|मिलेगा|मिलेगी|मिलेंगे|लगेगा|लगेगी|रहेगा|रहेगी|रखिए|रखिये|बोलिए|बोलिये|सुनिए|सुनिये|रुकिए|रुकिये|रुको|जाइए|जाइये|आइए|आइये|करूँ|करूं|करूँगी|करूंगी|धन्यवाद|शुक्रिया|नमस्ते|नमस्कार|अच्छा|ठीक|बिल्कुल|जरूर|ज़रूर|जी|हाँ|हां|बाय|अलविदा|सही|ओके)$/u;

export type CallerLanguagePreference = 'hindi' | 'hinglish' | 'english';

/**
 * Detects whether the caller is speaking Hindi (Devanagari / explicit Hindi request),
 * Hinglish, or English so internal recovery prompts NEVER flip the agent into English
 * during a Hindi call.
 */
export function detectCallerLanguage(
  utterance: string,
  previous: CallerLanguagePreference = 'hinglish'
): CallerLanguagePreference {
  const text = String(utterance || '').trim();
  if (!text) return previous;

  // Explicit language request overrides everything immediately
  if (/(?:हिंदी|हिन्दी|\bhindi\b)/iu.test(text)) {
    return 'hindi';
  }
  if (/(?:इंग्लिश|\bin\s+english\b|\bspeak\s+english\b)/iu.test(text)) {
    return 'english';
  }
  if (/[\u0900-\u097F]/.test(text)) {
    return 'hindi';
  }
  if (
    /\b(?:mera|meri|mujhe|haan|han|ji|nahi|nahin|kya|baje|kal|aaj|parso|saal|umar|naam|pareshani|theek|sahi|kar\s+dijiye|bataiye|batayein|chahiye)\b/i.test(
      text
    )
  ) {
    return previous === 'hindi' ? 'hindi' : 'hinglish';
  }
  return previous;
}

/**
 * Returns true when the caller explicitly asks the receptionist to repeat, clarify,
 * speak louder, or switch back to Hindi ("मुझे जरा हिंदी में बताइए", "क्या?", "हेलो",
 * "दोबारा बताइए") — so repetition guards NEVER cut off the agent's repeat/translation.
 */
export function isCallerRepeatOrLanguageRequest(utterance: string): boolean {
  const text = String(utterance || '').trim();
  if (!text) return false;
  return (
    /(?:हिंदी\s*में|हिन्दी\s*में|hindi\s+me(?:in)?|दोबारा|फिर\s*से|सुनाई\s*नहीं|समझ\s*नहीं|आवाज|आवाज़|repeat|say\s+that\s+again|pardon|didn'?t\s+hear|sunai\s+nahi|samajh\s+nahi|dobara|phir\s+se)/iu.test(
      text
    ) ||
    /^(?:क्या|हेलो|हैलो|hello|what|huh|ji|जी|हैं)[?!.,।\s]*$/iu.test(text)
  );
}

const HINGLISH_INCOMPLETE_FIELD_STUB =
  /^(?:(?:ji|haan|han|theek\s+hai|accha|achha|dhanyavaad|shukriya|bahut\s+badhiya|ab)[,.\s]*)*(?:aapka|aapki|aapke|apna|apni|kripya)\s+(?:poora\s+|pura\s+)?(?:naam|umar|umr|10[\s-]?digit(?:\s+mobile)?(?:\s+number)?|mobile(?:\s+number)?|phone(?:\s+number)?|pareshani|problem|tareekh|date|samay|time)$/i;

/**
 * Voice-layer Devanagari & Hinglish mid-sentence cutoff detector complementing
 * `evaluateReplyCompleteness`.
 * Catches BOTH explicit dangling words ("आपकी उम्र", "आपका 10 डिजिट", "आपके नाम से कोई एक्टिव")
 * AND any Devanagari utterance without terminal punctuation that stops before a finite
 * Hindi closing verb or polite particle (works across registration, booking, reschedule & cancel).
 */
export function isIncompleteHindiAgentReply(rawText: string): {
  incomplete: boolean;
  reason: string;
} {
  const text = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return { incomplete: false, reason: '' };

  const endsWithTerminalPunct = /[.!?।]\s*$/.test(text);
  const sentences = text
    .split(/[.!?।]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tail = sentences[sentences.length - 1] || text;
  if (!tail) return { incomplete: false, reason: '' };

  // Catch bare Hinglish field stubs without a verb ("Aapki umar", "Aapka 10 digit")
  if (HINGLISH_INCOMPLETE_FIELD_STUB.test(tail)) {
    return {
      incomplete: true,
      reason: `hinglish_incomplete_field_stub:${tail}`,
    };
  }

  // Catch Devanagari mid-sentence cutoffs ("आपकी उम्र", "आपका 10 डिजिट", "आपके नाम से कोई एक्टिव")
  if (/[\u0900-\u097F]/.test(tail)) {
    const words = tail.split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      const lastWord = words[words.length - 1].replace(
        /^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu,
        ''
      );
      if (DEVANAGARI_DANGLING_END_WORDS.has(lastWord)) {
        return {
          incomplete: true,
          reason: `devanagari_dangling_final_word:${lastWord}`,
        };
      }
      // Structural check: unpunctuated Devanagari clause ending on a non-finite word
      // (e.g. "आपके नाम से कोई एक्टिव", "आपकी अपॉइंटमेंट डॉक्टर विक्रम", "कृपया अपना नंबर")
      if (
        !endsWithTerminalPunct &&
        lastWord &&
        /[\u0900-\u097F]/.test(lastWord) &&
        !DEVANAGARI_VALID_SENTENCE_ENDINGS.test(lastWord)
      ) {
        return {
          incomplete: true,
          reason: `devanagari_missing_finite_ending:${lastWord}`,
        };
      }
      // Trailing "नहीं" without "है/हैं/मिली/होगा" in a >=3-word unpunctuated clause ("आपके नाम से कोई अपॉइंटमेंट नहीं")
      if (!endsWithTerminalPunct && words.length >= 3 && lastWord === 'नहीं') {
        return {
          incomplete: true,
          reason: 'devanagari_trailing_nahi_without_verb',
        };
      }
    }
  }

  return { incomplete: false, reason: '' };
}

export interface PauseFrameResult {
  speechActive: boolean;
  midSentencePauseActive: boolean;
  pauseElapsedMs: number;
  shouldFinalizeCallerTurn: boolean;
  shouldBargeIn: boolean;
  shouldForwardAudioToModel: boolean;
}

/**
 * Tracks caller speech continuity across short Hindi breathing pauses and
 * enforces noise-safe barge-in while the agent is speaking.
 */
export class CallerPauseTracker {
  private readonly speechRmsThreshold: number;
  private readonly bargeInRmsThreshold: number;
  private readonly bargeInMinSustainedMs: number;
  private readonly endOfTurnSilenceMs: number;

  private callerTurnSpeechStarted = false;
  private lastSpeechFrameAtMs = 0;
  private bargeInStreakStartMs: number | null = null;
  private bargeInTriggeredForTurn = false;

  constructor(options?: {
    speechRmsThreshold?: number;
    bargeInRmsThreshold?: number;
    bargeInMinSustainedMs?: number;
    endOfTurnSilenceMs?: number;
  }) {
    this.speechRmsThreshold =
      options?.speechRmsThreshold ?? VOICE_AUDIO_RMS_THRESHOLD;
    this.bargeInRmsThreshold =
      options?.bargeInRmsThreshold ?? VOICE_BARGE_IN_RMS_THRESHOLD;
    this.bargeInMinSustainedMs =
      options?.bargeInMinSustainedMs ?? VOICE_BARGE_IN_MIN_SUSTAINED_MS;
    this.endOfTurnSilenceMs =
      options?.endOfTurnSilenceMs ?? HINDI_PATIENT_SILENCE_DURATION_MS;
  }

  resetTurn(): void {
    this.callerTurnSpeechStarted = false;
    this.lastSpeechFrameAtMs = 0;
    this.bargeInStreakStartMs = null;
    this.bargeInTriggeredForTurn = false;
  }

  resetBargeIn(): void {
    this.bargeInStreakStartMs = null;
    this.bargeInTriggeredForTurn = false;
  }

  evaluateFrame(
    rms: number,
    nowMs: number,
    agentSpeaking: boolean
  ): PauseFrameResult {
    // While the agent is speaking, require sustained high-energy human voice
    // before forwarding audio or firing barge-in so background noise NEVER pauses playback.
    if (agentSpeaking) {
      if (rms >= this.bargeInRmsThreshold) {
        if (this.bargeInStreakStartMs === null) {
          this.bargeInStreakStartMs = nowMs;
        }
        const sustainedMs = nowMs - this.bargeInStreakStartMs;
        if (sustainedMs >= this.bargeInMinSustainedMs) {
          const firstTrigger = !this.bargeInTriggeredForTurn;
          this.bargeInTriggeredForTurn = true;
          this.callerTurnSpeechStarted = true;
          this.lastSpeechFrameAtMs = nowMs;
          return {
            speechActive: true,
            midSentencePauseActive: false,
            pauseElapsedMs: 0,
            shouldFinalizeCallerTurn: false,
            shouldBargeIn: firstTrigger,
            shouldForwardAudioToModel: true,
          };
        }
      } else {
        this.bargeInStreakStartMs = null;
      }

      return {
        speechActive: false,
        midSentencePauseActive: false,
        pauseElapsedMs: 0,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: false,
      };
    }

    // While listening to the caller: forward every frame cleanly so soft Hindi
    // syllables & digits are captured accurately, while treating gaps shorter than
    // `endOfTurnSilenceMs` (1150ms) as mid-sentence breathing pauses (NEVER cut off).
    this.bargeInStreakStartMs = null;
    this.bargeInTriggeredForTurn = false;

    if (rms >= this.speechRmsThreshold) {
      this.callerTurnSpeechStarted = true;
      this.lastSpeechFrameAtMs = nowMs;
      return {
        speechActive: true,
        midSentencePauseActive: false,
        pauseElapsedMs: 0,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: true,
      };
    }

    if (!this.callerTurnSpeechStarted || this.lastSpeechFrameAtMs <= 0) {
      return {
        speechActive: false,
        midSentencePauseActive: false,
        pauseElapsedMs: 0,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: true,
      };
    }

    const pauseElapsedMs = Math.max(0, nowMs - this.lastSpeechFrameAtMs);
    const shouldFinalize = pauseElapsedMs >= this.endOfTurnSilenceMs;

    return {
      speechActive: false,
      midSentencePauseActive: !shouldFinalize,
      pauseElapsedMs,
      shouldFinalizeCallerTurn: shouldFinalize,
      shouldBargeIn: false,
      shouldForwardAudioToModel: true,
    };
  }
}

export interface FullHistoryTurn {
  turnIndex: number;
  speaker: 'caller' | 'agent' | 'system';
  text: string;
  field: IntakeFieldKey;
  timestamp: string;
}

/**
 * Append-only full conversation history store for a voice session.
 * Never trims, drops, summarizes, or compacts past turns.
 */
export class FullConversationHistory {
  private readonly turns: FullHistoryTurn[] = [];

  record(
    speaker: 'caller' | 'agent' | 'system',
    text: string,
    field: IntakeFieldKey,
    timestamp = new Date().toISOString()
  ): FullHistoryTurn {
    const entry: FullHistoryTurn = {
      turnIndex: this.turns.length + 1,
      speaker,
      text: text.trim(),
      field,
      timestamp,
    };
    this.turns.push(entry);
    return entry;
  }

  getAll(): readonly FullHistoryTurn[] {
    return this.turns;
  }

  getLength(): number {
    return this.turns.length;
  }
}
