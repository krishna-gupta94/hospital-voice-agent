import type {
  BookingRecord,
  CallEndReason,
  CallMode,
  CollectedDetails,
} from '../../shared/types.ts';
import {
  evaluateBufferedSpeechAfterPlayback,
  isRealMeaningfulSpeech,
  matchesClearGoodbye,
} from './bargeInEvaluator.ts';
import {
  classifyCallerUtterance,
  DEFAULT_INACTIVITY_TIMEOUT_SECONDS,
  DEFAULT_INACTIVITY_WARNING_GRACE_SECONDS,
  DEFAULT_MAX_CALL_DURATION_SECONDS,
  DEFAULT_NO_ANSWER_HARD_TIMEOUT_SECONDS,
  DEFAULT_ZERO_HUMAN_INTERACTION_SECONDS,
  getOffTopicRedirectLine,
  INACTIVITY_CLOSING_LINE,
  INACTIVITY_WARNING_LINE,
  MAX_DURATION_CLOSING_LINE,
  MAX_DURATION_WRAPUP_LEAD_SECONDS,
  MAX_DURATION_WRAPUP_LINE,
  MAX_DURATION_WRAPUP_MIN_CALL_SECONDS,
} from './inactivityWatchdog.ts';
import {
  deduplicateReplySentences,
  detectAskedFieldInAgentText,
  hasCrossTurnDuplicateSentence,
  isConfirmationSummaryRequest,
  isRepeatedGreetingUtterance,
  sanitizeAgentUtterance,
} from './replyCompleteness.ts';
import type {
  LockableField,
  PendingTimeClarification,
} from './collectedState.ts';
import {
  buildNextStepOrConfirmLine,
  mapLockableFieldToIntakeStep,
  PLAIN_STEP_QUESTION,
  SHORT_STEP_QUESTION,
  validateOutboundSpeech,
} from './outboundSpeechGuard.ts';
import { isValidPhone } from './detailExtractor.ts';

export interface OutboundGuardContextSnapshot {
  details: CollectedDetails;
  savedBooking?: BookingRecord | null;
  foundBookings?: readonly BookingRecord[];
  lockedFields: ReadonlySet<LockableField>;
  hospitalCallbackNumber?: string;
  hospitalEmergencyNumber?: string;
  isEmergencyTurn?: boolean;
  isLocationTurn?: boolean;
  isSlotConflictTurn?: boolean;
  lastCallerInvalidPhoneDigits?: string;
  pendingTimeClarification?: PendingTimeClarification | null;
  pendingPhoneReadbackConfirm?: string;
  activeDoctorNames?: readonly string[];
  now?: Date;
}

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
  | 'doctor'
  | 'date'
  | 'time'
  | 'confirm';

export type SilenceAction =
  | { kind: 'reminder'; field: IntakeFieldKey; askedCount: number }
  | { kind: 'wait_notice'; field: IntakeFieldKey }
  | { kind: 'inactivity_warning'; field: IntakeFieldKey; warningLine: string };

export type CallerActivitySource =
  | 'audio_vad'
  | 'partial_transcript'
  | 'final_transcript'
  | 'state_update';

export type WatchdogLimitSource =
  | 'max_duration'
  | 'inactivity_timeout'
  | 'zero_human_interaction'
  | 'no_answer_hard_timeout';

export interface WatchdogTimeoutAction {
  reason: 'inactivity_timeout' | 'max_duration';
  closingLine: string;
  limitSource?: WatchdogLimitSource;
  limitSeconds?: number;
}

