import {
  EndSensitivity,
  Modality,
  StartSensitivity,
  type FunctionDeclaration,
  type LiveConnectConfig,
} from '@google/genai';
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
} from '../config/env.ts';

export const DEFAULT_VOICE_MODEL = DEFAULT_GEMINI_LIVE_MODEL;
export const DEFAULT_VOICE_NAME = DEFAULT_GEMINI_LIVE_VOICE;

/**
 * Patient Hindi VAD silence window (1150ms) so Hindi callers pausing mid-sentence
 * are never cut off prematurely.
 */
export const HINDI_PATIENT_SILENCE_DURATION_MS = 1_150;

/** RMS threshold distinguishing real human voice from room fan/AC hum. */
export const VOICE_AUDIO_RMS_THRESHOLD = 0.018;

/**
 * Sustained barge-in threshold during active agent playback.
 * Laptop/phone speaker echo routinely leaks 0.03-0.06 RMS back into the mic
 * even with WebRTC echoCancellation; requiring 0.072 RMS for >=220ms keeps
 * background noise and speaker bleed from cutting off agent sentences mid-word.
 */
export const BARGE_IN_RMS_THRESHOLD = 0.072;
export const BARGE_IN_SUSTAINED_MS = 220;

/** Post-playback echo guard window (ms) after agent audio stops. */
export const AGENT_POST_PLAYBACK_ECHO_GUARD_MS = 350;

export interface BuildLiveConnectConfigOptions {
  voiceName?: string;
  systemInstruction: string;
  functionDeclarations?: FunctionDeclaration[];
  resumptionHandle?: string | null;
}

/**
 * Builds the pure Gemini Live (`gemini-3.8-live`) BidiGenerateContent session config:
 *   - AUDIO modality with configured voice (default `Kore`)
 *   - No `thinkingConfig` / `thinkingLevel` (`gemini-3.8-live` rejects thinking levels with 1007)
 *   - Patient Hindi VAD (`START_SENSITIVITY_LOW`, `END_SENSITIVITY_LOW`, `1150ms`)
 *   - Native `sessionResumption` with ZERO context compaction / trimming
 *   - Both input & output audio transcriptions enabled
 */
export function buildLiveConnectConfig(
  options: BuildLiveConnectConfigOptions
): LiveConnectConfig {
  const voiceName = (options.voiceName || DEFAULT_VOICE_NAME).trim() || DEFAULT_VOICE_NAME;
  const config: LiveConnectConfig = {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName,
        },
      },
    },
    systemInstruction: options.systemInstruction,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      automaticActivityDetection: {
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
        silenceDurationMs: HINDI_PATIENT_SILENCE_DURATION_MS,
      },
    },
    sessionResumption: options.resumptionHandle
      ? { handle: options.resumptionHandle }
      : {},
  };

  if (options.functionDeclarations && options.functionDeclarations.length > 0) {
    config.tools = [{ functionDeclarations: options.functionDeclarations }];
  }

  return config;
}

/**
 * Computes normalized RMS (0..1) of a base64-encoded PCM16LE mono audio frame.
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
 * Detects if a mid-call utterance is repeating the Hindi opening hospital greeting
 * (including the AI assistant + recording notice opening).
 * Intentionally does NOT match a caller-prompted one-line AI identity answer
 * ("जी नहीं, मैं अस्पताल की AI सहायक हूँ।").
 */
export function isHindiOpeningGreetingRepeat(text: string): boolean {
  const cleaned = (text || '').trim();
  if (!cleaned) return false;
  if (
    /namaste[\s,!.\-].{0,90}\b(?:me|mein|m)\s+aapka\s+swagat\s+hai\b/i.test(
      cleaned
    ) ||
    /aapka\s+swagat\s+hai.{0,160}main\s+aapki\s+kya\s+madad\s+kar\s+sakti/i.test(
      cleaned
    ) ||
    /नमस्ते[\s,!.\-].{0,90}आपका\s+स्वागत\s+है/.test(cleaned) ||
    /आपका\s+स्वागत\s+है.{0,160}मैं\s+आपकी\s+क्या\s+मदद\s+कर\s+सकती/.test(cleaned)
  ) {
    return true;
  }
  return false;
}

/**
 * Joins incremental transcription chunks without inserting false spaces inside
 * sub-word tokens (e.g. Devanagari `"कृ"` + `"ष्णा"` -> `"कृष्णा"`, `"2"` + `"5"` -> `"25"`).
 */
