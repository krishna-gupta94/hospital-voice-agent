import type { CallEndReason, CallMode, CollectedDetails } from '../../shared/types';
import {
  evaluateBufferedSpeechAfterPlayback,
  isRealMeaningfulSpeech,
  matchesClearGoodbye,
} from './bargeInEvaluator';
import {
  classifyCallerUtterance,
  DEFAULT_INACTIVITY_TIMEOUT_SECONDS,
  DEFAULT_MAX_CALL_DURATION_SECONDS,
  getOffTopicRedirectLine,
  INACTIVITY_CLOSING_LINE,
  MAX_DURATION_CLOSING_LINE,
} from './inactivityWatchdog';

export type ConversationState =
  | 'AGENT_SPEAKING'
  | 'WAITING_FOR_CALLER'
  | 'CALLER_SPEAKING'
  | 'CLOSING';

export type IntakeFieldKey =
  | 'greeting'
  | 'name'
  | 'age'
  | 'phone'
  | 'service'
  | 'date'
  | 'time'
  | 'confirm';

export type SilenceAction =
  | { kind: 'reminder'; field: IntakeFieldKey; askedCount: number }
  | { kind: 'wait_notice'; field: IntakeFieldKey };

export interface WatchdogTimeoutAction {
  reason: 'inactivity_timeout' | 'max_duration';
  closingLine: string;
}

export interface OffTopicRedirectAction {
  field: IntakeFieldKey;
  redirectLine: string;
  callerText: string;
}

export type CallerTranscriptOutcome =
  | { action: 'noise_ignored' }
  | {
      action: 'meaningful';
      category: 'meaningful_answer' | 'related_question';
      cleanedText: string;
    }
  | {
      action: 'off_topic_redirect';
      field: IntakeFieldKey;
      redirectLine: string;
      callerText: string;
    }
  | {
      action: 'off_topic_ignored';
      field: IntakeFieldKey;
      callerText: string;
    };

export type PlaybackDoneOutcome =
  | { action: 'ignored' }
  | { action: 'wait_for_caller' }
  | { action: 'enter_closing' }
  | { action: 'watchdog_closing'; reason: 'inactivity_timeout' | 'max_duration' }
  | { action: 'handle_buffered_speech'; bufferedText: string }
  | {
      action: 'off_topic_redirect';
      field: IntakeFieldKey;
      redirectLine: string;
      callerText: string;
    }
  | {
      action: 'end_call_immediately';
      bufferedText: string;
      reason: string;
      endReasonCode: CallEndReason;
    };

export type ClosingTranscriptOutcome =
  | 'ignored'
  | 'end_call_immediately'
  | 'reopen_conversation';

export interface ConversationControllerCallbacks {
  onStateChange?: (state: ConversationState) => void;
  onSilenceAction: (action: SilenceAction) => void;
  onWatchdogTimeout?: (action: WatchdogTimeoutAction) => void;
  onOffTopicRedirect?: (action: OffTopicRedirectAction) => void;
  onWatchdogLog?: (message: string) => void;
  onAutoEndCall?: (reason: string, endReasonCode: CallEndReason) => void;
}

export interface TimerAdapter {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

const DEFAULT_TIMERS: TimerAdapter = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  now: () => Date.now(),
};

export const SILENCE_WAIT_MS = 10_000;
export const CLOSING_WAIT_MS = 5_000;
export const INACTIVITY_TIMEOUT_MS = DEFAULT_INACTIVITY_TIMEOUT_SECONDS * 1_000;
export const MAX_CALL_DURATION_MS = DEFAULT_MAX_CALL_DURATION_SECONDS * 1_000;
export const PLAYBACK_FALLBACK_MS = 15_000;
export const WATCHDOG_CLOSING_FALLBACK_MS = 12_000;

/**
 * Returns the next uncollected booking field in strict intake order.
 */
export function getNextMissingField(
  details: CollectedDetails,
  greetingDone: boolean
): IntakeFieldKey {
  if (!greetingDone) return 'greeting';
  if (!details.name) return 'name';
  if (!details.age) return 'age';
  if (!details.phone) return 'phone';
  if (!details.service) return 'service';
  if (!details.date) return 'date';
  if (!details.time) return 'time';
  return 'confirm';
}