export interface MaxDurationWrapUpAction {
  remainingMs: number;
  line: string;
  field: IntakeFieldKey;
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
  onMaxDurationWrapUp?: (action: MaxDurationWrapUpAction) => void;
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
/** Fast post-closing auto-hangup delay (1.2s after closing audio ends, always <= 2s). */
export const AUTO_HANGUP_AFTER_CLOSING_MS = 1_200;
/** Tight playback fallback for terminal closing turns so a lost playback_done never stalls > 2s. */
export const CLOSING_PLAYBACK_FALLBACK_MS = 2_000;
export const INACTIVITY_TIMEOUT_MS = DEFAULT_INACTIVITY_TIMEOUT_SECONDS * 1_000;
export const ZERO_HUMAN_INTERACTION_TIMEOUT_MS =
  DEFAULT_ZERO_HUMAN_INTERACTION_SECONDS * 1_000;
export const NO_ANSWER_HARD_TIMEOUT_MS =
  DEFAULT_NO_ANSWER_HARD_TIMEOUT_SECONDS * 1_000;
export const INACTIVITY_WARNING_GRACE_MS =
  DEFAULT_INACTIVITY_WARNING_GRACE_SECONDS * 1_000;
export const RECENT_ACTIVITY_GUARD_MS = 5_000;
export const MAX_CALL_DURATION_MS = DEFAULT_MAX_CALL_DURATION_SECONDS * 1_000;
export const PLAYBACK_FALLBACK_MS = 15_000;
export const WATCHDOG_CLOSING_FALLBACK_MS = 12_000;
export const CALLER_SPEAKING_SAFETY_MS = 6_000;
export const SYSTEM_PROMPT_RESPONSE_FALLBACK_MS = 10_000;
export const AGENT_SPEAKING_NO_AUDIO_SAFETY_MS = 12_000;
export const PARTIAL_TRANSCRIPT_SETTLE_GRACE_MS = 2_500;

export const INTAKE_FIELD_ORDER: readonly IntakeFieldKey[] = [
  'greeting',
  'name',
  'age',
  'phone',
  'service',
  'doctor',
  'date',
  'time',
  'confirm',
] as const;

/**
 * Returns the next uncollected booking field in strict intake order:
 * name -> age -> phone -> service -> doctor -> date -> time -> confirm.
 */
export function getNextMissingField(
  details: CollectedDetails,
  greetingDone: boolean
): IntakeFieldKey {
  const hasProgressedPastGreeting = Boolean(
    greetingDone ||
      details.name.trim() ||
      details.age.trim() ||
      details.phone.trim() ||
      details.service.trim() ||
      details.doctor_name.trim() ||
      details.date.trim() ||
      details.time.trim() ||
      (details.intent && details.intent !== 'unknown')
  );
  if (!hasProgressedPastGreeting) return 'greeting';
  if (!details.name) return 'name';
  if (!details.age) return 'age';
  if (!details.phone) return 'phone';
  if (!details.service) return 'service';
  if (!details.doctor_name) return 'doctor';
  if (!details.date) return 'date';
  if (!details.time) return 'time';
  return 'confirm';
}

export function normalizeUtterance(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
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
    | 'recovery'
    | 'bridging'
    | 'silence_reminder'
    | 'silence_wait_notice'
    | 'inactivity_warning'
    | 'off_topic_redirect'
    | 'watchdog_closing' = 'greeting';
  private lastCompletedTurnKind:
    | 'greeting'
    | 'reply'
    | 'recovery'
    | 'bridging'
    | 'silence_reminder'
    | 'silence_wait_notice'
    | 'inactivity_warning'
    | 'off_topic_redirect'
    | 'watchdog_closing' = 'greeting';
  private geminiTurnStreaming = false;
  private dropCurrentGeminiTurn = false;
  private intraTurnDedupTriggered = false;
  private isPostToolTurn = false;
  private currentTurnHadAudio = false;
  private waitingForPlaybackResponseId: number | null = null;

  // Repetition guard & per-field ask tracking
  private greetingCompleted = false;
  private greetingSpokenCount = 0;
  private currentField: IntakeFieldKey = 'greeting';
  private askedCountByField = new Map<IntakeFieldKey, number>();
  private stepQuestionsEmitted = new Set<IntakeFieldKey>();
  private clarificationUsedForStep = new Set<IntakeFieldKey>();
  private forcedCleanStepLineTurn = false;
  private confirmationLocked = false;
  private pendingChangeField: LockableField | null = null;
  private nonBridgingResponseEmittedSinceCallerTurn = false;
  private bridgingEmittedSinceCallerTurn = false;
  private guardContext: OutboundGuardContextSnapshot | null = null;
  private reminderUsedForField = new Set<IntakeFieldKey>();
  private waitNoticeUsedForField = new Set<IntakeFieldKey>();
  private offTopicRedirectSentForField = new Set<IntakeFieldKey>();
  private lastAgentUtterance = '';
  private lastAgentField: IntakeFieldKey | null = null;
  private lastAgentAskedField: IntakeFieldKey | null = null;
  private callerSpokeSinceLastAgent = false;
  private hasCallerTranscriptOrSpeech = false;

  // Dedicated post-completion auto-closing state (kept strictly separate from inactivity watchdog)
  private pendingCloseAfterPlayback = false;
  private autoHangupClosingMode = false;
  private autoHangupClosingMessage =
    'Call completed — ended automatically after closing line';
  private autoHangupEndReason: CallEndReason = 'closing_clear_goodbye';
  private closingTimer: ReturnType<typeof setTimeout> | null = null;

  // Server-side Inactivity Watchdog & Max Call Duration (true-silence-only + noise-immune hard caps)
  private lastMeaningfulResponseAt = 0;
  private lastVerifiedHumanInteractionAt = 0;
  private hasVerifiedHumanInteraction = false;
  private lastCallerActivityAt = 0;
  private lastNonNoisePartialTranscriptAt = -1;
  private silenceStartedAt = -1;
  private trueSilenceElapsedMs = 0;
  private preCallerSpeakingTrueSilenceMs = 0;
  private preCallerSpeakingStartedAt = -1;
  private preCallerSpeakingWarningSent = false;
  private inactivityWarningSent = false;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private zeroInteractionTimer: ReturnType<typeof setTimeout> | null = null;
  private noAnswerHardTimer: ReturnType<typeof setTimeout> | null = null;
  private callerSpeakingSafetyTimer: ReturnType<typeof setTimeout> | null =
    null;
  private systemPromptFallbackTimer: ReturnType<typeof setTimeout> | null =
    null;
  private partialDeferralUsedForZeroInteraction = false;
  private partialDeferralUsedForHardTimeout = false;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private maxDurationWrapUpTimer: ReturnType<typeof setTimeout> | null = null;
  private maxDurationWrapUpSent = false;
  private pendingMaxDurationWrapUp = false;
  private watchdogClosingFallbackTimer: ReturnType<typeof setTimeout> | null =
    null;
  private watchdogClosingReason: 'inactivity_timeout' | 'max_duration' | null =
    null;
  private watchdogLimitSource: WatchdogLimitSource | null = null;
  private lastWatchdogLimitSource: WatchdogLimitSource | null = null;
  private pendingWatchdogTimeoutReason:
    | 'inactivity_timeout'
    | 'max_duration'
    | null = null;
  private pendingWatchdogLimitSource: WatchdogLimitSource | null = null;
  private lastDetailsSignature = '';

  // Mid-flow silence & playback fallback timers
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private agentSpeakingNoAudioTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceStage: 0 | 1 | 2 = 0;
  private disposed = false;

  private readonly callbacks: ConversationControllerCallbacks;
  private readonly timers: TimerAdapter;
  private readonly silenceWaitMs: number;
  private readonly closingWaitMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly zeroHumanInteractionTimeoutMs: number;
  private readonly noAnswerHardTimeoutMs: number;
  private readonly inactivityWarningGraceMs: number;
  private readonly recentActivityGuardMs: number;
  private readonly maxCallDurationMs: number;
  private readonly mode: CallMode;

  constructor(
    callbacks: ConversationControllerCallbacks,
    options?: {
      timers?: TimerAdapter;
      silenceWaitMs?: number;
      closingWaitMs?: number;
      inactivityTimeoutMs?: number;
      zeroHumanInteractionTimeoutMs?: number;
      noAnswerHardTimeoutMs?: number;
      inactivityWarningGraceMs?: number;
      recentActivityGuardMs?: number;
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
    this.inactivityWarningGraceMs =
      options?.inactivityWarningGraceMs ?? INACTIVITY_WARNING_GRACE_MS;
    this.zeroHumanInteractionTimeoutMs =
      options?.zeroHumanInteractionTimeoutMs ??
      (options?.inactivityWarningGraceMs !== undefined ||
      this.inactivityTimeoutMs <= 0
        ? 0
        : this.inactivityTimeoutMs);
    this.noAnswerHardTimeoutMs =
      options?.noAnswerHardTimeoutMs ??
      (this.inactivityTimeoutMs > 0
        ? Math.max(
            NO_ANSWER_HARD_TIMEOUT_MS,
            this.inactivityTimeoutMs + this.inactivityWarningGraceMs + 10_000
          )
        : 0);
    this.recentActivityGuardMs =
      options?.recentActivityGuardMs ?? RECENT_ACTIVITY_GUARD_MS;
    this.maxCallDurationMs =
      options?.maxCallDurationMs ?? MAX_CALL_DURATION_MS;
    this.mode = options?.mode ?? 'inbound';
    this.lastMeaningfulResponseAt = this.now();
    this.lastVerifiedHumanInteractionAt = this.now();
    this.lastCallerActivityAt = this.now();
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

  hasGreetingBeenSpoken(): boolean {
    return this.greetingCompleted;
  }

  getGreetingSpokenCount(): number {
    return this.greetingSpokenCount;
  }

  getLastMeaningfulResponseAt(): number {
    return this.lastMeaningfulResponseAt;
  }

  getLastCallerActivityAt(): number {
    return this.lastCallerActivityAt;
  }

  hasVerifiedHumanInteractionOccurred(): boolean {
    return this.hasVerifiedHumanInteraction;
  }

  isInactivityWarningSent(): boolean {
    return this.inactivityWarningSent;
  }

  isWatchdogClosing(): boolean {
    return this.watchdogClosingReason !== null;
  }

  isPendingCloseAfterPlayback(): boolean {
    return this.pendingCloseAfterPlayback;
  }

  isGeminiTurnStreaming(): boolean {
    return this.geminiTurnStreaming;
  }

  hasStepQuestionBeenEmitted(step: IntakeFieldKey): boolean {
    return this.stepQuestionsEmitted.has(step);
  }

  markStepQuestionEmitted(step: IntakeFieldKey): void {
    this.stepQuestionsEmitted.add(step);
  }

  getStepQuestionsEmitted(): ReadonlySet<IntakeFieldKey> {
    return new Set(this.stepQuestionsEmitted);
  }

  hasClarificationBeenUsed(step: IntakeFieldKey): boolean {
    return this.clarificationUsedForStep.has(step);
  }

  markClarificationUsed(step: IntakeFieldKey): void {
    this.clarificationUsedForStep.add(step);
  }

  getClarificationUsedForStep(): ReadonlySet<IntakeFieldKey> {
    return new Set(this.clarificationUsedForStep);
  }

  isConfirmationLocked(): boolean {
    return this.confirmationLocked;
  }

  getPendingChangeField(): LockableField | null {
    return this.pendingChangeField;
  }

  /**
   * Hard-locks confirmation once the caller confirms (Rule 3):
   * the confirmation summary can NEVER be emitted again and no confirmed field
   * can be re-asked unless the caller explicitly volunteers a single-field change.
   */
  lockConfirmation(): void {
    this.confirmationLocked = true;
    this.pendingChangeField = null;
    this.stepQuestionsEmitted.add('confirm');
  }

  /**
   * Enters the single-field caller-volunteered change flow:
   * allows re-confirming ONLY `field` while keeping all other confirmed fields locked.
   */
  unlockForSingleFieldChange(field: LockableField): void {
    this.confirmationLocked = true;
    this.pendingChangeField = field;
  }

  /** Completes the single-field change flow and re-locks confirmation. */
  confirmSingleFieldChange(): void {
    this.pendingChangeField = null;
    this.confirmationLocked = true;
  }

  /** Syncs the live collectedState & savedBooking snapshot for mid-stream outbound speech validation. */
  syncGuardContext(ctx: OutboundGuardContextSnapshot): void {
    this.guardContext = {
      ...ctx,
      details: { ...ctx.details },
      lockedFields: new Set(ctx.lockedFields),
    };
  }

  hasBridgingEmittedSinceCallerTurn(): boolean {
    return this.bridgingEmittedSinceCallerTurn;
  }

  hasNonBridgingResponseEmittedSinceCallerTurn(): boolean {
    return this.nonBridgingResponseEmittedSinceCallerTurn;
  }

  /**
   * Unlocks model output for an automatic same-step recovery turn when the
   * previous reply cut off mid-sentence (Problem 1) or was blocked by the outbound guard.
   */
  beginRecoveryTurn(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearClosingTimer();
    this.clearPlaybackFallbackTimer();
    this.waitingForPlaybackResponseId = null;
    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;
    this.forcedCleanStepLineTurn = false;
    this.allowModelOutput = true;
    this.currentTurnKind = 'recovery';
    this.setState('AGENT_SPEAKING');
    this.armAgentSpeakingNoAudioTimer();
  }

  /**
   * Unlocks model output for a server-authored clean replacement step line
   * (after a guard block, half-line cutoff, or 3-second waiting watchdog) so
   * the replacement line is spoken cleanly and NEVER re-blocked into silence.
   */
  beginForcedCleanStepLineTurn(): void {
    this.beginRecoveryTurn();
    if (!this.disposed && this.watchdogClosingReason === null) {
      this.forcedCleanStepLineTurn = true;
    }
  }

  /**
   * Unlocks model output for at most ONE short bridging line per caller gap
   * without counting it as a completed reply or locking out the real answer.
   * Returns false if a bridging line or substantive reply was already emitted in this gap.
   */
  allowBridgingOutput(): boolean {
    if (this.disposed || this.watchdogClosingReason !== null) return false;
    if (
      this.bridgingEmittedSinceCallerTurn ||
      this.nonBridgingResponseEmittedSinceCallerTurn
    ) {
      return false;
    }
    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.bridgingEmittedSinceCallerTurn = true;
    this.allowModelOutput = true;
    this.dropCurrentGeminiTurn = false;
    this.currentTurnKind = 'bridging';
    return true;
  }

  /**
   * Resets per-turn audio flags right after sending a tool response so that
   * any short pre-tool acknowledgement or bridging line NEVER locks out the real post-tool answer.
   */
  beginPostToolResponse(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearPlaybackFallbackTimer();
    this.waitingForPlaybackResponseId = null;
    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.intraTurnDedupTriggered = false;
    this.isPostToolTurn = true;
    this.currentTurnHadAudio = false;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.setState('AGENT_SPEAKING');
    this.armAgentSpeakingNoAudioTimer();
  }

  /**
   * Cleanly exits a suppressed or silent AGENT_SPEAKING turn back to WAITING_FOR_CALLER
   * so the session can NEVER deadlock after guard suppression or recovery exhaustion.
   */
  abortSuppressedTurnToWaiting(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    this.clearAgentSpeakingNoAudioTimer();
    this.clearPlaybackFallbackTimer();
    this.clearSystemPromptFallbackTimer();
    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.intraTurnDedupTriggered = false;
    this.isPostToolTurn = false;
    this.currentTurnHadAudio = false;
    this.waitingForPlaybackResponseId = null;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.silenceStartedAt = this.now();
    this.setState('WAITING_FOR_CALLER');
    if (!this.inactivityWarningSent) {
      this.armSilenceTimer();
    }
    this.armInactivityTimer();
  }

  /**
   * Releases a silent AGENT_SPEAKING state (where no audio is playing out of speakers)
   * when the caller speaks ("हेलो-हेलो", "क्या हुआ?"), allowing their speech to be
   * processed immediately instead of being trapped behind an orphaned AGENT_SPEAKING lock.
   */
  releaseSilentAgentSpeakingForCaller(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    if (this.state !== 'AGENT_SPEAKING') return;
    this.clearAgentSpeakingNoAudioTimer();
    this.clearPlaybackFallbackTimer();
    this.clearSystemPromptFallbackTimer();
    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.intraTurnDedupTriggered = false;
    this.isPostToolTurn = false;
    this.currentTurnHadAudio = false;
    this.waitingForPlaybackResponseId = null;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.setState('WAITING_FOR_CALLER');
  }

  private setState(next: ConversationState): void {
    if (this.state === next) return;
    if (next === 'AGENT_SPEAKING' || next === 'CALLER_SPEAKING' || next === 'CLOSING') {
      this.clearInactivityTimer();
    }
    if (next !== 'CALLER_SPEAKING') {
      this.clearCallerSpeakingSafetyTimer();
    }
    if (next !== 'AGENT_SPEAKING') {
      this.clearAgentSpeakingNoAudioTimer();
    }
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
    this.inactivityWarningSent = false;
    this.trueSilenceElapsedMs = 0;
    this.hasVerifiedHumanInteraction = false;
    this.lastNonNoisePartialTranscriptAt = -1;
    this.partialDeferralUsedForZeroInteraction = false;
    this.partialDeferralUsedForHardTimeout = false;
    this.currentField = 'greeting';
    this.askedCountByField.set('greeting', 1);
    this.currentTurnKind = 'greeting';
    this.allowModelOutput = true;
    this.dropCurrentGeminiTurn = false;
    this.intraTurnDedupTriggered = false;
    this.currentTurnHadAudio = false;
    this.lastMeaningfulResponseAt = this.now();
    this.lastVerifiedHumanInteractionAt = this.now();
    this.lastCallerActivityAt = this.now();
    this.responseId += 1;
    this.setState('AGENT_SPEAKING');
    this.armMaxDurationTimer();
    return this.responseId;
  }

  /**
   * Synchronizes the next missing intake field whenever collected details update.
   * Strictly forward-only: once a field is captured and locked, progress never moves backwards.
   */
  syncDetails(
    details: CollectedDetails,
    holdPhoneForReadback = false
  ): void {
    let nextField = getNextMissingField(details, this.greetingCompleted);
    if (nextField !== 'greeting') {
      this.greetingCompleted = true;
    }
    const phoneValid = isValidPhone(details.phone);
    if (holdPhoneForReadback) {
      const phoneIdx = INTAKE_FIELD_ORDER.indexOf('phone');
      const nextIdxCandidate = INTAKE_FIELD_ORDER.indexOf(nextField);
      if (nextIdxCandidate > phoneIdx) {
        nextField = 'phone';
      }
    }
    const currentIdx = INTAKE_FIELD_ORDER.indexOf(this.currentField);
    const nextIdx = INTAKE_FIELD_ORDER.indexOf(nextField);
    if (nextIdx > currentIdx) {
      this.currentField = nextField;
      this.silenceStage = 0;
      this.offTopicRedirectSentForField.delete(nextField);
    } else if (this.currentField === 'phone' && phoneValid && !holdPhoneForReadback && nextField !== 'phone') {
      console.warn(
        `[ConversationController] Forced advance past phone | next=${nextField}`
      );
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
    this.clearZeroInteractionTimer();
    this.clearNoAnswerHardTimer();
    this.clearCallerSpeakingSafetyTimer();
    this.clearSystemPromptFallbackTimer();
    this.clearMaxDurationWrapUpTimer();
  }

  /**
   * Arms terminal auto-hangup after the agent finishes speaking its single closing
   * line (booking confirmed, callback agreed, or final goodbye). Once playback ends
   * (or within CLOSING_PLAYBACK_FALLBACK_MS = 2s), the controller immediately stops
   * listening and ends the session within AUTO_HANGUP_AFTER_CLOSING_MS (<= 1.2s)
   * with `closing_clear_goodbye` (agent_goodbye), never falling into a 5s silence timeout.
   */
  markWorkCompleteForAutoHangup(
    message = 'Call completed — ended automatically after closing line',
    endReason: CallEndReason = 'closing_clear_goodbye'
  ): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    this.pendingCloseAfterPlayback = true;
    this.autoHangupClosingMode = true;
    this.autoHangupClosingMessage = message;
    this.autoHangupEndReason = endReason;
    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearZeroInteractionTimer();
    this.clearNoAnswerHardTimer();
    this.clearCallerSpeakingSafetyTimer();
    this.clearSystemPromptFallbackTimer();
    this.clearMaxDurationWrapUpTimer();
  }

  isAutoHangupClosingMode(): boolean {
    return this.autoHangupClosingMode;
  }

  getLastWatchdogLimitSource(): WatchdogLimitSource | null {
    return this.lastWatchdogLimitSource;
  }

  getMaxCallDurationMs(): number {
    return this.maxCallDurationMs;
  }

  /**
   * Notes caller voice/partial-transcript/state activity and pauses short silence
   * prompts while the caller is speaking.
   *
   * IMPORTANT noise-immunity guarantees:
   * - Unverified `audio_vad` or `partial_transcript` NEVER mark verified human
   *   interaction, NEVER cancel the 30s zero-human-interaction timer, and NEVER
   *   reset the 60s hard no-answer timer.
   * - Enters `CALLER_SPEAKING` with a bounded `CALLER_SPEAKING_SAFETY_MS` escape
   *   timer so ambient noise can NEVER trap the call in `CALLER_SPEAKING`.
   */
  onCallerActivity(source: CallerActivitySource): void {
    if (
      this.disposed ||
      this.watchdogClosingReason !== null ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING'
    ) {
      return;
    }

    const nowMs = this.now();
    this.lastCallerActivityAt = nowMs;
    if (source === 'partial_transcript') {
      this.lastNonNoisePartialTranscriptAt = nowMs;
    }

    if (source === 'state_update') {
      this.lastMeaningfulResponseAt = nowMs;
      this.lastVerifiedHumanInteractionAt = nowMs;
      this.hasVerifiedHumanInteraction = true;
      this.trueSilenceElapsedMs = 0;
      this.inactivityWarningSent = false;
      this.clearZeroInteractionTimer();
      this.clearNoAnswerHardTimer();
      if (this.pendingWatchdogTimeoutReason === 'inactivity_timeout') {
        this.pendingWatchdogTimeoutReason = null;
      }
      if (this.state === 'WAITING_FOR_CALLER') {
        this.silenceStartedAt = nowMs;
        this.armSilenceTimer();
        this.armInactivityTimer();
        this.armNoAnswerHardTimer();
      }
      return;
    }

    if (this.state === 'WAITING_FOR_CALLER') {
      this.preCallerSpeakingTrueSilenceMs = this.trueSilenceElapsedMs;
      this.preCallerSpeakingStartedAt =
        this.silenceStartedAt >= 0 ? this.silenceStartedAt : nowMs;
      this.preCallerSpeakingWarningSent = this.inactivityWarningSent;
    }

    this.lastMeaningfulResponseAt = nowMs;
    this.trueSilenceElapsedMs = 0;
    this.inactivityWarningSent = false;
    if (this.pendingWatchdogTimeoutReason === 'inactivity_timeout') {
      this.pendingWatchdogTimeoutReason = null;
    }

    if (this.state === 'AGENT_SPEAKING') {
      // Never interrupt agent playback mid-sentence, but record recent caller activity
      // so the watchdog cannot expire while the caller is starting to answer.
      return;
    }

    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearSystemPromptFallbackTimer();
    this.callerSpokeSinceLastAgent = true;
    this.hasCallerTranscriptOrSpeech = true;
    this.nonBridgingResponseEmittedSinceCallerTurn = false;
    this.bridgingEmittedSinceCallerTurn = false;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.silenceStage = 0;
    this.setState('CALLER_SPEAKING');
    this.armCallerSpeakingSafetyTimer();
  }

  /**
   * Called on browser/server voice activity detection (VAD).
   * Immediately resets the inactivity watchdog and pauses silence timers
   * while the caller is actively speaking.
   */
  onRawVadActivity(): void {
    this.onCallerActivity('audio_vad');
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

    // Off-topic spoken words: keep flow on current field with ONE polite redirect,
    // without resetting trueSilenceElapsedMs or lastMeaningfulResponseAt.
    if (this.state === 'WAITING_FOR_CALLER' && this.silenceStartedAt >= 0) {
      this.trueSilenceElapsedMs += Math.max(0, this.now() - this.silenceStartedAt);
      this.silenceStartedAt = this.now();
    }
    const field = this.currentField;
    if (!this.offTopicRedirectSentForField.has(field)) {
      this.offTopicRedirectSentForField.add(field);
      this.clearSilenceTimer();
      this.clearInactivityTimer();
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
      this.armSystemPromptFallbackTimer();
      return {
        action: 'off_topic_redirect',
        field,
        redirectLine,
        callerText: classification.cleanedText,
      };
    }

    // Caller already received a polite redirect for this field and is still off-topic:
    // keep the inactivity timer running untouched and do not allow chitchat output.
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
   * `lastMeaningfulResponseAt`, `lastVerifiedHumanInteractionAt`, true silence
   * elapsed, warning state, and all inactivity timers.
   */
  private recordMeaningfulCallerTurn(label: string): void {
    const nowMs = this.now();
    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearZeroInteractionTimer();
    this.clearNoAnswerHardTimer();
    this.clearCallerSpeakingSafetyTimer();
    this.clearSystemPromptFallbackTimer();
    this.hasVerifiedHumanInteraction = true;
    this.lastMeaningfulResponseAt = nowMs;
    this.lastVerifiedHumanInteractionAt = nowMs;
    this.lastCallerActivityAt = nowMs;
    this.trueSilenceElapsedMs = 0;
    this.inactivityWarningSent = false;
    this.partialDeferralUsedForZeroInteraction = false;
    this.partialDeferralUsedForHardTimeout = false;
    if (this.pendingWatchdogTimeoutReason === 'inactivity_timeout') {
      this.pendingWatchdogTimeoutReason = null;
    }
    this.callbacks.onWatchdogLog?.(`watchdog: reset (${label})`);
    this.callerSpokeSinceLastAgent = true;
    this.hasCallerTranscriptOrSpeech = true;
    this.nonBridgingResponseEmittedSinceCallerTurn = false;
    this.bridgingEmittedSinceCallerTurn = false;
    this.allowModelOutput = true;
    this.currentTurnKind = 'reply';
    this.silenceStage = 0;
    this.offTopicRedirectSentForField.delete(this.currentField);
    this.setState('CALLER_SPEAKING');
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
   * Called when verified caller speech finishes. Keeps model output unlocked for
   * Gemini's reply and transitions back to WAITING_FOR_CALLER with fresh timers
   * so the call can never deadlock if Gemini fails to emit audio.
   */
  onCallerSpeechEnded(): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    if (this.state === 'AGENT_SPEAKING' || this.state === 'CLOSING') return;

    if (this.state === 'CALLER_SPEAKING') {
      this.clearCallerSpeakingSafetyTimer();
      this.allowModelOutput = true;
      this.currentTurnKind = 'reply';
      this.silenceStartedAt = this.now();
      this.trueSilenceElapsedMs = 0;
      this.setState('WAITING_FOR_CALLER');
      this.armSilenceTimer();
      this.armInactivityTimer();
    }
  }

  /**
   * Called when a VAD burst or draft settles with NO meaningful human speech
   * (empty draft, `[noise]`/`(music)` tags, repeated off-topic, or safety escape).
   * Exits `CALLER_SPEAKING` cleanly back to `WAITING_FOR_CALLER`, keeps
   * `allowModelOutput = false`, and resumes silence/inactivity timers without
   * letting background noise extend the call indefinitely.
   */
  onNonMeaningfulSpeechEnded(restorePreNoiseSilence = true): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;
    if (this.state !== 'CALLER_SPEAKING') return;

    this.clearCallerSpeakingSafetyTimer();
    const nowMs = this.now();
    this.allowModelOutput = false;
    if (restorePreNoiseSilence) {
      const elapsedDuringNoise =
        this.preCallerSpeakingStartedAt >= 0
          ? Math.max(0, nowMs - this.preCallerSpeakingStartedAt)
          : 0;
      this.trueSilenceElapsedMs =
        this.preCallerSpeakingTrueSilenceMs + elapsedDuringNoise;
      this.inactivityWarningSent = this.preCallerSpeakingWarningSent;
      this.lastMeaningfulResponseAt = this.lastVerifiedHumanInteractionAt;
    }
    this.silenceStartedAt = nowMs;
    this.setState('WAITING_FOR_CALLER');
    if (!this.inactivityWarningSent) {
      this.armSilenceTimer();
    }
    this.armInactivityTimer();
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
      this.autoHangupClosingMode = false;
      this.callbacks.onAutoEndCall?.(
        'Call completed — caller said goodbye',
        'closing_clear_goodbye'
      );
      return 'end_call_immediately';
    }

    // In terminal auto-hangup closing mode (post booking confirm / callback agreed / final goodbye),
    // never re-open a listening/confirmation loop — let the <= 1.2s auto-hangup finish cleanly.
    if (this.autoHangupClosingMode) {
      return 'ignored';
    }

    if (isRealMeaningfulSpeech(rawTranscript)) {
      this.clearClosingTimer();
      this.clearSilenceTimer();
      this.lastMeaningfulResponseAt = this.now();
      this.callerSpokeSinceLastAgent = true;
      this.hasCallerTranscriptOrSpeech = true;
      this.nonBridgingResponseEmittedSinceCallerTurn = false;
      this.bridgingEmittedSinceCallerTurn = false;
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
      const nowMs = this.now();
      this.hasVerifiedHumanInteraction = true;
      this.lastMeaningfulResponseAt = nowMs;
      this.lastVerifiedHumanInteractionAt = nowMs;
      this.lastCallerActivityAt = nowMs;
      this.trueSilenceElapsedMs = 0;
      this.inactivityWarningSent = false;
      this.partialDeferralUsedForZeroInteraction = false;
      this.partialDeferralUsedForHardTimeout = false;
      this.clearZeroInteractionTimer();
      this.clearNoAnswerHardTimer();
      this.callbacks.onWatchdogLog?.(
        `watchdog: reset (meaningful response — ${toolName})`
      );
      if (this.state === 'WAITING_FOR_CALLER') {
        this.silenceStartedAt = nowMs;
        this.armInactivityTimer();
        this.armNoAnswerHardTimer();
      }
    }

    if (
      toolName !== 'update_collected_details' &&
      this.watchdogClosingReason === null &&
      (!this.nonBridgingResponseEmittedSinceCallerTurn ||
        toolName === 'save_booking' ||
        toolName === 'update_booking' ||
        toolName === 'cancel_booking' ||
        toolName === 'save_no_show_reason')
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
      this.intraTurnDedupTriggered = false;
      this.currentTurnHadAudio = false;
      this.clearSilenceTimer();
      this.clearClosingTimer();
      this.clearPlaybackFallbackTimer();
      this.clearSystemPromptFallbackTimer();

      if (this.currentTurnKind !== 'greeting') {
        this.responseId += 1;
      }
      this.setState('AGENT_SPEAKING');
    }

    if (this.dropCurrentGeminiTurn) {
      return { allowed: false, responseId: this.responseId };
    }

    this.currentTurnHadAudio = true;
    this.clearAgentSpeakingNoAudioTimer();
    return { allowed: true, responseId: this.responseId };
  }

  /**
   * Repetition & Fix #5 Outbound Speech Guard called on streaming agent output transcription.
   * Blocks:
   * - Unsolicited / back-to-back non-bridging agent turns without an intervening caller turn
   * - Repeated greetings after initial greeting
   * - Intra-turn & cross-turn sentence duplicates
   * - Invented / mismatched phone, date, or time readbacks against collectedState/savedBooking
   * - Re-confirmation or re-asking locked fields after confirmationLocked
   * - Out-of-order steps (e.g. date before problem/doctor)
   * - Emitting a step's full question more than once (replaced with CLARIFICATION_LINE)
   */
  checkModelUtteranceText(candidateText: string): {
    suppress: boolean;
    reason?: string;
    cleanedText?: string;
    replacement?: string;
    guardDetail?: string;
  } {
    if (this.disposed) return { suppress: true, reason: 'disposed' };

    if (!this.geminiTurnStreaming) {
      if (!this.allowModelOutput) {
        this.dropCurrentGeminiTurn = true;
        return { suppress: true, reason: 'unsolicited_turn_blocked' };
      }
      this.geminiTurnStreaming = true;
      this.dropCurrentGeminiTurn = false;
      this.intraTurnDedupTriggered = false;
      this.clearSilenceTimer();
      this.clearClosingTimer();
      this.clearSystemPromptFallbackTimer();
      if (this.currentTurnKind !== 'greeting') {
        this.responseId += 1;
      }
      this.setState('AGENT_SPEAKING');
    }

    if (this.dropCurrentGeminiTurn) {
      return { suppress: true, reason: 'turn_already_dropped' };
    }

    const sanitizedCandidate = sanitizeAgentUtterance(candidateText);

    // 0. Once-Only Greeting Guard (Fix 5):
    //    After the initial greeting has been spoken, NEVER allow the full greeting to
    //    be repeated (e.g., after a mid-call compaction session restart).
    if (
      this.greetingCompleted &&
      this.currentTurnKind !== 'greeting' &&
      isRepeatedGreetingUtterance(sanitizedCandidate)
    ) {
      this.dropCurrentGeminiTurn = true;
      return {
        suppress: true,
        reason: 'repeated_greeting_guard',
      };
    }

    // 1. Outgoing Intra-Turn Deduplication Guard (applies to EVERY turn kind):
    //    Never allow the agent to repeat the same sentence or empathy+question
    //    more than once inside a single reply (stops 2nd/3rd repeat audio immediately).
    const dedup = deduplicateReplySentences(sanitizedCandidate);
    if (dedup.hadDuplicate) {
      this.dropCurrentGeminiTurn = true;
      this.intraTurnDedupTriggered = true;
      return {
        suppress: true,
        reason: 'intra_turn_repeat_guard',
        cleanedText: dedup.cleaned,
      };
    }

    // System-only non-intake turns (warnings, closings, bridging, silence reminders, redirects)
    // bypass conversational field/cross-turn guards.
    if (
      this.currentTurnKind === 'bridging' ||
      this.currentTurnKind === 'silence_reminder' ||
      this.currentTurnKind === 'silence_wait_notice' ||
      this.currentTurnKind === 'inactivity_warning' ||
      this.currentTurnKind === 'off_topic_redirect' ||
      this.currentTurnKind === 'watchdog_closing'
    ) {
      return { suppress: false };
    }

    const candidateAskedField = detectAskedFieldInAgentText(sanitizedCandidate);

    // 2. Unsolicited Cross-Turn Repetition Guard (caller has NOT spoken yet; skipped for intentional recoveries)
    if (
      this.currentTurnKind !== 'recovery' &&
      !this.callerSpokeSinceLastAgent &&
      ((this.lastAgentUtterance &&
        (isDuplicateOrNearDuplicate(this.lastAgentUtterance, sanitizedCandidate) ||
          hasCrossTurnDuplicateSentence(
            this.lastAgentUtterance,
            sanitizedCandidate
          ))) ||
        (candidateAskedField !== null &&
          this.lastAgentAskedField !== null &&
          candidateAskedField === this.lastAgentAskedField))
    ) {
      this.dropCurrentGeminiTurn = true;
      return {
        suppress: true,
        reason: 'duplicate_utterance_guard',
        replacement: this.buildAdvanceOrConfirmLine(),
      };
    }

    // 3. Fix Prompt #5 + Dec 12 Server-Side Outbound Speech Guard:
    //    Runs on both 'reply' and 'recovery' turns (never on initial 'greeting')!
    if (this.currentTurnKind !== 'greeting') {
      if (this.guardContext) {
        const verdict = validateOutboundSpeech({
          text: sanitizedCandidate,
          details: this.guardContext.details,
          savedBooking: this.guardContext.savedBooking ?? null,
          foundBookings: this.guardContext.foundBookings,
          currentStep: this.currentField,
          stepQuestionsEmitted: this.stepQuestionsEmitted,
          lockedFields: this.guardContext.lockedFields,
          confirmationLocked: this.confirmationLocked,
          pendingChangeField: this.pendingChangeField,
          hospitalCallbackNumber: this.guardContext.hospitalCallbackNumber,
          hospitalEmergencyNumber: this.guardContext.hospitalEmergencyNumber,
          isEmergencyTurn: this.guardContext.isEmergencyTurn,
          isLocationTurn: this.guardContext.isLocationTurn,
          isSlotConflictTurn: this.guardContext.isSlotConflictTurn,
          lastCallerInvalidPhoneDigits: this.guardContext.lastCallerInvalidPhoneDigits,
          clarificationUsedForStep: this.clarificationUsedForStep,
          pendingTimeClarification: this.guardContext.pendingTimeClarification ?? null,
          pendingPhoneReadbackConfirm:
            this.guardContext.pendingPhoneReadbackConfirm ?? '',
          activeDoctorNames: this.guardContext.activeDoctorNames,
          isStreaming: true,
          now: this.guardContext.now,
        });
        // On a server-authored forced clean step line turn, NEVER re-block on conversational
        // repeat guards so a guard recovery or 3s watchdog line can NEVER collapse into dead air!
        const bypassForForcedStepLine =
          this.forcedCleanStepLineTurn &&
          !this.guardContext.pendingTimeClarification &&
          (verdict.reason === 'step_question_already_asked' ||
            verdict.reason === 'out_of_order_step' ||
            verdict.reason === 'locked_field_reask');
        if (!verdict.allowed && !bypassForForcedStepLine) {
          this.dropCurrentGeminiTurn = true;
          return {
            suppress: true,
            reason: verdict.reason,
            replacement: verdict.replacement,
            guardDetail: verdict.detail,
          };
        }
      } else {
        // Standalone fallback checks even when guardContext was not attached
        const pendingStep = mapLockableFieldToIntakeStep(this.pendingChangeField);
        if (this.confirmationLocked && !this.pendingChangeField) {
          if (
            candidateAskedField === 'confirm' ||
            isConfirmationSummaryRequest(sanitizedCandidate)
          ) {
            this.dropCurrentGeminiTurn = true;
            return {
              suppress: true,
              reason: 'confirmation_already_locked',
              replacement: 'Dhanyavaad, main aapki appointment save kar rahi hoon.',
            };
          }
          if (candidateAskedField && candidateAskedField !== 'greeting') {
            this.dropCurrentGeminiTurn = true;
            return {
              suppress: true,
              reason: 'locked_field_reask',
              replacement: 'Dhanyavaad, aapki saari jaankari darj ho chuki hai.',
            };
          }
        }
        if (
          !this.forcedCleanStepLineTurn &&
          this.callerSpokeSinceLastAgent &&
          candidateAskedField &&
          candidateAskedField !== 'greeting' &&
          candidateAskedField !== pendingStep &&
          candidateAskedField !== this.currentField &&
          this.stepQuestionsEmitted.has(candidateAskedField)
        ) {
          this.dropCurrentGeminiTurn = true;
          return {
            suppress: true,
            reason: 'step_question_already_asked',
            replacement: this.buildAdvanceOrConfirmLine(),
          };
        }
      }
    }

    // 4. Consecutive Reply Cross-Turn Deduplication Guard:
    //    Even after caller input, never speak the exact same sentence or
    //    empathy+question block from the immediately preceding agent reply.
    //    Skip during post-tool turns, recovery turns, forced clean step lines, or when
    //    re-asking an uncaptured current field (so missing fields can be cleanly re-asked!).
    if (
      this.currentTurnKind !== 'recovery' &&
      !this.forcedCleanStepLineTurn &&
      !this.isPostToolTurn &&
      this.callerSpokeSinceLastAgent &&
      this.lastAgentUtterance &&
      candidateAskedField !== this.currentField &&
      hasCrossTurnDuplicateSentence(this.lastAgentUtterance, sanitizedCandidate)
    ) {
      this.dropCurrentGeminiTurn = true;
      return {
        suppress: true,
        reason: 'cross_turn_repeat_guard',
        replacement: this.buildAdvanceOrConfirmLine(),
      };
    }

    return { suppress: false };
  }

  private buildAdvanceOrConfirmLine(): string {
    if (this.guardContext?.details) {
      return buildNextStepOrConfirmLine(
        this.guardContext.details,
        this.currentField,
        this.guardContext.pendingTimeClarification ?? null
      );
    }
    return SHORT_STEP_QUESTION[this.currentField] || PLAIN_STEP_QUESTION[this.currentField];
  }

  /**
   * Called when Gemini emits `serverContent.turnComplete`.
   * Locks further unsolicited model output and waits for browser playback
   * completion before starting either the 5-second CLOSING timer, immediate
   * watchdog hangup, or the 10-second silence reminder + true-silence watchdog.
   */
  onGeminiTurnComplete(finalAgentText: string): {
    wasSuppressed: boolean;
    isBridging: boolean;
    responseId: number;
  } {
    const completedId = this.responseId;
    const wasSuppressed = this.dropCurrentGeminiTurn;
    const intraDedup = this.intraTurnDedupTriggered;
    const hadAudio = this.currentTurnHadAudio;

    this.geminiTurnStreaming = false;
    this.dropCurrentGeminiTurn = false;
    this.intraTurnDedupTriggered = false;
    this.isPostToolTurn = false;
    this.forcedCleanStepLineTurn = false;
    this.currentTurnHadAudio = false;
    this.clearAgentSpeakingNoAudioTimer();

    // If only the repeated 2nd/3rd tail inside this turn was clipped (intraDedup),
    // the clean first sentence already played — finalize normally instead of dropping!
    if (wasSuppressed && !intraDedup) {
      return { wasSuppressed: true, isBridging: false, responseId: completedId };
    }

    const trimmed = deduplicateReplySentences(finalAgentText).cleaned;
    if (trimmed) {
      this.lastAgentUtterance = trimmed;
      this.lastAgentField = this.currentField;
      if (
        /\b(?:sunai\s+nahi\s+diya|could\s+not\s+hear)\b|सुनाई\s+नहीं\s+दिया|सुन\s+नहीं\s+पाई|नहीं\s+सुन\s+पाई/iu.test(
          trimmed
        )
      ) {
        this.clarificationUsedForStep.add(this.currentField);
      }
      const asked = detectAskedFieldInAgentText(trimmed);
      if (asked) {
        this.lastAgentAskedField = asked;
        // Mark this step's question emitted (used by guard when the step IS validly captured)
        if (
          this.currentTurnKind === 'reply' ||
          this.currentTurnKind === 'recovery'
        ) {
          this.stepQuestionsEmitted.add(asked);
        }
      }
    }

    this.lastCompletedTurnKind = this.currentTurnKind;

    if (
      this.currentTurnKind === 'greeting' ||
      (this.currentField === 'greeting' &&
        this.currentTurnKind !== 'bridging' &&
        Boolean(trimmed || hadAudio))
    ) {
      if (!this.greetingCompleted) {
        this.greetingSpokenCount = 1;
      }
      this.greetingCompleted = true;
      this.stepQuestionsEmitted.add('greeting');
      if (this.currentField === 'greeting') {
        this.currentField = 'name';
      }
    } else if (this.currentTurnKind === 'reply' && (trimmed || hadAudio)) {
      const prevAsked = this.askedCountByField.get(this.currentField) ?? 0;
      this.askedCountByField.set(this.currentField, prevAsked + 1);
    }

    // Bridging line completes WITHOUT locking out the subsequent real answer (Rule 5a & 5b)
    if (this.currentTurnKind === 'bridging') {
      this.allowModelOutput = true;
      this.currentTurnKind = 'reply';
      return { wasSuppressed: false, isBridging: true, responseId: completedId };
    }

    // After speaking ONE substantive non-bridging response, lock further output until caller speaks!
    if (trimmed || hadAudio) {
      this.allowModelOutput = false;
      this.callerSpokeSinceLastAgent = false;
      if (this.currentTurnKind !== 'greeting') {
        this.nonBridgingResponseEmittedSinceCallerTurn = true;
      }
      this.waitingForPlaybackResponseId = completedId;

      // Safety fallback in case browser playback_done is delayed/lost
      const playbackFallbackMs =
        this.pendingCloseAfterPlayback && this.autoHangupClosingMode
          ? CLOSING_PLAYBACK_FALLBACK_MS
          : PLAYBACK_FALLBACK_MS;
      this.clearPlaybackFallbackTimer();
      this.playbackFallbackTimer = this.timers.setTimeout(() => {
        if (this.waitingForPlaybackResponseId === completedId) {
          this.onAgentPlaybackDone(completedId);
        }
      }, playbackFallbackMs);
    } else if (this.state === 'AGENT_SPEAKING') {
      // Empty silent turnComplete with neither text nor audio must NEVER leave AGENT_SPEAKING stuck
      this.abortSuppressedTurnToWaiting();
    }

    return { wasSuppressed: false, isBridging: false, responseId: completedId };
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
    this.clearAgentSpeakingNoAudioTimer();
    this.clearSystemPromptFallbackTimer();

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
      const limitSource = this.pendingWatchdogLimitSource ?? reason;
      this.pendingWatchdogLimitSource = null;
      this.beginWatchdogClosing(reason, limitSource);
      return { action: 'watchdog_closing', reason };
    }

    // 2b. If pre-cutoff wrap-up fired while agent was speaking, deliver it cleanly now (never cut mid-sentence!)
    if (
      this.pendingMaxDurationWrapUp &&
      !this.maxDurationWrapUpSent &&
      !this.pendingCloseAfterPlayback &&
      this.state !== 'CLOSING'
    ) {
      this.pendingMaxDurationWrapUp = false;
      this.triggerMaxDurationWrapUp();
      return { action: 'ignored' };
    }

    if (this.state === 'CALLER_SPEAKING' || this.state === 'CLOSING') {
      return { action: 'ignored' };
    }

    // Anchor watchdog clock at the moment the initial greeting finishes playing
    if (
      this.lastCompletedTurnKind === 'greeting' &&
      !this.hasVerifiedHumanInteraction
    ) {
      this.lastMeaningfulResponseAt = this.now();
      this.lastVerifiedHumanInteractionAt = this.now();
    }

    // 3. Evaluate caller speech buffered while agent was speaking (Bug 3)
    const bufferedEval = evaluateBufferedSpeechAfterPlayback(
      bufferedCallerTranscript
    );

    if (bufferedEval.isClearGoodbye && this.pendingCloseAfterPlayback) {
      this.clearAllTimers();
      this.pendingCloseAfterPlayback = false;
      this.autoHangupClosingMode = false;
      const reason = 'Call completed — caller said goodbye';
      this.callbacks.onAutoEndCall?.(reason, 'closing_clear_goodbye');
      return {
        action: 'end_call_immediately',
        bufferedText: bufferedEval.cleanedText,
        reason,
        endReasonCode: 'closing_clear_goodbye',
      };
    }

    // In terminal auto-hangup closing mode, skip reopening conversation on buffered speech —
    // go straight to CLOSING auto-hangup so no repeated confirmation or listening loop can occur.
    if (bufferedEval.isRealSpeech && !this.autoHangupClosingMode) {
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

    // 4. Post-closing auto-hangup / 5s CLOSING window
    if (this.pendingCloseAfterPlayback) {
      this.clearSilenceTimer();
      this.clearInactivityTimer();
      this.allowModelOutput = false;
      this.setState('CLOSING');
      this.armClosingTimer();
      return { action: 'enter_closing' };
    }

    // 5. Mid-flow conversation -> wait silently for caller with 10s silence reminder + true-silence watchdog
    const nowMs = this.now();
    this.silenceStartedAt = nowMs;
    if (
      this.lastCompletedTurnKind === 'greeting' ||
      this.lastCompletedTurnKind === 'reply' ||
      this.lastCompletedTurnKind === 'recovery'
    ) {
      this.trueSilenceElapsedMs = 0;
      this.inactivityWarningSent = false;
    }
    this.setState('WAITING_FOR_CALLER');
    // Only arm 10s reminder if warning hasn't already been sent
    if (!this.inactivityWarningSent) {
      this.armSilenceTimer();
    }
    this.armInactivityTimer();
    // Arm 30s accidental-dial / zero-human-interaction cutoff right after greeting completes
    if (
      this.lastCompletedTurnKind === 'greeting' &&
      !this.hasVerifiedHumanInteraction
    ) {
      this.armZeroInteractionTimer();
    }
    // Arm fresh 60s (1-minute) hard no-answer cutoff whenever the agent finishes a new question/greeting
    if (
      this.lastCompletedTurnKind === 'greeting' ||
      this.lastCompletedTurnKind === 'reply' ||
      this.lastCompletedTurnKind === 'recovery'
    ) {
      this.armNoAnswerHardTimer();
    }
    return { action: 'wait_for_caller' };
  }

  private armClosingTimer(): void {
    this.clearClosingTimer();
    if (this.disposed || this.state !== 'CLOSING') return;

    const delayMs = this.autoHangupClosingMode
      ? Math.min(this.closingWaitMs, AUTO_HANGUP_AFTER_CLOSING_MS)
      : this.closingWaitMs;
    const closeMsg = this.autoHangupClosingMode
      ? this.autoHangupClosingMessage
      : 'Call completed — ended automatically after 5 seconds of silence';
    const closeReason: CallEndReason = this.autoHangupClosingMode
      ? this.autoHangupEndReason
      : 'closing_silence_timeout';

    this.closingTimer = this.timers.setTimeout(() => {
      this.closingTimer = null;
      if (this.disposed || this.state !== 'CLOSING') return;
      this.pendingCloseAfterPlayback = false;
      this.autoHangupClosingMode = false;
      this.callbacks.onAutoEndCall?.(closeMsg, closeReason);
    }, delayMs);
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

      // Stage 1 (after 10s of true silence): gently re-ask CURRENT uncaptured field ONCE (never skip ahead)
      if (!this.reminderUsedForField.has(activeField) && this.silenceStage === 0) {
        if (this.silenceStartedAt >= 0) {
          this.trueSilenceElapsedMs += Math.max(0, this.now() - this.silenceStartedAt);
          this.silenceStartedAt = this.now();
        }
        this.clearInactivityTimer();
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
        this.armSystemPromptFallbackTimer();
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

  /**
   * Arms the inactivity watchdog ONLY during true silence (`WAITING_FOR_CALLER`).
   * - Stage A (before warning): waits full `inactivityTimeoutMs` (default 30s) of true silence.
   * - Stage B (after spoken warning finishes playing): waits a FRESH `inactivityWarningGraceMs` (18s)
   *   of complete silence before closing the call.
   */
  private armInactivityTimer(): void {
    this.clearInactivityTimer();
    if (
      this.disposed ||
      this.inactivityTimeoutMs <= 0 ||
      this.pendingCloseAfterPlayback ||
      this.state !== 'WAITING_FOR_CALLER' ||
      this.watchdogClosingReason !== null
    ) {
      return;
    }

    const remainingMs = this.inactivityWarningSent
      ? this.inactivityWarningGraceMs
      : Math.max(0, this.inactivityTimeoutMs - this.trueSilenceElapsedMs);

    this.inactivityTimer = this.timers.setTimeout(() => {
      this.inactivityTimer = null;
      this.handleWatchdogExpiration('inactivity_timeout');
    }, remainingMs);
  }

  private armMaxDurationTimer(): void {
    this.clearMaxDurationTimer();
    this.clearMaxDurationWrapUpTimer();
    this.maxDurationWrapUpSent = false;
    this.pendingMaxDurationWrapUp = false;
    if (this.disposed || this.maxCallDurationMs <= 0) return;

    const wrapUpMinMs = MAX_DURATION_WRAPUP_MIN_CALL_SECONDS * 1_000;
    const wrapUpLeadMs = MAX_DURATION_WRAPUP_LEAD_SECONDS * 1_000;
    if (
      this.callbacks.onMaxDurationWrapUp &&
      this.maxCallDurationMs >= wrapUpMinMs
    ) {
      const wrapUpDelayMs = Math.max(1_000, this.maxCallDurationMs - wrapUpLeadMs);
      this.maxDurationWrapUpTimer = this.timers.setTimeout(() => {
        this.maxDurationWrapUpTimer = null;
        this.handleMaxDurationWrapUpTimer();
      }, wrapUpDelayMs);
    }

    this.maxDurationTimer = this.timers.setTimeout(() => {
      this.maxDurationTimer = null;
      this.handleWatchdogExpiration('max_duration');
    }, this.maxCallDurationMs);
  }

  private handleMaxDurationWrapUpTimer(): void {
    if (
      this.disposed ||
      this.maxDurationWrapUpSent ||
      this.watchdogClosingReason !== null ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING'
    ) {
      return;
    }
    if (this.state === 'AGENT_SPEAKING') {
      this.pendingMaxDurationWrapUp = true;
      return;
    }
    this.triggerMaxDurationWrapUp();
  }

  private triggerMaxDurationWrapUp(): void {
    if (
      this.disposed ||
      this.maxDurationWrapUpSent ||
      this.watchdogClosingReason !== null ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING'
    ) {
      return;
    }
    this.maxDurationWrapUpSent = true;
    const remainingMs = MAX_DURATION_WRAPUP_LEAD_SECONDS * 1_000;
    this.clearSilenceTimer();
    this.allowModelOutput = true;
    this.currentTurnKind = 'recovery';
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;
    this.callbacks.onWatchdogLog?.(
      `watchdog: pre_cutoff_wrapup sent (remaining_s=${MAX_DURATION_WRAPUP_LEAD_SECONDS}, max_duration_s=${Math.round(this.maxCallDurationMs / 1000)}, field=${this.currentField})`
    );
    this.callbacks.onMaxDurationWrapUp?.({
      remainingMs,
      line: MAX_DURATION_WRAPUP_LINE,
      field: this.currentField,
    });
    this.armSystemPromptFallbackTimer();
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

    // Never fire inactivity warning/timeout while caller is speaking or had activity within the last few seconds!
    if (reason === 'inactivity_timeout') {
      if (this.state === 'CALLER_SPEAKING') {
        return;
      }
      const sinceActivityMs = this.now() - this.lastCallerActivityAt;
      if (sinceActivityMs < this.recentActivityGuardMs) {
        const waitMoreMs = Math.max(
          500,
          this.recentActivityGuardMs - sinceActivityMs
        );
        this.inactivityTimer = this.timers.setTimeout(() => {
          this.inactivityTimer = null;
          this.handleWatchdogExpiration('inactivity_timeout');
        }, waitMoreMs);
        return;
      }
    }

    // Never collide with an in-progress 1-2s agent turn: queue closing line right after playback finishes
    if (this.state === 'AGENT_SPEAKING') {
      if (reason === 'max_duration' || this.inactivityWarningSent) {
        this.pendingWatchdogTimeoutReason = reason;
        this.pendingWatchdogLimitSource = reason;
      }
      return;
    }

    // 2-stage inactivity protection: ALWAYS speak a warning line first and wait a fresh 18s grace period
    if (reason === 'inactivity_timeout' && !this.inactivityWarningSent) {
      this.clearSilenceTimer();
      this.clearInactivityTimer();
      this.inactivityWarningSent = true;
      this.allowModelOutput = true;
      this.currentTurnKind = 'inactivity_warning';
      this.dropCurrentGeminiTurn = false;
      this.currentTurnHadAudio = false;
      this.callbacks.onWatchdogLog?.(
        `watchdog: warning sent (field=${this.currentField}, awaiting ${Math.round(this.inactivityWarningGraceMs / 1000)}s grace)`
      );
      this.callbacks.onSilenceAction({
        kind: 'inactivity_warning',
        field: this.currentField,
        warningLine: INACTIVITY_WARNING_LINE,
      });
      this.armSystemPromptFallbackTimer();
      return;
    }

    this.beginWatchdogClosing(reason);
  }

  /**
   * Arms an independent wall-clock 30s cutoff after greeting completes when ZERO
   * verified human interaction has occurred (accidental dial / silent demo call).
   * Immune to background noise, raw VAD spikes, and non-speech ASR tags.
   */
  private armZeroInteractionTimer(): void {
    this.clearZeroInteractionTimer();
    if (
      this.disposed ||
      this.zeroHumanInteractionTimeoutMs <= 0 ||
      this.hasVerifiedHumanInteraction ||
      this.pendingCloseAfterPlayback ||
      this.watchdogClosingReason !== null
    ) {
      return;
    }

    this.partialDeferralUsedForZeroInteraction = false;
    this.zeroInteractionTimer = this.timers.setTimeout(() => {
      this.zeroInteractionTimer = null;
      this.handleZeroInteractionExpiration();
    }, this.zeroHumanInteractionTimeoutMs);
  }

  private handleZeroInteractionExpiration(): void {
    if (
      this.disposed ||
      this.hasVerifiedHumanInteraction ||
      this.watchdogClosingReason !== null ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING'
    ) {
      return;
    }

    // If a real human literally just started uttering non-noise words at t=29.5s,
    // allow ONE brief settle window so their transcript can land before closing.
    const sincePartialMs =
      this.lastNonNoisePartialTranscriptAt >= 0
        ? this.now() - this.lastNonNoisePartialTranscriptAt
        : Number.POSITIVE_INFINITY;
    if (
      !this.partialDeferralUsedForZeroInteraction &&
      sincePartialMs < PARTIAL_TRANSCRIPT_SETTLE_GRACE_MS
    ) {
      this.partialDeferralUsedForZeroInteraction = true;
      this.zeroInteractionTimer = this.timers.setTimeout(() => {
        this.zeroInteractionTimer = null;
        this.handleZeroInteractionExpiration();
      }, PARTIAL_TRANSCRIPT_SETTLE_GRACE_MS);
      return;
    }

    if (this.state === 'AGENT_SPEAKING') {
      this.pendingWatchdogTimeoutReason = 'inactivity_timeout';
      this.pendingWatchdogLimitSource = 'zero_human_interaction';
      return;
    }

    this.callbacks.onWatchdogLog?.(
      `watchdog: TIMEOUT — no human interaction for ${Math.round(this.zeroHumanInteractionTimeoutMs / 1000)}s (limit_source=zero_human_interaction) — closing call`
    );
    this.beginWatchdogClosing('inactivity_timeout', 'zero_human_interaction');
  }

  /**
   * Arms an independent wall-clock 60s (1-minute) hard ceiling after each agent
   * question. NEVER reset by background noise, raw VAD, or off-topic chatter —
   * guarantees auto-hangup if the caller does not meaningfully answer within 1 minute.
   */
  private armNoAnswerHardTimer(): void {
    this.clearNoAnswerHardTimer();
    if (
      this.disposed ||
      this.noAnswerHardTimeoutMs <= 0 ||
      this.pendingCloseAfterPlayback ||
      this.watchdogClosingReason !== null
    ) {
      return;
    }

    this.partialDeferralUsedForHardTimeout = false;
    this.noAnswerHardTimer = this.timers.setTimeout(() => {
      this.noAnswerHardTimer = null;
      this.handleNoAnswerHardExpiration();
    }, this.noAnswerHardTimeoutMs);
  }

  private handleNoAnswerHardExpiration(): void {
    if (
      this.disposed ||
      this.watchdogClosingReason !== null ||
      this.pendingCloseAfterPlayback ||
      this.state === 'CLOSING'
    ) {
      return;
    }

    const sincePartialMs =
      this.lastNonNoisePartialTranscriptAt >= 0
        ? this.now() - this.lastNonNoisePartialTranscriptAt
        : Number.POSITIVE_INFINITY;
    if (
      !this.partialDeferralUsedForHardTimeout &&
      sincePartialMs < PARTIAL_TRANSCRIPT_SETTLE_GRACE_MS
    ) {
      this.partialDeferralUsedForHardTimeout = true;
      this.noAnswerHardTimer = this.timers.setTimeout(() => {
        this.noAnswerHardTimer = null;
        this.handleNoAnswerHardExpiration();
      }, PARTIAL_TRANSCRIPT_SETTLE_GRACE_MS);
      return;
    }

    if (this.state === 'AGENT_SPEAKING') {
      this.pendingWatchdogTimeoutReason = 'inactivity_timeout';
      this.pendingWatchdogLimitSource = 'no_answer_hard_timeout';
      return;
    }

    this.callbacks.onWatchdogLog?.(
      `watchdog: TIMEOUT — no meaningful answer for ${Math.round(this.noAnswerHardTimeoutMs / 1000)}s (limit_source=no_answer_hard_timeout) — closing call`
    );
    this.beginWatchdogClosing('inactivity_timeout', 'no_answer_hard_timeout');
  }

  /**
   * Safety escape timer so an unverified VAD burst or partial noise chunk can
   * NEVER leave the state machine permanently stuck in `CALLER_SPEAKING`.
   */
  private armCallerSpeakingSafetyTimer(): void {
    this.clearCallerSpeakingSafetyTimer();
    if (this.disposed || this.state !== 'CALLER_SPEAKING') return;

    this.callerSpeakingSafetyTimer = this.timers.setTimeout(() => {
      this.callerSpeakingSafetyTimer = null;
      if (!this.disposed && this.state === 'CALLER_SPEAKING') {
        this.onNonMeaningfulSpeechEnded(false);
      }
    }, CALLER_SPEAKING_SAFETY_MS);
  }

  /**
   * Safety fallback if Gemini fails to produce audio/turnComplete for a system
   * reminder, inactivity warning, or off-topic redirect — guarantees timers resume.
   */
  private armSystemPromptFallbackTimer(): void {
    this.clearSystemPromptFallbackTimer();
    if (this.disposed || this.watchdogClosingReason !== null) return;

    this.systemPromptFallbackTimer = this.timers.setTimeout(() => {
      this.systemPromptFallbackTimer = null;
      if (
        this.disposed ||
        this.watchdogClosingReason !== null ||
        this.state === 'CALLER_SPEAKING' ||
        this.state === 'CLOSING'
      ) {
        return;
      }
      this.lastCompletedTurnKind = this.currentTurnKind;
      this.allowModelOutput = false;
      this.onAgentPlaybackDone(this.responseId);
    }, SYSTEM_PROMPT_RESPONSE_FALLBACK_MS);
  }

  private beginWatchdogClosing(
    reason: 'inactivity_timeout' | 'max_duration',
    limitSource: WatchdogLimitSource = reason
  ): void {
    if (this.disposed || this.watchdogClosingReason !== null) return;

    this.clearSilenceTimer();
    this.clearInactivityTimer();
    this.clearZeroInteractionTimer();
    this.clearNoAnswerHardTimer();
    this.clearCallerSpeakingSafetyTimer();
    this.clearSystemPromptFallbackTimer();
    this.clearClosingTimer();
    this.clearMaxDurationTimer();
    this.clearMaxDurationWrapUpTimer();
    this.pendingWatchdogTimeoutReason = null;
    this.pendingWatchdogLimitSource = null;
    this.pendingMaxDurationWrapUp = false;
    this.pendingCloseAfterPlayback = false;
    this.watchdogClosingReason = reason;
    this.watchdogLimitSource = limitSource;
    this.lastWatchdogLimitSource = limitSource;

    this.allowModelOutput = true;
    this.currentTurnKind = 'watchdog_closing';
    this.dropCurrentGeminiTurn = false;
    this.currentTurnHadAudio = false;

    const closingLine =
      reason === 'max_duration'
        ? MAX_DURATION_CLOSING_LINE
        : INACTIVITY_CLOSING_LINE;
    const limitSeconds =
      limitSource === 'max_duration'
        ? Math.round(this.maxCallDurationMs / 1_000)
        : limitSource === 'zero_human_interaction'
          ? Math.round(this.zeroHumanInteractionTimeoutMs / 1_000)
          : limitSource === 'no_answer_hard_timeout'
            ? Math.round(this.noAnswerHardTimeoutMs / 1_000)
            : Math.round(this.inactivityTimeoutMs / 1_000);

    this.callbacks.onWatchdogLog?.(
      `watchdog: TIMEOUT — closing call (reason=${reason}, limit_source=${limitSource}, limit_s=${limitSeconds})`
    );
    this.callbacks.onWatchdogTimeout?.({
      reason,
      closingLine,
      limitSource,
      limitSeconds,
    });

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
    const limitSource = this.watchdogLimitSource ?? reason;
    this.watchdogClosingReason = null;
    this.watchdogLimitSource = null;
    this.lastWatchdogLimitSource = limitSource;
    this.clearAllTimers();
    const message =
      reason === 'max_duration'
        ? `Maximum call duration reached — call ended automatically (${limitSource}, ${Math.round(this.maxCallDurationMs / 1_000)}s)`
        : `No meaningful response received — call ended automatically (${limitSource})`;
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

  private clearMaxDurationWrapUpTimer(): void {
    if (this.maxDurationWrapUpTimer !== null) {
      this.timers.clearTimeout(this.maxDurationWrapUpTimer);
      this.maxDurationWrapUpTimer = null;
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

  private clearZeroInteractionTimer(): void {
    if (this.zeroInteractionTimer !== null) {
      this.timers.clearTimeout(this.zeroInteractionTimer);
      this.zeroInteractionTimer = null;
    }
  }

  private clearNoAnswerHardTimer(): void {
    if (this.noAnswerHardTimer !== null) {
      this.timers.clearTimeout(this.noAnswerHardTimer);
      this.noAnswerHardTimer = null;
    }
  }

  private clearCallerSpeakingSafetyTimer(): void {
    if (this.callerSpeakingSafetyTimer !== null) {
      this.timers.clearTimeout(this.callerSpeakingSafetyTimer);
      this.callerSpeakingSafetyTimer = null;
    }
  }

  private clearSystemPromptFallbackTimer(): void {
    if (this.systemPromptFallbackTimer !== null) {
      this.timers.clearTimeout(this.systemPromptFallbackTimer);
      this.systemPromptFallbackTimer = null;
    }
  }

  private armAgentSpeakingNoAudioTimer(): void {
    this.clearAgentSpeakingNoAudioTimer();
    if (this.disposed || this.watchdogClosingReason !== null) return;

    this.agentSpeakingNoAudioTimer = this.timers.setTimeout(() => {
      this.agentSpeakingNoAudioTimer = null;
      if (
        !this.disposed &&
        this.watchdogClosingReason === null &&
        this.state === 'AGENT_SPEAKING' &&
        !this.currentTurnHadAudio &&
        this.waitingForPlaybackResponseId === null
      ) {
        this.abortSuppressedTurnToWaiting();
      }
    }, AGENT_SPEAKING_NO_AUDIO_SAFETY_MS);
  }

  private clearAgentSpeakingNoAudioTimer(): void {
    if (this.agentSpeakingNoAudioTimer !== null) {
      this.timers.clearTimeout(this.agentSpeakingNoAudioTimer);
      this.agentSpeakingNoAudioTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearSilenceTimer();
    this.clearClosingTimer();
    this.clearInactivityTimer();
    this.clearZeroInteractionTimer();
    this.clearNoAnswerHardTimer();
    this.clearCallerSpeakingSafetyTimer();
    this.clearSystemPromptFallbackTimer();
    this.clearMaxDurationTimer();
    this.clearMaxDurationWrapUpTimer();
    this.clearWatchdogClosingFallbackTimer();
    this.clearPlaybackFallbackTimer();
    this.clearAgentSpeakingNoAudioTimer();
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
