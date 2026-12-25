import crypto from 'node:crypto';
import type {
  LiveConnectParameters,
  LiveServerMessage,
  Session,
} from '@google/genai';
import {
  type ActiveCallSnapshot,
  type BookingRecord,
  type BookingSource,
  type CallEndReason,
  type CallLogRecord,
  type CallMode,
  type CollectedDetails,
  type DoctorRecord,
  type EmergencyCategory,
  type FollowupCallTask,
  type HospitalSettings,
  type TranscriptEntry,
} from '../../shared/types.ts';
import {
  buildClosedDaySpokenMessage,
  findNextOpenDate,
  isDateClosed,
  resolveDoctorCodeFromDirectory,
} from '../../shared/closedDayGuard.ts';
import {
  buildEmergencyGuidanceLine,
  containsMedicalAdvice,
  detectEmergency,
} from './emergencyDetector.ts';
import {
  buildAskPhoneForLocationLine,
  buildLocationConsentLine,
  buildLocationSentLine,
  buildOralLocationLine,
  hasValidCoordinates,
  isLocationConsentNo,
  isLocationConsentYes,
  isLocationPhoneRequest,
  isLocationQuestion,
  isUnsureAfterOralLocation,
} from './locationHelper.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { BookingSyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import type { RealtimeSyncHub } from '../realtime/syncHub.ts';
import type { WhatsAppService } from '../integrations/whatsapp/whatsappService.ts';
import { isCallerWhatsAppObjection } from '../integrations/whatsapp/templates.ts';
import { getLiveAiClient } from './geminiLiveClient.ts';
import {
  buildFollowupSystemInstruction,
  buildHospitalGreeting,
  buildSystemInstruction,
  getSpokenHospitalName,
} from './systemPrompt.ts';
import {
  buildAgentFunctionDeclarations,
  buildDoubleBookingMessage,
  executeAgentTool,
  type ExistingBookingSummaryForSpeech,
} from './tools.ts';
import {
  ConversationController,
  NO_ANSWER_HARD_TIMEOUT_MS,
  type IntakeFieldKey,
  type MaxDurationWrapUpAction,
  type OffTopicRedirectAction,
  type SilenceAction,
  type WatchdogTimeoutAction,
} from './conversationController.ts';
import { matchesClearGoodbye } from './bargeInEvaluator.ts';
import {
  buildMaxDurationClosingLine,
  hasNonNoiseSpeechContent,
} from './inactivityWatchdog.ts';
import {
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker.ts';
import { SessionLatencyTracker } from './latencyTracker.ts';
import {
  buildSpokenConfirmationSummary,
  CallCollectedState,
  formatPhoneDigitByDigit,
  formatSpokenAppointmentNumber,
  maskPhoneLast4,
  resolveDateFromSpeech,
} from './collectedState.ts';
import {
  deduplicateReplySentences,
  detectAskedFieldInAgentText,
  evaluateReplyCompleteness,
  isConfirmationSummaryRequest,
  isFalseBookingConfirmationReply,
  isRepeatedGreetingUtterance,
  isUnexpectedCancellationReply,
  sanitizeAgentUtterance,
} from './replyCompleteness.ts';
import {
  buildExactStateReadbackLine,
  CLARIFICATION_LINE,
  extractPhoneDigitSequences,
  getFieldNotHeardLine,
  getNextMissingStep,
  isFieldValidlyCaptured,
  pickCleanStepReplacement,
  PLAIN_STEP_QUESTION,
  SHORT_STEP_QUESTION,
  validateOutboundSpeech,
  WAITING_FOR_AGENT_WATCHDOG_MS,
} from './outboundSpeechGuard.ts';
import {
  formatReadableCalendarDate,
  formatReadableCalendarDateWithWeekday,
  isValidPhone,
  parseAge,
} from './detailExtractor.ts';
import {
  formatSpokenTimeEnglish,
  formatSpokenTimeHindi,
} from './hindiTimeParser.ts';
import {
  AGENT_POST_PLAYBACK_ECHO_GUARD_MS,
  buildLiveConnectConfig,
  type CallerLanguagePreference,
  CallerPauseTracker,
  computePcm16Base64Rms,
  DEFAULT_VOICE_MODEL,
  DEFAULT_VOICE_NAME,
  detectCallerLanguage,
  FullConversationHistory,
  HINDI_PATIENT_SILENCE_DURATION_MS,
  isCallerRecordingObjection,
  isCallerRepeatOrLanguageRequest,
  isHindiOpeningGreetingRepeat,
  isIncompleteHindiAgentReply,
  joinTranscriptionChunk,
  VOICE_AUDIO_RMS_THRESHOLD,
} from './voiceSessionConfig.ts';

export type CallEndCategory =
  | 'caller_hangup'
  | 'agent_goodbye'
  | 'inactivity_timeout'
  | 'max_duration'
  | 'error';

export function mapEndReasonCategory(endReason: CallEndReason): CallEndCategory {
  switch (endReason) {
    case 'caller_ended':
    case 'transport_closed':
      return 'caller_hangup';
    case 'closing_clear_goodbye':
    case 'closing_silence_timeout':
      return 'agent_goodbye';
    case 'inactivity_timeout':
      return 'inactivity_timeout';
    case 'max_duration':
      return 'max_duration';
    case 'connection_lost':
    case 'server_restart':
    case 'in_progress':
    case 'gemini_closed':
    case 'error':
    default:
      return 'error';
  }
}

const ENGLISH_SHORT_STEP_QUESTION: Record<IntakeFieldKey, string> = {
  greeting: 'Hello, how may I help you?',
  name: 'Please tell me your name.',
  age: 'What is your age?',
  phone: 'Please tell me your 10-digit mobile number.',
  service: 'What health problem or checkup do you need the appointment for?',
  doctor: 'Which doctor would you like to consult?',
  date: 'Which date would you prefer for your appointment?',
  time: 'What time slot would you prefer?',
  confirm: 'Is all this information correct?',
};

export { computePcm16Base64Rms, VOICE_AUDIO_RMS_THRESHOLD };

export type LiveConnectFn = (params: LiveConnectParameters) => Promise<Session>;

export interface VoiceAgentSessionOptions {
  transport: AudioTransport;
  repo: ClinicDataStore;
  syncHook: BookingSyncHook;
  syncHub: RealtimeSyncHub;
  config: AppConfig;
  settings: HospitalSettings;
  mode?: CallMode;
  followupTask?: FollowupCallTask | null;
  followupAppointment?: BookingRecord | null;
  /** Optional injectable Live connect function for deterministic tests. */
  liveConnectFn?: LiveConnectFn;
  /** Optional 3-second waiting watchdog override (defaults to 3000ms). */
  waitingWatchdogMs?: number;
  /** Optional caller utterance settle delay override (defaults to 900ms). */
  callerSettleMs?: number;
  /** Optional reference clock for deterministic calendar/weekday resolution in tests. */
  now?: Date;
  /** Marks session as public browser demo mode (emits booking_confirmed & demo_ended events). */
  demoMode?: boolean;
  /** Optional override for maximum call duration in ms (defaults to config.maxCallDurationSeconds * 1000). */
  maxCallDurationMs?: number;
  /** Optional WhatsApp notification service (outbound confirmation & opt-out only). */
  whatsappService?: WhatsAppService | null;
  /** Optional callback invoked once session stops cleanly. */
  onStopped?: () => void;
}

const CALLER_UTTERANCE_SETTLE_MS = 900;
const MAX_RECOVERY_ATTEMPTS_PER_TURN = 3;
const VOICE_AUDIO_NOTIFY_THROTTLE_MS = 250;
const TURN_STALL_NUDGE_MS = WAITING_FOR_AGENT_WATCHDOG_MS;
const MAX_RESUMPTION_RECONNECTS = 3;
const PENDING_RECOVERY_FLUSH_MS = 250;
const INTERRUPTED_RECOVERY_GRACE_MS = 260;
const MODEL_REPLY_START_ECHO_GUARD_MS = 1_400;
const TOOL_BRIDGING_DELAY_MS = 1_400;
const MAX_STEP_REASK_FAILURES = 2;
const MAX_PHONE_ASKS_PER_CALL = 2;
const MAX_NAME_ASKS_PER_CALL = 2;
const MAX_CONFIRM_STEPS_PER_CALL = 2;
const MAX_SAVE_BOOKING_ATTEMPTS_PER_INTENT = 2;
const STALE_EMPTY_TURN_COMPLETE_GUARD_MS = 1_800;
const EMPTY_RECOVERY_WATCHDOG_MS = 1_800;

/**
 * Strips leaked non-Devanagari foreign scripts (Arabic/Urdu and Bengali Unicode blocks)
 * from outbound agent text so Hindi transcripts & replies stay cleanly Devanagari.
 */
function stripForeignScriptLeaks(rawText: string): string {
  return String(rawText || '')
    .replace(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF\u0980-\u09FF]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const FIELD_DESCRIPTIONS: Record<IntakeFieldKey, string> = {
  greeting: 'how you can assist them today',
  name: "the caller's full name",
  age: "the caller's age (in second person: Aapki umar kitni hai?)",
  phone: 'their 10-digit mobile number',
  service: 'which health concern or service they need an appointment for',
  doctor: 'which matched doctor they want to book with',
  date: 'their preferred appointment date',
  time: 'their preferred appointment time',
  confirm: 'whether the full appointment summary is correct',
};

/**
 * Fresh voice session layer built for `gemini-3.8-live`.
 *
 * Design principles:
 * - Single Live API session from start to finish with FULL conversation history
 *   (zero compaction, zero history trimming, zero prompt compression).
 * - Native `sessionResumption` handle tracking so 15+ min calls seamlessly survive
 *   Live API connection lifetime limits without losing context or repeating the greeting.
 * - Patient Hindi VAD (`END_SENSITIVITY_LOW`, 1150ms silence duration) + noise-safe
 *   sustained-speech barge-in so breathing pauses never cut off the caller and
 *   background noise never pauses agent playback.
 * - Fresh live tool execution on every lookup (zero stale tool-result caching).
 * - All untouched server-side state machine & safety guards wired end-to-end.
 */
export class VoiceAgentSession {
  readonly sessionId = `CALL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  private readonly transport: AudioTransport;
  private readonly repo: ClinicDataStore;
  private readonly syncHook: BookingSyncHook;
  private readonly syncHub: RealtimeSyncHub;
  private readonly config: AppConfig;
  private readonly mode: CallMode;
  private readonly followupTask: FollowupCallTask | null;
  private readonly followupAppointment: BookingRecord | null;
  private readonly liveConnectFn: LiveConnectFn | null;
  private readonly waitingWatchdogMs: number;
  private readonly callerSettleMs: number;
  private readonly referenceNow: Date | null;
  private readonly isDemoMode: boolean;
  private readonly maxCallDurationMs: number;
  private readonly maxCallDurationLimitSource:
    | 'demo_limit'
    | 'session_override'
    | 'config_max_call_duration_seconds';
  private maxDurationWrapUpTriggered = false;
  private appointmentIdSpoken = false;
  private readonly whatsappService: WhatsAppService | null;
  private readonly onStopped?: () => void;
  private lastCallerSpeechEndedAt = 0;

  private readonly controller: ConversationController;
  private readonly startedAt = new Date().toISOString();
  private readonly startedAtMs = Date.now();
  private readonly usageTracker = new SessionUsageTracker();
  private readonly latency: SessionLatencyTracker;
  private readonly collectedState: CallCollectedState;
  private readonly fullHistory = new FullConversationHistory();
  private readonly pauseTracker = new CallerPauseTracker();

  private settings: HospitalSettings;
  private activeDoctors: DoctorRecord[] = [];
  private liveSession: Session | null = null;
  private liveSessionCount = 0;
  private resumptionHandle: string | null = null;
  private resumptionReconnectCount = 0;
  private isResuming = false;

  private transcript: TranscriptEntry[] = [];
  private savedBooking: BookingRecord | null = null;
  private foundBookings: BookingRecord[] = [];
  private isSlotConflictTurn = false;
  private slotConflictActive = false;
  private callerLanguage: CallerLanguagePreference = 'hindi';
  private allowRepeatExplainThisTurn = false;
  private matchedBookingId: string | null = null;
  private recentCallerUtterances: string[] = [];
  private summarySpokenForCurrentState = false;
  private nonYesConfirmAttempts = 0;
  private finalBookingConfirmationSpoken = false;
  private callbackOffered = false;
  private callbackAgreed = false;
  private alternativeDoctorOffered = false;
  private recordingObjection = false;
  private recordingObjectionNote: string | null = null;
  private whatsappObjection = false;
  private emergencyDetected = false;
  private emergencyCategory: EmergencyCategory | null = null;
  private emergencyPhrase: string | null = null;
  private emergencyTurnActive = false;
  private emergencyGuidanceSpoken = false;
  private emergencyGuidanceSpokenAt: string | null = null;
  private emergencyGuidanceAudioDelivered = false;
  private emergencyAwaitingInformReply = false;
  private emergencyHospitalInformConfirmed = false;
  private emergencyTemplateEmittedThisTurn = false;
  private emergencyLastTemplateLine = '';
  private pendingSuggestedOpenDate: string | null = null;
  // Location help state (Prompt 3 of 3)
  private locationSentThisCall = false;
  private locationStage:
    | 'none'
    | 'oral_explained'
    | 'awaiting_consent'
    | 'awaiting_phone'
    | 'sent'
    | 'declined' = 'none';
  private locationTurnActive = false;
  private savedLocationResumeStep: IntakeFieldKey | null = null;
  private readonly phoneReadbackPromptCount = new Map<string, number>();
  private readonly stepReaskFailures = new Map<IntakeFieldKey, number>();
  private saveBookingConfirmBlockCount = 0;
  private saveBookingAttemptsForIntent = 0;
  private saveBookingTotalAttempts = 0;
  private saveBookingIntentSignature = '';
  private saveBookingBlockedConflict = false;
  private doubleBookingExisting: ExistingBookingSummaryForSpeech | null = null;
  private cancelledBookingId: string | null = null;
  private cancelOrRescheduleCompleted = false;
  private phoneAskCount = 0;
  private partialPhoneStitchAsked = false;
  private emptyReplyCount = 0;
  private consecutiveEmptyRepliesThisTurn = 0;
  private maxTurnGapMs = 0;
  private fillerCount = 0;
  private recoveryCount = 0;
  private nameAskCount = 0;
  private confirmStepCount = 0;
  private guardBlockCount = 0;
  private pastDateRejectedOnce = false;
  private nightTimeRejectedOnce = false;

  private activeCallerDraftId: string | null = null;
  private activeCallerDraft = '';
  private evaluatedCallerDraftLength = 0;
  private callerDraftSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private bufferedCallerSpeechDuringPlayback = '';

  private activeAgentDraftId: string | null = null;
  private activeAgentDraft = '';
  private currentTurnHadAudio = false;
  private agentAudioActuallyPlaying = false;
  private currentTurnInterruptedByServer = false;
  private suppressCurrentTurnUntilComplete = false;
  private suppressTailOnlyUntilComplete = false;
  private pendingRecoveryTrigger: {
    reason: string;
    replacement?: string;
  } | null = null;
  private pendingRecoveryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private interruptedRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private ignoreStaleEmptyTurnCompleteUntilMs = 0;
  private verifiedBargeInActiveThisTurn = false;
  private agentEchoGuardUntilMs = 0;
  private awaitingModelReplyGuardUntilMs = 0;
  private recoveryAttemptsThisTurn = 0;
  private stallNudgesThisTurn = 0;

  private pendingToolCallInFlight = false;
  private pendingSaveFallbackInFlight = false;
  private awaitingPostToolAudio = false;
  private bridgingTimer: ReturnType<typeof setTimeout> | null = null;
  private turnStallTimer: ReturnType<typeof setTimeout> | null = null;
  private confirmSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAudioActivityNotifyAt = 0;

  private unsubscribeDoctors: (() => void) | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private stopped = false;
  private callLogPersisted = false;

  constructor(options: VoiceAgentSessionOptions) {
    this.transport = options.transport;
    this.repo = options.repo;
    this.syncHook = options.syncHook;
    this.syncHub = options.syncHub;
    this.config = options.config;
    this.settings = options.settings;
    this.mode = options.mode ?? 'inbound';
    this.followupTask = options.followupTask ?? null;
    this.followupAppointment = options.followupAppointment ?? null;
    this.liveConnectFn = options.liveConnectFn ?? null;
    this.waitingWatchdogMs =
      options.waitingWatchdogMs ?? WAITING_FOR_AGENT_WATCHDOG_MS;
    this.callerSettleMs = options.callerSettleMs ?? CALLER_UTTERANCE_SETTLE_MS;
    this.referenceNow = options.now ?? null;
    this.isDemoMode = Boolean(options.demoMode);
    this.maxCallDurationMs =
      options.maxCallDurationMs ?? this.config.maxCallDurationSeconds * 1000;
    this.maxCallDurationLimitSource = this.isDemoMode
      ? 'demo_limit'
      : options.maxCallDurationMs !== undefined
        ? 'session_override'
        : 'config_max_call_duration_seconds';
    this.whatsappService = options.whatsappService ?? null;
    this.onStopped = options.onStopped;

    this.latency = new SessionLatencyTracker(this.sessionId, (line) =>
      console.info(line)
    );

    this.collectedState = new CallCollectedState(
      this.mode === 'followup' && this.followupTask
        ? {
            intent: 'followup',
            name: this.followupTask.patient_name,
            phone: this.followupTask.patient_phone,
            service: this.followupTask.service_or_problem,
            doctor_name: this.followupTask.doctor_name,
            date: this.followupTask.appointment_date,
            time: this.followupTask.appointment_time,
          }
        : undefined
    );

    if (this.mode === 'followup' && this.followupTask) {
      this.matchedBookingId = this.followupTask.appointment_id;
    }

    this.controller = new ConversationController(
      {
        onStateChange: (nextState) => {
          if (nextState === 'AGENT_SPEAKING') {
            this.pauseTracker.resetBargeIn();
          } else {
            this.agentAudioActuallyPlaying = false;
          }
        },
        onSilenceAction: (action) => this.handleSilenceAction(action),
        onWatchdogTimeout: (action) => this.handleWatchdogTimeout(action),
        onMaxDurationWrapUp: (action) => this.handleMaxDurationWrapUp(action),
        onOffTopicRedirect: (action) => this.handleOffTopicRedirect(action),
        onWatchdogLog: (msg) =>
          console.info(`[VoiceSession ${this.sessionId}] ${msg}`),
        onAutoEndCall: (reason, endReasonCode) => {
          void this.handleAutoEndCall(reason, endReasonCode);
        },
      },
      {
        inactivityTimeoutMs: this.config.inactivityTimeoutSeconds * 1000,
        zeroHumanInteractionTimeoutMs: this.config.inactivityTimeoutSeconds * 1000,
        noAnswerHardTimeoutMs: NO_ANSWER_HARD_TIMEOUT_MS,
        maxCallDurationMs: this.maxCallDurationMs,
        mode: this.mode,
      }
    );

    this.syncControllerGuardContext();
  }

  getModelName(): string {
    return (
      this.config.voiceModel ||
      this.config.geminiLiveModel ||
      DEFAULT_VOICE_MODEL
    ).trim();
  }

  getVoiceName(): string {
    return (this.config.geminiLiveVoice || DEFAULT_VOICE_NAME).trim();
  }

  getFullHistory(): readonly ReturnType<FullConversationHistory['getAll']>[number][] {
    return this.fullHistory.getAll();
  }

  getLiveSessionOpenCount(): number {
    return this.liveSessionCount;
  }

  getCollectedDetails(): CollectedDetails {
    return this.collectedState.getDetails();
  }

  getSavedBooking(): BookingRecord | null {
    return this.savedBooking;
  }

  getLatencyHistory() {
    return this.latency.getHistory();
  }

  getUsageSummary() {
    return this.usageTracker.finalize(this.config.geminiPricing);
  }

  async start(): Promise<void> {
    if (this.stopped) return;

    const model = this.getModelName();
    const voice = this.getVoiceName();

    if (
      !this.liveConnectFn &&
      (!this.config.geminiApiKey ||
        this.config.geminiApiKey === 'MY_GEMINI_API_KEY')
    ) {
      this.transport.sendEvent({
        type: 'error',
        message:
          'GEMINI_API_KEY is missing. Set a valid Gemini API key before starting a voice call.',
      });
      await this.stop('Missing GEMINI_API_KEY', 'error');
      return;
    }

    try {
      // Load fresh hospital settings and active doctors from DB at every call start
      const [freshSettings, doctors] = await Promise.all([
        this.repo.getSettings(),
        this.repo.listDoctors({ activeOnly: true }),
      ]);
      this.settings = freshSettings;
      this.activeDoctors = doctors;
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Failed loading settings/doctors:`,
        err
      );
    }

    const hospitalName = getSpokenHospitalName(this.settings);

    console.info(
      `[VoiceSession ${this.sessionId}] Session start | model=${model} | voice=${voice} | hospital="${hospitalName}" | mode=${this.mode} | history=FULL (no compaction) | vad=LOW/${HINDI_PATIENT_SILENCE_DURATION_MS}ms | sessionResumption=ON | max_duration_s=${Math.round(this.maxCallDurationMs / 1000)} | limit_source=${this.maxCallDurationLimitSource} | inactivity_s=${this.config.inactivityTimeoutSeconds}`
    );

    this.unsubscribeDoctors = this.syncHub.onDoctorsChanged((docs) => {
      this.activeDoctors = docs.filter((d) => d.active);
    });
    this.unsubscribeSettings = this.syncHub.onSettingsChanged((nextSettings) => {
      this.settings = nextSettings;
      this.syncControllerGuardContext();
    });

    this.bindTransportEvents();
    this.syncControllerGuardContext();

    this.syncHub.notifyCallStarted(this.buildActiveCallSnapshot());
    this.syncActiveCallLogInBackground();

    try {
      await this.openLiveSession(false);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to connect to Gemini Live';
      console.error(
        `[VoiceSession ${this.sessionId}] Live connect error (${model}):`,
        err
      );
      this.emitPoliteClosingAndHangup(
        `Could not connect to ${model}: ${msg}`,
        'error'
      );
      await this.stop(`Live connect failed: ${msg}`, 'error');
      return;
    }

    // If Gemini Live closed during connect (e.g. 1007, quota, network), stop already ran cleanly.
    if (this.stopped || !this.liveSession) {
      return;
    }

    this.transport.sendEvent({
      type: 'ready',
      sessionId: this.sessionId,
      model,
      voice,
      hospitalName,
      mode: this.mode,
      followupId: this.followupTask?.id ?? null,
    });
    this.transport.sendEvent({
      type: 'details',
      details: this.collectedState.getDetails(),
    });

    // Speak the opening greeting strictly ONCE at call start
    this.controller.beginInitialGreeting();
    this.triggerOpeningGreeting();
  }

  private async openLiveSession(isResume: boolean): Promise<void> {
    const model = this.getModelName();
    const voice = this.getVoiceName();

    const systemInstruction =
      this.mode === 'followup' && this.followupTask
        ? buildFollowupSystemInstruction(
            this.settings,
            this.activeDoctors,
            this.followupTask,
            this.followupAppointment,
            this.getNowDate()
          )
        : buildSystemInstruction(
            this.settings,
            this.activeDoctors,
            this.getNowDate()
          );

    const functionDeclarations = buildAgentFunctionDeclarations(
      this.settings,
      this.mode
    );

    const connectConfig = buildLiveConnectConfig({
      voiceName: voice,
      systemInstruction,
      functionDeclarations,
      resumptionHandle: isResume ? this.resumptionHandle : null,
    });

    const connectFn: LiveConnectFn = this.liveConnectFn
      ? this.liveConnectFn
      : (params) => getLiveAiClient(this.config.geminiApiKey).live.connect(params);

    const sessionNumber = this.liveSessionCount + 1;
    let setupResolve: (() => void) | null = null;
    const resolveSetupOnce = () => {
      if (setupResolve) {
        const fn = setupResolve;
        setupResolve = null;
        fn();
      }
    };
    const setupReadyPromise = new Promise<void>((resolve) => {
      setupResolve = resolve;
    });

    // Declare session holder BEFORE calling connectFn so onclose/onmessage/onerror can NEVER
    // hit a Temporal Dead Zone ReferenceError even if Gemini closes synchronously during connect.
    let liveSessionRef: Session | null = null;
    let closedDuringConnect = false;
    let earlyCloseCode = 0;
    let earlyCloseReason = '';

    const connectedSession = await connectFn({
      model,
      config: connectConfig,
      callbacks: {
        onopen: () => {
          try {
            console.info(
              `[VoiceSession ${this.sessionId}] Gemini Live connected (model=${model}, session=#${sessionNumber}${isResume ? ', resumed=true' : ''})`
            );
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Error inside onopen callback:`,
              err
            );
          }
        },
        onmessage: (message: LiveServerMessage) => {
          try {
            if (message.setupComplete) {
              resolveSetupOnce();
            }
            this.handleGeminiMessage(message);
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Error inside onmessage callback:`,
              err
            );
          }
        },
        onerror: (event) => {
          try {
            console.error(
              `[VoiceSession ${this.sessionId}] Gemini Live error:`,
              event?.message ?? event
            );
            resolveSetupOnce();
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Error inside onerror callback:`,
              err
            );
          }
        },
        onclose: (event) => {
          try {
            const code = event?.code ?? 0;
            const reason = event?.reason ?? '';
            console.info(
              `[VoiceSession ${this.sessionId}] Gemini Live closed (code=${code}${reason ? `, reason=${reason}` : ''})`
            );
            resolveSetupOnce();
            if (!liveSessionRef) {
              closedDuringConnect = true;
              earlyCloseCode = code;
              earlyCloseReason = reason;
              return;
            }
            void this.handleLiveSessionClosed(liveSessionRef, code, reason).catch(
              (err) => {
                console.error(
                  `[VoiceSession ${this.sessionId}] Safe catch in handleLiveSessionClosed:`,
                  err
                );
              }
            );
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Error inside onclose callback:`,
              err
            );
          }
        },
      },
    });

    liveSessionRef = connectedSession;

    if (closedDuringConnect) {
      await this.handleLiveSessionClosed(
        connectedSession,
        earlyCloseCode,
        earlyCloseReason
      );
      return;
    }

    if (this.stopped) {
      try {
        connectedSession.close();
      } catch {
        // Ignore already closed socket
      }
      return;
    }

    this.liveSession = connectedSession;
    this.liveSessionCount = sessionNumber;

    // Wait briefly for setupComplete if emitted asynchronously (max 3s)
    await Promise.race([
      setupReadyPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }

  private buildPoliteTechnicalClosingLine(): string {
    const callback = (this.settings.human_callback_number || '').trim();
    if (callback) {
      return `Maaf kijiye, abhi line mein takneeki samasya aa gayi hai. Kripya ${callback} par call kar lein ya thodi der baad dubara koshish karein. Namaste.`;
    }
    return 'Maaf kijiye, abhi line mein takneeki samasya aa gayi hai. Kripya thodi der baad dubara koshish karein. Namaste.';
  }

  private emitPoliteClosingAndHangup(
    logReason: string,
    endReason: 'gemini_closed' | 'error'
  ): void {
    if (this.stopped) return;
    const politeLine = this.buildPoliteTechnicalClosingLine();
    try {
      const entry: TranscriptEntry = {
        id: `agent-close-${crypto.randomBytes(3).toString('hex')}`,
        speaker: 'agent',
        text: politeLine,
        timestamp: new Date().toISOString(),
      };
      this.transcript.push(entry);
      this.fullHistory.record('agent', politeLine, this.controller.getCurrentField());
      this.transport.sendEvent({ type: 'transcript', entry });
    } catch {
      // Best-effort transcript entry
    }
    try {
      this.transport.sendEvent({
        type: 'auto_hangup',
        reason: endReason,
        message: politeLine,
      });
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Failed sending polite closing event (${logReason}):`,
        err
      );
    }
  }

  private async handleLiveSessionClosed(
    closedSession: Session | null,
    code: number,
    reason: string
  ): Promise<void> {
    try {
      if (this.stopped) return;
      if (closedSession && this.liveSession && this.liveSession !== closedSession) {
        // Stale session closing after a resumption reconnect — ignore safely.
        return;
      }

      // Never attempt resumption on fatal protocol/argument rejection codes (1003/1007/1008)
      const isNonResumableCode = code === 1003 || code === 1007 || code === 1008;

      // If we have a valid sessionResumption handle and the call is still active,
      // transparently resume with FULL history (zero compaction/summarization).
      if (
        !isNonResumableCode &&
        this.resumptionHandle &&
        !this.isResuming &&
        this.resumptionReconnectCount < MAX_RESUMPTION_RECONNECTS
      ) {
        this.isResuming = true;
        this.resumptionReconnectCount += 1;
        console.info(
          `[VoiceSession ${this.sessionId}] Resuming Live session via sessionResumption handle (attempt ${this.resumptionReconnectCount}/${MAX_RESUMPTION_RECONNECTS}, full history preserved)`
        );
        try {
          await this.openLiveSession(true);
          this.isResuming = false;
          return;
        } catch (err) {
          this.isResuming = false;
          console.error(
            `[VoiceSession ${this.sessionId}] Session resumption failed:`,
            err
          );
        }
      }

      const closeSummary = `Gemini Live session closed (code=${code}${reason ? `: ${reason}` : ''})`;
      this.emitPoliteClosingAndHangup(closeSummary, 'gemini_closed');
      await this.stop(closeSummary, 'gemini_closed');
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Fatal error prevented during close handling:`,
        err
      );
      try {
        await this.stop('Gemini Live session closed unexpectedly', 'gemini_closed');
      } catch {
        // Never allow close cleanup to crash the server process
      }
    }
  }

  private triggerOpeningGreeting(): void {
    const greeting =
      this.mode === 'followup' && this.followupTask
        ? `Namaste ${this.followupTask.patient_name} ji, main ${getSpokenHospitalName(this.settings)} se bol rahi hoon. Aapki ${this.followupTask.doctor_name} ke saath ${this.followupTask.appointment_date} ko ${this.followupTask.appointment_time} ki appointment miss ho gayi thi — ummeed hai sab theek hai. Kya main jaan sakti hoon aap kyun nahi aa paaye, aur kya aap ise reschedule karwana chahenge?`
        : buildHospitalGreeting(this.settings);

    this.sendClientContent(
      `The phone call has just connected. Greet the caller ONCE right now in a warm, natural voice using this exact greeting: "${greeting}"`,
      true
    );
  }

  private bindTransportEvents(): void {
    this.transport.onAudioPcm16k((base64Pcm16) => {
      if (this.stopped || !this.liveSession) return;

      const nowMs = Date.now();
      const rms = computePcm16Base64Rms(base64Pcm16);
      // Gate caller mic ONLY when agent audio is genuinely playing out of speakers,
      // a DB tool call is actively running, an interrupted turn is being drained, or
      // inside a brief echo/reply-start window — NEVER mute caller mic during a silent
      // AGENT_SPEAKING state so "हेलो-हेलो" / "क्या हुआ?" ALWAYS reaches Gemini!
      const agentSpeaking =
        this.agentAudioActuallyPlaying ||
        this.pendingToolCallInFlight ||
        this.suppressCurrentTurnUntilComplete ||
        nowMs < this.agentEchoGuardUntilMs ||
        nowMs < this.awaitingModelReplyGuardUntilMs;
      const frame = this.pauseTracker.evaluateFrame(rms, nowMs, agentSpeaking);

      // Noise-safe barge-in: ONLY interrupt agent playback on genuine sustained human speech
      // (threshold 0.072 RMS >= 220ms keeps speaker echo from cutting off agent sentences)
      if (frame.shouldBargeIn) {
        console.info(
          `[VoiceSession ${this.sessionId}] Verified caller speech barge-in detected (rms=${rms.toFixed(3)})`
        );
        this.verifiedBargeInActiveThisTurn = true;
        this.agentAudioActuallyPlaying = false;
        this.clearBridgingTimer();
        this.clearTurnStallTimer();
        this.clearInterruptedRecoveryTimer();
        this.transport.sendEvent({ type: 'interrupted' });
        this.controller.onAgentPlaybackDone(
          this.controller.getCurrentResponseId(),
          this.bufferedCallerSpeechDuringPlayback
        );
        this.bufferedCallerSpeechDuringPlayback = '';
        this.controller.onCallerActivity('audio_vad');
      }

      // For browser WebSocket transport, AdaptiveSpeechVad in pcmAudioEngine.ts already
      // filters fan/AC/traffic/room noise and emits onCallerSpeechStart/End only for human
      // voiceband speech. Never let raw 0.018 RMS ambient noise reset timers or trap CALLER_SPEAKING.
      if (this.transport.transportType !== 'browser-ws') {
        if (frame.speechActive && !agentSpeaking) {
          if (nowMs - this.lastAudioActivityNotifyAt >= VOICE_AUDIO_NOTIFY_THROTTLE_MS) {
            this.lastAudioActivityNotifyAt = nowMs;
            this.controller.onCallerActivity('audio_vad');
          }
        } else if (
          frame.shouldFinalizeCallerTurn &&
          !agentSpeaking &&
          this.controller.getState() === 'CALLER_SPEAKING'
        ) {
          this.lastCallerSpeechEndedAt = nowMs;
          this.scheduleCallerDraftSettle(this.callerSettleMs);
        }
      }

      if (frame.shouldForwardAudioToModel) {
        try {
          this.liveSession.sendRealtimeInput({
            audio: {
              data: base64Pcm16,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } catch (err) {
          console.error(
            `[VoiceSession ${this.sessionId}] sendRealtimeInput error:`,
            err
          );
        }
      }
    });

    this.transport.onCallerSpeechStart(() => {
      if (this.stopped) return;
      const nowMs = Date.now();
      if (
        this.controller.getState() === 'AGENT_SPEAKING' &&
        !this.agentAudioActuallyPlaying &&
        !this.pendingToolCallInFlight &&
        !this.suppressCurrentTurnUntilComplete &&
        nowMs >= this.agentEchoGuardUntilMs &&
        nowMs >= this.awaitingModelReplyGuardUntilMs
      ) {
        this.awaitingPostToolAudio = false;
        this.clearTurnStallTimer();
        this.controller.releaseSilentAgentSpeakingForCaller();
      }
      if (this.controller.getState() !== 'AGENT_SPEAKING') {
        this.controller.onCallerActivity('audio_vad');
      }
    });

    this.transport.onCallerSpeechEnd(() => {
      if (this.stopped) return;
      this.lastCallerSpeechEndedAt = Date.now();
      if (this.controller.getState() === 'CALLER_SPEAKING') {
        // Respect patient Hindi pause window before marking caller turn complete
        this.scheduleCallerDraftSettle(this.callerSettleMs);
      }
    });

    this.transport.onAgentPlaybackDone(() => {
      if (this.stopped) return;
      this.agentAudioActuallyPlaying = false;
      this.agentEchoGuardUntilMs = Date.now() + AGENT_POST_PLAYBACK_ECHO_GUARD_MS;
      const buffered = this.bufferedCallerSpeechDuringPlayback.trim();
      this.bufferedCallerSpeechDuringPlayback = '';

      const outcome = this.controller.onAgentPlaybackDone(
        this.controller.getCurrentResponseId(),
        buffered
      );

      if (outcome.action === 'handle_buffered_speech' && outcome.bufferedText) {
        const text = outcome.bufferedText.trim();
        if (text) {
          const entryId = `caller-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const nowIso = new Date().toISOString();
          const bufferedEntry: TranscriptEntry = {
            id: entryId,
            speaker: 'caller',
            text,
            timestamp: nowIso,
          };
          this.transcript.push(bufferedEntry);
          this.fullHistory.record('caller', text, this.controller.getCurrentField(), nowIso);
          this.transport.sendEvent({ type: 'transcript', entry: bufferedEntry });
          this.syncActiveCallLogInBackground();
          this.processSettledCallerUtterance(text);
        }
      } else if (outcome.action === 'end_call_immediately') {
        void this.handleAutoEndCall(outcome.reason, outcome.endReasonCode);
      }
    });

    this.transport.onEndCall(() => {
      void this.stop('Caller ended the call', 'caller_ended');
    });

    this.transport.onClose((reason, info) => {
      const endReason: CallEndReason = info?.abnormal
        ? 'connection_lost'
        : 'transport_closed';
      void this.stop(
        reason ||
          (info?.abnormal
            ? 'Connection closed unexpectedly'
            : 'Transport closed'),
        endReason
      );
    });
  }

  private handleGeminiMessage(message: LiveServerMessage): void {
    if (this.stopped) return;

    // 1. Track real token usage & ₹ cost via untouched SessionUsageTracker
    if (message.usageMetadata) {
      this.usageTracker.recordUsageMetadata(message.usageMetadata);
      const promptTotal =
        (message.usageMetadata.promptTokenCount ?? 0) ||
        (message.usageMetadata.promptTokensDetails ?? []).reduce(
          (acc, d) => acc + (d.tokenCount ?? 0),
          0
        );
      if (promptTotal > 0) {
        this.latency.recordContextTokens(promptTotal);
      }
    }

    // 2. Track native sessionResumption handle for seamless 15+ min calls (full history!)
    if (message.sessionResumptionUpdate) {
      const { newHandle, resumable } = message.sessionResumptionUpdate;
      if (newHandle && resumable !== false) {
        this.resumptionHandle = newHandle;
      }
    }

    // 3. Proactive GoAway handling: prepare seamless resumption using the saved handle
    if (message.goAway) {
      console.info(
        `[VoiceSession ${this.sessionId}] Received GoAway (timeLeft=${message.goAway.timeLeft ?? 'unknown'}, has_handle=${String(Boolean(this.resumptionHandle))}, reconnects=${this.resumptionReconnectCount}/${MAX_RESUMPTION_RECONNECTS}), will resume seamlessly via sessionResumption handle`
      );
    }

    const sc = message.serverContent;

    // 4a. Caller input transcription (ASR) — ingest BEFORE eager flush so same-packet
    //     final caller words are captured prior to Gemini output validation.
    if (sc?.inputTranscription?.text) {
      this.handleInputTranscriptionChunk(sc.inputTranscription.text);
    }

    // 4b. Eagerly flush any pending caller draft BEFORE processing Gemini tool calls,
    //     outputTranscription, or modelTurn audio so collectedState & currentField NEVER
    //     lag behind fast gemini-3.8-live replies (fixes mid-sentence out_of_order_step cutoffs!).
    const hasIncomingModelAudio = (sc?.modelTurn?.parts ?? []).some(
      (part) =>
        Boolean(part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/'))
    );
    const modelOutputStarting = Boolean(
      message.toolCall?.functionCalls?.length ||
        sc?.outputTranscription?.text ||
        hasIncomingModelAudio
    );
    if (modelOutputStarting && this.activeCallerDraft.trim()) {
      if (this.callerDraftSettleTimer) {
        clearTimeout(this.callerDraftSettleTimer);
        this.callerDraftSettleTimer = null;
      }
      this.flushCallerDraft();
    }

    // If caller explicitly asked to repeat or translate ("मुझे जरा हिंदी में बताइए", "क्या?", "हेलो"),
    // allow Gemini to re-state the previous answer cleanly without cross_turn_repeat_guard cutting it off!
    if (
      modelOutputStarting &&
      this.allowRepeatExplainThisTurn &&
      !this.suppressCurrentTurnUntilComplete
    ) {
      this.allowRepeatExplainThisTurn = false;
      this.controller.beginRecoveryTurn();
    }

    // 4c. Live tool calls — execute fresh against DB every single time (NO stale cache!)
    if (message.toolCall?.functionCalls?.length) {
      void this.handleToolCalls(message.toolCall.functionCalls);
    }

    if (!sc) return;

    // 6. Server-side interruption notice
    if (sc.interrupted) {
      if (this.suppressCurrentTurnUntilComplete) {
        this.flushPendingGuardRecovery();
        return;
      }
      this.currentTurnInterruptedByServer = true;
      if (this.verifiedBargeInActiveThisTurn) {
        // Genuine caller barge-in: stop playback cleanly and let the caller speak
        this.agentAudioActuallyPlaying = false;
        this.transport.sendEvent({ type: 'interrupted' });
        this.discardAgentDraft();
        this.currentTurnHadAudio = false;
        this.currentTurnInterruptedByServer = false;
        this.verifiedBargeInActiveThisTurn = false;
        return;
      }
      // Stray server interruption without verified caller barge-in:
      // Gemini Live often emits `interrupted: true` WITHOUT `turnComplete: true`.
      // Arm a short grace timer so any mid-sentence cutoff ("आपकी उम्र", "आपका 10 डिजिट")
      // automatically recovers and completes the sentence cleanly!
      console.warn(
        `[VoiceSession ${this.sessionId}] server_interrupted_mid_generation | call_id=${this.sessionId} | source=gemini_interrupted_signal | step=${this.controller.getCurrentField()} | had_audio=${String(this.currentTurnHadAudio)} | turn_complete=${String(Boolean(sc.turnComplete))}`
      );
      if (!sc.turnComplete) {
        this.armInterruptedRecoveryTimer();
      }
    }

    // If this turn was suppressed by an outbound guard, drop all remaining audio/text
    // chunks cleanly until its turnComplete arrives, then launch recovery on a clean boundary.
    if (this.suppressCurrentTurnUntilComplete) {
      if (sc.turnComplete) {
        this.flushPendingGuardRecovery();
      }
      return;
    }

    // If only the repeated 2nd/3rd sentence tail was clipped by intra_turn_repeat_guard,
    // drop remaining tail chunks WITHOUT interrupting playback of the clean 1st sentence!
    if (this.suppressTailOnlyUntilComplete) {
      if (sc.turnComplete) {
        this.suppressTailOnlyUntilComplete = false;
        this.handleGeminiTurnComplete();
      }
      return;
    }

    // 7. Agent output transcription (guarded mid-stream by ConversationController & OutboundSpeechGuard)
    if (sc.outputTranscription?.text) {
      this.handleOutputTranscriptionChunk(sc.outputTranscription.text);
      if (this.suppressCurrentTurnUntilComplete) {
        if (sc.turnComplete) {
          this.flushPendingGuardRecovery();
        }
        return;
      }
      if (this.suppressTailOnlyUntilComplete) {
        if (sc.turnComplete) {
          this.suppressTailOnlyUntilComplete = false;
          this.handleGeminiTurnComplete();
        }
        return;
      }
    }

    // 8. Agent 24kHz PCM audio output
    const parts = sc.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inline = part.inlineData;
      if (inline?.data && inline.mimeType?.startsWith('audio/')) {
        const gate = this.controller.shouldForwardModelAudio();
        if (!gate.allowed) continue;

        if (!this.currentTurnHadAudio) {
          this.currentTurnHadAudio = true;
          this.awaitingPostToolAudio = false;
          this.stallNudgesThisTurn = 0;
          this.clearBridgingTimer();
          this.clearTurnStallTimer();
          this.clearInterruptedRecoveryTimer();
          this.latency.markFirstModelAudio();
          if (this.emergencyTurnActive && !this.emergencyGuidanceAudioDelivered) {
            this.emergencyGuidanceAudioDelivered = true;
            console.info(
              `[VoiceSession ${this.sessionId}] emergency_guidance_audio_delivered=true | call_id=${this.sessionId} | timestamp=${new Date().toISOString()} | category=${this.emergencyCategory || 'general_emergency'}`
            );
          }
        }
        this.agentAudioActuallyPlaying = true;
        this.transport.sendAudioPcm24k(inline.data);
      }
    }

    // 9. Turn complete — completeness check, deduplication, latency flush, recovery if cut off
    if (sc.turnComplete) {
      this.handleGeminiTurnComplete();
    }
  }

  private handleInputTranscriptionChunk(chunk: string): void {
    if (!chunk || !chunk.trim()) return;

    // If agent audio is genuinely playing (or tool/suppression in progress), buffer caller speech
    // until playback finishes. If controller is silently in AGENT_SPEAKING with NO audio playing,
    // immediately release it on genuine caller speech ("हेलो-हेलो", "क्या हुआ?") so the call never freezes!
    if (this.controller.getState() === 'AGENT_SPEAKING') {
      if (
        this.agentAudioActuallyPlaying ||
        this.pendingToolCallInFlight ||
        this.suppressCurrentTurnUntilComplete
      ) {
        this.bufferedCallerSpeechDuringPlayback = joinTranscriptionChunk(
          this.bufferedCallerSpeechDuringPlayback,
          chunk
        );
        if (hasNonNoiseSpeechContent(this.bufferedCallerSpeechDuringPlayback)) {
          this.controller.onCallerActivity('partial_transcript');
        }
        return;
      }

      if (!hasNonNoiseSpeechContent(chunk)) {
        return;
      }
      this.awaitingPostToolAudio = false;
      this.clearBridgingTimer();
      this.clearTurnStallTimer();
      this.clearInterruptedRecoveryTimer();
      this.controller.releaseSilentAgentSpeakingForCaller();
    }

    // Note: do NOT clear interruptedRecoveryTimer on raw ASR chunks — stray echo/noise
    // chunks would otherwise cancel recovery and leave the agent silent mid-sentence!
    // Timer is cleared inside processSettledCallerUtterance ONLY for verified meaningful speech.

    if (!this.activeCallerDraftId) {
      this.activeCallerDraftId = `caller-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      this.activeCallerDraft = joinTranscriptionChunk('', chunk);
      this.evaluatedCallerDraftLength = 0;
    } else {
      this.activeCallerDraft = joinTranscriptionChunk(this.activeCallerDraft, chunk);
    }

    // Only notify caller activity when the accumulated draft actually contains real
    // spoken words — NEVER on `[noise]`, `(music)`, `(breathing)`, `uh`, or `hmm`!
    if (hasNonNoiseSpeechContent(this.activeCallerDraft)) {
      this.controller.onCallerActivity('partial_transcript');
    }

    if (this.activeCallerDraft.trim()) {
      this.transport.sendEvent({
        type: 'transcript',
        entry: {
          id: this.activeCallerDraftId,
          speaker: 'caller',
          text: this.activeCallerDraft.trim(),
          timestamp: new Date().toISOString(),
        },
      });
    }

    this.scheduleCallerDraftSettle(this.callerSettleMs);
  }

  private scheduleCallerDraftSettle(delayMs: number): void {
    if (this.callerDraftSettleTimer) {
      clearTimeout(this.callerDraftSettleTimer);
    }
    this.callerDraftSettleTimer = setTimeout(() => {
      this.callerDraftSettleTimer = null;
      this.flushCallerDraft();
    }, delayMs);
  }

  private discardAgentDraft(): void {
    const droppedId = this.activeAgentDraftId;
    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;
    if (droppedId) {
      this.transport.sendEvent({ type: 'transcript_remove', id: droppedId });
    }
  }

  private flushCallerDraft(): void {
    const draft = this.activeCallerDraft.trim();
    if (!draft) {
      if (this.activeCallerDraftId) {
        this.transport.sendEvent({ type: 'transcript_remove', id: this.activeCallerDraftId });
        this.activeCallerDraftId = null;
      }
      this.activeCallerDraft = '';
      if (this.controller.getState() === 'CALLER_SPEAKING') {
        this.controller.onNonMeaningfulSpeechEnded(true);
      }
      return;
    }
    if (draft.length <= this.evaluatedCallerDraftLength) return;

    this.evaluatedCallerDraftLength = draft.length;
    const entryId =
      this.activeCallerDraftId ||
      `caller-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nowIso = new Date().toISOString();

    const finalEntry: TranscriptEntry = {
      id: entryId,
      speaker: 'caller',
      text: draft,
      timestamp: nowIso,
    };
    this.transcript.push(finalEntry);
    this.fullHistory.record('caller', draft, this.controller.getCurrentField(), nowIso);
    this.transport.sendEvent({ type: 'transcript', entry: finalEntry });
    this.syncActiveCallLogInBackground();

    this.activeCallerDraftId = null;
    this.activeCallerDraft = '';
    this.evaluatedCallerDraftLength = 0;

    this.processSettledCallerUtterance(draft);
  }

  private getNowDate(): Date {
    return this.referenceNow ?? new Date();
  }

  private processSettledCallerUtterance(utterance: string): void {
    const preField = this.controller.getCurrentField();
    this.callerLanguage = detectCallerLanguage(utterance, this.callerLanguage);
    const isRepeatOrTranslate = isCallerRepeatOrLanguageRequest(utterance);
    this.recentCallerUtterances = [...this.recentCallerUtterances.slice(-4), utterance];

    // If caller objects to call recording, note & flag it for the call log and continue helping without arguing
    if (isCallerRecordingObjection(utterance)) {
      this.recordingObjection = true;
      if (!this.recordingObjectionNote) {
        this.recordingObjectionNote = utterance.trim().slice(0, 200);
      }
      console.info(
        `[VoiceSession ${this.sessionId}] Caller objected to recording — flagged in call log`
      );
    }

    // If caller objects to WhatsApp messages, mark opted out and never send
    if (isCallerWhatsAppObjection(utterance)) {
      this.whatsappObjection = true;
      const phoneNow = this.collectedState.getDetails().phone;
      if (phoneNow && this.whatsappService && !this.isDemoMode) {
        void this.whatsappService
          .optOutPhone(phoneNow, 'voice_objection', utterance)
          .catch((err) =>
            console.warn(
              `[VoiceSession ${this.sessionId}] WhatsApp opt-out failed:`,
              err instanceof Error ? err.message : err
            )
          );
      }
      console.info(
        `[VoiceSession ${this.sessionId}] Caller objected to WhatsApp messages — opted out`
      );
    }

    // EMERGENCY DETECTION (Prompt 2): runs FIRST at any point in the call (even mid-booking)
    // Checks current utterance AND (before an emergency is already active) the joined last 2
    // utterances so split chest-pain phrases never slip through without re-triggering on follow-up replies.
    const currentEmergencyMatch = detectEmergency(utterance);
    const emergencyMatch =
      currentEmergencyMatch.detected
        ? currentEmergencyMatch
        : !this.emergencyDetected &&
            !this.emergencyAwaitingInformReply &&
            this.recentCallerUtterances.length >= 2
          ? detectEmergency(this.recentCallerUtterances.slice(-2).join(' '))
          : currentEmergencyMatch;
    if (emergencyMatch.detected) {
      this.emergencyDetected = true;
      if (!this.emergencyCategory) {
        this.emergencyCategory = emergencyMatch.category;
        this.emergencyPhrase = emergencyMatch.matchedPhrase;
      }
      this.emergencyTurnActive = true;
      this.emergencyAwaitingInformReply = true;
      this.syncControllerGuardContext();
      this.syncActiveCallLogInBackground();

      console.warn(
        `[VoiceSession ${this.sessionId}] EMERGENCY DETECTED | category=${emergencyMatch.category} | phrase="${emergencyMatch.matchedPhrase}"`
      );
      this.clearInterruptedRecoveryTimer();
      this.currentTurnInterruptedByServer = false;
      this.recoveryAttemptsThisTurn = 0;
      this.stallNudgesThisTurn = 0;
      this.controller.onCallerActivity('state_update');
      this.emitGuaranteedEmergencyGuidance('emergency_detected', emergencyMatch.category);
      return;
    }

    // Handle follow-up reply right after the emergency 108 guidance asked whether to inform the hospital.
    // Do NOT continue the normal booking flow unless the caller explicitly asks for an appointment!
    if (this.emergencyAwaitingInformReply) {
      const wantsAppointmentExplicitly =
        /(?:appointment|booking|book\s+kar|reschedule|cancel|अपॉइंटमेंट|बुकिंग|बुक\s+कर)/iu.test(
          utterance
        );
      if (wantsAppointmentExplicitly) {
        this.emergencyAwaitingInformReply = false;
        this.emergencyTurnActive = false;
        this.syncControllerGuardContext();
      } else {
        const isEnglish = this.callerLanguage === 'english';
        const isYes =
          /\b(?:haan|han|ha|yes|yeah|yep|ji|please|sure|ok|okay|inform|notify|bata\s*do|bata\s*dijiye|kar\s*do|kar\s*dijiye|soochit)\b|(?:हाँ|हां|जी|बता\s*दो|बता\s*दीजिए|कर\s*दो|कर\s*दीजिए|सूचित)/iu.test(
            utterance
          );
        const isNo =
          /\b(?:nahi|nahin|no|nope|mat|zaroorat\s+nahi|don'?t)\b|(?:नहीं|मत|ज़रूरत\s+नहीं|जरूरत\s+नहीं)/iu.test(
            utterance
          );
        this.emergencyAwaitingInformReply = false;
        this.emergencyTurnActive = true;
        this.controller.onCallerActivity('state_update');
        const emergencyNum = (this.settings.emergencyNumber || '').trim();
        const followUpLine = isYes
          ? (() => {
              this.emergencyHospitalInformConfirmed = true;
              console.info(
                `[VoiceSession ${this.sessionId}] emergency_inform_hospital_confirmed=true | call_id=${this.sessionId} | timestamp=${new Date().toISOString()} | category=${this.emergencyCategory || 'general_emergency'}`
              );
              return isEnglish
                ? emergencyNum
                  ? `Okay, I have noted your request to inform the hospital team immediately. Please call 108 right away or go to the nearest emergency. Our emergency number is ${emergencyNum}. Thank you.`
                  : 'Okay, I have noted your request to inform the hospital team immediately. Please call 108 right away or go to the nearest emergency. Thank you.'
                : emergencyNum
                  ? `जी, मैंने अस्पताल टीम को तुरंत सूचित करने का अनुरोध नोट कर लिया है। कृपया तुरंत 108 पर call करें या सबसे नज़दीकी emergency में जाएं। हमारा emergency number ${emergencyNum} है। धन्यवाद!`
                  : 'जी, मैंने अस्पताल टीम को तुरंत सूचित करने का अनुरोध नोट कर लिया है। कृपया तुरंत 108 पर call करें या सबसे नज़दीकी emergency में जाएं। धन्यवाद!';
            })()
          : isNo
            ? isEnglish
              ? 'Okay. Please call 108 immediately or go to the nearest emergency hospital if needed. Stay safe, thank you.'
              : 'जी ठीक है। ज़रूरत पड़ने पर कृपया तुरंत 108 पर call करें या सबसे नज़दीकी emergency अस्पताल जाएं। धन्यवाद!'
            : buildEmergencyGuidanceLine(
                this.settings.emergencyNumber,
                isEnglish ? 'english' : 'hindi'
              );
        if (!isYes && !isNo) {
          this.emergencyAwaitingInformReply = true;
        }
        this.recordServerTranscriptEntry(
          'agent-emerg-followup',
          followUpLine,
          this.controller.getCurrentField()
        );
        this.emergencyTemplateEmittedThisTurn = true;
        this.emergencyLastTemplateLine = followUpLine;
        this.controller.beginForcedCleanStepLineTurn();
        if (isYes || isNo) {
          this.controller.markWorkCompleteForAutoHangup(
            'Emergency guidance and hospital-inform response completed',
            'closing_clear_goodbye'
          );
        }
        this.sendClientContent(
          `EMERGENCY FOLLOW-UP: Do NOT continue the normal booking flow and give NO medical advice. Speak ONLY this line verbatim: "${followUpLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
    }

    // Reset single-turn emergency bypass on the caller's next non-emergency utterance
    // (preserves emergencyDetected/category on call log AND resumes booking without re-asking captured fields!)
    if (this.emergencyTurnActive) {
      this.emergencyTurnActive = false;
      this.syncControllerGuardContext();
    }

    // Reset single-turn location guard bypass on the next turn
    if (this.locationTurnActive) {
      this.locationTurnActive = false;
      this.syncControllerGuardContext();
    }

    // Handle 5-second post-completion CLOSING state first
    if (this.controller.getState() === 'CLOSING') {
      const closingOutcome = this.controller.onClosingCallerTranscript(utterance);
      if (closingOutcome === 'ignored' || closingOutcome === 'end_call_immediately') {
        return;
      }
    }

    // LOCATION HELP DURING A CALL (Prompt 3 of 3):
    // Reuses Prompt 1 WhatsApp transport, checks settings & coordinates live, asks consent,
    // reuses the existing 10-digit phone hard gate + digit-by-digit readback if phone is missing,
    // sends at most once per call, and returns cleanly to the exact booking step without re-asking fields.
    if (!isCallerWhatsAppObjection(utterance)) {
      const lang: 'hindi' | 'english' =
        this.callerLanguage === 'english' ? 'english' : 'hindi';
      const resumeStep = this.savedLocationResumeStep ?? preField;
      const oralLine = buildOralLocationLine(this.settings, lang);
      const canOfferWaLocation = this.isWhatsAppLocationCapable();

      if (this.locationStage === 'awaiting_consent') {
        if (isLocationConsentNo(utterance)) {
          this.locationStage = 'declined';
          this.locationTurnActive = true;
          this.savedLocationResumeStep = null;
          this.syncControllerGuardContext();
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `LOCATION HELP (DECLINED): Do NOT send any WhatsApp location message. Acknowledge politely and give the oral note briefly ("${oralLine}"), then continue directly at step "${resumeStep}" without re-asking any already-captured booking detail. ${this.getLanguageDirective()}`,
            true
          );
          this.armTurnStallTimer(this.waitingWatchdogMs);
          return;
        }
        if (isLocationConsentYes(utterance)) {
          if (!canOfferWaLocation || this.locationSentThisCall) {
            this.locationStage = 'oral_explained';
            this.locationTurnActive = true;
            this.savedLocationResumeStep = null;
            this.syncControllerGuardContext();
            this.controller.beginForcedCleanStepLineTurn();
            this.sendClientContent(
              `LOCATION HELP (ORAL ONLY): WhatsApp location sending is currently unavailable or already sent. Do NOT promise a WhatsApp message. Explain orally verbatim: "${oralLine}". Then continue directly at step "${resumeStep}" without re-asking captured details. ${this.getLanguageDirective()}`,
              true
            );
            this.armTurnStallTimer(this.waitingWatchdogMs);
            return;
          }

          const currentPhoneDigits = this.collectedState
            .getDetails()
            .phone.replace(/\D/g, '')
            .slice(-10);
          const phoneConfirmed =
            /^[6-9]\d{9}$/.test(currentPhoneDigits) &&
            !this.collectedState.getPendingPhoneReadbackConfirm();

          if (phoneConfirmed) {
            this.savedLocationResumeStep = resumeStep;
            this.locationTurnActive = true;
            this.syncControllerGuardContext();
            void this.executeLocationSendFlow(currentPhoneDigits, resumeStep, lang);
            return;
          }

          // Phone not yet captured/confirmed -> use existing phone hard gate & digit-by-digit readback!
          this.locationStage = 'awaiting_phone';
          this.savedLocationResumeStep = resumeStep;
          this.locationTurnActive = true;
          this.syncControllerGuardContext();
          const askPhoneLine = buildAskPhoneForLocationLine(lang);
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `LOCATION HELP (PHONE REQUIRED): Before sending location on WhatsApp, ask for the caller's 10-digit mobile number verbatim: "${askPhoneLine}". Apply the exact 10-digit phone hard gate and digit-by-digit readback before sending. ${this.getLanguageDirective()}`,
            true
          );
          this.armTurnStallTimer(this.waitingWatchdogMs);
          return;
        }
      }

      const asksPhoneLocation = isLocationPhoneRequest(utterance);
      const asksLocation = isLocationQuestion(utterance);
      const unsureAfterOral =
        this.locationStage === 'oral_explained' && isUnsureAfterOralLocation(utterance);

      if (
        this.locationStage !== 'awaiting_phone' &&
        (asksPhoneLocation || asksLocation || unsureAfterOral)
      ) {
        this.savedLocationResumeStep = this.savedLocationResumeStep ?? preField;
        this.locationTurnActive = true;
        this.syncControllerGuardContext();

        const resumePromptLine =
          this.savedLocationResumeStep &&
          this.savedLocationResumeStep !== 'greeting'
            ? this.buildCleanLineForCurrentStep(
                this.savedLocationResumeStep,
                this.collectedState.getDetails()
              )
            : '';

        if (this.locationSentThisCall) {
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `LOCATION HELP (ALREADY SENT ONCE): Do NOT send another WhatsApp location message in this call. Repeat orally briefly: "${oralLine}" and tell the caller the location has already been sent on WhatsApp.${resumePromptLine ? ` Then immediately ask: "${resumePromptLine}".` : ''} Booking step remains "${this.savedLocationResumeStep}" without re-asking captured details. ${this.getLanguageDirective()}`,
            true
          );
          this.armTurnStallTimer(this.waitingWatchdogMs);
          return;
        }

        if (unsureAfterOral) {
          if (canOfferWaLocation) {
            this.locationStage = 'awaiting_consent';
            const consentLine = buildLocationConsentLine(lang);
            this.controller.beginForcedCleanStepLineTurn();
            this.sendClientContent(
              `LOCATION HELP (CONSENT): Caller is still unsure about the location. Ask consent verbatim: "${consentLine}". Do NOT send yet. ${this.getLanguageDirective()}`,
              true
            );
            this.armTurnStallTimer(this.waitingWatchdogMs);
            return;
          }
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `LOCATION HELP (ORAL ONLY): WhatsApp location is disabled or coordinates are missing. Do NOT promise any WhatsApp message. Explain orally verbatim: "${oralLine}${resumePromptLine ? ` ${resumePromptLine}` : ''}". Continue directly at step "${this.savedLocationResumeStep}" without re-asking captured details. ${this.getLanguageDirective()}`,
            true
          );
          this.armTurnStallTimer(this.waitingWatchdogMs);
          return;
        }

        if (asksPhoneLocation) {
          if (canOfferWaLocation) {
            this.locationStage = 'awaiting_consent';
            const consentLine = buildLocationConsentLine(lang);
            this.controller.beginForcedCleanStepLineTurn();
            this.sendClientContent(
              `LOCATION HELP (ORAL + CONSENT): First give the oral location using live settings, then ask consent before sending WhatsApp location. Speak verbatim: "${oralLine} ${consentLine}". Do NOT send yet. ${this.getLanguageDirective()}`,
              true
            );
            this.armTurnStallTimer(this.waitingWatchdogMs);
            return;
          }
          this.locationStage = 'oral_explained';
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `LOCATION HELP (ORAL ONLY): WhatsApp location is disabled or coordinates are missing. Do NOT promise any WhatsApp message. Speak ONLY orally verbatim: "${oralLine}${resumePromptLine ? ` ${resumePromptLine}` : ''}". Continue directly at step "${this.savedLocationResumeStep}" without re-asking captured details. ${this.getLanguageDirective()}`,
            true
          );
          this.armTurnStallTimer(this.waitingWatchdogMs);
          return;
        }

        // First oral location explanation — answer address/landmark from hospital config, then resume exact step!
        this.locationStage = 'oral_explained';
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `LOCATION HELP (ORAL FIRST): Explain the hospital location orally using live settings and immediately resume booking. Speak verbatim: "${oralLine}${resumePromptLine ? ` ${resumePromptLine}` : ''}". Do NOT promise a WhatsApp message yet and do NOT re-ask any already-captured booking detail (booking step remains "${this.savedLocationResumeStep}"). ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
    }

    // If caller was just offered the next open date after a closed day and agrees, accept it immediately!
    let acceptedSuggestedOpenDate = false;
    if (
      this.pendingSuggestedOpenDate &&
      /\b(?:haan|han|ha|ji|yes|yeah|yep|ok|okay|sure|theek|thik|bilkul|de\s+do|de\s+dijiye|book\s+kar\s+do|book\s+kar\s+dijiye|chalega|sahi\s+hai)\b|(?:हाँ|हां|जी|ठीक|बिल्कुल|दे\s+दो|दे\s+दीजिए|बुक\s+कर\s+दो|चलेगा)/iu.test(
        utterance
      ) &&
      !/\b(?:nahi|nahin|no|nope|mat|dusra|doosra)\b|(?:नहीं|नही|मत|दूसरा)/iu.test(
        utterance
      )
    ) {
      const suggested = this.pendingSuggestedOpenDate;
      this.pendingSuggestedOpenDate = null;
      this.collectedState.applyToolPatch(
        { date: suggested },
        { now: this.getNowDate() }
      );
      acceptedSuggestedOpenDate = true;
      const acceptedDetails = this.collectedState.getDetails();
      this.syncControllerGuardContext();
      this.controller.syncDetails(
        acceptedDetails,
        Boolean(this.collectedState.getPendingPhoneReadbackConfirm())
      );
      this.transport.sendEvent({ type: 'details', details: acceptedDetails });
      this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
    }

    // Instant state capture BEFORE any outbound speech guard runs
    // (Devanagari + weekday date resolution, Hindi AM/PM time capture, name question/garble guard,
    //  phone split/word-form capture, doctor confirmation/decline, multi-problem preservation)
    const hadPendingTimeClarification =
      this.collectedState.getPendingTimeClarification() !== null;
    const prevPendingName = this.collectedState.getPendingNameConfirmation();
    const prevPendingPhoneReadback =
      this.collectedState.getPendingPhoneReadbackConfirm();
    const prevPhoneFragment = this.collectedState.getPendingPhoneFragment();
    const prevPhoneFails = this.collectedState.getPhoneFailedAttempts();
    const effectivePreField: IntakeFieldKey =
      this.locationStage === 'awaiting_phone'
        ? 'phone'
        : acceptedSuggestedOpenDate && (preField === 'name' || preField === 'date')
          ? 'greeting'
          : preField;
    const capture = this.collectedState.ingestCallerUtterance(
      utterance,
      effectivePreField,
      this.activeDoctors,
      this.getNowDate(),
      { cancelAlreadyCompleted: this.cancelOrRescheduleCompleted }
    );
    const pendingTimeClarificationAfter =
      this.collectedState.getPendingTimeClarification();
    const pendingNameAfter = this.collectedState.getPendingNameConfirmation();
    const pendingPhoneReadbackAfter =
      this.collectedState.getPendingPhoneReadbackConfirm();
    const phoneFragmentAfter = this.collectedState.getPendingPhoneFragment();
    const phoneFailsAfter = this.collectedState.getPhoneFailedAttempts();

    // Prompt 3: If we were waiting for a valid 10-digit phone + readback confirmation to send location,
    // fire send ONLY once the 10-digit number is confirmed (never for invalid numbers or unconfirmed readback!).
    if (this.locationStage === 'awaiting_phone') {
      const digitsNow = this.collectedState
        .getDetails()
        .phone.replace(/\D/g, '')
        .slice(-10);
      if (/^[6-9]\d{9}$/.test(digitsNow) && !pendingPhoneReadbackAfter) {
        const resumeStep = this.savedLocationResumeStep ?? preField;
        const lang: 'hindi' | 'english' =
          this.callerLanguage === 'english' ? 'english' : 'hindi';
        this.locationTurnActive = true;
        this.syncControllerGuardContext();
        const detailsSync = this.collectedState.getDetails();
        this.controller.syncDetails(detailsSync, false);
        this.transport.sendEvent({ type: 'details', details: detailsSync });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
        void this.executeLocationSendFlow(digitsNow, resumeStep, lang);
        return;
      }
    }

    // CLOSED-DAY & DOCTOR-LEAVE GUARD (Prompt 2):
    // Immediately check live settings.closedDays whenever a date or doctor is captured (including "kal"/"parson").
    const candidateDetailsAfterIngest = this.collectedState.getDetails();
    const shouldCheckClosedDay =
      Boolean(candidateDetailsAfterIngest.date) &&
      (acceptedSuggestedOpenDate === false) &&
      (capture.newlyCaptured.includes('date') ||
        capture.newlyCaptured.includes('doctor_name') ||
        (capture.latestCorrection?.field === 'date'));
    if (shouldCheckClosedDay) {
      const docCode = resolveDoctorCodeFromDirectory(
        this.activeDoctors,
        candidateDetailsAfterIngest.doctor_name
      );
      const closedCheck = isDateClosed(
        candidateDetailsAfterIngest.date,
        this.settings.closedDays,
        docCode
      );
      if (closedCheck.closed && closedCheck.scope) {
        const closedDateIso = candidateDetailsAfterIngest.date;
        const nextOpenDateIso = findNextOpenDate(
          closedDateIso,
          this.settings.closedDays,
          closedCheck.scope === 'doctor' ? docCode : undefined
        );
        const altDoctor =
          closedCheck.scope === 'doctor'
            ? this.activeDoctors.find(
                (d) =>
                  d.doctor_name.toLowerCase() !==
                    candidateDetailsAfterIngest.doctor_name.trim().toLowerCase() &&
                  !isDateClosed(closedDateIso, this.settings.closedDays, d.code).closed
              )
            : undefined;
        this.collectedState.clearDateForClosedDay();
        this.pendingSuggestedOpenDate = nextOpenDateIso;
        const detailsCleared = this.collectedState.getDetails();
        this.syncControllerGuardContext();
        this.controller.syncDetails(
          detailsCleared,
          this.collectedState.needsPhoneReadbackHold()
        );
        this.transport.sendEvent({ type: 'details', details: detailsCleared });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());

        const closedLine = buildClosedDaySpokenMessage({
          closedDateIso,
          nextOpenDateIso,
          scope: closedCheck.scope,
          doctorName: candidateDetailsAfterIngest.doctor_name,
          reason: closedCheck.entry?.reason,
          alternativeDoctorName: altDoctor?.doctor_name,
          language: this.callerLanguage === 'english' ? 'english' : 'hindi',
          now: this.getNowDate(),
        });
        console.info(
          `[VoiceSession ${this.sessionId}] Closed-day guard blocked ${closedDateIso} (scope=${closedCheck.scope}) — offering ${nextOpenDateIso}`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `CLOSED DAY GUARD: Do NOT accept or book ${closedDateIso}. Speak ONLY this plain message offering the next open day verbatim: "${closedLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (this.pendingSuggestedOpenDate) {
        this.pendingSuggestedOpenDate = null;
      }
    }

    const pendingChange = this.collectedState.getPendingFieldChange();
    if (pendingChange) {
      this.summarySpokenForCurrentState = false;
      this.nonYesConfirmAttempts = 0;
      this.confirmStepCount = 0;
      if (pendingChange.field === 'date') {
        this.pastDateRejectedOnce = false;
      }
      if (this.controller.isConfirmationLocked()) {
        this.controller.unlockForSingleFieldChange(pendingChange.field);
      }
    }

    // If caller confirmed at confirm step (or confirmed single-field change), lock confirmation
    if (
      (preField === 'confirm' || this.controller.getPendingChangeField() !== null) &&
      this.collectedState.getDetails().confirmed &&
      !this.slotConflictActive &&
      !pendingTimeClarificationAfter &&
      !pendingNameAfter
    ) {
      this.nonYesConfirmAttempts = 0;
      this.collectedState.markConfirmedByCaller();
      if (this.controller.getPendingChangeField() !== null) {
        this.controller.confirmSingleFieldChange();
      } else {
        this.controller.lockConfirmation();
      }
    }

    const updatedDetails = this.collectedState.getDetails();
    this.syncControllerGuardContext();
    const holdPhoneNow = this.collectedState.needsPhoneReadbackHold();
    this.controller.syncDetails(updatedDetails, holdPhoneNow);
    if (
      isValidPhone(updatedDetails.phone) &&
      !holdPhoneNow &&
      this.controller.getCurrentField() === 'phone'
    ) {
      const nextFallback = getNextMissingStep(updatedDetails, 'service');
      console.warn(
        `[VoiceSession ${this.sessionId}] Forced advance past phone | phone="${maskPhoneLast4(updatedDetails.phone)}" | next_step=${nextFallback}`
      );
      this.controller.syncDetails(updatedDetails, false);
    }

    if (acceptedSuggestedOpenDate) {
      this.controller.onCallerActivity('state_update');
      this.transport.sendEvent({ type: 'details', details: updatedDetails });
      this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
    }

    if (capture.newlyCaptured.length > 0) {
      const capturedSummary = capture.newlyCaptured
        .map((f) =>
          f === 'phone'
            ? `phone="${maskPhoneLast4(updatedDetails[f])}"`
            : `${f}="${updatedDetails[f]}"`
        )
        .join(' | ');
      console.info(
        `[VoiceSession ${this.sessionId}] State captured | ${capturedSummary} | phone_asks=${this.phoneAskCount} | next_step=${this.controller.getCurrentField()}`
      );
      for (const f of capture.newlyCaptured) {
        const mappedStep: IntakeFieldKey = f === 'doctor_name' ? 'doctor' : f;
        this.stepReaskFailures.delete(mappedStep);
      }
    }

    if (capture.rejectedFields.length > 0) {
      for (const rej of capture.rejectedFields) {
        console.warn(
          `[VoiceSession ${this.sessionId}] State field rejected | field=${rej.field} | reason=${rej.reason} | step=${preField} | raw="${rej.raw ?? ''}"`
        );
      }
    }

    if (capture.changed) {
      this.controller.onCallerActivity('state_update');
      this.transport.sendEvent({ type: 'details', details: updatedDetails });
      this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
    }

    const transcriptOutcome = this.controller.onCallerTranscript(utterance);
    if (transcriptOutcome.action === 'noise_ignored') {
      if (this.controller.getState() === 'CALLER_SPEAKING') {
        this.controller.onNonMeaningfulSpeechEnded(true);
      }
      // If a stray noise/echo chunk arrived right after a server interruption,
      // immediately recover the cut-off agent sentence instead of stalling in silence!
      if (this.currentTurnInterruptedByServer && !this.verifiedBargeInActiveThisTurn) {
        this.handleGeminiTurnComplete();
      }
      return;
    }
    if (
      transcriptOutcome.action === 'off_topic_ignored' ||
      transcriptOutcome.action === 'off_topic_redirect'
    ) {
      this.clearInterruptedRecoveryTimer();
      if (
        transcriptOutcome.action === 'off_topic_ignored' &&
        this.controller.getState() === 'CALLER_SPEAKING'
      ) {
        this.controller.onNonMeaningfulSpeechEnded(true);
      }
      return;
    }

    // Caller finished a genuine meaningful turn — cancel any stale interrupted-turn recovery,
    // start latency measurement, and arm 3-second waiting watchdog
    this.clearInterruptedRecoveryTimer();
    this.currentTurnInterruptedByServer = false;
    this.allowRepeatExplainThisTurn = isRepeatOrTranslate;
    this.recoveryAttemptsThisTurn = 0;
    this.stallNudgesThisTurn = 0;
    this.verifiedBargeInActiveThisTurn = false;
    this.pauseTracker.resetTurn();
    this.latency.markCallerTurnEnded(this.controller.getCurrentField());
    this.controller.onCallerSpeechEnded();

    const isEnglish = this.callerLanguage === 'english';
    const isExistingFlow =
      updatedDetails.intent === 'reschedule' ||
      updatedDetails.intent === 'cancel' ||
      updatedDetails.intent === 'inquiry';

    // 1. Bare "12 baje" or unusual early-morning clinic hour (12:00 AM–5:59 AM):
    //    immediately ask the single clean clarification question instead of silently storing 12:00 AM!
    if (!hadPendingTimeClarification && pendingTimeClarificationAfter) {
      const clarifyLine = isEnglish
        ? pendingTimeClarificationAfter.questionEn
        : pendingTimeClarificationAfter.questionHi;
      console.info(
        `[VoiceSession ${this.sessionId}] Time clarification required | kind=${pendingTimeClarificationAfter.kind} | question="${clarifyLine}"`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller's stated time needs AM/PM clarification before storing or confirming. Speak ONLY this single short clarification question verbatim: "${clarifyLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    // 2. Garbled / uncertain caller name — confirm once before locking or saving!
    if (
      pendingNameAfter &&
      (pendingNameAfter !== prevPendingName || preField === 'name')
    ) {
      const confirmNameLine = isEnglish
        ? `Your name is ${pendingNameAfter}, is that correct?`
        : `Aapka naam ${pendingNameAfter} hai, sahi hai?`;
      console.info(
        `[VoiceSession ${this.sessionId}] Uncertain name confirmation required | candidate="${pendingNameAfter}"`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller's name sounded uncertain or ASR-garbled ("${pendingNameAfter}"). Do NOT lock or save yet. Speak ONLY this single short confirmation question verbatim: "${confirmNameLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    const offerCallbackIfReaskCapReached = (step: IntakeFieldKey): boolean => {
      if (isExistingFlow || this.callbackOffered || this.savedBooking) {
        return false;
      }
      const nextFails = (this.stepReaskFailures.get(step) ?? 0) + 1;
      this.stepReaskFailures.set(step, nextFails);
      if (nextFails <= MAX_STEP_REASK_FAILURES) {
        return false;
      }
      this.callbackOffered = true;
      const callbackNum = this.settings.human_callback_number.trim();
      const callbackLine = isEnglish
        ? callbackNum
          ? `No problem, I am having trouble catching that. Our reception team will call you back from ${callbackNum} to complete your appointment. Thank you!`
          : 'No problem, I am having trouble catching that. Our reception team will call you back shortly to complete your appointment. Thank you!'
        : callbackNum
          ? `कोई बात नहीं, मुझे यह जानकारी ठीक से सुनाई नहीं दे रही है। हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल करके अपॉइंटमेंट पूरी कर देगी। धन्यवाद!`
          : 'कोई बात नहीं, मुझे यह जानकारी ठीक से सुनाई नहीं दे रही है। हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल करके अपॉइंटमेंट पूरी कर देगी। धन्यवाद!';
      console.warn(
        `[VoiceSession ${this.sessionId}] Re-ask cap reached | step=${step} | failures=${nextFails} | action=offer_callback`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `Re-ask limit reached for "${step}". Do NOT ask "${step}" again. Speak ONLY this polite callback offer verbatim: "${callbackLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return true;
    };

    // 2b. Placeholder / gibberish noise at name step ("Bla Bla Bla", "dummy"): re-ask name cleanly!
    //     Names containing "Test"/"टेस्ट" (e.g. "टेस्ट रमेश कुमार") are valid real names — NEVER reject them here.
    if (
      !isExistingFlow &&
      preField === 'name' &&
      !updatedDetails.name &&
      !pendingNameAfter &&
      /\b(?:bla|blah|dummy|sample|abc|xyz|asdf)\b|(?:ब्ला|डमी)/iu.test(
        utterance
      )
    ) {
      this.nameAskCount += 1;
      if (this.nameAskCount >= MAX_NAME_ASKS_PER_CALL) {
        this.stepReaskFailures.set('name', MAX_STEP_REASK_FAILURES);
      }
      if (offerCallbackIfReaskCapReached('name')) {
        return;
      }
      const nameNotHeard = !this.controller.hasClarificationBeenUsed('name')
        ? getFieldNotHeardLine('name', isEnglish ? 'english' : 'hindi')
        : isEnglish
          ? ENGLISH_SHORT_STEP_QUESTION.name
          : SHORT_STEP_QUESTION.name;
      this.controller.markClarificationUsed('name');
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller's utterance did not contain a valid name. Do NOT store placeholder words or move forward. Speak ONLY this single clean line verbatim: "${nameNotHeard}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    // 3. Phone digit-by-digit readback ONLY when low-confidence / stitched / corrected
    //    (clean first-try Hindi-word or numeric 10-digit captures advance immediately without holding phone!)
    //    Cap automatic digit-by-digit readback per phone number to ONCE so it never loops 3x!
    if (
      pendingPhoneReadbackAfter &&
      this.collectedState.needsPhoneReadbackHold() &&
      (pendingPhoneReadbackAfter !== prevPendingPhoneReadback || this.allowRepeatExplainThisTurn)
    ) {
      const priorReadbacks =
        this.phoneReadbackPromptCount.get(pendingPhoneReadbackAfter) ?? 0;
      if (priorReadbacks === 0 || this.allowRepeatExplainThisTurn) {
        this.phoneReadbackPromptCount.set(
          pendingPhoneReadbackAfter,
          priorReadbacks + 1
        );
        const digitReadback = formatPhoneDigitByDigit(pendingPhoneReadbackAfter);
        const readbackLine = isEnglish
          ? `Your mobile number is ${digitReadback}, is that correct?`
          : `आपका मोबाइल नंबर ${digitReadback} है, क्या यह सही है?`;
        console.info(
          `[VoiceSession ${this.sessionId}] Phone digit-by-digit readback | phone="${maskPhoneLast4(pendingPhoneReadbackAfter)}" | count=${priorReadbacks + 1}`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `You captured the caller's mobile number. Read it back clearly digit-by-digit ONCE by speaking ONLY this line verbatim: "${readbackLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
    }

    // 4. Phone partial-prefix progress (4..9 digits, e.g., 5+5 or 8+2), missing-digits ask ONCE,
    //    and hard cap of MAX_PHONE_ASKS_PER_CALL (2) phone asks per call!
    if (!isExistingFlow && preField === 'phone' && !isValidPhone(updatedDetails.phone)) {
      const emitPhoneAskCapCallback = (): void => {
        this.callbackOffered = true;
        this.callbackAgreed = true;
        this.controller.markWorkCompleteForAutoHangup(
          'Phone ask cap reached — callback offered and call ended automatically',
          'closing_clear_goodbye'
        );
        const callbackNum = this.settings.human_callback_number.trim();
        const phoneFallback = isEnglish
          ? callbackNum
            ? `No problem, our reception team will call you back from ${callbackNum} to confirm your appointment. Thank you!`
            : 'No problem, our reception team will call you back shortly to confirm your appointment. Thank you!'
          : callbackNum
            ? `कोई बात नहीं, अभी नंबर पूरा नहीं मिल पाया। हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल करके अपॉइंटमेंट कन्फर्म कर देगी। धन्यवाद!`
            : 'कोई बात नहीं, अभी नंबर पूरा नहीं मिल पाया। हमारी रिसेप्शन टीम आपको कॉल करके अपॉइंटमेंट कन्फर्म कर देगी। धन्यवाद!';
        console.warn(
          `[VoiceSession ${this.sessionId}] Phone ask cap (${MAX_PHONE_ASKS_PER_CALL}) reached | phone_asks=${this.phoneAskCount} | action=offer_callback`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `Phone ask cap (${MAX_PHONE_ASKS_PER_CALL}) reached. Do NOT ask for the phone number again. Speak ONLY this line verbatim: "${phoneFallback}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
      };

      if (
        phoneFragmentAfter &&
        phoneFragmentAfter !== prevPhoneFragment &&
        phoneFragmentAfter.length >= 3 &&
        phoneFragmentAfter.length <= 9
      ) {
        const isFirstSubstantialHalf =
          !this.partialPhoneStitchAsked && phoneFragmentAfter.length >= 5;
        if (this.phoneAskCount >= MAX_PHONE_ASKS_PER_CALL && !isFirstSubstantialHalf) {
          emitPhoneAskCapCallback();
          return;
        }
        this.partialPhoneStitchAsked = true;
        if (this.phoneAskCount < MAX_PHONE_ASKS_PER_CALL) {
          this.phoneAskCount += 1;
        }
        const remaining = 10 - phoneFragmentAfter.length;
        const partialDigitsSpoken = formatPhoneDigitByDigit(phoneFragmentAfter);
        const partialLine = isEnglish
          ? `Got those ${phoneFragmentAfter.length} digits (${partialDigitsSpoken}) — please tell me only the last ${remaining} digits.`
          : `जी, ${phoneFragmentAfter.length} अंक (${partialDigitsSpoken}) मिल गए हैं — सिर्फ़ आखिरी ${remaining} अंक बोल दीजिए।`;
        console.info(
          `[VoiceSession ${this.sessionId}] Phone partial prefix captured | digits=${phoneFragmentAfter.length} | remaining=${remaining} | phone_asks=${this.phoneAskCount}`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller gave the first ${phoneFragmentAfter.length} digits of their mobile number. Do NOT ask the whole number again from zero. Speak ONLY this short line verbatim: "${partialLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (phoneFailsAfter >= 2 && phoneFailsAfter > prevPhoneFails) {
        if (this.phoneAskCount >= MAX_PHONE_ASKS_PER_CALL) {
          emitPhoneAskCapCallback();
          return;
        }
        this.phoneAskCount += 1;
        const slowDownLine = isEnglish
          ? 'No problem, please say your 10-digit mobile number slowly — first 5 digits, then the last 5 digits.'
          : 'कोई बात नहीं, कृपया अपना 10 अंकों का मोबाइल नंबर धीरे-धीरे बोल दीजिए — पहले 5 अंक, फिर आखिरी 5 अंक।';
        console.info(
          `[VoiceSession ${this.sessionId}] Phone slowdown prompt triggered | attempts=${phoneFailsAfter} | phone_asks=${this.phoneAskCount}`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `Phone capture failed ${phoneFailsAfter} times. Do NOT re-ask name or age. Slow down and speak ONLY this helpful line verbatim: "${slowDownLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (
        (capture.lastPhoneDigitCount > 0 && capture.lastPhoneDigitCount !== 10) ||
        (phoneFailsAfter === 1 && phoneFailsAfter > prevPhoneFails && !phoneFragmentAfter)
      ) {
        if (this.phoneAskCount >= MAX_PHONE_ASKS_PER_CALL) {
          emitPhoneAskCapCallback();
          return;
        }
        this.phoneAskCount += 1;
        const phoneRetryLine = getFieldNotHeardLine(
          'phone',
          isEnglish ? 'english' : 'hindi'
        );
        console.info(
          `[VoiceSession ${this.sessionId}] Phone invalid digit count rejected | digits=${capture.lastPhoneDigitCount || 0} | phone_asks=${this.phoneAskCount} | line="${phoneRetryLine}"`
        );
        this.controller.markClarificationUsed('phone');
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller's mobile number was incomplete or unclear (${capture.lastPhoneDigitCount || 0} digits instead of 10). Stay on the phone step (do NOT move forward or guess digits). Speak ONLY this exact line verbatim: "${phoneRetryLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
    }

    // 4a. Past, invalid, or symptom-text date rejection: re-ask date cleanly once without storing bad data.
    const dateRejection = capture.rejectedFields.find(
      (rej) =>
        rej.field === 'date' &&
        (rej.reason === 'past_date_rejected' ||
          rej.reason === 'invalid_date_rejected' ||
          rej.reason === 'symptom_text_at_date_step')
    );
    if (
      dateRejection &&
      !isExistingFlow &&
      !this.savedBooking &&
      !this.callbackOffered &&
      !isFieldValidlyCaptured(updatedDetails, 'date')
    ) {
      if (!this.pastDateRejectedOnce) {
        this.pastDateRejectedOnce = true;
        const dateReaskLine =
          dateRejection.reason === 'symptom_text_at_date_step'
            ? isEnglish
              ? 'That sounds like a symptom rather than a date. Please tell me today or an upcoming appointment date.'
              : 'यह परेशानी का विवरण लग रहा है। कृपया आज या आने वाली कोई अपॉइंटमेंट तारीख़ बता दीजिए।'
            : isEnglish
              ? 'Sorry, that date is in the past or invalid. Please tell me today or an upcoming date.'
              : 'माफ़ कीजिए, यह तारीख़ बीत चुकी है या सही नहीं है। कृपया आज या आने वाली कोई तारीख़ बता दीजिए।';
        console.info(
          `[VoiceSession ${this.sessionId}] Invalid/past date rejected — re-asking once | reason=${dateRejection.reason}`
        );
        this.controller.markClarificationUsed('date');
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller gave an invalid or past date (${dateRejection.reason}). Do NOT store it. Speak ONLY this single line verbatim: "${dateReaskLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (offerCallbackIfReaskCapReached('date')) {
        return;
      }
    }

    // 4a-2. Night-time OPD slot rejection (e.g. 11:00 PM / 10:00 PM / 6:00 AM):
    //       reject cleanly without saving and ask once for a daytime clinic slot.
    const nightTimeRejection = capture.rejectedFields.find(
      (rej) => rej.field === 'time' && rej.reason === 'night_time_rejected'
    );
    if (
      nightTimeRejection &&
      !isExistingFlow &&
      !this.savedBooking &&
      !this.callbackOffered &&
      !isFieldValidlyCaptured(updatedDetails, 'time')
    ) {
      if (!this.nightTimeRejectedOnce) {
        this.nightTimeRejectedOnce = true;
        const nightReaskLine = isEnglish
          ? 'Sorry, OPD appointments are not available at night. Please choose a daytime clinic slot.'
          : 'माफ़ कीजिए, रात के समय OPD अपॉइंटमेंट उपलब्ध नहीं होती। कृपया सुबह या शाम के क्लिनिक समय का स्लॉट बताइए।';
        console.info(
          `[VoiceSession ${this.sessionId}] Night-time OPD slot rejected — asking for clinic slot | raw="${nightTimeRejection.raw ?? ''}"`
        );
        this.controller.markClarificationUsed('time');
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller requested a night time (${nightTimeRejection.raw ?? ''}) which is outside OPD clinic hours. Do NOT store it. Speak ONLY this single line verbatim: "${nightReaskLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (offerCallbackIfReaskCapReached('time')) {
        return;
      }
    }

    // 4b. Hard re-ask loop cap (at most 2 failed retries per uncaptured field, never 51 turns):
    //     On the 3rd consecutive failure on the same step, offer a reception callback cleanly
    //     (keeping all already-captured fields intact) instead of looping forever.
    //     Legitimate hospital FAQ / related questions do NOT count as failed retries.
    //     Name step is strictly capped at MAX_NAME_ASKS_PER_CALL (2).
    const isRelatedFaqQuestion =
      transcriptOutcome.action === 'meaningful' &&
      transcriptOutcome.category === 'related_question';
    const curStepAfterIngest = this.controller.getCurrentField();
    if (
      !isExistingFlow &&
      !this.callbackOffered &&
      !this.savedBooking &&
      !isRepeatOrTranslate &&
      !isRelatedFaqQuestion &&
      !pendingNameAfter &&
      !pendingPhoneReadbackAfter &&
      !pendingTimeClarificationAfter &&
      preField !== 'greeting' &&
      preField !== 'confirm' &&
      curStepAfterIngest === preField &&
      !isFieldValidlyCaptured(updatedDetails, preField) &&
      !capture.changed
    ) {
      if (preField === 'name') {
        this.nameAskCount += 1;
        if (this.nameAskCount >= MAX_NAME_ASKS_PER_CALL) {
          this.stepReaskFailures.set('name', MAX_STEP_REASK_FAILURES);
        }
      }
      if (offerCallbackIfReaskCapReached(preField)) {
        return;
      }
    } else if (curStepAfterIngest !== preField) {
      this.stepReaskFailures.delete(preField);
    }

    // 5. Caller declined suggested doctor (exact or nearest alternative) -> NOW offer callback!
    if (this.collectedState.wasSuggestedDoctorDeclined()) {
      this.collectedState.clearSuggestedDoctorDeclined();
      this.callbackOffered = true;
      const callbackNum = this.settings.human_callback_number.trim();
      const callbackOfferLine = isEnglish
        ? callbackNum
          ? `No problem, our reception team can call you back from ${callbackNum}. Would you like me to arrange a callback?`
          : 'No problem, our reception team can call you back shortly. Would you like me to arrange a callback?'
        : callbackNum
          ? `Koi baat nahi, hamari reception team aapko ${callbackNum} se callback kar legi. Kya main callback arrange karwa doon?`
          : 'Koi baat nahi, hamari reception team aapko jald hi callback kar legi. Kya main callback arrange karwa doon?';
      console.info(
        `[VoiceSession ${this.sessionId}] Suggested doctor declined — offering reception callback`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller declined the suggested doctor. Now politely offer a hospital reception callback by speaking ONLY this line verbatim: "${callbackOfferLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    // 6. Callback agreed (or polite goodbye after callback offer) -> speak thank-you ONCE & auto-end <= 2s!
    if (this.callbackOffered && !this.callbackAgreed && !this.savedBooking) {
      const agreedToCallback =
        /\b(?:haan|han|ha|ji|yes|yeah|yep|ok|okay|sure|theek|thik|bilkul|please|kar\s+dijiye|karwa\s+dijiye|kar\s+do|call\s+back|callback)\b|(?:हाँ|हां|जी|ठीक|बिल्कुल|कर\s+दीजिए|करवा\s+दीजिए|कर\s+दो|कॉल\s*बैक)/iu.test(
          utterance
        ) &&
        !/\b(?:nahi|nahin|no|nope|mat|rehne\s+do)\b|(?:नहीं|नही|मत|रहने\s+दो)/iu.test(
          utterance
        );
      const declinedCallbackOrGoodbye =
        matchesClearGoodbye(utterance) ||
        /\b(?:nahi|nahin|no|nope|rehne\s+do|zaroorat\s+nahi)\b|(?:नहीं|नही|रहने\s+दो|जरूरत\s+नहीं)/iu.test(
          utterance
        );

      if (agreedToCallback) {
        this.callbackAgreed = true;
        const closingLine = isEnglish
          ? 'Alright, our reception team will call you back shortly. Thank you, goodbye!'
          : 'Theek hai, hamari reception team aapko jald hi callback kar legi. Dhanyavaad, namaste!';
        this.controller.markWorkCompleteForAutoHangup(
          'Callback agreed — ended automatically after closing line',
          'closing_clear_goodbye'
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller agreed to the callback. Speak ONLY this final closing thank-you line verbatim ONCE and stop: "${closingLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      if (declinedCallbackOrGoodbye) {
        this.callbackAgreed = true;
        const byeLine = isEnglish
          ? 'Alright, thank you for calling. Goodbye!'
          : 'Theek hai, call karne ke liye dhanyavaad. Namaste!';
        this.controller.markWorkCompleteForAutoHangup(
          'Caller ended after callback offer — ended automatically after closing line',
          'closing_clear_goodbye'
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller declined the callback or said goodbye. Speak ONLY this polite final goodbye line verbatim ONCE and stop: "${byeLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
    }

    // 7. Non-yes / unrelated reply after summary was spoken (e.g. "WhatsApp hai"):
    //    NEVER save — ask once more ("Kya ye jaankari sahi hai?"), then offer callback & auto-end!
    if (
      preField === 'confirm' &&
      this.summarySpokenForCurrentState &&
      !this.savedBooking &&
      !updatedDetails.confirmed &&
      !pendingChange &&
      !capture.changed
    ) {
      this.nonYesConfirmAttempts += 1;
      const callbackNum = this.settings.human_callback_number.trim();
      const callbackOffer = isEnglish
        ? callbackNum
          ? `No problem, our reception team will call you back from ${callbackNum}. Thank you.`
          : 'No problem, our reception team will call you back shortly. Thank you.'
        : callbackNum
          ? `Koi baat nahi, hamari reception team aapko ${callbackNum} se callback kar legi. Dhanyavaad!`
          : 'Koi baat nahi, hamari reception team aapko thodi der mein callback kar legi. Dhanyavaad!';
      const confirmPromptLine = isEnglish
        ? 'Is all this information correct?'
        : 'Kya ye jaankari sahi hai?';
      const shouldCloseUnconfirmed =
        this.nonYesConfirmAttempts >= 2 ||
        this.confirmStepCount >= MAX_CONFIRM_STEPS_PER_CALL;
      if (shouldCloseUnconfirmed) {
        this.callbackOffered = true;
        this.callbackAgreed = true;
        this.controller.markWorkCompleteForAutoHangup(
          'Unconfirmed booking — callback offered and call ended automatically',
          'closing_clear_goodbye'
        );
      } else {
        this.confirmStepCount += 1;
      }
      const nextPrompt = !shouldCloseUnconfirmed
        ? `The caller did NOT confirm the summary (they said "${utterance}"). Do NOT call save_booking. Ask ONLY this short confirmation question once more verbatim: "${confirmPromptLine}" ${this.getLanguageDirective()}`
        : `The caller still did not confirm the booking. Do NOT call save_booking. Politely offer a reception callback by speaking ONLY this line verbatim ONCE and stop: "${callbackOffer}" ${this.getLanguageDirective()}`;
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(nextPrompt, true);
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    // 7b. Mid-intake caller correction (e.g., "mera naam Gupta nahi hai, mera naam Krishna Gupta hai")
    //     or post-save correction: update immediately, acknowledge ONCE cleanly, and advance without re-asking!
    if (capture.latestCorrection && this.savedBooking && !isExistingFlow) {
      const corr = capture.latestCorrection;
      const patch: Record<string, unknown> = {};
      if (corr.field === 'name') patch.patient_name = corr.newValue;
      else if (corr.field === 'age') patch.age = parseAge(corr.newValue);
      else if (corr.field === 'phone') patch.phone = corr.newValue;
      else if (corr.field === 'service') patch.service_or_problem = corr.newValue;
      else if (corr.field === 'doctor_name') patch.doctor_name = corr.newValue;
      else if (corr.field === 'date') patch.appointment_date = corr.newValue;
      else if (corr.field === 'time') patch.appointment_time = corr.newValue;

      if (this.repo.updateAppointmentFields) {
        void this.repo
          .updateAppointmentFields(this.savedBooking.id, patch)
          .then(async (updatedDoc) => {
            if (updatedDoc) {
              this.savedBooking = updatedDoc;
              this.transport.sendEvent({
                type: 'booking_updated',
                action: 'updated',
                booking: updatedDoc,
              });
              const allAppointments = await this.repo.listAppointments();
              this.syncHub.notifyAppointmentsChanged(allAppointments);
            }
          })
          .catch(() => {});
      }
      const fieldAck = this.formatFieldCorrectionAck(
        corr.field,
        corr.newValue,
        isEnglish ? 'english' : 'hindi'
      );
      const apptNum = formatSpokenAppointmentNumber(
        this.savedBooking.id,
        isEnglish ? 'english' : 'hindi'
      );
      const reconfirmSaved = `${fieldAck}${apptNum ? ` ${apptNum}` : ''}`;
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller corrected ${corr.field} after saving. The saved appointment record has been updated. Speak ONLY this concise confirmation verbatim: "${reconfirmSaved}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    if (
      capture.latestCorrection &&
      !pendingChange &&
      !this.savedBooking &&
      !isExistingFlow &&
      preField !== 'confirm'
    ) {
      const corr = capture.latestCorrection;
      const ack = this.formatFieldCorrectionAck(
        corr.field,
        corr.newValue,
        isEnglish ? 'english' : 'hindi'
      );
      const nextStepLine = this.buildCleanLineForCurrentStep(
        this.controller.getCurrentField(),
        updatedDetails
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `The caller corrected their ${corr.field} to "${corr.newValue}". Acknowledge once and move forward cleanly by speaking ONLY this verbatim: "${ack} ${nextStepLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    // 7c. Confirmation hard lock: once caller confirms "haan / sahi hai" on confirm,
    //     schedule immediate same-turn verified save_booking if Gemini doesn't emit toolCall within 120ms!
    if (
      !isExistingFlow &&
      this.controller.isConfirmationLocked() &&
      updatedDetails.confirmed &&
      !this.savedBooking &&
      !this.slotConflictActive &&
      !this.pendingToolCallInFlight &&
      this.areAllRequiredBookingFieldsReady(updatedDetails)
    ) {
      this.saveBookingConfirmBlockCount = 0;
      this.armConfirmSaveTimer();
    }

    // 8. Prompt confirm readback (fixes ~22s confirm delay from CALL-84E3DEBE):
    //    The instant all 7 booking fields become captured and we land on `confirm`,
    //    immediately send the concise verified confirmation summary so Gemini speaks it
    //    right away without stalling for 3s watchdog, redundant schedule tool calls, or guard retries.
    if (
      !isExistingFlow &&
      capture.changed &&
      this.controller.getCurrentField() === 'confirm' &&
      this.areAllRequiredBookingFieldsReady(updatedDetails) &&
      !this.summarySpokenForCurrentState &&
      !this.savedBooking &&
      !updatedDetails.confirmed &&
      !this.slotConflictActive &&
      !pendingTimeClarificationAfter &&
      !pendingNameAfter &&
      !pendingPhoneReadbackAfter
    ) {
      if (this.confirmStepCount >= MAX_CONFIRM_STEPS_PER_CALL) {
        const callbackNum = this.settings.human_callback_number.trim();
        const callbackOffer = isEnglish
          ? callbackNum
            ? `No problem, our reception team will call you back from ${callbackNum}. Thank you.`
            : 'No problem, our reception team will call you back shortly. Thank you.'
          : callbackNum
            ? `कोई बात नहीं, हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल बैक कर लेगी। धन्यवाद!`
            : 'कोई बात नहीं, हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल बैक कर लेगी। धन्यवाद!';
        this.callbackOffered = true;
        this.callbackAgreed = true;
        this.controller.markWorkCompleteForAutoHangup(
          'Confirm step cap reached — callback offered and call ended automatically',
          'closing_clear_goodbye'
        );
        console.warn(
          `[VoiceSession ${this.sessionId}] Confirm step cap reached (${this.confirmStepCount}) — offering callback`
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `Confirm step cap (${MAX_CONFIRM_STEPS_PER_CALL}) reached. Do NOT repeat the confirmation summary. Speak ONLY this polite callback offer verbatim ONCE and stop: "${callbackOffer}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
        return;
      }
      this.confirmStepCount += 1;
      const conciseSummary = buildSpokenConfirmationSummary(
        updatedDetails,
        isEnglish ? 'english' : 'hindi'
      );
      console.info(
        `[VoiceSession ${this.sessionId}] Fast confirm readback triggered immediately | next_step=confirm | confirm_count=${this.confirmStepCount}`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `All 7 booking details are now verified. Do NOT call save_booking or get_doctor_schedule yet. Immediately read back the confirmation summary cleanly by speaking ONLY this line verbatim: "${conciseSummary}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    this.armBridgingTimer();
    const elapsedSinceSpeechEnd =
      this.lastCallerSpeechEndedAt > 0
        ? Math.max(0, Date.now() - this.lastCallerSpeechEndedAt)
        : 0;
    const remainingWatchdogMs =
      elapsedSinceSpeechEnd > 0 && elapsedSinceSpeechEnd < this.waitingWatchdogMs
        ? Math.max(400, this.waitingWatchdogMs - elapsedSinceSpeechEnd - 100)
        : Math.max(400, this.waitingWatchdogMs - 100);
    this.armTurnStallTimer(remainingWatchdogMs);
  }

  private handleOutputTranscriptionChunk(chunk: string): void {
    if (this.suppressCurrentTurnUntilComplete) return;
    if (!chunk || !chunk.trim()) return;

    if (!this.activeAgentDraftId) {
      this.activeAgentDraftId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      this.activeAgentDraft = joinTranscriptionChunk('', chunk);
    } else {
      this.activeAgentDraft = joinTranscriptionChunk(this.activeAgentDraft, chunk);
    }

    const sanitized = stripForeignScriptLeaks(
      sanitizeAgentUtterance(this.activeAgentDraft)
    );
    const details = this.collectedState.getDetails();

    // Emergency safety override: never allow medical advice or booking questions during an emergency turn.
    if (this.emergencyTurnActive && sanitized) {
      const askedOnEmergency = detectAskedFieldInAgentText(sanitized);
      const isBookingQuestionOnEmergency =
        askedOnEmergency !== null &&
        askedOnEmergency !== 'greeting' &&
        !this.emergencyLastTemplateLine.includes('inform the hospital') &&
        !this.emergencyLastTemplateLine.includes('सूचित');
      if (containsMedicalAdvice(sanitized) || (askedOnEmergency !== null && askedOnEmergency !== 'greeting')) {
        console.error(
          `[VoiceSession ${this.sessionId}] [CRITICAL] emergency_reply_blocked | reason=${containsMedicalAdvice(sanitized) ? 'medical_advice' : `booking_question:${askedOnEmergency}`} | booking_q=${String(isBookingQuestionOnEmergency)} | blocked_text="${sanitized.slice(0, 180)}"`
        );
        const guidanceLine = buildEmergencyGuidanceLine(
          this.settings.emergencyNumber,
          this.callerLanguage === 'english' ? 'english' : 'hindi'
        );
        this.suppressAndQueueRecovery(
          containsMedicalAdvice(sanitized)
            ? 'emergency_medical_advice_blocked'
            : 'emergency_booking_question_blocked',
          guidanceLine,
          sanitized
        );
        return;
      }
    }

    // Extra voice-layer check for Hindi opening greeting repeat (since replyCompleteness.ts is untouched)
    if (
      this.controller.hasGreetingBeenSpoken() &&
      (isHindiOpeningGreetingRepeat(sanitized) ||
        isRepeatedGreetingUtterance(sanitized))
    ) {
      this.suppressAndQueueRecovery('repeated_greeting_guard', undefined, sanitized);
      return;
    }

    // Wrong-branch cancellation guard
    if (isUnexpectedCancellationReply(sanitized, details.intent)) {
      this.suppressAndQueueRecovery(
        'unexpected_cancellation_branch',
        undefined,
        sanitized
      );
      return;
    }

    // SAID = DONE guard (never claim booked/confirmed if no booking is saved yet)
    if (!this.savedBooking && isFalseBookingConfirmationReply(sanitized)) {
      this.suppressAndQueueRecovery(
        'false_booking_confirmation',
        undefined,
        sanitized
      );
      return;
    }

    // Run ConversationController + Fix #5 / Dec 12 OutboundSpeechGuard checks
    let check = this.controller.checkModelUtteranceText(sanitized);

    // Fix 3 safeguard: if `invented_date_readback` fired because `state.date` was empty
    // while the agent spoke a date matching what the caller JUST said (e.g. "Thursday" -> "17 Dec"),
    // capture it into `collectedState.date` immediately and ALLOW the readback instead of blocking into silence!
    if (
      check.suppress &&
      check.reason === 'invented_date_readback' &&
      !details.date.trim()
    ) {
      const spokenIso = resolveDateFromSpeech(sanitized, this.getNowDate());
      const recentCallerJoined = this.recentCallerUtterances.slice(-2).join(' ');
      if (
        spokenIso &&
        this.collectedState.captureDateFromCallerIfMatch(
          spokenIso,
          recentCallerJoined,
          this.getNowDate()
        )
      ) {
        const nextDetails = this.collectedState.getDetails();
        console.info(
          `[VoiceSession ${this.sessionId}] State captured | date="${nextDetails.date}" | source=caller_date_match`
        );
        this.controller.syncDetails(nextDetails);
        this.syncControllerGuardContext();
        this.transport.sendEvent({ type: 'details', details: nextDetails });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
        // Reset dropped turn flag and re-check with updated state
        this.controller.beginForcedCleanStepLineTurn();
        check = this.controller.checkModelUtteranceText(sanitized);
      }
    }

    // Matching safeguard for `invented_phone_readback`: if `state.phone` was still empty
    // (e.g., ASR dropped a Hindi word token or lagged while Gemini's audio heard all 10 digits)
    // and the agent read back digits matching what the caller JUST spoke, persist `state.phone`
    // immediately and ALLOW the readback instead of blocking and looping!
    if (
      check.suppress &&
      check.reason === 'invented_phone_readback' &&
      !details.phone.trim()
    ) {
      const spokenSeqs = extractPhoneDigitSequences(
        sanitized,
        this.settings.human_callback_number,
        this.settings.emergencyNumber
      );
      const tenDigitCandidate = spokenSeqs.find((s) => s.length === 10);
      const recentCallerJoined = [
        ...this.recentCallerUtterances.slice(-2),
        this.activeCallerDraft.trim(),
      ]
        .filter(Boolean)
        .join(' ');
      if (
        tenDigitCandidate &&
        this.collectedState.capturePhoneFromCallerIfMatch(
          tenDigitCandidate,
          recentCallerJoined
        )
      ) {
        const nextDetails = this.collectedState.getDetails();
        console.info(
          `[VoiceSession ${this.sessionId}] State captured | phone="${maskPhoneLast4(nextDetails.phone)}" | source=caller_phone_readback_match`
        );
        this.stepReaskFailures.delete('phone');
        this.controller.syncDetails(
          nextDetails,
          this.collectedState.needsPhoneReadbackHold()
        );
        this.syncControllerGuardContext();
        this.transport.sendEvent({ type: 'details', details: nextDetails });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
        // Reset dropped turn flag and re-check with updated state
        this.controller.beginForcedCleanStepLineTurn();
        check = this.controller.checkModelUtteranceText(sanitized);
      }
    }

    if (check.suppress) {
      if (
        check.reason === 'turn_already_dropped' ||
        check.reason === 'unsolicited_turn_blocked' ||
        check.reason === 'disposed'
      ) {
        return;
      }

      if (check.reason === 'intra_turn_repeat_guard' && check.cleanedText) {
        // Keep the clean first sentence playing smoothly in the browser — ONLY suppress
        // trailing repeated chunks from Gemini instead of sending { type: 'interrupted' }!
        this.activeAgentDraft = check.cleanedText;
        this.suppressTailOnlyUntilComplete = true;
        return;
      }

      this.suppressAndQueueRecovery(
        check.reason || 'guard_blocked',
        check.replacement,
        sanitized,
        check.guardDetail
      );
      return;
    }

    if (sanitized.trim()) {
      this.transport.sendEvent({
        type: 'transcript',
        entry: {
          id: this.activeAgentDraftId,
          speaker: 'agent',
          text: sanitized,
          timestamp: new Date().toISOString(),
        },
      });
    }
  }

  private suppressAndQueueRecovery(
    reason: string,
    replacement?: string,
    blockedText?: string,
    guardDetail?: string
  ): void {
    const isCriticalSafetyGuard =
      reason === 'repeated_greeting_guard' ||
      reason === 'unexpected_cancellation_branch' ||
      reason === 'false_booking_confirmation' ||
      reason === 'invented_phone_readback' ||
      reason === 'mismatched_phone_readback' ||
      reason === 'invented_date_readback' ||
      reason === 'mismatched_date_readback' ||
      reason === 'invented_time_readback' ||
      reason === 'mismatched_time_readback' ||
      reason === 'invented_doctor_readback' ||
      reason === 'mismatched_doctor_readback' ||
      reason === 'out_of_order_step' ||
      reason === 'third_person_address' ||
      reason === 'invented_doctor_praise' ||
      reason === 'unsent_confirmation_promise';

    // Never cut off audio mid-sentence into dead silence once recovery budget is exhausted
    // for non-critical conversational guards.
    if (
      !isCriticalSafetyGuard &&
      this.recoveryAttemptsThisTurn >= MAX_RECOVERY_ATTEMPTS_PER_TURN
    ) {
      return;
    }

    const currentField = this.controller.getCurrentField();
    const details = this.collectedState.getDetails();
    const lang: 'hindi' | 'english' =
      this.callerLanguage === 'english' ? 'english' : 'hindi';
    const mismatchKind: 'phone' | 'doctor' | 'date' | 'time' | null =
      reason === 'mismatched_phone_readback' ||
      reason === 'invented_phone_readback'
        ? 'phone'
        : reason === 'mismatched_doctor_readback' ||
            reason === 'invented_doctor_readback'
          ? 'doctor'
          : reason === 'mismatched_date_readback' ||
              reason === 'invented_date_readback'
            ? 'date'
            : reason === 'mismatched_time_readback' ||
                reason === 'invented_time_readback'
              ? 'time'
              : null;
    const stateReadbackReplacement = mismatchKind
      ? buildExactStateReadbackLine(mismatchKind, details, lang)
      : '';
    const safeReplacement =
      replacement ||
      stateReadbackReplacement ||
      this.buildCleanLineForCurrentStep(currentField, details) ||
      pickCleanStepReplacement(
        currentField,
        details,
        this.controller.getClarificationUsedForStep(),
        false,
        lang
      );

    this.guardBlockCount += 1;
    if (
      reason === 'locked_field_reask' ||
      reason === 'step_question_already_asked'
    ) {
      console.error(
        `[VoiceSession ${this.sessionId}] [BUG][ReaskCapturedField] reason=${reason} | step=${currentField}${guardDetail ? ` (${guardDetail})` : ''} | blocked_text="${(blockedText || this.activeAgentDraft).slice(0, 220)}"`
      );
    }
    console.warn(
      `[VoiceSession ${this.sessionId}] Outbound speech blocked | reason=${reason}${guardDetail ? ` (${guardDetail})` : ''} | step=${currentField} | guard_blocks=${this.guardBlockCount} | blocked_text="${(blockedText || this.activeAgentDraft).slice(0, 220)}" | recovery_line="${safeReplacement}"`
    );

    this.suppressCurrentTurnUntilComplete = true;
    this.agentAudioActuallyPlaying = false;
    this.transport.sendEvent({ type: 'interrupted' });
    this.pendingRecoveryTrigger = { reason, replacement: safeReplacement };
    this.clearPendingRecoveryFlushTimer();
    this.pendingRecoveryFlushTimer = setTimeout(() => {
      this.pendingRecoveryFlushTimer = null;
      if (!this.stopped && this.suppressCurrentTurnUntilComplete) {
        this.flushPendingGuardRecovery(true);
      }
    }, PENDING_RECOVERY_FLUSH_MS);
  }

  private flushPendingGuardRecovery(fromTimer = false): void {
    this.clearPendingRecoveryFlushTimer();
    const pending = this.pendingRecoveryTrigger;
    this.pendingRecoveryTrigger = null;
    this.suppressCurrentTurnUntilComplete = false;
    this.currentTurnHadAudio = false;
    this.agentAudioActuallyPlaying = false;
    this.currentTurnInterruptedByServer = false;
    this.discardAgentDraft();

    if (fromTimer) {
      // Guard against the suppressed turn's trailing empty turnComplete arriving right after
      // we start the recovery turn (prevents false empty_reply_no_audio or dead air).
      this.ignoreStaleEmptyTurnCompleteUntilMs =
        Date.now() + STALE_EMPTY_TURN_COMPLETE_GUARD_MS;
    }

    // Close out the suppressed controller turn cleanly BEFORE starting recovery
    this.controller.onGeminiTurnComplete('');

    if (pending && this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN) {
      // ALWAYS speak one clean replacement line when the guard blocks a line — NEVER dead air!
      this.triggerGuardRecovery(pending.reason, pending.replacement);
    } else if (
      pending &&
      !(
        this.savedBooking &&
        this.finalBookingConfirmationSpoken &&
        pending.reason === 'confirmation_already_locked'
      )
    ) {
      // Recovery budget exhausted — record the verified state-backed replacement line
      // in both Live UI and call log (1:1 parity) and IMMEDIATELY release the turn back to
      // WAITING_FOR_CALLER so the caller's microphone is never deadlocked.
      const currentField = this.controller.getCurrentField();
      const details = this.collectedState.getDetails();
      const fallbackLine =
        pending.replacement ||
        this.buildCleanLineForCurrentStep(currentField, details);
      if (fallbackLine) {
        const nowIso = new Date().toISOString();
        const entry = {
          id: `agent-guard-rec-${Date.now()}`,
          speaker: 'agent' as const,
          text: fallbackLine,
          timestamp: nowIso,
        };
        this.transcript.push(entry);
        this.fullHistory.record('agent', fallbackLine, currentField, nowIso);
        this.transport.sendEvent({ type: 'transcript', entry });
        this.syncHub.notifyCallUpdated(this.buildActiveCallSnapshot());
      }
      this.awaitingPostToolAudio = false;
      this.awaitingModelReplyGuardUntilMs = 0;
      this.clearBridgingTimer();
      this.clearTurnStallTimer();
      this.controller.abortSuppressedTurnToWaiting();
    } else {
      this.awaitingPostToolAudio = false;
      this.awaitingModelReplyGuardUntilMs = 0;
      this.clearBridgingTimer();
      this.clearTurnStallTimer();
      this.controller.abortSuppressedTurnToWaiting();
    }
  }

  private clearPendingRecoveryFlushTimer(): void {
    if (this.pendingRecoveryFlushTimer) {
      clearTimeout(this.pendingRecoveryFlushTimer);
      this.pendingRecoveryFlushTimer = null;
    }
  }

  private armInterruptedRecoveryTimer(): void {
    this.clearInterruptedRecoveryTimer();
    this.interruptedRecoveryTimer = setTimeout(() => {
      this.interruptedRecoveryTimer = null;
      if (this.stopped || this.verifiedBargeInActiveThisTurn) return;
      if (!this.currentTurnInterruptedByServer) return;
      this.ignoreStaleEmptyTurnCompleteUntilMs =
        Date.now() + STALE_EMPTY_TURN_COMPLETE_GUARD_MS;
      this.handleGeminiTurnComplete();
    }, INTERRUPTED_RECOVERY_GRACE_MS);
  }

  private clearInterruptedRecoveryTimer(): void {
    if (this.interruptedRecoveryTimer) {
      clearTimeout(this.interruptedRecoveryTimer);
      this.interruptedRecoveryTimer = null;
    }
  }

  private handleGeminiTurnComplete(): void {
    this.clearInterruptedRecoveryTimer();

    // If this turnComplete closes an intentionally suppressed turn, launch the queued
    // recovery right now on a clean turn boundary so leftover chunks can never swallow it!
    if (this.suppressCurrentTurnUntilComplete) {
      this.flushPendingGuardRecovery(false);
      return;
    }

    const rawDraft = stripForeignScriptLeaks(
      sanitizeAgentUtterance(this.activeAgentDraft)
    );
    const hadAudio = this.currentTurnHadAudio;
    const wasInterrupted = this.currentTurnInterruptedByServer;

    // Ignore trailing empty turnComplete belonging to a previously flushed suppressed/interrupted turn,
    // but keep the recovery watchdog armed so a swallowed empty recovery turn can never leave dead air!
    if (
      !rawDraft &&
      !hadAudio &&
      !wasInterrupted &&
      Date.now() < this.ignoreStaleEmptyTurnCompleteUntilMs
    ) {
      if (!this.turnStallTimer && !this.stopped && !this.pendingToolCallInFlight) {
        console.info(
          `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=stale_empty_turn_rearmed | step=${this.controller.getCurrentField()} | watchdog_ms=${this.getRecoveryWatchdogDelayMs()}`
        );
        this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
      }
      return;
    }

    this.currentTurnHadAudio = false;
    if (!hadAudio) {
      this.agentAudioActuallyPlaying = false;
    }
    this.currentTurnInterruptedByServer = false;
    this.verifiedBargeInActiveThisTurn = false;

    // Intermediate tool-call turnComplete while the DB tool is still executing — ignore cleanly
    if (this.pendingToolCallInFlight) {
      this.discardAgentDraft();
      return;
    }

    // If gemini-3.8-live emitted an empty turnComplete right after sendToolResponse
    // without speaking the tool result (e.g. after a pre-tool empathy line), speak an
    // immediate short filler + result prompt and escalate across consecutive empty replies!
    if (this.awaitingPostToolAudio && !hadAudio) {
      this.awaitingPostToolAudio = false;
      this.emptyReplyCount += 1;
      this.consecutiveEmptyRepliesThisTurn += 1;
      console.warn(
        `[VoiceSession ${this.sessionId}] empty_reply_no_audio | source=post_tool | count=${this.emptyReplyCount} | consecutive=${this.consecutiveEmptyRepliesThisTurn} | step=${this.controller.getCurrentField()}`
      );
      this.discardAgentDraft();
      this.triggerEscalatedAudibleRecovery('post_tool_empty_reply', {
        isPostTool: true,
      });
      return;
    }
    this.awaitingPostToolAudio = false;

    const currentField = this.controller.getCurrentField();

    // Completeness check (Roman + Devanagari Hindi): recover automatically if reply cut off mid-sentence
    const completeness = evaluateReplyCompleteness(rawDraft, currentField, {
      interruptedByServer: wasInterrupted,
      hadAudio,
    });
    const hindiIncomplete = isIncompleteHindiAgentReply(rawDraft);
    const isIncomplete = !completeness.complete || hindiIncomplete.incomplete;
    const incompleteReason = !completeness.complete
      ? completeness.reason
      : hindiIncomplete.reason;

    if (!isIncomplete && (hadAudio || rawDraft)) {
      this.consecutiveEmptyRepliesThisTurn = 0;
    }

    if (incompleteReason === 'empty_reply_no_audio') {
      this.emptyReplyCount += 1;
      this.consecutiveEmptyRepliesThisTurn += 1;
      console.warn(
        `[VoiceSession ${this.sessionId}] empty_reply_no_audio | count=${this.emptyReplyCount} | consecutive=${this.consecutiveEmptyRepliesThisTurn} | step=${currentField}`
      );
      this.discardAgentDraft();
      this.triggerEscalatedAudibleRecovery('empty_reply_no_audio');
      return;
    }

    if (
      incompleteReason === 'server_interrupted_mid_generation' &&
      !this.controller.isWatchdogClosing()
    ) {
      if (!hadAudio) {
        this.emptyReplyCount += 1;
      }
      this.consecutiveEmptyRepliesThisTurn += 1;
      console.warn(
        `[VoiceSession ${this.sessionId}] Outbound speech blocked | reason=server_interrupted_mid_generation | step=${currentField} | had_audio=${String(hadAudio)} | consecutive=${this.consecutiveEmptyRepliesThisTurn} | blocked_text="${rawDraft.slice(0, 220)}"`
      );
      this.discardAgentDraft();
      this.triggerEscalatedAudibleRecovery('server_interrupted_mid_generation', {
        partialText: rawDraft,
      });
      return;
    }

    if (
      isIncomplete &&
      !this.controller.isWatchdogClosing() &&
      this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN
    ) {
      const recoveryLine = this.buildCleanLineForCurrentStep(
        currentField,
        this.collectedState.getDetails()
      );
      this.recoveryCount += 1;
      console.warn(
        `[VoiceSession ${this.sessionId}] Outbound speech blocked | reason=${incompleteReason} | step=${currentField} | blocked_text="${rawDraft.slice(0, 220)}" | recovery_line="${recoveryLine}"`
      );
      console.info(
        `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=incomplete_reply:${incompleteReason} | attempt=${this.recoveryAttemptsThisTurn + 1} | consecutive_empty=${this.consecutiveEmptyRepliesThisTurn} | step=${currentField} | line="${recoveryLine}"`
      );
      this.discardAgentDraft();
      this.triggerIncompleteReplyRecovery(
        rawDraft,
        currentField,
        false
      );
      return;
    }

    if (isIncomplete && !rawDraft && !hadAudio && !this.controller.isWatchdogClosing()) {
      this.discardAgentDraft();
      this.triggerEscalatedAudibleRecovery('empty_reply_no_audio');
      return;
    }

    // Final outbound speech validation safeguard
    if (rawDraft && this.controller.hasGreetingBeenSpoken()) {
      const verdict = validateOutboundSpeech({
        text: rawDraft,
        details: this.collectedState.getDetails(),
        savedBooking: this.savedBooking,
        foundBookings: this.foundBookings,
        currentStep: currentField,
        stepQuestionsEmitted: this.controller.getStepQuestionsEmitted(),
        lockedFields: this.collectedState.getLockedFieldSet(),
        confirmationLocked: this.controller.isConfirmationLocked(),
        pendingChangeField: this.controller.getPendingChangeField(),
        hospitalCallbackNumber: this.settings.human_callback_number,
        hospitalEmergencyNumber: this.settings.emergencyNumber,
        isEmergencyTurn: this.emergencyTurnActive,
        isLocationTurn: this.locationTurnActive,
        isSlotConflictTurn: this.isSlotConflictTurn,
        lastCallerInvalidPhoneDigits: this.collectedState.getLastCallerInvalidPhoneDigits(),
        clarificationUsedForStep: this.controller.getClarificationUsedForStep(),
        pendingTimeClarification: this.collectedState.getPendingTimeClarification(),
        pendingPhoneReadbackConfirm: this.collectedState.getPendingPhoneReadbackConfirm(),
        activeDoctorNames: this.activeDoctors.map((d) => d.doctor_name),
        whatsappConfirmationEnabled: Boolean(
          this.whatsappService?.isConfigured() &&
            !this.isDemoMode &&
            !this.whatsappObjection &&
            this.settings.whatsappConfirmationEnabled !== false
        ),
        isStreaming: false,
        now: this.getNowDate(),
      });
      if (!verdict.allowed) {
        const recoveryLine =
          verdict.replacement ||
          this.buildCleanLineForCurrentStep(
            currentField,
            this.collectedState.getDetails()
          );
        this.guardBlockCount += 1;
        if (
          verdict.reason === 'locked_field_reask' ||
          verdict.reason === 'step_question_already_asked'
        ) {
          console.error(
            `[VoiceSession ${this.sessionId}] [BUG][ReaskCapturedField] field=${verdict.askedStep || currentField} | reason=${verdict.reason} | step=${currentField} | blocked_text="${rawDraft.slice(0, 220)}"`
          );
        }
        console.warn(
          `[VoiceSession ${this.sessionId}] Outbound speech blocked | reason=${verdict.reason}${verdict.detail ? ` (${verdict.detail})` : ''} | step=${currentField} | guard_blocks=${this.guardBlockCount} | blocked_text="${rawDraft.slice(0, 220)}" | recovery_line="${recoveryLine}"`
        );
        if (this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN) {
          console.info(
            `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=guard_blocked:${verdict.reason || 'guard_blocked'} | attempt=${this.recoveryAttemptsThisTurn + 1} | consecutive_empty=${this.consecutiveEmptyRepliesThisTurn} | step=${currentField} | line="${recoveryLine}"`
          );
          this.discardAgentDraft();
          this.triggerGuardRecovery(verdict.reason || 'guard_blocked', recoveryLine);
          return;
        }
        // Recovery budget exhausted: NEVER leak the blocked draft or leave silence.
        // Record the verified state-backed replacement line (1:1 parity) and release to waiting.
        console.info(
          `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=guard_blocked:${verdict.reason || 'guard_blocked'} | budget_exhausted=true | step=${currentField} | line="${recoveryLine}"`
        );
        this.discardAgentDraft();
        this.controller.onGeminiTurnComplete('');
        if (
          recoveryLine &&
          !(
            this.savedBooking &&
            this.finalBookingConfirmationSpoken &&
            verdict.reason === 'confirmation_already_locked'
          )
        ) {
          this.recordServerTranscriptEntry('agent-guard-final', recoveryLine, currentField);
        }
        this.awaitingPostToolAudio = false;
        this.awaitingModelReplyGuardUntilMs = 0;
        this.clearBridgingTimer();
        this.clearTurnStallTimer();
        this.controller.abortSuppressedTurnToWaiting();
        return;
      }
    }

    // If agent just delivered a final callback thank-you / goodbye line without a follow-up question,
    // arm fast <=2s auto-hangup BEFORE onGeminiTurnComplete transitions to CLOSING!
    if (
      rawDraft &&
      (this.callbackAgreed || this.callbackOffered) &&
      !this.controller.isAutoHangupClosingMode() &&
      /(?:dhanyavaad|dhanyawad|thank\s+you|namaste|goodbye|alvida|धन्यवाद|नमस्ते)/iu.test(
        rawDraft
      ) &&
      !/[?？]/.test(rawDraft)
    ) {
      this.controller.markWorkCompleteForAutoHangup(
        'Callback closing spoken — ended automatically after closing line',
        'closing_clear_goodbye'
      );
    }

    // On an emergency turn, guarantee the model reply actually delivered 108 guidance
    // with zero medical advice and no booking questions.
    if (
      this.emergencyTurnActive &&
      rawDraft &&
      !this.controller.isWatchdogClosing()
    ) {
      const askedOnEmergency = detectAskedFieldInAgentText(rawDraft);
      const badMedical = containsMedicalAdvice(rawDraft);
      const badBookingQ = askedOnEmergency !== null && askedOnEmergency !== 'greeting';
      const missing108 = !/\b108\b|१०८/.test(rawDraft);
      if (badMedical || badBookingQ || missing108) {
        const failReason = badMedical
          ? 'emergency_medical_advice'
          : badBookingQ
            ? `emergency_booking_question_${askedOnEmergency}`
            : 'emergency_missing_108';
        console.error(
          `[VoiceSession ${this.sessionId}] [CRITICAL] ${failReason} | enforcing_108_template | text="${rawDraft.slice(0, 180)}"`
        );
        this.discardAgentDraft();
        if (this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN) {
          this.recoveryAttemptsThisTurn += 1;
          this.emitGuaranteedEmergencyGuidance(failReason, this.emergencyCategory);
          return;
        }
        // Budget exhausted: still record only the verified template line, never leak bad text.
        this.controller.onGeminiTurnComplete('');
        this.controller.abortSuppressedTurnToWaiting();
        return;
      }
    }

    const done = this.controller.onGeminiTurnComplete(rawDraft);
    this.clearBridgingTimer();
    this.clearTurnStallTimer();
    // Keep slot-conflict guard relaxed across turns while negotiating an unavailable slot
    this.isSlotConflictTurn = this.slotConflictActive;
    this.syncControllerGuardContext();

    const finalClean = deduplicateReplySentences(rawDraft).cleaned;
    if (done.wasSuppressed) {
      this.discardAgentDraft();
    } else if (finalClean) {
      // Avoid writing a duplicate identical emergency template entry if already recorded this turn
      const skipDuplicateEmergencyTranscript =
        this.emergencyTemplateEmittedThisTurn &&
        this.emergencyLastTemplateLine &&
        finalClean.trim() === this.emergencyLastTemplateLine.trim();
      this.emergencyTemplateEmittedThisTurn = false;

      // Record suggested doctor (WITHOUT auto-locking details.doctor_name) so caller's "yes" locks it
      this.collectedState.ingestAgentUtterance(finalClean, this.activeDoctors);

      // Track when the confirmation summary has been spoken to the caller
      if (
        currentField === 'confirm' &&
        !this.savedBooking &&
        (isConfirmationSummaryRequest(finalClean) ||
          /jaankari\s+sahi|sab\s+sahi|जानकारी\s+सही|सब\s+सही/iu.test(finalClean))
      ) {
        this.summarySpokenForCurrentState = true;
      }

      // Track that final booking confirmation was spoken once (and record Appointment ID parity)
      if (this.savedBooking) {
        const idDigits = (this.savedBooking.id.match(/(\d+)$/)?.[1] || '').replace(/^0+/, '');
        const mentionsId =
          finalClean.includes(this.savedBooking.id) ||
          Boolean(idDigits && new RegExp(`\\b0*${idDigits}\\b`).test(finalClean)) ||
          /(?:appointment\s+number|booking\s+(?:id|number)|अपॉइंटमेंट\s+नंबर|बुकिंग\s+(?:आईडी|नंबर))/iu.test(
            finalClean
          );
        if (mentionsId) {
          this.appointmentIdSpoken = true;
        }
        if (!this.finalBookingConfirmationSpoken) {
          this.finalBookingConfirmationSpoken = true;
          if (!mentionsId) {
            console.warn(
              `[VoiceSession ${this.sessionId}] Final booking confirmation omitted Appointment ID | booking_id=${this.savedBooking.id} | text="${finalClean.slice(0, 180)}"`
            );
          }
        }
      }

      if (!skipDuplicateEmergencyTranscript) {
        const entryId =
          this.activeAgentDraftId ||
          `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const nowIso = new Date().toISOString();
        const finalEntry: TranscriptEntry = {
          id: entryId,
          speaker: 'agent',
          text: finalClean,
          timestamp: nowIso,
        };
        this.transcript.push(finalEntry);
        this.fullHistory.record('agent', finalClean, currentField, nowIso);
        this.transport.sendEvent({ type: 'transcript', entry: finalEntry });
        this.syncHub.notifyCallUpdated(this.buildActiveCallSnapshot());
        this.syncActiveCallLogInBackground();
      }
      this.activeAgentDraft = '';
      this.activeAgentDraftId = null;
    } else {
      this.discardAgentDraft();
    }

    if (!done.wasSuppressed && !done.isBridging) {
      this.latency.flushTurn();
      this.transport.sendEvent({ type: 'agent_turn_complete' });
    }
  }

  private async handleToolCalls(
    functionCalls: Array<{
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }>
  ): Promise<void> {
    if (this.stopped || !this.liveSession) return;

    this.clearConfirmSaveTimer();
    this.pendingToolCallInFlight = true;
    this.awaitingPostToolAudio = true;
    this.armBridgingTimer();

    const functionResponses: Array<{
      id: string;
      name: string;
      response: Record<string, unknown>;
    }> = [];

    for (const call of functionCalls) {
      const toolName = (call.name || '').trim();
      const toolId = call.id || `tool-${Date.now()}`;
      const args = (call.args || {}) as Record<string, unknown>;
      if (!toolName) continue;

      if (toolName === 'save_booking' && this.savedBooking) {
        const spokenNumHi = formatSpokenAppointmentNumber(
          this.savedBooking.id,
          'hindi'
        );
        const spokenNumEn = formatSpokenAppointmentNumber(
          this.savedBooking.id,
          'english'
        );
        functionResponses.push({
          id: toolId,
          name: toolName,
          response: {
            ok: true,
            already_saved: true,
            booking_id: this.savedBooking.id,
            booking: this.savedBooking,
            spoken_appointment_number_hi: spokenNumHi,
            spoken_appointment_number_en: spokenNumEn,
            instruction: `Booking ALREADY saved (${this.savedBooking.id}). Speak final confirmation once including the appointment number (${spokenNumHi ? `"${spokenNumHi}"` : this.savedBooking.id} / ${spokenNumEn ? `"${spokenNumEn}"` : this.savedBooking.id}) and thank the caller.`,
          },
        });
        continue;
      }

      if (toolName === 'save_booking') {
        const dNow = this.collectedState.getDetails();
        const sig = `${dNow.doctor_name}|${dNow.date}|${dNow.time}|${dNow.phone}|${String(dNow.confirmed)}`;
        if (sig !== this.saveBookingIntentSignature) {
          this.saveBookingIntentSignature = sig;
          this.saveBookingAttemptsForIntent = 0;
          this.saveBookingBlockedConflict = false;
        }
        if (
          this.saveBookingBlockedConflict ||
          this.saveBookingAttemptsForIntent >= MAX_SAVE_BOOKING_ATTEMPTS_PER_INTENT
        ) {
          const capReason = this.saveBookingBlockedConflict
            ? 'double_booking_conflict_cap'
            : 'retry_cap_reached';
          console.warn(
            `[VoiceSession ${this.sessionId}] save_booking attempt | call_id=${this.sessionId} | attempt=${this.saveBookingAttemptsForIntent + 1} | ok=false | reason=${capReason}`
          );
          if (!this.saveBookingBlockedConflict) {
            this.callbackOffered = true;
            this.controller.markWorkCompleteForAutoHangup(
              'save_booking retry cap reached — reception callback fallback',
              'closing_clear_goodbye'
            );
          }
          const isEnglishCap = this.callerLanguage === 'english';
          const callbackNumCap = this.settings.human_callback_number.trim();
          const callbackFallbackHi = callbackNumCap
            ? `माफ़ कीजिए, अभी अपॉइंटमेंट सेव करने में दिक्कत आ रही है। हमारी रिसेप्शन टीम आपको ${callbackNumCap} से कॉल करके कन्फर्म कर देगी। धन्यवाद!`
            : 'माफ़ कीजिए, अभी अपॉइंटमेंट सेव करने में दिक्कत आ रही है। हमारी रिसेप्शन टीम आपको कॉल करके कन्फर्म कर देगी। धन्यवाद!';
          const callbackFallbackEn = callbackNumCap
            ? `I am sorry, there is trouble saving your appointment right now. Our reception team will call you back from ${callbackNumCap} to confirm. Thank you!`
            : 'I am sorry, there is trouble saving your appointment right now. Our reception team will call you back shortly to confirm. Thank you!';
          const conflictCapMsgHi = buildDoubleBookingMessage(
            this.doubleBookingExisting,
            'hindi'
          );
          const conflictCapMsgEn = buildDoubleBookingMessage(
            this.doubleBookingExisting,
            'english'
          );
          functionResponses.push({
            id: toolId,
            name: toolName,
            response: {
              ok: false,
              do_not_retry_save: true,
              stop_retrying: true,
              blocked_reason: capReason,
              spoken_message_hi: this.saveBookingBlockedConflict
                ? conflictCapMsgHi
                : callbackFallbackHi,
              spoken_message_en: this.saveBookingBlockedConflict
                ? conflictCapMsgEn
                : callbackFallbackEn,
              error: this.saveBookingBlockedConflict
                ? `STOP RETRYING save_booking. Speak this exact message verbatim: "${isEnglishCap ? conflictCapMsgEn : conflictCapMsgHi}"`
                : `STOP RETRYING save_booking. Speak this fallback once and close: "${isEnglishCap ? callbackFallbackEn : callbackFallbackHi}"`,
            },
          });
          continue;
        }
        this.saveBookingAttemptsForIntent += 1;
        this.saveBookingTotalAttempts += 1;
      }

      const t0 = Date.now();
      try {
        // Execute every tool call FRESH against the repository — zero per-session tool caching
        const result = await executeAgentTool(toolName, args, {
          settings: this.settings,
          repo: this.repo,
          syncHook: this.syncHook,
          mode: this.mode,
          bookingSource:
            this.transport.transportType === 'sip' ? 'sip_call' : 'agent_call',
          followupId: this.followupTask?.id ?? null,
          followupAppointmentId: this.followupTask?.appointment_id ?? null,
          requireCapturedInCall: this.mode === 'inbound',
          isReconfirmationRequired: () =>
            this.collectedState.isReconfirmationRequired(),
          hasCompletedCancelOrReschedule: this.cancelOrRescheduleCompleted,
          whatsappConfirmationEnabled: Boolean(
            this.whatsappService?.isConfigured() &&
              !this.isDemoMode &&
              !this.whatsappObjection &&
              this.settings.whatsappConfirmationEnabled !== false
          ),
          now: this.getNowDate(),
          getTranscript: () => [...this.transcript],
          getDetails: () => this.collectedState.getDetails(),
          setDetails: (next) => {
            this.collectedState.applyToolPatch(next, {
              now: this.getNowDate(),
            });
          },
        });

        const durationMs = Date.now() - t0;
        this.latency.recordToolCall(toolName, durationMs, false);
        const blockedReason =
          typeof result.response.blocked_reason === 'string'
            ? result.response.blocked_reason
            : result.response.ok === true
              ? 'none'
              : 'unknown';
        if (toolName === 'save_booking') {
          console.info(
            `[VoiceSession ${this.sessionId}] save_booking attempt | call_id=${this.sessionId} | attempt=${this.saveBookingAttemptsForIntent} | ok=${String(result.response.ok === true)} | reason=${blockedReason}`
          );
        }
        console.info(
          `[VoiceSession ${this.sessionId}] Tool executed | tool=${toolName} | ok=${String(result.response.ok === true)} | duration=${durationMs}ms | summary="${result.summary}"`
        );

        const updatedDetails = this.collectedState.getDetails();
        this.controller.onToolCall(toolName, updatedDetails);

        const isConfirmGateBlock =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          (blockedReason === 'caller_confirmation_required' ||
            blockedReason === 'reconfirmation_required');
        const isWrongToolBlock =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          blockedReason === 'wrong_tool_for_existing_booking_intent';
        const isTimeMismatchBlock =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          blockedReason === 'time_mismatch';
        const isDoubleBookingConflict =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          (result.response.conflict === true ||
            blockedReason === 'double_booking_conflict');
        const isMissingFieldsBlock =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          blockedReason === 'missing_current_call_fields';
        const isInvalidDateBlock =
          toolName === 'save_booking' &&
          result.response.ok === false &&
          blockedReason === 'invalid_or_past_date';
        const isConflictOrUnavailable =
          result.response.conflict === true ||
          result.response.slot_conflict === true ||
          (result.response.ok === false &&
            (toolName === 'save_booking' || toolName === 'update_booking') &&
            !isConfirmGateBlock &&
            !isWrongToolBlock &&
            !isTimeMismatchBlock &&
            !isMissingFieldsBlock &&
            !isInvalidDateBlock &&
            blockedReason !== 'invalid_problem_field' &&
            blockedReason !== 'night_time_not_allowed');
        const isScheduleOrAvailabilityLookup =
          toolName === 'get_doctor_schedule' ||
          toolName === 'get_doctors_for_problem';

        if (isConfirmGateBlock) {
          this.saveBookingConfirmBlockCount += 1;
          console.warn(
            `[VoiceSession ${this.sessionId}] save_booking confirmation gate block #${this.saveBookingConfirmBlockCount} | reason=${blockedReason}`
          );
          if (this.saveBookingConfirmBlockCount >= 2) {
            result.response = {
              ...result.response,
              stop_retrying: true,
              spoken_message_hi: 'क्या यह जानकारी सही है?',
              spoken_message_en: 'Is all this information correct?',
              error:
                'STOP RETRYING save_booking until the caller responds! Ask "क्या यह जानकारी सही है?" once clearly and wait for the caller.',
            };
          }
        } else if (isDoubleBookingConflict) {
          this.saveBookingBlockedConflict = true;
          this.slotConflictActive = true;
          this.isSlotConflictTurn = true;
          const existingRaw = result.response.existing_booking as
            | ExistingBookingSummaryForSpeech
            | null
            | undefined;
          const existingId =
            typeof result.response.existing_booking_id === 'string' &&
            result.response.existing_booking_id.trim()
              ? result.response.existing_booking_id.trim()
              : existingRaw?.id || null;
          this.doubleBookingExisting = existingRaw
            ? { ...existingRaw, id: existingId }
            : existingId
              ? { id: existingId }
              : null;
          if (existingId && !this.matchedBookingId) {
            this.matchedBookingId = existingId;
          }
          if (this.controller.isConfirmationLocked()) {
            this.controller.unlockForSingleFieldChange('time');
          }
          result.response = {
            ...result.response,
            stop_retrying: true,
          };
        } else if (isInvalidDateBlock) {
          if (this.controller.isConfirmationLocked()) {
            this.controller.unlockForSingleFieldChange('date');
          }
          result.response = {
            ...result.response,
            stop_retrying: true,
          };
        } else if (blockedReason === 'invalid_problem_field') {
          this.collectedState.clearServiceForContamination();
          if (this.controller.isConfirmationLocked()) {
            this.controller.unlockForSingleFieldChange('service');
          }
          result.response = {
            ...result.response,
            stop_retrying: true,
          };
        } else if (isWrongToolBlock || isTimeMismatchBlock) {
          // Do NOT mark as slotConflictActive or unlock time; handle the exact reason cleanly in this turn.
          if (
            this.saveBookingAttemptsForIntent >= MAX_SAVE_BOOKING_ATTEMPTS_PER_INTENT &&
            isTimeMismatchBlock
          ) {
            this.callbackOffered = true;
          }
          result.response = {
            ...result.response,
            stop_retrying: true,
          };
        } else if (isConflictOrUnavailable) {
          this.slotConflictActive = true;
          this.isSlotConflictTurn = true;
          if (this.controller.isConfirmationLocked()) {
            this.controller.unlockForSingleFieldChange('time');
          }
        } else if (isScheduleOrAvailabilityLookup) {
          this.isSlotConflictTurn = true;
          if (toolName === 'get_doctors_for_problem') {
            const exactMatch = result.response.exact_match !== false;
            const altCount =
              typeof result.response.alternative_count === 'number'
                ? result.response.alternative_count
                : 0;
            if (
              typeof result.response.suggested_doctor === 'string' &&
              result.response.suggested_doctor.trim()
            ) {
              // Store suggested doctor (exact OR nearest alternative) WITHOUT locking details.doctor_name until caller agrees!
              const isAlternative = !exactMatch && altCount > 0;
              this.collectedState.setSuggestedDoctorName(
                result.response.suggested_doctor.trim(),
                isAlternative
              );
              if (isAlternative) {
                this.alternativeDoctorOffered = true;
              }
            } else if (result.response.matched_count === 0 && altCount === 0) {
              this.callbackOffered = true;
            }
          }
        }

        if (result.foundBookings) {
          this.foundBookings = result.foundBookings;
        }

        // If Gemini invoked find_booking while intent was still 'unknown', mark intent='inquiry'
        // so follow-up lookup replies ("आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है,
        // कृपया अपना रजिस्टर्ड मोबाइल नंबर बताइए") are NEVER blocked by new-booking step order!
        if (
          toolName === 'find_booking' &&
          this.collectedState.getDetails().intent === 'unknown'
        ) {
          this.collectedState.applyToolPatch({ intent: 'inquiry' });
        }

        if (result.booking && result.action === 'cancelled') {
          // Do NOT assign a cancelled booking to `this.savedBooking` so a subsequent
          // new booking in the same call never falsely returns `already_saved: true`!
          this.cancelledBookingId = result.booking.id;
          this.cancelOrRescheduleCompleted = true;
          this.matchedBookingId = result.booking.id;
          this.saveBookingBlockedConflict = false;
          this.doubleBookingExisting = null;
          this.saveBookingAttemptsForIntent = 0;
          this.saveBookingIntentSignature = '';
        } else if (
          result.booking &&
          (result.action === 'created' || result.action === 'updated')
        ) {
          this.savedBooking = result.booking;
          this.matchedBookingId = result.booking.id;
          this.doubleBookingExisting = null;
          if (result.action === 'updated') {
            this.cancelOrRescheduleCompleted = true;
            this.saveBookingBlockedConflict = false;
            this.saveBookingAttemptsForIntent = 0;
            this.saveBookingIntentSignature = '';
          }
        } else if (
          toolName === 'find_booking' &&
          result.booking &&
          result.response.active_count === 1
        ) {
          this.matchedBookingId = result.booking.id;
        }

        if (
          result.response.ok === true &&
          (toolName === 'save_booking' ||
            toolName === 'update_booking' ||
            toolName === 'cancel_booking' ||
            toolName === 'save_no_show_reason')
        ) {
          this.saveBookingConfirmBlockCount = 0;
          this.saveBookingBlockedConflict = false;
          this.slotConflictActive = false;
          this.isSlotConflictTurn = false;
          this.controller.markWorkCompleteForAutoHangup(
            'Booking confirmed — ended automatically after closing line',
            'closing_clear_goodbye'
          );
        }

        this.syncControllerGuardContext();
        this.transport.sendEvent({
          type: 'details',
          details: this.collectedState.getDetails(),
        });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());

        if (result.action) {
          this.transport.sendEvent({
            type: 'booking_updated',
            action: result.action,
            booking: result.booking,
          });
          if (result.action === 'created' && result.booking) {
            this.emitBookingConfirmedIfDemo(result.booking);
          }
          if (
            !this.isDemoMode &&
            this.whatsappService &&
            result.booking &&
            (result.action === 'created' || result.action === 'updated')
          ) {
            const eventBooking = result.booking;
            const eventAction = result.action;
            if (this.whatsappObjection) {
              void this.whatsappService
                .optOutPhone(eventBooking.phone, 'voice_objection')
                .catch(() => {});
            } else {
              void this.whatsappService
                .sendBookingConfirmation(
                  eventBooking,
                  eventAction === 'updated' ? 'rescheduled' : 'created'
                )
                .catch((err) =>
                  console.warn(
                    `[VoiceSession ${this.sessionId}] WhatsApp confirmation error:`,
                    err instanceof Error ? err.message : err
                  )
                );
            }
          }
        }

        if (result.bookingsChanged) {
          if (result.action === 'created' && result.booking) {
            this.syncHub.notifyBookingCreated(result.booking);
          }
          const allAppointments = await this.repo.listAppointments();
          this.syncHub.notifyAppointmentsChanged(allAppointments);
        }

        if (result.followupsChanged) {
          const allFollowups = await this.repo.listFollowups();
          this.syncHub.notifyFollowupsChanged(allFollowups);
        }

        functionResponses.push({
          id: toolId,
          name: toolName,
          response: result.response,
        });
      } catch (err) {
        const durationMs = Date.now() - t0;
        this.latency.recordToolCall(toolName, durationMs, false);
        const message =
          err instanceof Error ? err.message : 'Tool execution error';
        console.error(
          `[VoiceSession ${this.sessionId}] Tool executed | tool=${toolName} | ok=false | duration=${durationMs}ms | summary="${message}"`
        );
        functionResponses.push({
          id: toolId,
          name: toolName,
          response: { ok: false, error: message },
        });
      }
    }

    this.pendingToolCallInFlight = false;

    if (this.stopped || !this.liveSession || functionResponses.length === 0) {
      return;
    }

    // Reset pre-tool audio flag and unlock post-tool answer cleanly so any prior
    // empathy/bridging audio never blocks or masks the real post-tool response.
    this.currentTurnHadAudio = false;
    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;
    this.suppressTailOnlyUntilComplete = false;
    this.awaitingModelReplyGuardUntilMs =
      Date.now() + MODEL_REPLY_START_ECHO_GUARD_MS;
    this.controller.beginPostToolResponse();

    try {
      this.liveSession.sendToolResponse({ functionResponses });
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] sendToolResponse error:`,
        err
      );
    }
  }

  private getLanguageDirective(): string {
    if (this.callerLanguage === 'hindi') {
      return 'IMPORTANT: Write and speak strictly in natural Hindi using Devanagari script ONLY (देवनागरी) — NEVER use Urdu/Arabic, Bengali, or other scripts, and NEVER switch to English.';
    }
    if (this.callerLanguage === 'hinglish') {
      return 'IMPORTANT: Write and speak in warm natural Hindi using Devanagari script ONLY (देवनागरी) — NEVER use Urdu/Arabic or Bengali script, and NEVER force English on a Hindi caller.';
    }
    return 'IMPORTANT: Reply FULLY in simple, clear Indian English (polite, plain words, natural Indian phrasing, no American/British slang or accent). NEVER speak Hindi or mix Hindi words into English sentences.';
  }

  private buildExistingBookingGuidance(details: CollectedDetails): string {
    const langRule = this.getLanguageDirective();
    if (details.intent === 'cancel') {
      return `The caller wants to CANCEL an existing appointment (do NOT ask age or start a new booking). Ask for their registered phone number or name if not checked yet, call find_booking to list ALL active appointments, confirm which one to cancel, and call cancel_booking. ${langRule}`;
    }
    if (details.intent === 'inquiry') {
      return `The caller wants to CHECK their existing appointments (do NOT start a new booking). Ask for their registered phone number or name if not checked yet, call find_booking, and list ALL active appointments clearly. ${langRule}`;
    }
    return `The caller wants to RESCHEDULE an existing appointment (do NOT ask age or problem, and NEVER call save_booking to create a new booking). Ask for their registered phone number or name if not checked yet, call find_booking to list ALL active appointments, confirm which one to move plus the new date/time, and call update_booking. ${langRule}`;
  }

  private areAllRequiredBookingFieldsReady(details: CollectedDetails): boolean {
    if (this.collectedState.needsTimeClarification()) return false;
    if (this.collectedState.hasPendingNameConfirmation()) return false;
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
   * Server-side verified save fallback: runs ONLY when the caller has ALREADY explicitly
   * confirmed (`details.confirmed === true`), all 7 fields are validly captured, and
   * Gemini either stalled after "haan" or tried to announce confirmation without calling `save_booking`.
   */
  private async executeVerifiedSaveBookingFallback(): Promise<void> {
    this.clearConfirmSaveTimer();
    if (
      this.stopped ||
      this.savedBooking ||
      this.pendingToolCallInFlight ||
      this.pendingSaveFallbackInFlight ||
      this.slotConflictActive
    ) {
      return;
    }
    const details = this.collectedState.getDetails();
    if (!details.confirmed || !this.areAllRequiredBookingFieldsReady(details)) {
      return;
    }

    const sig = `${details.doctor_name}|${details.date}|${details.time}|${details.phone}|${String(details.confirmed)}`;
    if (sig !== this.saveBookingIntentSignature) {
      this.saveBookingIntentSignature = sig;
      this.saveBookingAttemptsForIntent = 0;
      this.saveBookingBlockedConflict = false;
    }
    if (
      this.saveBookingBlockedConflict ||
      this.saveBookingAttemptsForIntent >= MAX_SAVE_BOOKING_ATTEMPTS_PER_INTENT
    ) {
      return;
    }
    this.saveBookingAttemptsForIntent += 1;
    this.saveBookingTotalAttempts += 1;

    this.pendingSaveFallbackInFlight = true;
    this.pendingToolCallInFlight = true;
    const t0 = Date.now();
    try {
      const result = await executeAgentTool(
        'save_booking',
        {
          name: details.name,
          age: parseAge(details.age) ?? details.age,
          phone: details.phone,
          service: details.service,
          doctor_name: details.doctor_name,
          date: details.date,
          time: details.time,
        },
        {
          settings: this.settings,
          repo: this.repo,
          syncHook: this.syncHook,
          mode: this.mode,
          bookingSource:
            this.transport.transportType === 'sip' ? 'sip_call' : 'agent_call',
          requireCapturedInCall: this.mode === 'inbound',
          isReconfirmationRequired: () =>
            this.collectedState.isReconfirmationRequired(),
          hasCompletedCancelOrReschedule: this.cancelOrRescheduleCompleted,
          now: this.getNowDate(),
          getTranscript: () => [...this.transcript],
          getDetails: () => this.collectedState.getDetails(),
          setDetails: (next) => {
            this.collectedState.applyToolPatch(next, {
              now: this.getNowDate(),
            });
          },
        }
      );

      const durationMs = Date.now() - t0;
      this.latency.recordToolCall('save_booking', durationMs, false);
      const fbReason =
        typeof result.response.blocked_reason === 'string'
          ? result.response.blocked_reason
          : result.response.ok === true
            ? 'none'
            : 'unknown';
      console.info(
        `[VoiceSession ${this.sessionId}] save_booking attempt | call_id=${this.sessionId} | attempt=${this.saveBookingAttemptsForIntent} | ok=${String(result.response.ok === true)} | reason=${fbReason}`
      );
      console.info(
        `[VoiceSession ${this.sessionId}] Tool executed | tool=save_booking | ok=${String(result.response.ok === true)} | duration=${durationMs}ms | summary="${result.summary}"`
      );

      const updatedDetails = this.collectedState.getDetails();
      this.controller.onToolCall('save_booking', updatedDetails);

      if (result.response.ok === true && result.booking) {
        this.savedBooking = result.booking;
        this.matchedBookingId = result.booking.id;
        this.saveBookingBlockedConflict = false;
        this.slotConflictActive = false;
        this.isSlotConflictTurn = false;
        this.controller.markWorkCompleteForAutoHangup(
          'Booking confirmed — ended automatically after closing line',
          'closing_clear_goodbye'
        );
        this.syncControllerGuardContext();

        this.transport.sendEvent({ type: 'details', details: updatedDetails });
        this.syncHub.notifyCallDetailsUpdated(this.buildActiveCallSnapshot());
        this.transport.sendEvent({
          type: 'booking_updated',
          action: 'created',
          booking: result.booking,
        });
        this.emitBookingConfirmedIfDemo(result.booking);
        this.syncHub.notifyBookingCreated(result.booking);
        const allAppointments = await this.repo.listAppointments();
        this.syncHub.notifyAppointmentsChanged(allAppointments);

        const spokenConfirm = this.buildCleanLineForCurrentStep(
          'confirm',
          updatedDetails
        );
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `Booking SAVED (${result.booking.id}). Speak ONLY this verified final confirmation verbatim once, then thank the caller and stop: "${spokenConfirm}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
      } else if (result.response.conflict === true) {
        this.saveBookingBlockedConflict = true;
        this.slotConflictActive = true;
        this.isSlotConflictTurn = true;
        if (this.controller.isConfirmationLocked()) {
          this.controller.unlockForSingleFieldChange('time');
        }
        const existingRaw = result.response.existing_booking as
          | ExistingBookingSummaryForSpeech
          | null
          | undefined;
        const existingId =
          typeof result.response.existing_booking_id === 'string' &&
          result.response.existing_booking_id.trim()
            ? result.response.existing_booking_id.trim()
            : existingRaw?.id || null;
        this.doubleBookingExisting = existingRaw
          ? { ...existingRaw, id: existingId }
          : existingId
            ? { id: existingId }
            : null;
        if (existingId && !this.matchedBookingId) {
          this.matchedBookingId = existingId;
        }
        this.syncControllerGuardContext();
        const isEnglish = this.callerLanguage === 'english';
        const conflictLine = isEnglish
          ? typeof result.response.spoken_message_en === 'string' &&
            result.response.spoken_message_en.trim()
            ? result.response.spoken_message_en.trim()
            : buildDoubleBookingMessage(this.doubleBookingExisting, 'english')
          : typeof result.response.spoken_message_hi === 'string' &&
              result.response.spoken_message_hi.trim()
            ? result.response.spoken_message_hi.trim()
            : buildDoubleBookingMessage(this.doubleBookingExisting, 'hindi');
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `Slot conflict while saving. DO NOT retry save_booking or say booked. Speak ONLY this line verbatim: "${conflictLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
      } else {
        this.syncControllerGuardContext();
        const isEnglish = this.callerLanguage === 'english';
        const specificMsg = isEnglish
          ? typeof result.response.spoken_message_en === 'string'
            ? result.response.spoken_message_en.trim()
            : ''
          : typeof result.response.spoken_message_hi === 'string'
            ? result.response.spoken_message_hi.trim()
            : '';
        const callbackNum = this.settings.human_callback_number.trim();
        const hitRetryCap =
          this.saveBookingAttemptsForIntent >= MAX_SAVE_BOOKING_ATTEMPTS_PER_INTENT;
        if (hitRetryCap) {
          this.callbackOffered = true;
        }
        const failLine =
          specificMsg ||
          (isEnglish
            ? callbackNum
              ? `I am sorry, the system could not save your appointment right now. Our reception team will call you back from ${callbackNum} to confirm. Thank you!`
              : 'I am sorry, the system could not save your appointment right now. Our reception team will call you back shortly to confirm. Thank you!'
            : callbackNum
              ? `माफ़ कीजिए, अभी सिस्टम में अपॉइंटमेंट सेव नहीं हो पाई। हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल करके कन्फर्म कर देगी। धन्यवाद!`
              : 'माफ़ कीजिए, अभी सिस्टम में अपॉइंटमेंट सेव नहीं हो पाई। हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल करके कन्फर्म कर देगी।');
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `save_booking FAILED (${fbReason}). DO NOT announce the appointment as booked and DO NOT retry blindly. Speak ONLY this line verbatim: "${failLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.waitingWatchdogMs);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[VoiceSession ${this.sessionId}] Verified save fallback failed: ${msg}`
      );
    } finally {
      this.pendingSaveFallbackInFlight = false;
      this.pendingToolCallInFlight = false;
    }
  }

  private buildCleanLineForCurrentStep(
    field: IntakeFieldKey,
    details: CollectedDetails,
    preferredReplacement?: string
  ): string {
    const isEnglish = this.callerLanguage === 'english';
    if (this.savedBooking) {
      const readableDate = formatReadableCalendarDateWithWeekday(
        this.savedBooking.appointment_date
      );
      const spokenTime = isEnglish
        ? formatSpokenTimeEnglish(this.savedBooking.appointment_time)
        : formatSpokenTimeHindi(this.savedBooking.appointment_time);
      const apptNumLine = formatSpokenAppointmentNumber(
        this.savedBooking.id,
        isEnglish ? 'english' : 'hindi'
      );
      if (isEnglish) {
        return `Your appointment with ${this.savedBooking.doctor_name || getSpokenHospitalName(this.settings)} is confirmed for ${readableDate} at ${spokenTime}.${apptNumLine ? ` ${apptNumLine}` : ''} Thank you.`;
      }
      return `Aapki appointment ${this.savedBooking.doctor_name || getSpokenHospitalName(this.settings)} ke saath ${readableDate} ko ${spokenTime} par book ho gayi hai.${apptNumLine ? ` ${apptNumLine}` : ''} Dhanyavaad!`;
    }
    const pendingName = this.collectedState.getPendingNameConfirmation();
    if (pendingName) {
      return isEnglish
        ? `Your name is ${pendingName}, is that correct?`
        : `Aapka naam ${pendingName} hai, sahi hai?`;
    }
    const pendingPhoneReadback =
      this.collectedState.getPendingPhoneReadbackConfirm();
    if (pendingPhoneReadback) {
      const count = this.phoneReadbackPromptCount.get(pendingPhoneReadback) ?? 0;
      if (count === 0) {
        this.phoneReadbackPromptCount.set(pendingPhoneReadback, 1);
        const digitReadback = formatPhoneDigitByDigit(pendingPhoneReadback);
        return isEnglish
          ? `Your mobile number is ${digitReadback}, is that correct?`
          : `Aapka mobile number ${digitReadback} hai, kya ye sahi hai?`;
      }
      if (count === 1) {
        this.phoneReadbackPromptCount.set(pendingPhoneReadback, 2);
        return isEnglish ? 'Is that number correct?' : 'Kya ye number sahi hai?';
      }
      // Never repeat a 3rd time — clear pending readback so flow moves forward cleanly
      this.collectedState.clearPendingPhoneReadbackConfirm();
    }
    const pendingTime = this.collectedState.getPendingTimeClarification();
    if (pendingTime) {
      return isEnglish ? pendingTime.questionEn : pendingTime.questionHi;
    }
    if (
      !isEnglish &&
      preferredReplacement &&
      preferredReplacement.trim() &&
      !(
        preferredReplacement === CLARIFICATION_LINE &&
        this.controller.hasClarificationBeenUsed(field)
      )
    ) {
      // Never emit a replacement that re-asks a field already validly captured in state
      const replAsked = detectAskedFieldInAgentText(preferredReplacement);
      const replAlreadyCaptured =
        replAsked &&
        replAsked !== 'greeting' &&
        replAsked !== 'confirm' &&
        isFieldValidlyCaptured(details, replAsked);
      if (!replAlreadyCaptured) {
        return preferredReplacement.trim();
      }
    }
    const targetStep = getNextMissingStep(details, field);
    if (targetStep === 'confirm') {
      if (!this.areAllRequiredBookingFieldsReady(details)) {
        const missing = getNextMissingStep(details, 'name');
        return isEnglish
          ? ENGLISH_SHORT_STEP_QUESTION[missing]
          : SHORT_STEP_QUESTION[missing] || PLAIN_STEP_QUESTION[missing];
      }
      return buildSpokenConfirmationSummary(
        details,
        isEnglish ? 'english' : 'hindi'
      );
    }
    if (
      targetStep === 'phone' &&
      !details.phone &&
      this.collectedState.getPhoneFailedAttempts() > 0 &&
      !this.controller.hasClarificationBeenUsed('phone')
    ) {
      this.controller.markClarificationUsed('phone');
      return getFieldNotHeardLine('phone', isEnglish ? 'english' : 'hindi');
    }
    if (isEnglish) {
      return ENGLISH_SHORT_STEP_QUESTION[targetStep];
    }
    return SHORT_STEP_QUESTION[targetStep] || PLAIN_STEP_QUESTION[targetStep];
  }

  private getRecoveryWatchdogDelayMs(): number {
    return Math.min(this.waitingWatchdogMs, EMPTY_RECOVERY_WATCHDOG_MS);
  }

  private getSimplerQuestionForStep(
    field: IntakeFieldKey,
    details: CollectedDetails
  ): string {
    const isEnglish = this.callerLanguage === 'english';
    const targetStep = getNextMissingStep(details, field);
    if (targetStep === 'confirm') {
      return isEnglish
        ? 'Is all this information correct?'
        : 'क्या यह जानकारी सही है?';
    }
    if (isEnglish) {
      return ENGLISH_SHORT_STEP_QUESTION[targetStep];
    }
    return SHORT_STEP_QUESTION[targetStep] || PLAIN_STEP_QUESTION[targetStep];
  }

  private buildFillerPrefixedLine(line: string, tier: 1 | 2): string {
    const trimmed = String(line || '').trim();
    if (!trimmed) return trimmed;
    if (/^(?:एक\s+सेकंड|माफ़\s+कीजिए|one\s+second|sorry)/iu.test(trimmed)) {
      return trimmed;
    }
    if (this.callerLanguage === 'english') {
      return tier === 1
        ? `One second. ${trimmed}`
        : `Sorry, once more — ${trimmed}`;
    }
    return tier === 1
      ? `एक सेकंड जी। ${trimmed}`
      : `माफ़ कीजिए, दोबारा बताइए — ${trimmed}`;
  }

  private buildCallbackOfferAndCloseLine(): string {
    const callbackNum = this.settings.human_callback_number.trim();
    if (this.callerLanguage === 'english') {
      return callbackNum
        ? `Sorry, we are having trouble with the audio right now. Our reception team will call you back from ${callbackNum}. Thank you!`
        : 'Sorry, we are having trouble with the audio right now. Our reception team will call you back shortly. Thank you!';
    }
    return callbackNum
      ? `माफ़ कीजिए, अभी आवाज़ में दिक्कत आ रही है। हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल बैक कर लेगी। धन्यवाद!`
      : 'माफ़ कीजिए, अभी आवाज़ में दिक्कत आ रही है। हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल बैक कर लेगी। धन्यवाद!';
  }

  private recordServerTranscriptEntry(
    idPrefix: string,
    text: string,
    field: IntakeFieldKey
  ): void {
    const clean = text.trim();
    if (!clean) return;
    const nowIso = new Date().toISOString();
    const entry: TranscriptEntry = {
      id: `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      speaker: 'agent',
      text: clean,
      timestamp: nowIso,
    };
    this.transcript.push(entry);
    this.fullHistory.record('agent', clean, field, nowIso);
    this.transport.sendEvent({ type: 'transcript', entry });
    this.syncHub.notifyCallUpdated(this.buildActiveCallSnapshot());
  }

  private emitGuaranteedEmergencyGuidance(
    trigger: string,
    category: EmergencyCategory | null
  ): void {
    const field = this.controller.getCurrentField();
    const guidanceLine = buildEmergencyGuidanceLine(
      this.settings.emergencyNumber,
      this.callerLanguage === 'english' ? 'english' : 'hindi'
    );
    const emittedAt = new Date().toISOString();
    this.emergencyGuidanceSpoken = true;
    this.emergencyGuidanceSpokenAt = emittedAt;
    this.emergencyTemplateEmittedThisTurn = true;
    this.emergencyLastTemplateLine = guidanceLine;

    const alreadyRecordedIdentical =
      this.transcript.length > 0 &&
      this.transcript[this.transcript.length - 1].speaker === 'agent' &&
      this.transcript[this.transcript.length - 1].text === guidanceLine;
    if (!alreadyRecordedIdentical) {
      this.recordServerTranscriptEntry(
        trigger === 'emergency_detected' ? 'agent-emerg-tpl' : 'agent-emerg-rec',
        guidanceLine,
        field
      );
    }

    console.info(
      `[VoiceSession ${this.sessionId}] emergency_guidance_spoken=true | call_id=${this.sessionId} | timestamp=${emittedAt} | category=${category || this.emergencyCategory || 'general_emergency'} | trigger=${trigger} | audio_template=true | line="${guidanceLine}"`
    );

    const langRule = this.getLanguageDirective();
    const prefix =
      trigger === 'emergency_detected'
        ? `EMERGENCY DETECTED (${category || 'general_emergency'}): STOP the booking flow immediately! Do NOT ask any booking question (name/age/phone/doctor/date/time) and give NO medical advice, NO diagnosis, and NO medicine suggestions. Speak ONLY this calm emergency guidance verbatim: "${guidanceLine}". ${langRule}`
        : `EMERGENCY RECOVERY: Speak ONLY this calm 108 emergency guidance verbatim right now: "${guidanceLine}". ${langRule}`;

    this.controller.beginForcedCleanStepLineTurn();
    this.sendClientContent(prefix, true);
    this.armTurnStallTimer(
      trigger === 'emergency_detected'
        ? this.waitingWatchdogMs
        : this.getRecoveryWatchdogDelayMs()
    );
  }

  private triggerEscalatedAudibleRecovery(
    reason: string,
    options?: { isPostTool?: boolean; partialText?: string }
  ): void {
    const field = this.controller.getCurrentField();
    const details = this.collectedState.getDetails();
    const langRule = this.getLanguageDirective();
    const watchdogMs = this.getRecoveryWatchdogDelayMs();

    // Emergency turns always speak 108 guidance immediately — never callback-close an emergency.
    if (this.emergencyTurnActive) {
      this.recoveryCount += 1;
      console.error(
        `[VoiceSession ${this.sessionId}] [CRITICAL] empty_reply_on_emergency_turn | audible_recovery | call_id=${this.sessionId} | trigger=${reason} | count=${this.emptyReplyCount} | step=${field}`
      );
      void watchdogMs;
      this.emitGuaranteedEmergencyGuidance(
        `empty_reply:${reason}`,
        this.emergencyCategory
      );
      return;
    }

    // Do not repeat callback prompt if call is already in final auto-hangup closing.
    if (
      this.callbackOffered &&
      this.callbackAgreed &&
      this.controller.isAutoHangupClosingMode()
    ) {
      this.awaitingPostToolAudio = false;
      this.clearBridgingTimer();
      this.clearTurnStallTimer();
      this.controller.abortSuppressedTurnToWaiting();
      return;
    }

    const consecutive = Math.max(1, this.consecutiveEmptyRepliesThisTurn);
    this.recoveryAttemptsThisTurn += 1;
    this.recoveryCount += 1;

    // 3rd consecutive empty/interrupted turn -> polite callback offer and close.
    if (consecutive >= 3) {
      const callbackLine = this.buildCallbackOfferAndCloseLine();
      this.callbackOffered = true;
      this.callbackAgreed = true;
      this.consecutiveEmptyRepliesThisTurn = 0;
      this.controller.markWorkCompleteForAutoHangup(
        `Repeated ${reason} — callback offered and call ended politely`,
        'closing_clear_goodbye'
      );
      console.warn(
        `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=${reason}_callback | tier=3 | consecutive_empty=${consecutive} | step=${field} | line="${callbackLine}"`
      );
      this.recordServerTranscriptEntry('agent-empty-cb', callbackLine, field);
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `Repeated empty or interrupted turns occurred. Speak ONLY this polite callback closing line verbatim ONCE and stop: "${callbackLine}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(watchdogMs);
      return;
    }

    const isExistingFlow =
      details.intent === 'reschedule' ||
      details.intent === 'cancel' ||
      details.intent === 'inquiry';

    // 2nd consecutive empty/interrupted turn -> fixed Hindi recovery + simpler short question.
    if (consecutive === 2) {
      const fixedHindiLine = 'माफ़ कीजिए, मैं ठीक से सुन नहीं पाई। कृपया दोबारा बता दीजिए।';
      const simplerQuestion = this.getSimplerQuestionForStep(field, details);
      const simplerLine =
        this.callerLanguage === 'english'
          ? this.buildFillerPrefixedLine(simplerQuestion, 2)
          : `${fixedHindiLine} ${simplerQuestion}`;
      console.warn(
        `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=${reason}_simpler | action=fixed_hindi_recovery | tier=2 | consecutive_empty=${consecutive} | step=${field} | line="${simplerLine}"`
      );
      this.recordServerTranscriptEntry('agent-rec-t2', simplerLine, field);
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        isExistingFlow
          ? `The previous turn had no audio. Immediately speak ONLY this short line verbatim: "${this.callerLanguage === 'english' ? 'Sorry, once more — could you tell me your phone number or name?' : `${fixedHindiLine} आपका मोबाइल नंबर या नाम क्या है?`}". ${langRule}`
          : `The previous turn had no audio. Immediately speak ONLY this simpler line verbatim: "${simplerLine}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(watchdogMs);
      return;
    }

    // 1st empty/interrupted turn -> immediate short Hindi filler + real next question (or post-tool result).
    const baseLine = this.buildCleanLineForCurrentStep(field, details);
    const tier1Line = this.buildFillerPrefixedLine(baseLine, 1);
    const fillerLead =
      this.callerLanguage === 'english' ? 'One second.' : 'एक सेकंड जी।';
    console.warn(
      `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=${reason} | tier=1 | consecutive_empty=${consecutive} | step=${field} | line="${tier1Line}"`
    );
    if (options?.isPostTool) {
      this.controller.beginPostToolResponse();
      this.sendClientContent(
        `The previous post-tool turn had no audio. Immediately start with "${fillerLead}" and share the live tool result above plus the next single question in 1-2 short sentences (fallback if no result text: "${tier1Line}"). ${langRule}`,
        true
      );
      this.armTurnStallTimer(watchdogMs);
      return;
    }
    this.controller.beginForcedCleanStepLineTurn();
    const prompt = this.slotConflictActive
      ? `Previous turn (${reason}) had no audio. Immediately start with "${fillerLead}", briefly explain the unavailable slot for ${details.doctor_name || 'the doctor'}, and ask for another date or time in 1 short sentence. ${langRule}`
      : isExistingFlow
        ? `Previous turn (${reason}${options?.partialText ? `: "${options.partialText}"` : ''}) had no audio. Immediately start with "${fillerLead}" and reply cleanly in 1 short natural sentence. ${this.buildExistingBookingGuidance(details)}`
        : `Previous turn (${reason}${options?.partialText ? `: "${options.partialText}"` : ''}) had no audio. Immediately speak ONLY this line verbatim: "${tier1Line}". ${langRule}`;
    this.sendClientContent(prompt, true);
    this.armTurnStallTimer(watchdogMs);
  }

  private triggerIncompleteReplyRecovery(
    partialText: string,
    field: IntakeFieldKey,
    fromEmptyTurn = false
  ): void {
    this.recoveryAttemptsThisTurn += 1;
    if (!fromEmptyTurn) {
      this.ignoreStaleEmptyTurnCompleteUntilMs = Date.now() + 900;
    }
    this.controller.beginForcedCleanStepLineTurn();
    const details = this.collectedState.getDetails();
    const baseLine = this.buildCleanLineForCurrentStep(field, details);
    const cleanStepLine = fromEmptyTurn
      ? this.buildFillerPrefixedLine(baseLine, 1)
      : baseLine;
    const langRule = this.getLanguageDirective();
    const isExistingFlow =
      details.intent === 'reschedule' ||
      details.intent === 'cancel' ||
      details.intent === 'inquiry';
    const prompt = this.slotConflictActive
      ? `Your previous reply ("${partialText}") cut off mid-sentence. Clearly and politely finish explaining the unavailable slot for ${details.doctor_name || 'the doctor'} and ask the caller for an alternative date or time in ONE complete natural sentence. ${langRule}`
      : isExistingFlow
        ? `Your previous reply ("${partialText}") cut off mid-sentence. Finish your reply cleanly in 1-2 complete natural sentences. ${this.buildExistingBookingGuidance(details)}`
        : `Your previous reply ("${partialText}") was incomplete and discarded. Speak ONLY this complete, natural second-person sentence verbatim: "${cleanStepLine}". ${langRule}`;
    this.sendClientContent(prompt, true);
    this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
  }

  private triggerGuardRecovery(reason: string, replacement?: string): void {
    this.recoveryAttemptsThisTurn += 1;
    this.recoveryCount += 1;
    this.ignoreStaleEmptyTurnCompleteUntilMs = Date.now() + 900;
    this.discardAgentDraft();

    // ALWAYS unlock a server-mandated forced clean step line turn so the replacement
    // line is spoken cleanly and NEVER re-blocked into silent dead air!
    this.controller.beginForcedCleanStepLineTurn();
    console.info(
      `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=guard_blocked:${reason} | attempt=${this.recoveryAttemptsThisTurn} | step=${this.controller.getCurrentField()}`
    );

    const field = this.controller.getCurrentField();
    const details = this.collectedState.getDetails();
    const langRule = this.getLanguageDirective();
    const isExistingFlow =
      details.intent === 'reschedule' ||
      details.intent === 'cancel' ||
      details.intent === 'inquiry';

    // Confirmation hard lock: once caller confirmed "haan / sahi hai" and all 7 fields are ready,
    // NEVER allow jumping back to re-ask age/doctor/service or repeat a 2nd summary — save NOW!
    if (
      !isExistingFlow &&
      this.controller.isConfirmationLocked() &&
      details.confirmed &&
      !this.savedBooking &&
      !this.slotConflictActive &&
      this.areAllRequiredBookingFieldsReady(details)
    ) {
      void this.executeVerifiedSaveBookingFallback();
      return;
    }

    const cleanReplacement =
      !isExistingFlow &&
      reason === 'out_of_order_step' &&
      field === 'name' &&
      !details.name
        ? this.callerLanguage === 'english'
          ? 'Please tell me your name.'
          : 'जी, कृपया अपना नाम बता दीजिए।'
        : this.buildCleanLineForCurrentStep(field, details, replacement);

    if (
      reason === 'step_question_already_asked' ||
      reason === 'locked_field_reask' ||
      reason === 'out_of_order_step' ||
      reason === 'third_person_address' ||
      reason === 'invented_doctor_praise' ||
      reason === 'unsent_confirmation_promise'
    ) {
      this.sendClientContent(
        `Your previous line was blocked (${reason}). Immediately speak ONLY this single clean, complete second-person sentence verbatim: "${cleanReplacement}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
      return;
    }

    if (
      reason === 'invented_phone_readback' ||
      reason === 'invented_digit_readback' ||
      reason === 'invented_date_readback' ||
      reason === 'invented_time_readback' ||
      reason === 'invented_doctor_readback' ||
      reason === 'mismatched_phone_readback' ||
      reason === 'mismatched_digit_readback' ||
      reason === 'mismatched_date_readback' ||
      reason === 'mismatched_time_readback' ||
      reason === 'mismatched_doctor_readback'
    ) {
      const lang: 'hindi' | 'english' =
        this.callerLanguage === 'english' ? 'english' : 'hindi';
      const mismatchKind: 'phone' | 'doctor' | 'date' | 'time' | null =
        reason.includes('phone') || reason.includes('digit')
          ? 'phone'
          : reason.includes('doctor')
            ? 'doctor'
            : reason.includes('date')
              ? 'date'
              : reason.includes('time')
                ? 'time'
                : null;
      const onConfirmAllReady =
        field === 'confirm' && this.areAllRequiredBookingFieldsReady(details);
      const exactStateLine =
        !isExistingFlow && mismatchKind && !onConfirmAllReady
          ? buildExactStateReadbackLine(mismatchKind, details, lang)
          : '';
      const readbackReplacement = onConfirmAllReady
        ? buildSpokenConfirmationSummary(details, lang)
        : exactStateLine || cleanReplacement;
      const safePhone = details.phone
        ? formatPhoneDigitByDigit(details.phone)
        : '(not captured yet)';
      const safeDate = details.date
        ? formatReadableCalendarDateWithWeekday(details.date)
        : '(not captured yet)';
      const spokenTimeHint = details.time
        ? `${details.time} (${formatSpokenTimeHindi(details.time)})`
        : '(not captured yet)';
      this.sendClientContent(
        isExistingFlow
          ? `Correction: NEVER invent or alter digits, dates, times, or doctor names. ${this.buildExistingBookingGuidance(details)}`
          : `Correction: NEVER invent or alter digits, dates, times, or doctor names (verified state: name="${details.name}", age="${details.age}", phone="${safePhone}", problem="${details.service}", doctor="${details.doctor_name}", date="${safeDate}", time="${spokenTimeHint}"). Immediately speak ONLY this exact verified template line verbatim: "${readbackReplacement}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
      return;
    }

    if (
      reason === 'cross_turn_repeat_guard' ||
      reason === 'duplicate_utterance_guard'
    ) {
      this.sendClientContent(
        isExistingFlow
          ? `Your phrasing repeated your previous turn. Respond freshly in DIFFERENT words. ${this.buildExistingBookingGuidance(details)}`
          : `Speak ONLY this clean, complete short line for the current step verbatim: "${cleanReplacement}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
      return;
    }

    if (
      reason === 'false_booking_confirmation' &&
      !isExistingFlow &&
      details.confirmed &&
      !this.savedBooking &&
      this.areAllRequiredBookingFieldsReady(details)
    ) {
      // Caller already confirmed "haan" and Gemini spoke confirmation before saving:
      // immediately execute verified save_booking in the same turn and speak ONLY the saved record!
      void this.executeVerifiedSaveBookingFallback();
      return;
    }

    if (reason === 'confirmation_already_locked') {
      if (this.savedBooking && this.finalBookingConfirmationSpoken) {
        this.awaitingPostToolAudio = false;
        this.clearBridgingTimer();
        this.clearTurnStallTimer();
        this.controller.abortSuppressedTurnToWaiting();
        return;
      }
      if (
        !isExistingFlow &&
        details.confirmed &&
        !this.savedBooking &&
        this.areAllRequiredBookingFieldsReady(details)
      ) {
        void this.executeVerifiedSaveBookingFallback();
        return;
      }
      this.sendClientContent(
        isExistingFlow
          ? `The caller has ALREADY confirmed. Immediately call ${details.intent === 'cancel' ? 'cancel_booking' : 'update_booking'} if not yet saved, or briefly confirm the updated appointment once. ${langRule}`
          : this.savedBooking
            ? `Speak the final booking confirmation ONCE verbatim: "${cleanReplacement}". ${langRule}`
            : `The caller has ALREADY confirmed. Do NOT repeat the summary. Immediately call save_booking now. ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
      return;
    }

    const guidance = this.slotConflictActive
      ? `The previously requested slot is unavailable. Politely inform the caller and ask for an alternative available date or time in ONE complete short sentence. ${langRule}`
      : isExistingFlow
        ? this.buildExistingBookingGuidance(details)
        : `Speak ONLY this clean, complete second-person line verbatim: "${cleanReplacement}". ${langRule}`;

    this.sendClientContent(guidance, true);
    this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
  }

  private armBridgingTimer(): void {
    this.clearBridgingTimer();
    this.bridgingTimer = setTimeout(() => {
      this.bridgingTimer = null;
      if (this.stopped || this.currentTurnHadAudio || this.emergencyTurnActive) return;
      if (!this.controller.allowBridgingOutput()) return;
      const fillerLine =
        this.callerLanguage === 'english'
          ? 'One second, checking.'
          : 'एक सेकंड, देख रही हूँ।';
      this.fillerCount += 1;
      console.info(
        `[VoiceSession ${this.sessionId}] filler_spoken | call_id=${this.sessionId} | reason=${this.pendingToolCallInFlight ? 'slow_tool' : 'model_delay'} | delay_ms=${TOOL_BRIDGING_DELAY_MS} | count=${this.fillerCount}`
      );
      this.sendClientContent(
        `Speak ONLY this single short bridging line naturally: "${fillerLine}"`,
        true
      );
      // Do NOT push out armTurnStallTimer here — the 3s silence watchdog deadline must stay firm!
    }, TOOL_BRIDGING_DELAY_MS);
  }

  private clearBridgingTimer(): void {
    if (this.bridgingTimer) {
      clearTimeout(this.bridgingTimer);
      this.bridgingTimer = null;
    }
  }

  /**
   * 3-second waiting watchdog:
   * If no agent audio has played for `waitingWatchdogMs` (default 3,000 ms) after
   * the caller's turn ended or a guard recovery was queued, speak the current step's
   * clean short question ONCE so the caller NEVER experiences dead air > 3 seconds.
   */
  private armTurnStallTimer(delayMs: number): void {
    this.clearTurnStallTimer();
    this.turnStallTimer = setTimeout(() => {
      this.turnStallTimer = null;
      if (this.stopped || this.currentTurnHadAudio || this.pendingToolCallInFlight) {
        return;
      }
      const gapMs =
        this.lastCallerSpeechEndedAt > 0
          ? Math.max(delayMs, Date.now() - this.lastCallerSpeechEndedAt)
          : delayMs;
      if (gapMs > this.maxTurnGapMs) {
        this.maxTurnGapMs = gapMs;
      }
      const field = this.controller.getCurrentField();
      const details = this.collectedState.getDetails();
      const isExistingFlow =
        details.intent === 'reschedule' ||
        details.intent === 'cancel' ||
        details.intent === 'inquiry';

      // If caller already said "haan" on confirm and Gemini stalled without calling save_booking,
      // execute verified save_booking now so the call completes instead of stalling!
      if (
        !isExistingFlow &&
        field === 'confirm' &&
        details.confirmed &&
        !this.savedBooking &&
        !this.slotConflictActive &&
        this.areAllRequiredBookingFieldsReady(details)
      ) {
        void this.executeVerifiedSaveBookingFallback();
        return;
      }

      // Never fall back to a booking question or callback-close during an active emergency turn!
      if (this.emergencyTurnActive) {
        this.stallNudgesThisTurn += 1;
        this.recoveryCount += 1;
        if (this.stallNudgesThisTurn <= 3) {
          console.error(
            `[VoiceSession ${this.sessionId}] [CRITICAL] empty_reply_on_emergency_turn | stall_watchdog | call_id=${this.sessionId} | gap_ms=${gapMs} | nudge=${this.stallNudgesThisTurn}`
          );
          this.emitGuaranteedEmergencyGuidance(
            'stall_watchdog',
            this.emergencyCategory
          );
        }
        return;
      }

      this.stallNudgesThisTurn += 1;
      if (this.stallNudgesThisTurn >= 3) {
        if (
          this.callbackOffered &&
          this.callbackAgreed &&
          this.controller.isAutoHangupClosingMode()
        ) {
          this.awaitingPostToolAudio = false;
          this.clearBridgingTimer();
          this.clearTurnStallTimer();
          this.controller.abortSuppressedTurnToWaiting();
          return;
        }
        const callbackLine = this.buildCallbackOfferAndCloseLine();
        this.callbackOffered = true;
        this.callbackAgreed = true;
        this.awaitingPostToolAudio = false;
        this.controller.markWorkCompleteForAutoHangup(
          'Repeated model silence stalls — callback offered and call ended politely',
          'closing_clear_goodbye'
        );
        console.warn(
          `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=watchdog_stall_callback | tier=3 | gap_ms=${gapMs} | step=${field} | nudge=${this.stallNudgesThisTurn} | line="${callbackLine}"`
        );
        this.recordServerTranscriptEntry('agent-stall-cb', callbackLine, field);
        this.controller.beginForcedCleanStepLineTurn();
        this.sendClientContent(
          `The caller has waited through multiple silent turns. Speak ONLY this polite callback closing line verbatim ONCE and stop: "${callbackLine}". ${this.getLanguageDirective()}`,
          true
        );
        this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
        return;
      }
      this.recoveryCount += 1;
      const baseLine =
        this.stallNudgesThisTurn === 1
          ? this.buildCleanLineForCurrentStep(field, details)
          : this.getSimplerQuestionForStep(field, details);
      const shortLine = this.buildFillerPrefixedLine(
        baseLine,
        this.stallNudgesThisTurn === 1 ? 1 : 2
      );
      console.warn(
        `[VoiceSession ${this.sessionId}] watchdog_recovery | call_id=${this.sessionId} | gap_ms=${gapMs} | step=${field} | nudge=${this.stallNudgesThisTurn}`
      );
      console.info(
        `[VoiceSession ${this.sessionId}] audible_recovery | call_id=${this.sessionId} | reason=watchdog_stall | tier=${this.stallNudgesThisTurn} | gap_ms=${gapMs} | step=${field} | line="${shortLine}"`
      );
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        isExistingFlow
          ? `The caller has been waiting ${Math.round(gapMs / 1000)} seconds. Immediately start with "${this.callerLanguage === 'english' ? 'One second.' : 'एक सेकंड जी।'}" and respond in 1 short natural sentence. ${this.buildExistingBookingGuidance(details)}`
          : `The caller has been waiting ${Math.round(gapMs / 1000)} seconds with no audio. Immediately speak ONLY this clean short second-person line verbatim: "${shortLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.getRecoveryWatchdogDelayMs());
    }, delayMs);
  }

  private armConfirmSaveTimer(): void {
    this.clearConfirmSaveTimer();
    this.confirmSaveTimer = setTimeout(() => {
      this.confirmSaveTimer = null;
      if (
        this.stopped ||
        this.savedBooking ||
        this.pendingToolCallInFlight ||
        this.pendingSaveFallbackInFlight ||
        this.slotConflictActive
      ) {
        return;
      }
      const details = this.collectedState.getDetails();
      const isExistingFlow =
        details.intent === 'reschedule' ||
        details.intent === 'cancel' ||
        details.intent === 'inquiry';
      if (
        !isExistingFlow &&
        this.controller.isConfirmationLocked() &&
        details.confirmed &&
        this.areAllRequiredBookingFieldsReady(details)
      ) {
        void this.executeVerifiedSaveBookingFallback();
      }
    }, 120);
  }

  private clearConfirmSaveTimer(): void {
    if (this.confirmSaveTimer) {
      clearTimeout(this.confirmSaveTimer);
      this.confirmSaveTimer = null;
    }
  }

  private formatFieldCorrectionAck(
    field: string,
    newValue: string,
    language: 'hindi' | 'english'
  ): string {
    if (language === 'english') {
      switch (field) {
        case 'name':
          return `Alright, I have noted your name as ${newValue}.`;
        case 'age':
          return `Alright, I have noted your age as ${newValue}.`;
        case 'phone':
          return `Alright, I have noted your mobile number as ${formatPhoneDigitByDigit(newValue)}.`;
        case 'service':
          return `Alright, I have noted your problem as ${newValue}.`;
        case 'doctor_name':
          return `Alright, I have noted ${newValue}.`;
        case 'date':
          return `Alright, I have noted the date as ${formatReadableCalendarDateWithWeekday(newValue)}.`;
        case 'time':
          return `Alright, I have noted the time as ${formatSpokenTimeEnglish(newValue)}.`;
        default:
          return `Alright, I have noted ${newValue}.`;
      }
    }
    switch (field) {
      case 'name':
        return `ठीक है, आपका नाम ${newValue} नोट कर लिया।`;
      case 'age':
        return `ठीक है, आपकी उम्र ${newValue} साल नोट कर ली।`;
      case 'phone':
        return `ठीक है, आपका मोबाइल नंबर ${formatPhoneDigitByDigit(newValue)} नोट कर लिया।`;
      case 'service':
        return `ठीक है, आपकी परेशानी ${newValue} नोट कर ली।`;
      case 'doctor_name':
        return `ठीक है, डॉक्टर ${newValue} नोट कर लिया।`;
      case 'date':
        return `ठीक है, तारीख ${formatReadableCalendarDateWithWeekday(newValue)} नोट कर ली।`;
      case 'time':
        return `ठीक है, समय ${formatSpokenTimeHindi(newValue)} नोट कर लिया।`;
      default:
        return `ठीक है, ${newValue} नोट कर लिया।`;
    }
  }

  private clearTurnStallTimer(): void {
    if (this.turnStallTimer) {
      clearTimeout(this.turnStallTimer);
      this.turnStallTimer = null;
    }
  }

  private handleSilenceAction(action: SilenceAction): void {
    if (this.stopped) return;
    const lang: 'hindi' | 'english' =
      this.callerLanguage === 'english' ? 'english' : 'hindi';
    if (action.kind === 'reminder') {
      const field = action.field;
      // On confirm step after summary, ask "Kya ye jaankari sahi hai?" at most once more (never save on silence!)
      if (field === 'confirm' && this.summarySpokenForCurrentState && !this.savedBooking) {
        this.nonYesConfirmAttempts += 1;
        if (
          this.nonYesConfirmAttempts >= 2 ||
          this.confirmStepCount >= MAX_CONFIRM_STEPS_PER_CALL
        ) {
          const callbackNum = this.settings.human_callback_number.trim();
          const callbackOffer =
            lang === 'english'
              ? callbackNum
                ? `No problem, our reception team will call you back from ${callbackNum}. Thank you.`
                : 'No problem, our reception team will call you back shortly. Thank you.'
              : callbackNum
                ? `कोई बात नहीं, हमारी रिसेप्शन टीम आपको ${callbackNum} से कॉल बैक कर लेगी। धन्यवाद!`
                : 'कोई बात नहीं, हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल बैक कर लेगी। धन्यवाद!';
          this.callbackOffered = true;
          this.callbackAgreed = true;
          this.controller.markWorkCompleteForAutoHangup(
            'Unconfirmed booking after silence — callback offered and call ended automatically',
            'closing_clear_goodbye'
          );
          this.controller.beginForcedCleanStepLineTurn();
          this.sendClientContent(
            `Confirm step cap (${MAX_CONFIRM_STEPS_PER_CALL}) reached after silence. Do NOT save the booking. Speak ONLY this callback line verbatim ONCE and stop: "${callbackOffer}"`,
            true
          );
          return;
        }
        this.confirmStepCount += 1;
        this.sendClientContent(
          `The caller has been silent after the summary. Do NOT save the booking. Ask ONLY this line verbatim: "Kya ye jaankari sahi hai?"`,
          true
        );
        return;
      }
      // Ask exact field-specific not-heard line at most ONCE per step; after that ask short step question directly!
      const line = !this.controller.hasClarificationBeenUsed(field)
        ? getFieldNotHeardLine(field, lang)
        : SHORT_STEP_QUESTION[field] || PLAIN_STEP_QUESTION[field];
      this.sendClientContent(
        `The caller has been silent for 10 seconds. Gently speak ONLY this short check-in verbatim: "${line}"`,
        true
      );
    } else if (action.kind === 'wait_notice') {
      if (
        action.field === 'confirm' &&
        this.summarySpokenForCurrentState &&
        !this.savedBooking
      ) {
        const callbackNum = this.settings.human_callback_number.trim();
        const callbackOffer = callbackNum
          ? `Koi baat nahi, hamari reception team aapko ${callbackNum} se callback kar legi. Dhanyavaad!`
          : 'Koi baat nahi, hamari reception team aapko thodi der mein callback kar legi. Dhanyavaad!';
        this.sendClientContent(
          `The caller still did not confirm. Do NOT save the booking. Politely speak ONLY this callback line verbatim: "${callbackOffer}"`,
          true
        );
        return;
      }
      this.sendClientContent(
        `The caller is still silent. Say politely in 1 short sentence: "Main line par hoon, jab aap ready hon tab batayein."`,
        true
      );
    } else if (action.kind === 'inactivity_warning') {
      if (
        action.field === 'confirm' &&
        this.summarySpokenForCurrentState &&
        !this.savedBooking
      ) {
        const callbackNum = this.settings.human_callback_number.trim();
        const callbackOffer = callbackNum
          ? `Koi baat nahi, hamari reception team aapko ${callbackNum} se callback kar legi. Dhanyavaad!`
          : 'Koi baat nahi, hamari reception team aapko thodi der mein callback kar legi. Dhanyavaad!';
        this.sendClientContent(
          `The caller did not confirm the summary. Do NOT save the booking. Speak ONLY this callback line verbatim: "${callbackOffer}"`,
          true
        );
        return;
      }
      this.sendClientContent(
        `Speak this polite inactivity warning verbatim: "${action.warningLine}"`,
        true
      );
    }
  }

  private emitBookingConfirmedIfDemo(booking: BookingRecord): void {
    if (!this.isDemoMode) return;
    this.transport.sendEvent({
      type: 'booking_confirmed',
      booking: {
        id: booking.id,
        appointment_id: booking.id,
        patient_name: booking.patient_name,
        age: booking.age,
        phone: booking.phone,
        service_or_problem: booking.service_or_problem,
        problem: booking.service_or_problem,
        doctor_name: booking.doctor_name,
        appointment_date: booking.appointment_date,
        date: booking.appointment_date,
        appointment_time: booking.appointment_time,
        time: booking.appointment_time,
      },
    });
  }

  private handleMaxDurationWrapUp(action: MaxDurationWrapUpAction): void {
    if (this.stopped) return;
    this.maxDurationWrapUpTriggered = true;
    const isEnglish = this.callerLanguage === 'english';
    const callbackNum = this.settings.human_callback_number.trim();
    const lang = isEnglish ? 'english' : 'hindi';
    const remainingSec = Math.max(1, Math.round(action.remainingMs / 1000));

    let wrapLine: string;
    if (this.savedBooking) {
      const apptNum = formatSpokenAppointmentNumber(this.savedBooking.id, lang);
      wrapLine = isEnglish
        ? `Your appointment is already confirmed.${apptNum ? ` ${apptNum}` : ''} Our call time is almost complete, thank you for calling!`
        : `Aapki appointment book ho chuki hai.${apptNum ? ` ${apptNum}` : ''} Call ka samay lagbhag poora hone wala hai, dhanyavaad!`;
    } else if (action.field === 'confirm') {
      wrapLine = isEnglish
        ? callbackNum
          ? `Our call time is almost complete (${remainingSec} seconds left). Please say yes to confirm your appointment, or our reception team will call you back from ${callbackNum}.`
          : `Our call time is almost complete (${remainingSec} seconds left). Please say yes to confirm your appointment, or our reception team will call you back shortly.`
        : callbackNum
          ? `Call ka samay lagbhag poora hone wala hai. Kripya haan bolkar appointment confirm kar dijiye, ya hamari reception team aapko ${callbackNum} se callback kar legi.`
          : 'Call ka samay lagbhag poora hone wala hai. Kripya haan bolkar appointment confirm kar dijiye, ya hamari reception team aapko callback kar legi.';
    } else {
      wrapLine = isEnglish
        ? callbackNum
          ? `Our call time is almost complete. If we cannot finish right now, our reception team will call you back from ${callbackNum} to complete your appointment.`
          : 'Our call time is almost complete. If we cannot finish right now, our reception team will call you back shortly to complete your appointment.'
        : callbackNum
          ? `Call ka samay lagbhag poora hone wala hai — agar abhi poora na ho paye to hamari reception team aapko ${callbackNum} se callback kar legi.`
          : action.line;
    }

    this.controller.beginForcedCleanStepLineTurn();
    this.sendClientContent(
      `PRE-CUTOFF WRAP-UP (${remainingSec}s remaining): Speak this polite wrap-up line verbatim and concisely: "${wrapLine}" ${this.getLanguageDirective()}`,
      true
    );
  }

  private handleWatchdogTimeout(action: WatchdogTimeoutAction): void {
    if (this.stopped) return;
    this.clearBridgingTimer();
    this.clearTurnStallTimer();
    const lang = this.callerLanguage === 'english' ? 'english' : 'hindi';
    const closingLine =
      action.reason === 'max_duration'
        ? buildMaxDurationClosingLine(lang, {
            isDemoMode: this.isDemoMode,
            callbackNumber: this.settings.human_callback_number,
            hasSavedBooking: Boolean(this.savedBooking),
            spokenAppointmentNumber: this.savedBooking
              ? formatSpokenAppointmentNumber(this.savedBooking.id, lang)
              : '',
          })
        : action.closingLine;
    this.sendClientContent(
      `Speak this exact polite closing line cleanly and stop: "${closingLine}" ${this.getLanguageDirective()}`,
      true
    );
  }

  private handleOffTopicRedirect(action: OffTopicRedirectAction): void {
    if (this.stopped) return;
    this.sendClientContent(
      `The caller went off-topic. Speak this polite redirect cleanly: "${action.redirectLine}"`,
      true
    );
  }

  private async handleAutoEndCall(
    reason: string,
    endReasonCode: CallEndReason
  ): Promise<void> {
    if (this.stopped) return;
    if (
      endReasonCode === 'closing_clear_goodbye' ||
      endReasonCode === 'closing_silence_timeout' ||
      endReasonCode === 'inactivity_timeout' ||
      endReasonCode === 'max_duration'
    ) {
      this.transport.sendEvent({
        type: 'auto_hangup',
        reason: endReasonCode,
        message: reason,
      });
    }
    if (this.isDemoMode && endReasonCode === 'max_duration') {
      this.transport.sendEvent({
        type: 'demo_ended',
        reason: 'time_limit',
      });
    }
    await this.stop(reason, endReasonCode);
  }

  private sendClientContent(text: string, turnComplete: boolean): void {
    if (this.stopped || !this.liveSession) return;
    if (turnComplete) {
      this.awaitingModelReplyGuardUntilMs =
        Date.now() + MODEL_REPLY_START_ECHO_GUARD_MS;
    }
    try {
      this.liveSession.sendClientContent({
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete,
      });
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] sendClientContent error:`,
        err
      );
    }
  }

  private syncControllerGuardContext(): void {
    this.controller.syncGuardContext({
      details: this.collectedState.getDetails(),
      savedBooking: this.savedBooking,
      foundBookings: this.foundBookings,
      lockedFields: this.collectedState.getLockedFieldSet(),
      hospitalCallbackNumber: this.settings.human_callback_number,
      hospitalEmergencyNumber: this.settings.emergencyNumber,
      isEmergencyTurn: this.emergencyTurnActive,
      isLocationTurn: this.locationTurnActive,
      isSlotConflictTurn: this.isSlotConflictTurn,
      lastCallerInvalidPhoneDigits:
        this.collectedState.getLastCallerInvalidPhoneDigits(),
      pendingTimeClarification: this.collectedState.getPendingTimeClarification(),
      pendingPhoneReadbackConfirm:
        this.collectedState.getPendingPhoneReadbackConfirm(),
      activeDoctorNames: this.activeDoctors.map((d) => d.doctor_name),
      now: this.getNowDate(),
    });
  }

  private isWhatsAppLocationCapable(): boolean {
    if (this.isDemoMode) return false;
    if (this.whatsappObjection) return false;
    if (!this.whatsappService?.isConfigured()) return false;
    if (this.settings.whatsappLocationEnabled === false) return false;
    return hasValidCoordinates(
      this.settings.hospitalLatitude,
      this.settings.hospitalLongitude
    );
  }

  private async executeLocationSendFlow(
    confirmedPhone10: string,
    resumeStep: IntakeFieldKey,
    lang: 'hindi' | 'english'
  ): Promise<void> {
    if (this.stopped || this.locationSentThisCall) return;
    const oralLine = buildOralLocationLine(this.settings, lang);

    if (!this.whatsappService) {
      this.locationStage = 'oral_explained';
      this.savedLocationResumeStep = null;
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `LOCATION HELP (ORAL ONLY): WhatsApp is unavailable. Do NOT promise any message. Explain orally verbatim: "${oralLine}". Then continue directly at step "${resumeStep}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    const res = await this.whatsappService.sendHospitalLocation({
      phone: confirmedPhone10,
      appointmentId: this.savedBooking?.id || null,
    });
    if (this.stopped) return;

    if (res.skippedReason) {
      this.locationStage = 'oral_explained';
      this.savedLocationResumeStep = null;
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        `LOCATION HELP (ORAL ONLY - ${res.skippedReason}): Do NOT promise or claim a WhatsApp message was sent. Explain orally verbatim: "${oralLine}". Then continue directly at step "${resumeStep}" without re-asking already-captured booking details. ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    this.locationSentThisCall = true;
    this.locationStage = 'sent';
    this.savedLocationResumeStep = null;
    this.controller.beginForcedCleanStepLineTurn();

    if (res.record?.status === 'sent') {
      const sentLine = buildLocationSentLine(lang);
      this.sendClientContent(
        `LOCATION HELP (SENT): The WhatsApp location pin has been sent. Speak verbatim: "${sentLine}". Then smoothly return to booking step "${resumeStep}" without re-asking any already-captured detail. ${this.getLanguageDirective()}`,
        true
      );
    } else {
      // Failed attempt queued for single 60s retry — never block or fail the call!
      this.sendClientContent(
        `LOCATION HELP (RETRY QUEUED): Do NOT mention technical errors or fail the call. Give the oral location verbatim: "${oralLine}". Then smoothly continue at booking step "${resumeStep}" without re-asking any already-captured detail. ${this.getLanguageDirective()}`,
        true
      );
    }
    this.armTurnStallTimer(this.waitingWatchdogMs);
  }

  private buildActiveCallSnapshot(): ActiveCallSnapshot {
    const details = this.collectedState.getDetails();
    return {
      sessionId: this.sessionId,
      hospitalName: getSpokenHospitalName(this.settings),
      mode: this.mode,
      followupId: this.followupTask?.id ?? null,
      startedAt: this.startedAt,
      details,
      transcript: this.transcript.slice(-20),
    };
  }

  private buildCallLogRecord(
    endReason: CallEndReason,
    endMessage: string,
    overrideDurationSeconds?: number
  ): CallLogRecord {
    const endCategory = mapEndReasonCategory(endReason);
    const finalDetails = this.collectedState.getDetails();
    const usage = this.usageTracker.finalize(this.config.geminiPricing);
    const computedDuration =
      overrideDurationSeconds ??
      Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000));

    return {
      session_id: this.sessionId,
      mode: this.mode,
      call_source:
        this.transport.transportType === 'sip'
          ? 'sip'
          : this.transport.transportType === 'exotel'
            ? 'exotel'
            : 'browser',
      model_name: this.getModelName(),
      patient_name:
        finalDetails.name || this.followupTask?.patient_name || null,
      started_at: this.startedAt,
      ended_at: new Date().toISOString(),
      duration_seconds: computedDuration,
      end_reason: endReason,
      end_category: endCategory,
      end_message: endMessage,
      transcript_count: this.transcript.length,
      matched_booking_id: this.matchedBookingId,
      full_transcript: [...this.transcript],
      captured_details: { ...finalDetails },
      audio_input_tokens: usage.audio_input_tokens,
      audio_output_tokens: usage.audio_output_tokens,
      text_input_tokens: usage.text_input_tokens,
      text_output_tokens: usage.text_output_tokens,
      thinking_tokens: usage.thinking_tokens,
      gemini_cost_usd: usage.gemini_cost_usd,
      gemini_cost_inr: usage.gemini_cost_inr,
      recording_objection: this.recordingObjection,
      recording_objection_note: this.recordingObjectionNote,
      emergencyDetected: this.emergencyDetected,
      emergencyCategory: this.emergencyCategory,
      emergencyPhrase: this.emergencyPhrase,
    };
  }

  private syncActiveCallLogInBackground(): void {
    if (this.stopped || this.callLogPersisted || !this.repo.upsertActiveCallLog) {
      return;
    }
    const snapshot = this.buildCallLogRecord('in_progress', 'Call in progress');
    void this.repo.upsertActiveCallLog(snapshot).catch((err) => {
      console.warn(
        `[VoiceSession ${this.sessionId}] Failed updating active call log:`,
        err
      );
    });
  }

  async stop(
    reason = 'Session ended',
    endReason: CallEndReason = 'caller_ended'
  ): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    const resolvedEndReason: CallEndReason = endReason || 'caller_ended';
    const endCategory = mapEndReasonCategory(resolvedEndReason);
    const resolvedReason =
      String(reason || '').trim() || `Session ended (${endCategory})`;

    this.clearBridgingTimer();
    this.clearTurnStallTimer();
    this.clearConfirmSaveTimer();
    this.clearPendingRecoveryFlushTimer();
    this.clearInterruptedRecoveryTimer();
    if (this.callerDraftSettleTimer) {
      clearTimeout(this.callerDraftSettleTimer);
      this.callerDraftSettleTimer = null;
    }

    this.controller.dispose();
    if (this.unsubscribeDoctors) {
      this.unsubscribeDoctors();
      this.unsubscribeDoctors = null;
    }
    if (this.unsubscribeSettings) {
      this.unsubscribeSettings();
      this.unsubscribeSettings = null;
    }

    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        // Ignore already closed socket
      }
      this.liveSession = null;
    }

    // Flush any in-flight caller/agent transcript drafts so EVERY call (including caller-ended
    // and abnormal 1006 / restart drops) persists its complete conversation transcript and captured fields!
    const flushNowIso = new Date().toISOString();
    const pendingCallerDraft = this.activeCallerDraft.trim();
    if (pendingCallerDraft) {
      if (pendingCallerDraft.length > this.evaluatedCallerDraftLength) {
        this.collectedState.ingestCallerUtterance(
          pendingCallerDraft,
          this.controller.getCurrentField(),
          this.activeDoctors,
          this.getNowDate()
        );
        this.evaluatedCallerDraftLength = pendingCallerDraft.length;
      }
      const id =
        this.activeCallerDraftId ||
        `caller-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      if (!this.transcript.some((t) => t.id === id)) {
        this.transcript.push({
          id,
          speaker: 'caller',
          text: pendingCallerDraft,
          timestamp: flushNowIso,
        });
      }
      this.activeCallerDraft = '';
      this.activeCallerDraftId = null;
    }
    const pendingAgentDraft = sanitizeAgentUtterance(this.activeAgentDraft).trim();
    if (pendingAgentDraft) {
      const id =
        this.activeAgentDraftId ||
        `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      if (!this.transcript.some((t) => t.id === id)) {
        this.transcript.push({
          id,
          speaker: 'agent',
          text: pendingAgentDraft,
          timestamp: flushNowIso,
        });
      }
      this.activeAgentDraft = '';
      this.activeAgentDraftId = null;
    }

    const durationSeconds = Math.max(
      1,
      Math.round((Date.now() - this.startedAtMs) / 1000)
    );
    const logRecord = this.buildCallLogRecord(
      resolvedEndReason,
      resolvedReason,
      durationSeconds
    );

    const limitSource =
      resolvedEndReason === 'max_duration'
        ? this.maxCallDurationLimitSource
        : resolvedEndReason === 'inactivity_timeout'
          ? this.controller.getLastWatchdogLimitSource() || 'inactivity_timeout'
          : resolvedEndReason === 'closing_clear_goodbye' ||
              resolvedEndReason === 'closing_silence_timeout'
            ? this.savedBooking
              ? 'booking_completed'
              : 'graceful_goodbye'
            : resolvedEndReason === 'transport_closed'
              ? this.controller.isAutoHangupClosingMode()
                ? 'transport_closed_after_goodbye'
                : 'external_transport_closed'
              : resolvedEndReason;

    console.info(
      `[VoiceSession ${this.sessionId}] Stopped | model=${this.getModelName()} | end_reason=${resolvedEndReason} | end_category=${endCategory} | limit_source=${limitSource} | max_duration_s=${Math.round(this.maxCallDurationMs / 1000)} | inactivity_s=${this.config.inactivityTimeoutSeconds} | booking_saved=${String(Boolean(this.savedBooking))} | booking_id=${this.savedBooking?.id || 'none'} | appointment_id_spoken=${String(this.appointmentIdSpoken)} | wrapup_sent=${String(this.maxDurationWrapUpTriggered)} | emergency_detected=${String(this.emergencyDetected)} | emergency_guidance_spoken=${String(this.emergencyGuidanceSpoken)} | emergency_guidance_at=${this.emergencyGuidanceSpokenAt || 'none'} | emergency_audio_delivered=${String(this.emergencyGuidanceAudioDelivered)} | emergency_inform_confirmed=${String(this.emergencyHospitalInformConfirmed)} | reason="${resolvedReason}" | duration=${durationSeconds}s | turns=${this.fullHistory.getLength()} | transcript_entries=${this.transcript.length} | cost_inr=${logRecord.gemini_cost_inr ?? 'n/a'} | text_in=${logRecord.text_input_tokens ?? 0} | audio_in=${logRecord.audio_input_tokens ?? 0} | audio_out=${logRecord.audio_output_tokens ?? 0} | empty_reply=${this.emptyReplyCount} | max_turn_gap_ms=${this.maxTurnGapMs} | filler=${this.fillerCount} | recovery=${this.recoveryCount} | phone_asks=${this.phoneAskCount} | save_attempts=${this.saveBookingTotalAttempts} | confirm_count=${this.confirmStepCount} | guard_blocks=${this.guardBlockCount}`
    );

    if (!this.callLogPersisted && this.repo.saveCallLog) {
      this.callLogPersisted = true;
      try {
        await this.repo.saveCallLog(logRecord);
        if (this.repo.listCallLogs) {
          const allLogs = await this.repo.listCallLogs();
          this.syncHub.notifyCallLogsChanged(
            allLogs,
            computeCallCostSummary(allLogs)
          );
        }
      } catch (err) {
        console.error(
          `[VoiceSession ${this.sessionId}] Failed to persist call log:`,
          err
        );
      }
    }

    this.syncHub.notifyCallEnded(this.sessionId);
    this.transport.sendEvent({ type: 'closed', reason: resolvedReason });
    this.transport.close();
    this.onStopped?.();
  }
}