export function normalizeUtterance(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true if `candidate` is identical or nearly identical to `previous`
 * (token overlap >= 0.72 or high containment), used by the repetition guard.
 */
export function isDuplicateOrNearDuplicate(
  previous: string,
  candidate: string
): boolean {
  const prevNorm = normalizeUtterance(previous);
  const nextNorm = normalizeUtterance(candidate);
  if (!prevNorm || !nextNorm) return false;
  if (prevNorm === nextNorm) return true;

  if (
    prevNorm.length >= 16 &&
    nextNorm.length >= 16 &&
    (prevNorm.includes(nextNorm) || nextNorm.includes(prevNorm))
  ) {
    return true;
  }

  const prevTokens = new Set(prevNorm.split(' ').filter((t) => t.length > 1));
  const nextTokens = new Set(nextNorm.split(' ').filter((t) => t.length > 1));
  if (prevTokens.size === 0 || nextTokens.size === 0) return false;

  let overlap = 0;
  for (const tok of nextTokens) {
    if (prevTokens.has(tok)) overlap++;
  }

  const minSize = Math.min(prevTokens.size, nextTokens.size);
  const unionSize = prevTokens.size + nextTokens.size - overlap;
  const jaccard = overlap / unionSize;
  const containment = overlap / minSize;

  return jaccard >= 0.72 || (containment >= 0.85 && minSize >= 4);
}

/**
 * Explicit conversation state machine enforcing:
 * - Single utterance per turn (suppresses unsolicited repeats & echo loops)
 * - Per-field asked_count & near-duplicate utterance suppression
 * - Mid-flow 10-second silence reminder (at most 1 repeat per question, NEVER a 3rd)
 * - Server-side Inactivity Watchdog (default 30s from lastMeaningfulResponseAt):
 *     - Resets ONLY on meaningful caller responses or related hospital/booking questions
 *     - Raw VAD / background noise NEVER resets the timer or stops the 10s reminder
 *     - Off-topic caller gets ONE polite redirect back to the current field without resetting
 *       the 30s inactivity timer
 *     - At timeout -> polite closing line + immediate server-side call end (inactivity_timeout)
 * - Absolute Max Call Duration safety cutoff (default 600s -> polite closing + max_duration)
 * - Dedicated 5-second CLOSING state after completed booking/reschedule/cancel/no-show follow-up
 * - Never pauses or stops agent audio mid-sentence: caller speech buffered during playback
 *   is evaluated ONLY after the agent's full 1-2 sentence utterance finishes playing.
 */
export class ConversationController {
  private state: ConversationState = 'WAITING_FOR_CALLER';
  private responseId = 0;

  // Turn gating
  private allowModelOutput = false;
  private currentTurnKind:
    | 'greeting'
    | 'reply'
    | 'silence_reminder'
    | 'silence_wait_notice'
    | 'off_topic_redirect'
    | 'watchdog_closing' = 'greeting';
  private lastCompletedTurnKind:
    | 'greeting'
    | 'reply'
    | 'silence_reminder'
    | 'silence_wait_notice'
    | 'off_topic_redirect'
    | 'watchdog_closing' = 'greeting';
  private geminiTurnStreaming = false;
  private dropCurrentGeminiTurn = false;
  private currentTurnHadAudio = false;
  private waitingForPlaybackResponseId: number | null = null;

  // Repetition guard & per-field ask tracking
  private greetingCompleted = false;
  private currentField: IntakeFieldKey = 'greeting';
  private askedCountByField = new Map<IntakeFieldKey, number>();
  private reminderUsedForField = new Set<IntakeFieldKey>();
  private waitNoticeUsedForField = new Set<IntakeFieldKey>();
  private offTopicRedirectSentForField = new Set<IntakeFieldKey>();
  private lastAgentUtterance = '';
  private lastAgentField: IntakeFieldKey | null = null;
  private callerSpokeSinceLastAgent = false;
  private hasCallerTranscriptOrSpeech = false;

  // Dedicated post-completion auto-closing state (kept strictly separate from 30s watchdog)
  private pendingCloseAfterPlayback = false;
  private closingTimer: ReturnType<typeof setTimeout> | null = null;

  // Server-side Inactivity Watchdog & Max Call Duration
  private lastMeaningfulResponseAt = 0;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogClosingFallbackTimer: ReturnType<typeof setTimeout> | null =
    null;
  private watchdogClosingReason: 'inactivity_timeout' | 'max_duration' | null =
    null;
  private pendingWatchdogTimeoutReason:
    | 'inactivity_timeout'
    | 'max_duration'
    | null = null;
  private lastDetailsSignature = '';

  // Mid-flow silence & playback fallback timers
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceStage: 0 | 1 | 2 = 0;
  private disposed = false;

  private readonly callbacks: ConversationControllerCallbacks;
  private readonly timers: TimerAdapter;
  private readonly silenceWaitMs: number;
  private readonly closingWaitMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly maxCallDurationMs: number;
  private readonly mode: CallMode;

  constructor(
    callbacks: ConversationControllerCallbacks,
    options?: {
      timers?: TimerAdapter;
      silenceWaitMs?: number;
      closingWaitMs?: number;
      inactivityTimeoutMs?: number;
      maxCallDurationMs?: number;
      mode?: CallMode;
    }
  ) {
    this.callbacks = callbacks;
    this.timers = options?.timers ?? DEFAULT_TIMERS;
    this.silenceWaitMs = options?.silenceWaitMs ?? SILENCE_WAIT_MS;
    this.closingWaitMs = options?.closingWaitMs ?? CLOSING_WAIT_MS;
    this.inactivityTimeoutMs =
      options?.inactivityTimeoutMs ?? INACTIVITY_TIMEOUT_MS;
    this.maxCallDurationMs =
      options?.maxCallDurationMs ?? MAX_CALL_DURATION_MS;
    this.mode = options?.mode ?? 'inbound';
    this.lastMeaningfulResponseAt = this.now();
  }

  private now(): number {
    return this.timers.now ? this.timers.now() : Date.now();
  }

  getState(): ConversationState {
    return this.state;
  }

  getCurrentResponseId(): number {
    return this.responseId;
  }

  getAskedCount(field: IntakeFieldKey): number {
    return this.askedCountByField.get(field) ?? 0;
  }

  getLastAgentUtterance(): string {
    return this.lastAgentUtterance;
  }

  getCurrentField(): IntakeFieldKey {
    return this.currentField;
  }

  getLastMeaningfulResponseAt(): number {
    return this.lastMeaningfulResponseAt;
  }

  isWatchdogClosing(): boolean {
    return this.watchdogClosingReason !== null;
  }

  isPendingCloseAfterPlayback(): boolean {
    return this.pendingCloseAfterPlayback;
  }

  private setState(next: ConversationState): void {
    if (this.state === next) return;
    this.state = next;
    this.callbacks.onStateChange?.(next);
  }

  /**
   * Called once immediately after Gemini Live connects to allow the fixed greeting
   * and arm the absolute maximum call duration safety timer.
   */
  beginInitialGreeting(): number {
    this.clearAllTimers();
    this.pendingCloseAfterPlayback = false;
    this.watchdogClosingReason = null;
    this.pendingWatchdogTimeoutReason = null;
    this.currentField = 'greeting';
    this.askedCountByField.set('greeting', 1);
    this.currentTurnKind = 'greeting';
    this.allowModelOutput = true;
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;
    this.lastMeaningfulResponseAt = this.now();
    this.responseId += 1;
    this.setState('AGENT_SPEAKING');
    this.armMaxDurationTimer();
    return this.responseId;
  }

  /**
   * Synchronizes the next missing intake field whenever collected details update.
   */
  syncDetails(details: CollectedDetails): void {
    const nextField = getNextMissingField(details, this.greetingCompleted);
    if (nextField !== this.currentField) {
      this.currentField = nextField;
      this.silenceStage = 0;
      this.offTopicRedirectSentForField.delete(nextField);
    }
  }

  /**
   * Marks the call's primary work (booking saved, rescheduled, cancelled, or
   * no-show follow-up resolved) as complete. Once the agent's final confirmation
   * + thank-you utterance finishes playing, the controller automatically enters
   * CLOSING with a dedicated 5-second auto-hangup timer (separate from the 30s watchdog).
   */
  markWorkCompleteForClosing(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    this.pendingCloseAfterPlayback = true;
    this.clearSilenceTimer();
    this.clearInactivityTimer();
  }

  /**
   * Called on raw browser VAD acoustic energy events.
   *
   * CRITICAL (Rule 1 & Noise-Only Test):
   * Raw VAD energy without transcribed meaningful words MUST NEVER reset
   * `lastMeaningfulResponseAt`, MUST NEVER cancel the 10s silence reminder,
   * and MUST NEVER keep an inactive call alive.
   */
  onRawVadActivity(): void {
    // Intentionally a no-op for timers: only verified meaningful words reset
    // the 10-second silence reminder and 30-second inactivity watchdog.
  }

  /**
   * Evaluates a settled caller speech transcript against the current question
   * and clinic booking flow rules (Rules 1, 2, and 4).
   */
  onCallerTranscript(rawTranscript: string): CallerTranscriptOutcome {
    if (
      this.disposed ||
      this.watchdogClosingReason !== null ||
      this.state === 'AGENT_SPEAKING' ||
      this.state === 'CLOSING'
    ) {
      return { action: 'noise_ignored' };
    }

    const classification = classifyCallerUtterance(
      rawTranscript,
      this.currentField,
      this.mode
    );

    if (classification.category === 'noise_or_empty') {
      return { action: 'noise_ignored' };
    }

    if (
      classification.category === 'meaningful_answer' ||
      classification.category === 'related_question'
    ) {
      this.recordMeaningfulCallerTurn(
        classification.category === 'related_question'
          ? 'related question'
          : 'meaningful response'
      );
      return {
        action: 'meaningful',
        category: classification.category,
        cleanedText: classification.cleanedText,
      };
    }

    // Off-topic spoken words: NEVER reset lastMeaningfulResponseAt or the 30s inactivity timer!
    const field = this.currentField;
    if (!this.offTopicRedirectSentForField.has(field)) {
      this.offTopicRedirectSentForField.add(field);
      this.clearSilenceTimer();
      this.callerSpokeSinceLastAgent = true;
      this.allowModelOutput = true;
      this.currentTurnKind = 'off_topic_redirect';
      const redirectLine = getOffTopicRedirectLine(field, this.mode);
      this.callbacks.onWatchdogLog?.(
        `watchdog: off-topic redirect sent (field=${field}, timer NOT reset)`
      );
      this.callbacks.onOffTopicRedirect?.({
        field,
        redirectLine,
        callerText: classification.cleanedText,
      });
      return {
        action: 'off_topic_redirect',
        field,
        redirectLine,
        callerText: classification.cleanedText,
      };
    }

    // Caller already received a polite redirect for this field and is still off-topic:
    // keep the 30s timer running untouched and do not allow chitchat output.
    this.callbacks.onWatchdogLog?.(
      `watchdog: off-topic ignored (field=${field}, awaiting meaningful answer before timeout)`
    );
    return {
      action: 'off_topic_ignored',
      field,
      callerText: classification.cleanedText,
    };
  }

  /**
   * Explicitly records a verified meaningful caller response, resetting
   * `lastMeaningfulResponseAt`, the 10-second silence timer, and the 30-second
   * inactivity watchdog.
   */
  private recordMeaningfulCallerTurn(label: string): void {
    this.clearSilenceTimer();
    this.lastMeaningfulResponseAt = this.now();
    this.callbacks.onWatchdogLog?.(`watchdog: reset (${label})`);
    this.callerSpokeSinceLastAgent = true;
    this.hasCallerTranscriptOrSpeech = true;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.silenceStage = 0;
    this.offTopicRedirectSentForField.delete(this.currentField);
    this.setState('CALLER_SPEAKING');
    this.armInactivityTimer();
  }

  /**
   * Direct meaningful-turn signal (used when a verified caller speech event
   * arrives outside AGENT_SPEAKING / CLOSING).
   */
  onCallerSpeechDetected(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    if (this.state === 'AGENT_SPEAKING' || this.state === 'CLOSING') {
      return;
    }

    this.recordMeaningfulCallerTurn('meaningful response');
  }

  /**
   * Called when verified caller speech finishes.
   */
  onCallerSpeechEnded(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    if (this.state === 'AGENT_SPEAKING' || this.state === 'CLOSING') return;

    if (this.state === 'CALLER_SPEAKING') {
      this.allowModelOutput = true;
      this.currentTurnKind = 'reply';
    }
  }

  /**
   * Evaluates caller speech transcription received while in the 5-second CLOSING state.
   * - Clear goodbye -> ends the call immediately (no 5-second wait).
   * - Real, meaningful follow-up speech -> cancels CLOSING, switches to
   *   CALLER_SPEAKING so the agent can answer, and keeps `pendingCloseAfterPlayback`
   *   armed so CLOSING starts again with a fresh 5-second timer after the reply.
   * - Background noise / empty / filler -> ignored; 5-second timer keeps running.
   */
  onClosingCallerTranscript(rawTranscript: string): ClosingTranscriptOutcome {
    if (
      this.disposed ||
      this.watchdogClosingReason !== null ||
      this.state !== 'CLOSING'
    ) {
      return 'ignored';
    }

    if (matchesClearGoodbye(rawTranscript)) {
      this.clearAllTimers();
      this.pendingCloseAfterPlayback = false;
      this.callbacks.onAutoEndCall?.(
        'Call completed — caller said goodbye',
        'closing_clear_goodbye'
      );
      return 'end_call_immediately';
    }

    if (isRealMeaningfulSpeech(rawTranscript)) {
      this.clearClosingTimer();
      this.clearSilenceTimer();
      this.lastMeaningfulResponseAt = this.now();
      this.callerSpokeSinceLastAgent = true;
      this.hasCallerTranscriptOrSpeech = true;
      this.allowModelOutput = true;
      this.currentTurnKind = 'reply';
      this.silenceStage = 0;
      // Keep pendingCloseAfterPlayback = true so after the agent finishes answering
      // this follow-up question and thanking the caller, CLOSING re-arms for 5 seconds.
      this.pendingCloseAfterPlayback = true;
      this.setState('CALLER_SPEAKING');
      return 'reopen_conversation';
    }

    return 'ignored';
  }

  /**
   * Called whenever a tool executes (update_collected_details, save_booking, etc.).
   * Does NOT grant an extra agent reply if the agent already spoke in this turn
   * without new caller input (prevents post-tool duplicate loops).
   */
  onToolCall(toolName: string, updatedDetails: CollectedDetails): void {
    this.syncDetails(updatedDetails);

    const sig = JSON.stringify(updatedDetails);
    const detailsProgressed = sig !== this.lastDetailsSignature;
    this.lastDetailsSignature = sig;

    if (
      !this.pendingCloseAfterPlayback &&
      this.watchdogClosingReason === null &&
      (detailsProgressed || toolName !== 'update_collected_details')
    ) {
      this.lastMeaningfulResponseAt = this.now();
      this.callbacks.onWatchdogLog?.(
        `watchdog: reset (meaningful response — ${toolName})`
      );
      this.armInactivityTimer();
    }

    if (
      toolName !== 'update_collected_details' &&
      this.watchdogClosingReason === null
    ) {
      this.allowModelOutput = true;
      this.currentTurnKind = 'reply';
    }
  }

  /**
   * Gate called for every incoming Gemini audio chunk.
   * Suppresses unsolicited duplicate turns when the caller has not spoken yet.
   */
  shouldForwardModelAudio(): { allowed: boolean; responseId: number } {
    if (this.disposed) return { allowed: false, responseId: this.responseId };

    if (!this.geminiTurnStreaming) {
      if (!this.allowModelOutput) {
        this.dropCurrentGeminiTurn = true;
        return { allowed: false, responseId: this.responseId };
      }

      this.geminiTurnStreaming = true;
      this.dropCurrentGeminiTurn = false;
      this.currentTurnHadAudio = false;
      this.clearSilenceTimer();
      this.clearClosingTimer();
      this.clearPlaybackFallbackTimer();

      if (this.currentTurnKind !== 'greeting') {
        this.responseId += 1;
      }
      this.setState('AGENT_SPEAKING');
    }

    if (this.dropCurrentGeminiTurn) {
      return { allowed: false, responseId: this.responseId };
    }

    this.currentTurnHadAudio = true;
    return { allowed: true, responseId: this.responseId };
  }

  /**
   * Repetition guard called on streaming agent output transcription.
   * Immediately blocks duplicate/near-duplicate turns when the caller did not speak.
   */
  checkModelUtteranceText(candidateText: string): {
    suppress: boolean;
    reason?: string;
  } {
    if (this.disposed) return { suppress: true, reason: 'disposed' };

    if (!this.geminiTurnStreaming) {
      if (!this.allowModelOutput) {
        this.dropCurrentGeminiTurn = true;
        return { suppress: true, reason: 'unsolicited_turn_blocked' };
      }
      this.geminiTurnStreaming = true;
      this.dropCurrentGeminiTurn = false;
      this.clearSilenceTimer();
      this.clearClosingTimer();
      if (this.currentTurnKind !== 'greeting') {
        this.responseId += 1;
      }
      this.setState('AGENT_SPEAKING');
    }

    if (this.dropCurrentGeminiTurn) {
      return { suppress: true, reason: 'turn_already_dropped' };
    }

    // Intentionally scheduled system turns are never blocked by the repetition guard
    if (
      this.currentTurnKind === 'silence_reminder' ||
      this.currentTurnKind === 'silence_wait_notice' ||
      this.currentTurnKind === 'off_topic_redirect' ||
      this.currentTurnKind === 'watchdog_closing'
    ) {
      return { suppress: false };
    }

    // If the caller hasn't spoken since the last agent utterance and the model starts
    // repeating the same line or the same field question, suppress immediately!
    if (
      !this.callerSpokeSinceLastAgent &&
      this.lastAgentUtterance &&
      isDuplicateOrNearDuplicate(this.lastAgentUtterance, candidateText)
    ) {
      this.dropCurrentGeminiTurn = true;
      return { suppress: true, reason: 'duplicate_utterance_guard' };
    }

    return { suppress: false };
  }

  /**
   * Called when Gemini emits `serverContent.turnComplete`.
   * Locks further unsolicited model output and waits for browser playback
   * completion before starting either the 5-second CLOSING timer, immediate
   * watchdog hangup, or the 10-second silence reminder + 30-second watchdog.
   */
  onGeminiTurnComplete(finalAgentText: string): {
    wasSuppressed: boolean;
    responseId: number;
  } {
    const completedId = this.responseId;
    const wasSuppressed = this.dropCurrentGeminiTurn;
    const hadAudio = this.currentTurnHadAudio;

    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;

    if (wasSuppressed) {
      return { wasSuppressed: true, responseId: completedId };
    }

    const trimmed = finalAgentText.trim();
    if (trimmed) {
      this.lastAgentUtterance = trimmed;
      this.lastAgentField = this.currentField;
    }

    this.lastCompletedTurnKind = this.currentTurnKind;

    if (this.currentTurnKind === 'greeting') {
      this.greetingCompleted = true;
      if (this.currentField === 'greeting') {
        this.currentField = 'name';
      }
    } else if (this.currentTurnKind === 'reply' && (trimmed || hadAudio)) {
      const prevAsked = this.askedCountByField.get(this.currentField) ?? 0;
      this.askedCountByField.set(this.currentField, prevAsked + 1);
    }

    // After speaking once, lock model output until caller speaks or timer fires
    if (trimmed || hadAudio) {
      this.allowModelOutput = false;
      this.callerSpokeSinceLastAgent = false;
      this.waitingForPlaybackResponseId = completedId;

      // Safety fallback in case browser playback_done is delayed/lost
      this.clearPlaybackFallbackTimer();
      this.playbackFallbackTimer = this.timers.setTimeout(() => {
        if (this.waitingForPlaybackResponseId === completedId) {
          this.onAgentPlaybackDone(completedId);
        }
      }, PLAYBACK_FALLBACK_MS);
    }

    return { wasSuppressed: false, responseId: completedId };
  }

  /**
   * Called by the browser audio engine ONLY AFTER the last 24kHz audio chunk
   * of `responseId` has completely finished playing audibly.
   */
  onAgentPlaybackDone(
    responseId: number,
    bufferedCallerTranscript = ''
  ): PlaybackDoneOutcome {
    if (this.disposed) return { action: 'ignored' };
    if (
      this.waitingForPlaybackResponseId !== null &&
      responseId < this.waitingForPlaybackResponseId
    ) {
      return { action: 'ignored' };
    }

    this.waitingForPlaybackResponseId = null;
    this.clearPlaybackFallbackTimer();

    // 1. Watchdog polite closing line just finished playing -> end call IMMEDIATELY!
    if (this.watchdogClosingReason !== null) {
      const reason = this.watchdogClosingReason;
      this.finalizeWatchdogClose();
      return {
        action: 'end_call_immediately',
        bufferedText: '',
        reason:
          reason === 'max_duration'
            ? 'Maximum call duration reached — ended automatically'
            : 'Inactivity timeout — ended automatically',
        endReasonCode: reason,
      };
    }

    // 2. If watchdog expired while the agent was speaking a short turn, speak the closing line now!
    if (this.pendingWatchdogTimeoutReason !== null) {
      const reason = this.pendingWatchdogTimeoutReason;
      this.beginWatchdogClosing(reason);
      return { action: 'watchdog_closing', reason };
    }

    if (this.state === 'CALLER_SPEAKING' || this.state === 'CLOSING') {
      return { action: 'ignored' };
    }

    // Anchor watchdog clock at the moment the initial greeting finishes playing
    if (
      this.lastCompletedTurnKind === 'greeting' &&
      !this.hasCallerTranscriptOrSpeech
    ) {
      this.lastMeaningfulResponseAt = this.now();
    }

    // 3. Evaluate caller speech buffered while agent was speaking (Bug 3)
    const bufferedEval = evaluateBufferedSpeechAfterPlayback(
      bufferedCallerTranscript
    );

    if (bufferedEval.isClearGoodbye && this.pendingCloseAfterPlayback) {
      this.clearAllTimers();
      this.pendingCloseAfterPlayback = false;
      const reason = 'Call completed — caller said goodbye';
      this.callbacks.onAutoEndCall?.(reason, 'closing_clear_goodbye');
      return {
        action: 'end_call_immediately',
        bufferedText: bufferedEval.cleanedText,
        reason,
        endReasonCode: 'closing_clear_goodbye',
      };
    }

    if (bufferedEval.isRealSpeech) {
      const classification = classifyCallerUtterance(
        bufferedEval.cleanedText,
        this.currentField,
        this.mode
      );

      if (
        classification.category === 'meaningful_answer' ||
        classification.category === 'related_question'
      ) {
        this.clearClosingTimer();
        this.recordMeaningfulCallerTurn(
          classification.category === 'related_question'
            ? 'related question'
            : 'meaningful response'
        );
        return {
          action: 'handle_buffered_speech',
          bufferedText: bufferedEval.cleanedText,
        };
      }

      if (
        classification.category === 'off_topic' &&
        !this.pendingCloseAfterPlayback
      ) {
        const field = this.currentField;
        if (!this.offTopicRedirectSentForField.has(field)) {
          this.offTopicRedirectSentForField.add(field);
          this.clearSilenceTimer();
          this.callerSpokeSinceLastAgent = true;
          this.allowModelOutput = true;
          this.currentTurnKind = 'off_topic_redirect';
          const redirectLine = getOffTopicRedirectLine(field, this.mode);
          this.callbacks.onWatchdogLog?.(
            `watchdog: off-topic redirect sent (field=${field}, timer NOT reset)`
          );
          this.callbacks.onOffTopicRedirect?.({
            field,
            redirectLine,
            callerText: classification.cleanedText,
          });
          this.armInactivityTimer();
          return {
            action: 'off_topic_redirect',
            field,
            redirectLine,
            callerText: classification.cleanedText,
          };
        }
      }
    }

    // 4. No real caller speech buffered -> check if post-booking 5s CLOSING window applies (Rule 3)
    if (this.pendingCloseAfterPlayback) {
      this.clearSilenceTimer();
      this.clearInactivityTimer();
      this.allowModelOutput = false;
      this.setState('CLOSING');
      this.armClosingTimer();
      return { action: 'enter_closing' };
    }

    // 5. Mid-flow conversation -> wait silently for caller with 10s silence reminder + 30s watchdog
    this.setState('WAITING_FOR_CALLER');
    this.armSilenceTimer();
    this.armInactivityTimer();
    return { action: 'wait_for_caller' };
  }

  private armClosingTimer(): void {
    this.clearClosingTimer();
    if (this.disposed || this.state !== 'CLOSING') return;

    this.closingTimer = this.timers.setTimeout(() => {
      this.closingTimer = null;
      if (this.disposed || this.state !== 'CLOSING') return;
      this.pendingCloseAfterPlayback = false;
      this.callbacks.onAutoEndCall?.(
        'Call completed — ended automatically after 5 seconds of silence',
        'closing_silence_timeout'
      );
    }, this.closingWaitMs);
  }

  private armSilenceTimer(): void {
    this.clearSilenceTimer();
    if (
      this.disposed ||
      this.state !== 'WAITING_FOR_CALLER' ||
      this.watchdogClosingReason !== null
    ) {
      return;
    }

    const field = this.currentField;

    // When the 30s inactivity watchdog is active, repeat the question AT MOST ONCE
    // at 10s (never a 3rd time, and no contradictory "I'll wait forever" notice).
    if (this.inactivityTimeoutMs > 0 && this.reminderUsedForField.has(field)) {
      return;
    }

    // When inactivity watchdog is disabled, stop after Stage 2 wait_notice
    if (this.waitNoticeUsedForField.has(field) || this.silenceStage >= 2) {
      return;
    }

    this.silenceTimer = this.timers.setTimeout(() => {
      this.silenceTimer = null;
      if (
        this.disposed ||
        this.state !== 'WAITING_FOR_CALLER' ||
        this.watchdogClosingReason !== null
      ) {
        return;
      }

      const activeField = this.currentField;

      // Stage 1 (after 10s of no meaningful response): repeat the question ONCE in simpler form
      if (!this.reminderUsedForField.has(activeField) && this.silenceStage === 0) {
        this.reminderUsedForField.add(activeField);
        this.silenceStage = 1;
        const nextCount = (this.askedCountByField.get(activeField) ?? 1) + 1;
        this.askedCountByField.set(activeField, nextCount);
        this.allowModelOutput = true;
        this.currentTurnKind = 'silence_reminder';
        this.callbacks.onWatchdogLog?.(
          `watchdog: reminder sent (field=${activeField}, askedCount=${nextCount})`
        );
        this.callbacks.onSilenceAction({
          kind: 'reminder',
          field: activeField,
          askedCount: nextCount,
        });
        return;
      }

      // Stage 2 (only when inactivity watchdog is explicitly disabled)
      if (
        this.inactivityTimeoutMs <= 0 &&
        !this.waitNoticeUsedForField.has(activeField) &&
        this.silenceStage === 1
      ) {
        this.waitNoticeUsedForField.add(activeField);
        this.silenceStage = 2;
        this.allowModelOutput = true;
        this.currentTurnKind = 'silence_wait_notice';
        this.callbacks.onSilenceAction({
          kind: 'wait_notice',
          field: activeField,
        });
      }
    }, this.silenceWaitMs);
  }

  private armInactivityTimer(): void {
    this.clearInactivityTimer();
    if (
      this.disposed ||
      this.inactivityTimeoutMs <= 0 ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING' ||
      this.watchdogClosingReason !== null
    ) {
      return;
    }

    const elapsed = Math.max(0, this.now() - this.lastMeaningfulResponseAt);
    const remainingMs = Math.max(0, this.inactivityTimeoutMs - elapsed);

    this.inactivityTimer = this.timers.setTimeout(() => {
      this.inactivityTimer = null;
      this.handleWatchdogExpiration('inactivity_timeout');
    }, remainingMs);
  }

  private armMaxDurationTimer(): void {
    this.clearMaxDurationTimer();
    if (this.disposed || this.maxCallDurationMs <= 0) return;

    this.maxDurationTimer = this.timers.setTimeout(() => {
      this.maxDurationTimer = null;
      this.handleWatchdogExpiration('max_duration');
    }, this.maxCallDurationMs);
  }

  private handleWatchdogExpiration(
    reason: 'inactivity_timeout' | 'max_duration'
  ): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;

    // Rule 3: post-booking 5-second closing rule is separate and takes precedence over inactivity
    if (
      reason === 'inactivity_timeout' &&
      (this.pendingCloseAfterPlayback || this.state === 'CLOSING')
    ) {
      return;
    }

    // Never collide with an in-progress 1-2s agent turn: queue closing line right after playback finishes
    if (this.state === 'AGENT_SPEAKING') {
      this.pendingWatchdogTimeoutReason = reason;
      return;
    }

    this.beginWatchdogClosing(reason);
  }

  private beginWatchdogClosing(
    reason: 'inactivity_timeout' | 'max_duration'
  ): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;

    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearClosingTimer();
    this.clearMaxDurationTimer();
    this.pendingWatchdogTimeoutReason = null;
    this.pendingCloseAfterPlayback = false;
    this.watchdogClosingReason = reason;

    this.allowModelOutput = true;
    this.currentTurnKind = 'watchdog_closing';
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;

    const closingLine =
      reason === 'max_duration'
        ? MAX_DURATION_CLOSING_LINE
        : INACTIVITY_CLOSING_LINE;

    this.callbacks.onWatchdogLog?.(
      `watchdog: TIMEOUT — closing call (reason=${reason})`
    );
    this.callbacks.onWatchdogTimeout?.({ reason, closingLine });

    // Hard server-side safety fallback: guarantee call ends even if audio playback_done never arrives
    this.clearWatchdogClosingFallbackTimer();
    this.watchdogClosingFallbackTimer = this.timers.setTimeout(() => {
      this.watchdogClosingFallbackTimer = null;
      if (!this.disposed && this.watchdogClosingReason !== null) {
        this.finalizeWatchdogClose();
      }
    }, WATCHDOG_CLOSING_FALLBACK_MS);
  }

  private finalizeWatchdogClose(): void {
    if (this.disposed || this.watchdogClosingReason === null) return;
    const reason = this.watchdogClosingReason;
    this.watchdogClosingReason = null;
    this.clearAllTimers();
    const message =
      reason === 'max_duration'
        ? 'Maximum call duration reached — call ended automatically (max_duration)'
        : 'No meaningful response received — call ended automatically (inactivity_timeout)';
    this.callbacks.onAutoEndCall?.(message, reason);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      this.timers.clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private clearClosingTimer(): void {
    if (this.closingTimer !== null) {
      this.timers.clearTimeout(this.closingTimer);
      this.closingTimer = null;
    }
  }

  private clearInactivityTimer(): void {
    if (this.inactivityTimer !== null) {
      this.timers.clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
  }

  private clearMaxDurationTimer(): void {
    if (this.maxDurationTimer !== null) {
      this.timers.clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  private clearWatchdogClosingFallbackTimer(): void {
    if (this.watchdogClosingFallbackTimer !== null) {
      this.timers.clearTimeout(this.watchdogClosingFallbackTimer);
      this.watchdogClosingFallbackTimer = null;
    }
  }

  private clearPlaybackFallbackTimer(): void {
    if (this.playbackFallbackTimer !== null) {
      this.timers.clearTimeout(this.playbackFallbackTimer);
      this.playbackFallbackTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearSilenceTimer();
    this.clearClosingTimer();
    this.clearInactivityTimer();
    this.clearMaxDurationTimer();
    this.clearWatchdogClosingFallbackTimer();
    this.clearPlaybackFallbackTimer();
  }

  getDebugSnapshot() {
    return {
      state: this.state,
      currentField: this.currentField,
      lastAgentField: this.lastAgentField,
      silenceStage: this.silenceStage,
      hasCallerTranscriptOrSpeech: this.hasCallerTranscriptOrSpeech,
      pendingCloseAfterPlayback: this.pendingCloseAfterPlayback,
      lastMeaningfulResponseAt: this.lastMeaningfulResponseAt,
      watchdogClosingReason: this.watchdogClosingReason,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearAllTimers();
  }
}