export function joinTranscriptionChunk(existing: string, chunk: string): string {
  if (!chunk) return existing;
  if (!existing) return chunk;
  const normalizedChunk = chunk.replace(/[\r\n]+/g, ' ');
  if (/^\s/.test(normalizedChunk) || /\s$/.test(existing)) {
    return `${existing}${normalizedChunk}`.replace(/\s{2,}/g, ' ');
  }
  if (/^[.,?!।,:;)]/.test(normalizedChunk)) {
    return `${existing}${normalizedChunk}`;
  }
  if (/[\u0900-\u097F]$/.test(existing) && /^[\u0900-\u097F]/.test(normalizedChunk)) {
    return `${existing}${normalizedChunk}`;
  }
  if (/\d$/.test(existing) && /^\d/.test(normalizedChunk)) {
    return `${existing}${normalizedChunk}`;
  }
  if (/[A-Za-z]$/.test(existing) && /^[a-z]/.test(normalizedChunk)) {
    return `${existing}${normalizedChunk}`;
  }
  return `${existing} ${normalizedChunk}`.replace(/\s{2,}/g, ' ');
}

export type CallerLanguagePreference = 'hindi' | 'hinglish' | 'english';

/**
 * Detects whether the caller is speaking Devanagari Hindi, Hinglish, or English,
 * preserving the previous language on neutral turns (names, digits, single words).
 */
export function detectCallerLanguage(
  utterance: string,
  previous: CallerLanguagePreference = 'hindi'
): CallerLanguagePreference {
  const clean = (utterance || '').trim();
  if (!clean) return previous;

  // Explicit request to switch to English (works in Hindi, Hinglish, or English)
  if (
    /(?:\b(?:in\s+english|speak\s+(?:in\s+)?english|english\s+(?:please|me|mein)|talk\s+in\s+english|angrezi\s+me(?:in)?)\b|इंग्लिश\s*में|अंग्रे[जज़]ी\s*में)/iu.test(
      clean
    )
  ) {
    return 'english';
  }

  // Explicit request to switch to Hindi
  if (
    /(?:\b(?:in\s+hindi|speak\s+(?:in\s+)?hindi|hindi\s+(?:please|me|mein|bata(?:o|iye|yein)|bol(?:o|iye)))\b|हिंदी\s*में|हिन्दी\s*में)/iu.test(
      clean
    )
  ) {
    return 'hindi';
  }

  if (/[\u0900-\u097F]/.test(clean)) {
    return 'hindi';
  }
  if (
    /\b(?:mera|meri|naam|umar|saal|dard|bukhaar|kal|aaj|subah|shaam|baje|haan|nahi|theek|karni|karna|karwana|kripya|dhanyavaad|namaste|bataiye|batao|chahiye|pareshani|takleef|mujhe|aap|kya|kitni|kab|shukriya|bata|dijiye|rahega|insaan|insan|mat|karo|kijiye)\b/i.test(
      clean
    )
  ) {
    return 'hinglish';
  }
  if (
    /[a-z]{2,}/i.test(clean) &&
    /\b(?:please|would|want|need|have|book|booking|appointment|doctor|dentist|tooth|pain|fever|checkup|tomorrow|today|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday|thank|thanks|hello|hi|my\s+name|name\s+is|i\s+am|i'm|years\s+old|age\s+is|confirm|correct|yes|no|human|real\s+person|assistant|record|recording|english|timings|fees|available|reschedule|cancel|change|sir|madam|ma'am|can\s+i|could\s+you|are\s+you|do\s+not|don't)\b/i.test(
      clean
    )
  ) {
    return 'english';
  }
  return previous;
}

/**
 * Returns true when the caller explicitly asks whether the agent is a human / real person / AI.
 */
export function isCallerAskingIfHuman(utterance: string): boolean {
  const clean = (utterance || '').trim();
  if (!clean) return false;
  return /(?:are\s+you\s+(?:a\s+)?(?:human|real\s+person|real|an?\s+ai|ai|a\s+robot|a\s+bot|person)|am\s+i\s+(?:talking|speaking)\s+to\s+(?:a\s+)?(?:human|real\s+person|an?\s+ai|a\s+robot)|is\s+this\s+(?:a\s+)?(?:human|real\s+person|an?\s+ai|a\s+robot)|kya\s+aap\s+(?:ek\s+)?(?:insaan|insan|real\s+person|human|ai|robot|asli)|aap\s+(?:insaan|insan|real\s+person|ai|robot)\s+hain|क्या\s+आप\s+(?:एक\s+)?(?:इंसान|असली\s+इंसान|मनुष्य|एआई|ai|रोबोट)|आप\s+(?:इंसान|असली|एआई|ai|रोबोट)\s+हैं)/iu.test(
    clean
  );
}

/**
 * Returns true when the caller objects to call recording in Hindi, Hinglish, or English.
 * Used to flag `recording_objection` in the call log so staff can review it while the
 * agent continues helping without arguing.
 */
export function isCallerRecordingObjection(utterance: string): boolean {
  const clean = (utterance || '').trim();
  if (!clean) return false;
  // Ignore explicit consent ("you can record", "no problem with recording", "record kar sakte hain")
  if (
    /(?:you\s+can\s+record|okay\s+(?:to\s+)?record|fine\s+(?:to\s+)?record|no\s+(?:problem|issue)\s+with\s+recording|record\s+kar\s+sakte|रिकॉर्ड\s+कर\s+सकते)/iu.test(
      clean
    )
  ) {
    return false;
  }
  return /(?:don'?t\s+record|do\s+not\s+record|not\s+record(?:ed|ing)?|stop\s+recording|no\s+recording|turn\s+off\s+recording|don'?t\s+want\s+(?:this\s+call\s+|to\s+be\s+)?recorded|do\s+not\s+want\s+(?:this\s+call\s+|to\s+be\s+)?recorded|prefer\s+not\s+to\s+be\s+recorded|object\s+to\s+(?:the\s+|this\s+)?recording|please\s+don'?t\s+record|record\s+mat\s+(?:karo|karna|kijiye|kariye)|recording\s+(?:mat\s+(?:karo|karna|kijiye)|band\s+(?:karo|kijiye)|nahi\s+chahiye)|record\s+nahi\s+(?:karna|karni|honi|chahiye)|रिकॉर्ड\s*(?:मत|न\s*करें|ना\s*करें|नहीं)|रिकॉर्डिंग\s*(?:मत|बंद|न\s*करें|ना\s*करें|नहीं))/iu.test(
    clean
  );
}

/**
 * Returns true when the caller explicitly asks the receptionist to repeat, clarify,
 * or translate into Hindi/English.
 */
export function isCallerRepeatOrLanguageRequest(utterance: string): boolean {
  const clean = (utterance || '').trim();
  if (!clean) return false;
  return (
    /(?:हिंदी\s*में|हिन्दी\s*में|इंग्लिश\s*में|अंग्रे[जज़]ी\s*में|hindi\s+me(?:in)?|in\s+hindi|in\s+english|english\s+(?:me(?:in)?|please)|speak\s+(?:in\s+)?(?:english|hindi))/iu.test(
      clean
    ) ||
    /(?:फिर\s*से\s*बता|दोबारा\s*बता|समझ\s*नहीं|सुनाई\s*नहीं|एक\s*बार\s*और|क्या\s*बोला|क्या\s*कहा|repeat|say\s+that\s+again|pardon|didn'?t\s+hear|phir\s+se\s+bata|dobara\s+bata|samajh\s+nahi|sunai\s+nahi)/i.test(
      clean
    ) ||
    /^(?:क्या|हेलो|हैलो|हलो|हां|हाँ|जी|hello|kya|what|huh)[?!।.\s]*$/i.test(clean)
  );
}

/**
 * Detects mid-sentence Devanagari/Hinglish cutoffs such as:
 *   - "आपकी उम्र"
 *   - "आपका 10 डिजिट"
 *   - "आपके नाम से कोई एक्टिव"
 *   - "आपका मोबाइल नंबर दर्ज"
 */
export function isIncompleteHindiAgentReply(text: string): {
  incomplete: boolean;
  reason?: string;
} {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { incomplete: false };

  const words = clean.split(/\s+/).filter(Boolean);
  const hasTerminalPunct = /[?।!.]$/.test(clean);

  if (
    /^(?:आपकी\s+उम्र|आपका\s+नाम|आपका\s+पूरा\s+नाम|आपका\s+10\s*डिजिट(?:\s+मोबाइल)?(?:\s+नंबर)?|आपका\s+मोबाइल(?:\s+नंबर)?|आपका\s+फोन(?:\s+नंबर)?|कृपया\s+अपना(?:\s+पूरा)?(?:\s+नाम|\s+10\s*डिजिट|\s+मोबाइल|\s+रजिस्टर्ड)?|किस\s+तारीख|किस\s+समय|किस\s+डॉक्टर|आपको\s+क्या|आपके\s+नाम\s+से(?:\s+कोई)?(?:\s+एक्टिव)?(?:\s+अपॉइंटमेंट)?(?:\s+नहीं)?|आपकी\s+अपॉइंटमेंट(?:\s+कब|\s+किस)?)$/u.test(
      clean
    )
  ) {
    return { incomplete: true, reason: 'devanagari_truncated_fragment' };
  }

  if (
    /^(?:aapki\s+umar|aapka\s+naam|aapka\s+poora\s+naam|aapka\s+10\s*digit(?:\s+mobile)?(?:\s+number)?|aapka\s+mobile(?:\s+number)?|kripya\s+apna(?:\s+poora)?|kis\s+date|kis\s+time|aapko\s+kya)$/i.test(
      clean
    )
  ) {
    return { incomplete: true, reason: 'hinglish_truncated_fragment' };
  }

  if (!hasTerminalPunct && words.length >= 2 && /[\u0900-\u097F]/.test(clean)) {
    const lastWord = words[words.length - 1].replace(/[,:;'"()\-]+$/g, '');
    const endsWithHindiPredicate =
      /(?:है|हैं|हूँ|हूं|हो|था|थी|थे|गा|गी|गे|इए|इये|एं|एँ|ये|ओ|ना|नी|ने|दो|दें|लें|करें|करो|कीजिए|दीजिए|लीजिए|बताइए|बताएँ|बताएं|बताओ|चाहेंगे|चाहेंगी|चाहिए|सकती|सकता|सकते|नमस्ते|धन्यवाद|शुक्रिया|सही|रहेगा|रहेगी|होगा|होगी|गई|गया|गए|मिली|मिला|मिले)$/u.test(
        lastWord
      );

    if (
      /^(?:एक्टिव|सक्रिय|कोई|नहीं|अपना|अपनी|अपने|मेरा|मेरी|आपका|आपकी|आपके|कृपया|रजिस्टर्ड|मोबाइल|नंबर|डिजिट|डॉक्टर|अपॉइंटमेंट|तारीख|समय|बजे|परेशानी|उम्र|नाम|से|को|के|की|का|में|पर|और|या|लेकिन|तो|कि|जो|यह|वह|इस|उस|साथ|लिए|बारे|कन्फर्म|कैंसिल|कैंसल|रीशेड्यूल|बुक|चेक|मिल|हो|दर्ज|नोट|सेव|अपडेट)$/u.test(
        lastWord
      )
    ) {
      return { incomplete: true, reason: 'devanagari_dangling_tail' };
    }

    if (!endsWithHindiPredicate && words.length >= 4 && words.length <= 14) {
      return { incomplete: true, reason: 'devanagari_missing_verb_ending' };
    }
  }

  if (
    !hasTerminalPunct &&
    words.length <= 3 &&
    /(?:उम्र|डिजिट|मोबाइल|नंबर|तारीख|समय|डॉक्टर|परेशानी|एक्टिव|रजिस्टर्ड)$/u.test(
      clean
    ) &&
    !/(?:है|हैं|हूँ|हूं|बताइए|बताएँ|बताएं|चाहेंगे|कीजिए|दीजिए|करूं|करूँ)/u.test(
      clean
    )
  ) {
    return { incomplete: true, reason: 'devanagari_noun_only_cutoff' };
  }

  return { incomplete: false };
}

export interface PauseTrackerFrameResult {
  speechActive: boolean;
  midSentencePauseActive: boolean;
  shouldFinalizeCallerTurn: boolean;
  shouldBargeIn: boolean;
  shouldForwardAudioToModel: boolean;
}

/**
 * Pure state tracker for caller speech pauses and noise-safe barge-in.
 */
export class CallerPauseTracker {
  private readonly speechRmsThreshold: number;
  private readonly bargeInRmsThreshold: number;
  private readonly bargeInSustainedMs: number;
  private readonly endOfTurnSilenceMs: number;

  private speechActive = false;
  private lastVoiceMs: number | null = null;
  private bargeInVoiceStartMs: number | null = null;
  private bargeInTriggered = false;
  private finalizedCurrentTurn = false;

  constructor(options?: {
    speechRmsThreshold?: number;
    bargeInRmsThreshold?: number;
    bargeInSustainedMs?: number;
    endOfTurnSilenceMs?: number;
  }) {
    this.speechRmsThreshold =
      options?.speechRmsThreshold ?? VOICE_AUDIO_RMS_THRESHOLD;
    this.bargeInRmsThreshold =
      options?.bargeInRmsThreshold ?? BARGE_IN_RMS_THRESHOLD;
    this.bargeInSustainedMs =
      options?.bargeInSustainedMs ?? BARGE_IN_SUSTAINED_MS;
    this.endOfTurnSilenceMs =
      options?.endOfTurnSilenceMs ?? HINDI_PATIENT_SILENCE_DURATION_MS;
  }

  evaluateFrame(
    rms: number,
    nowMs: number,
    agentSpeaking: boolean
  ): PauseTrackerFrameResult {
    if (agentSpeaking) {
      if (rms >= this.bargeInRmsThreshold) {
        if (this.bargeInVoiceStartMs === null) {
          this.bargeInVoiceStartMs = nowMs;
        }
        const sustainedMs = nowMs - this.bargeInVoiceStartMs;
        if (!this.bargeInTriggered && sustainedMs >= this.bargeInSustainedMs) {
          this.bargeInTriggered = true;
          this.speechActive = true;
          this.lastVoiceMs = nowMs;
          this.finalizedCurrentTurn = false;
          return {
            speechActive: true,
            midSentencePauseActive: false,
            shouldFinalizeCallerTurn: false,
            shouldBargeIn: true,
            shouldForwardAudioToModel: true,
          };
        }
        return {
          speechActive: false,
          midSentencePauseActive: false,
          shouldFinalizeCallerTurn: false,
          shouldBargeIn: false,
          shouldForwardAudioToModel: this.bargeInTriggered,
        };
      }

      this.bargeInVoiceStartMs = null;
      return {
        speechActive: false,
        midSentencePauseActive: false,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: false,
      };
    }

    this.bargeInVoiceStartMs = null;
    this.bargeInTriggered = false;

    if (rms >= this.speechRmsThreshold) {
      this.speechActive = true;
      this.lastVoiceMs = nowMs;
      this.finalizedCurrentTurn = false;
      return {
        speechActive: true,
        midSentencePauseActive: false,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: true,
      };
    }

    if (this.speechActive && this.lastVoiceMs !== null) {
      const silenceMs = Math.max(0, nowMs - this.lastVoiceMs);
      if (silenceMs >= this.endOfTurnSilenceMs && !this.finalizedCurrentTurn) {
        this.speechActive = false;
        this.finalizedCurrentTurn = true;
        return {
          speechActive: false,
          midSentencePauseActive: false,
          shouldFinalizeCallerTurn: true,
          shouldBargeIn: false,
          shouldForwardAudioToModel: true,
        };
      }
      return {
        speechActive: false,
        midSentencePauseActive: true,
        shouldFinalizeCallerTurn: false,
        shouldBargeIn: false,
        shouldForwardAudioToModel: true,
      };
    }

    return {
      speechActive: false,
      midSentencePauseActive: false,
      shouldFinalizeCallerTurn: false,
      shouldBargeIn: false,
      shouldForwardAudioToModel: true,
    };
  }

  resetTurn(): void {
    this.speechActive = false;
    this.lastVoiceMs = null;
    this.finalizedCurrentTurn = false;
  }

  resetBargeIn(): void {
    this.bargeInVoiceStartMs = null;
    this.bargeInTriggered = false;
  }
}

export interface FullHistoryTurn {
  turnIndex: number;
  speaker: 'caller' | 'agent' | 'tool';
  text: string;
  field: string;
  timestamp: string;
}

/**
 * Append-only, ZERO-compaction, ZERO-trimming conversation history store.
 * Every turn from start to end of the call is preserved verbatim.
 */
export class FullConversationHistory {
  private readonly turns: FullHistoryTurn[] = [];

  record(
    speaker: 'caller' | 'agent' | 'tool',
    text: string,
    field: string,
    timestamp = new Date().toISOString()
  ): FullHistoryTurn {
    const entry: FullHistoryTurn = {
      turnIndex: this.turns.length + 1,
      speaker,
      text,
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
