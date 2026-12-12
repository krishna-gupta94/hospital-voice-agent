import crypto from 'node:crypto';
import type {
  LiveConnectParameters,
  LiveServerMessage,
  Session,
} from '@google/genai';
import {
  type ActiveCallSnapshot,
  type BookingRecord,
  type CallEndReason,
  type CallMode,
  type CollectedDetails,
  type DoctorRecord,
  type FollowupCallTask,
  type HospitalSettings,
  type TranscriptEntry,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { BookingSyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import type { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { getLiveAiClient } from './geminiLiveClient.ts';
import {
  buildFollowupSystemInstruction,
  buildHospitalGreeting,
  buildSystemInstruction,
  getSpokenHospitalName,
} from './systemPrompt.ts';
import { buildAgentFunctionDeclarations, executeAgentTool } from './tools.ts';
import {
  ConversationController,
  NO_ANSWER_HARD_TIMEOUT_MS,
  type IntakeFieldKey,
  type OffTopicRedirectAction,
  type SilenceAction,
  type WatchdogTimeoutAction,
} from './conversationController.ts';
import { hasNonNoiseSpeechContent } from './inactivityWatchdog.ts';
import {
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker.ts';
import { SessionLatencyTracker } from './latencyTracker.ts';
import {
  buildConfirmationSummary,
  CallCollectedState,
  resolveDateFromSpeech,
} from './collectedState.ts';
import {
  deduplicateReplySentences,
  evaluateReplyCompleteness,
  isConfirmationSummaryRequest,
  isFalseBookingConfirmationReply,
  isRepeatedGreetingUtterance,
  isUnexpectedCancellationReply,
  sanitizeAgentUtterance,
} from './replyCompleteness.ts';
import {
  CLARIFICATION_LINE,
  getNextMissingStep,
  pickCleanStepReplacement,
  PLAIN_STEP_QUESTION,
  SHORT_STEP_QUESTION,
  SILENCE_BRIDGE_DELAY_MS,
  SILENCE_BRIDGE_LINE,
  validateOutboundSpeech,
  WAITING_FOR_AGENT_WATCHDOG_MS,
} from './outboundSpeechGuard.ts';
import { formatReadableCalendarDate } from './detailExtractor.ts';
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

const ENGLISH_SHORT_STEP_QUESTION: Record<IntakeFieldKey, string> = {
  greeting: 'Hello, how may I help you?',
  name: 'Please tell me your full name.',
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
}

const CALLER_UTTERANCE_SETTLE_MS = 900;
const MAX_RECOVERY_ATTEMPTS_PER_TURN = 3;
const VOICE_AUDIO_NOTIFY_THROTTLE_MS = 250;
const TURN_STALL_NUDGE_MS = WAITING_FOR_AGENT_WATCHDOG_MS;
const POST_BRIDGE_STALL_NUDGE_MS = WAITING_FOR_AGENT_WATCHDOG_MS;
const MAX_RESUMPTION_RECONNECTS = 3;
const PENDING_RECOVERY_FLUSH_MS = 250;
const INTERRUPTED_RECOVERY_GRACE_MS = 260;
const MODEL_REPLY_START_ECHO_GUARD_MS = 1_400;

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
  private recordingObjection = false;
  private recordingObjectionNote: string | null = null;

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
  private verifiedBargeInActiveThisTurn = false;
  private agentEchoGuardUntilMs = 0;
  private awaitingModelReplyGuardUntilMs = 0;
  private recoveryAttemptsThisTurn = 0;
  private stallNudgesThisTurn = 0;

  private pendingToolCallInFlight = false;
  private awaitingPostToolAudio = false;
  private bridgingTimer: ReturnType<typeof setTimeout> | null = null;
  private turnStallTimer: ReturnType<typeof setTimeout> | null = null;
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
        maxCallDurationMs: this.config.maxCallDurationSeconds * 1000,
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
      `[VoiceSession ${this.sessionId}] Session start | model=${model} | voice=${voice} | hospital="${hospitalName}" | mode=${this.mode} | history=FULL (no compaction) | vad=LOW/${HINDI_PATIENT_SILENCE_DURATION_MS}ms | sessionResumption=ON`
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
            this.followupAppointment
          )
        : buildSystemInstruction(this.settings, this.activeDoctors);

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
        this.processSettledCallerUtterance(outcome.bufferedText);
      } else if (outcome.action === 'end_call_immediately') {
        void this.handleAutoEndCall(outcome.reason, outcome.endReasonCode);
      }
    });

    this.transport.onEndCall(() => {
      void this.stop('Caller ended the call', 'caller_ended');
    });

    this.transport.onClose((reason) => {
      void this.stop(reason || 'Transport closed', 'transport_closed');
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
        `[VoiceSession ${this.sessionId}] Received GoAway (timeLeft=${message.goAway.timeLeft ?? 'unknown'}), will resume seamlessly via sessionResumption handle`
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
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.currentTurnHadAudio = false;
        this.currentTurnInterruptedByServer = false;
        this.verifiedBargeInActiveThisTurn = false;
        return;
      }
      // Stray server interruption without verified caller barge-in:
      // Gemini Live often emits `interrupted: true` WITHOUT `turnComplete: true`.
      // Arm a short grace timer so any mid-sentence cutoff ("आपकी उम्र", "आपका 10 डिजिट")
      // automatically recovers and completes the sentence cleanly!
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

    this.transport.sendEvent({
      type: 'transcript',
      entry: {
        id: this.activeCallerDraftId,
        speaker: 'caller',
        text: this.activeCallerDraft.trim(),
        timestamp: new Date().toISOString(),
      },
    });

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

  private flushCallerDraft(): void {
    const draft = this.activeCallerDraft.trim();
    if (!draft) {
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

    // Handle 5-second post-completion CLOSING state first
    if (this.controller.getState() === 'CLOSING') {
      const closingOutcome = this.controller.onClosingCallerTranscript(utterance);
      if (closingOutcome === 'ignored' || closingOutcome === 'end_call_immediately') {
        return;
      }
    }

    // Instant state capture BEFORE any outbound speech guard runs
    // (Devanagari + weekday date resolution, name question guard, doctor confirmation, multi-problem preservation)
    const capture = this.collectedState.ingestCallerUtterance(
      utterance,
      preField,
      this.activeDoctors,
      this.getNowDate()
    );

    const pendingChange = this.collectedState.getPendingFieldChange();
    if (pendingChange) {
      this.summarySpokenForCurrentState = false;
      this.nonYesConfirmAttempts = 0;
      if (this.controller.isConfirmationLocked()) {
        this.controller.unlockForSingleFieldChange(pendingChange.field);
      }
    }

    // If caller confirmed at confirm step (or confirmed single-field change), lock confirmation
    if (
      (preField === 'confirm' || this.controller.getPendingChangeField() !== null) &&
      this.collectedState.getDetails().confirmed &&
      !this.slotConflictActive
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
    this.controller.syncDetails(updatedDetails);
    this.syncControllerGuardContext();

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

    // Non-yes / unrelated reply after summary was spoken (e.g. "WhatsApp hai"):
    // NEVER save — ask once more ("Kya ye jaankari sahi hai?"), then offer callback!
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
      const isEnglish = this.callerLanguage === 'english';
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
      const nextPrompt =
        this.nonYesConfirmAttempts === 1
          ? `The caller did NOT confirm the summary (they said "${utterance}"). Do NOT call save_booking. Ask ONLY this short confirmation question once more verbatim: "${confirmPromptLine}" ${this.getLanguageDirective()}`
          : `The caller still did not confirm the booking. Do NOT call save_booking. Politely offer a reception callback by speaking ONLY this line verbatim: "${callbackOffer}" ${this.getLanguageDirective()}`;
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(nextPrompt, true);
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

    const sanitized = sanitizeAgentUtterance(this.activeAgentDraft);
    const details = this.collectedState.getDetails();

    // Extra voice-layer check for Hindi opening greeting repeat (since replyCompleteness.ts is untouched)
    if (
      this.controller.hasGreetingBeenSpoken() &&
      (isHindiOpeningGreetingRepeat(sanitized) ||
        isRepeatedGreetingUtterance(sanitized))
    ) {
      console.warn(
        `[VoiceSession ${this.sessionId}] Blocked repeated Hindi greeting mid-call; queuing clean recovery`
      );
      this.suppressAndQueueRecovery('repeated_greeting_guard');
      return;
    }

    // Wrong-branch cancellation guard
    if (isUnexpectedCancellationReply(sanitized, details.intent)) {
      console.warn(
        `[VoiceSession ${this.sessionId}] Blocked unexpected cancellation reply during ${details.intent} flow`
      );
      this.suppressAndQueueRecovery('unexpected_cancellation_branch');
      return;
    }

    // SAID = DONE guard (never claim booked/confirmed if no booking is saved yet)
    if (!this.savedBooking && isFalseBookingConfirmationReply(sanitized)) {
      console.warn(
        `[VoiceSession ${this.sessionId}] Blocked false booking confirmation before save_booking succeeded`
      );
      this.suppressAndQueueRecovery('false_booking_confirmation');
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
        this.controller.syncDetails(nextDetails);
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

      console.warn(
        `[VoiceSession ${this.sessionId}] Outbound speech blocked (${check.reason}${check.guardDetail ? `: ${check.guardDetail}` : ''})`
      );
      this.suppressAndQueueRecovery(check.reason || 'guard_blocked', check.replacement);
      return;
    }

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

  private suppressAndQueueRecovery(reason: string, replacement?: string): void {
    const isCriticalSafetyGuard =
      reason === 'repeated_greeting_guard' ||
      reason === 'unexpected_cancellation_branch' ||
      reason === 'false_booking_confirmation' ||
      reason === 'invented_phone_readback' ||
      reason === 'mismatched_phone_readback' ||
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

    this.suppressCurrentTurnUntilComplete = true;
    this.agentAudioActuallyPlaying = false;
    this.transport.sendEvent({ type: 'interrupted' });
    const safeReplacement =
      replacement ||
      pickCleanStepReplacement(
        this.controller.getCurrentField(),
        this.collectedState.getDetails(),
        this.controller.getClarificationUsedForStep(),
        false
      );
    this.pendingRecoveryTrigger = { reason, replacement: safeReplacement };
    this.clearPendingRecoveryFlushTimer();
    this.pendingRecoveryFlushTimer = setTimeout(() => {
      this.pendingRecoveryFlushTimer = null;
      if (!this.stopped && this.suppressCurrentTurnUntilComplete) {
        this.flushPendingGuardRecovery();
      }
    }, PENDING_RECOVERY_FLUSH_MS);
  }

  private flushPendingGuardRecovery(): void {
    this.clearPendingRecoveryFlushTimer();
    const pending = this.pendingRecoveryTrigger;
    this.pendingRecoveryTrigger = null;
    this.suppressCurrentTurnUntilComplete = false;
    this.currentTurnHadAudio = false;
    this.agentAudioActuallyPlaying = false;
    this.currentTurnInterruptedByServer = false;
    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;

    // Close out the suppressed controller turn cleanly BEFORE starting recovery
    this.controller.onGeminiTurnComplete('');

    if (pending && this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN) {
      // ALWAYS speak one clean replacement line when the guard blocks a line — NEVER dead air!
      this.triggerGuardRecovery(pending.reason, pending.replacement);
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
      this.flushPendingGuardRecovery();
      return;
    }

    const rawDraft = sanitizeAgentUtterance(this.activeAgentDraft);
    const hadAudio = this.currentTurnHadAudio;
    const wasInterrupted = this.currentTurnInterruptedByServer;

    this.currentTurnHadAudio = false;
    if (!hadAudio) {
      this.agentAudioActuallyPlaying = false;
    }
    this.currentTurnInterruptedByServer = false;
    this.verifiedBargeInActiveThisTurn = false;

    // Intermediate tool-call turnComplete while the DB tool is still executing — ignore cleanly
    if (this.pendingToolCallInFlight) {
      this.activeAgentDraft = '';
      this.activeAgentDraftId = null;
      return;
    }

    // If gemini-3.8-live emitted an empty turnComplete right after sendToolResponse
    // without speaking the tool result (e.g. after a pre-tool empathy line), nudge it
    // immediately to voice the tool result instead of stalling in silence!
    if (this.awaitingPostToolAudio && !hadAudio) {
      this.awaitingPostToolAudio = false;
      this.activeAgentDraft = '';
      this.activeAgentDraftId = null;
      this.controller.beginPostToolResponse();
      this.sendClientContent(
        `The tool call just completed with live database results above. Immediately share the relevant result with the caller and ask the next single question in 1-2 short natural sentences. ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(POST_BRIDGE_STALL_NUDGE_MS);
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

    if (
      isIncomplete &&
      !this.controller.isWatchdogClosing() &&
      this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN
    ) {
      console.warn(
        `[VoiceSession ${this.sessionId}] Incomplete reply detected (${incompleteReason}: "${rawDraft}") — recovering on step=${currentField}`
      );
      this.activeAgentDraft = '';
      this.activeAgentDraftId = null;
      this.triggerIncompleteReplyRecovery(rawDraft, currentField);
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
        isSlotConflictTurn: this.isSlotConflictTurn,
        lastCallerInvalidPhoneDigits: this.collectedState.getLastCallerInvalidPhoneDigits(),
        clarificationUsedForStep: this.controller.getClarificationUsedForStep(),
        isStreaming: false,
        now: this.getNowDate(),
      });
      if (
        !verdict.allowed &&
        this.recoveryAttemptsThisTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN
      ) {
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.triggerGuardRecovery(verdict.reason || 'guard_blocked', verdict.replacement);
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
    if (!done.wasSuppressed && finalClean) {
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

      // Track that final booking confirmation was spoken once
      if (this.savedBooking && !this.finalBookingConfirmationSpoken) {
        this.finalBookingConfirmationSpoken = true;
      }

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
    }

    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;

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

      const t0 = Date.now();
      try {
        // Execute every tool call FRESH against the repository — zero per-session tool caching
        const result = await executeAgentTool(toolName, args, {
          settings: this.settings,
          repo: this.repo,
          syncHook: this.syncHook,
          mode: this.mode,
          followupId: this.followupTask?.id ?? null,
          followupAppointmentId: this.followupTask?.appointment_id ?? null,
          requireCapturedInCall: this.mode === 'inbound',
          isReconfirmationRequired: () =>
            this.collectedState.isReconfirmationRequired(),
          getTranscript: () => [...this.transcript],
          getDetails: () => this.collectedState.getDetails(),
          setDetails: (next) => {
            this.collectedState.applyToolPatch(next);
          },
        });

        const durationMs = Date.now() - t0;
        this.latency.recordToolCall(toolName, durationMs, false);

        const updatedDetails = this.collectedState.getDetails();
        this.controller.onToolCall(toolName, updatedDetails);

        const isConflictOrUnavailable =
          result.response.conflict === true ||
          result.response.slot_conflict === true ||
          (result.response.ok === false &&
            (toolName === 'save_booking' || toolName === 'update_booking'));
        const isScheduleOrAvailabilityLookup =
          toolName === 'get_doctor_schedule' ||
          toolName === 'get_doctors_for_problem';

        if (isConflictOrUnavailable) {
          this.slotConflictActive = true;
          this.isSlotConflictTurn = true;
          if (this.controller.isConfirmationLocked()) {
            this.controller.unlockForSingleFieldChange('time');
          }
        } else if (isScheduleOrAvailabilityLookup) {
          this.isSlotConflictTurn = true;
          if (
            toolName === 'get_doctors_for_problem' &&
            typeof result.response.suggested_doctor === 'string' &&
            result.response.suggested_doctor.trim()
          ) {
            // Store suggested doctor WITHOUT setting/locking details.doctor_name until caller says yes!
            this.collectedState.setSuggestedDoctorName(
              result.response.suggested_doctor.trim()
            );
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

        if (
          result.booking &&
          (result.action === 'created' ||
            result.action === 'updated' ||
            result.action === 'cancelled')
        ) {
          this.savedBooking = result.booking;
          this.matchedBookingId = result.booking.id;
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
          this.slotConflictActive = false;
          this.isSlotConflictTurn = false;
          this.controller.markWorkCompleteForClosing();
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
          `[VoiceSession ${this.sessionId}] Tool ${toolName} failed:`,
          err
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
      this.armTurnStallTimer(this.waitingWatchdogMs);
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] sendToolResponse error:`,
        err
      );
    }
  }

  private getLanguageDirective(): string {
    if (this.callerLanguage === 'hindi') {
      return 'IMPORTANT: Reply strictly in natural spoken Hindi (matching the caller) — NEVER switch to English or mix Hindi and English in one sentence.';
    }
    if (this.callerLanguage === 'hinglish') {
      return 'IMPORTANT: Reply in warm natural Hindi (matching the caller) — NEVER force English on a Hindi caller.';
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

  private buildCleanLineForCurrentStep(
    field: IntakeFieldKey,
    details: CollectedDetails,
    preferredReplacement?: string
  ): string {
    const isEnglish = this.callerLanguage === 'english';
    if (this.savedBooking) {
      const readableDate = formatReadableCalendarDate(
        this.savedBooking.appointment_date
      );
      if (isEnglish) {
        return `Your appointment with ${this.savedBooking.doctor_name || getSpokenHospitalName(this.settings)} is confirmed for ${readableDate} at ${this.savedBooking.appointment_time}. Thank you.`;
      }
      return `Aapki appointment ${this.savedBooking.doctor_name || getSpokenHospitalName(this.settings)} ke saath ${readableDate} ko ${this.savedBooking.appointment_time} par book ho gayi hai. Dhanyavaad!`;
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
      return preferredReplacement.trim();
    }
    const targetStep = getNextMissingStep(details, field);
    if (targetStep === 'confirm') {
      return isEnglish
        ? `${buildConfirmationSummary(details)} — Is all this information correct?`
        : `${buildConfirmationSummary(details)} — Kya ye jaankari sahi hai?`;
    }
    if (isEnglish) {
      return ENGLISH_SHORT_STEP_QUESTION[targetStep];
    }
    return SHORT_STEP_QUESTION[targetStep] || PLAIN_STEP_QUESTION[targetStep];
  }

  private triggerIncompleteReplyRecovery(
    partialText: string,
    field: IntakeFieldKey
  ): void {
    this.recoveryAttemptsThisTurn += 1;
    this.controller.beginForcedCleanStepLineTurn();
    const details = this.collectedState.getDetails();
    const cleanStepLine = this.buildCleanLineForCurrentStep(field, details);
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
    this.armTurnStallTimer(this.waitingWatchdogMs);
  }

  private triggerGuardRecovery(reason: string, replacement?: string): void {
    this.recoveryAttemptsThisTurn += 1;
    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;

    // ALWAYS unlock a server-mandated forced clean step line turn so the replacement
    // line is spoken cleanly and NEVER re-blocked into silent dead air!
    this.controller.beginForcedCleanStepLineTurn();

    const field = this.controller.getCurrentField();
    const details = this.collectedState.getDetails();
    const langRule = this.getLanguageDirective();
    const isExistingFlow =
      details.intent === 'reschedule' ||
      details.intent === 'cancel' ||
      details.intent === 'inquiry';

    const cleanReplacement =
      !isExistingFlow &&
      reason === 'out_of_order_step' &&
      field === 'name' &&
      !details.name
        ? this.callerLanguage === 'english'
          ? 'Please tell me your full name.'
          : 'Ji, kripya apna poora naam aur surname bata dijiye.'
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
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    if (
      reason === 'invented_phone_readback' ||
      reason === 'invented_digit_readback' ||
      reason === 'invented_date_readback' ||
      reason === 'invented_time_readback' ||
      reason === 'mismatched_phone_readback' ||
      reason === 'mismatched_digit_readback' ||
      reason === 'mismatched_date_readback' ||
      reason === 'mismatched_time_readback'
    ) {
      const safePhone = details.phone || '(not captured yet)';
      this.sendClientContent(
        isExistingFlow
          ? `Correction: NEVER invent or alter digits, dates, or times. ${this.buildExistingBookingGuidance(details)}`
          : `Correction: NEVER invent or alter digits, dates, or times (verified state: name="${details.name}", age="${details.age}", phone="${safePhone}", problem="${details.service}", doctor="${details.doctor_name}", date="${details.date}", time="${details.time}"). Immediately speak ONLY this clean single line verbatim: "${cleanReplacement}". ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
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
      this.armTurnStallTimer(this.waitingWatchdogMs);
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
      this.sendClientContent(
        isExistingFlow
          ? `The caller has ALREADY confirmed. Immediately call ${details.intent === 'cancel' ? 'cancel_booking' : 'update_booking'} if not yet saved, or briefly confirm the updated appointment once. ${langRule}`
          : this.savedBooking
            ? `Speak the final booking confirmation ONCE verbatim: "${cleanReplacement}". ${langRule}`
            : `The caller has ALREADY confirmed. Do NOT repeat the summary. Immediately call save_booking now. ${langRule}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
      return;
    }

    const guidance = this.slotConflictActive
      ? `The previously requested slot is unavailable. Politely inform the caller and ask for an alternative available date or time in ONE complete short sentence. ${langRule}`
      : isExistingFlow
        ? this.buildExistingBookingGuidance(details)
        : `Speak ONLY this clean, complete second-person line verbatim: "${cleanReplacement}". ${langRule}`;

    this.sendClientContent(guidance, true);
    this.armTurnStallTimer(this.waitingWatchdogMs);
  }

  private armBridgingTimer(): void {
    this.clearBridgingTimer();
    this.bridgingTimer = setTimeout(() => {
      this.bridgingTimer = null;
      if (this.stopped || this.currentTurnHadAudio) return;
      // Only use the slow bridging line when a DB tool is actively in flight;
      // normal waiting is handled by the 3-second waiting watchdog!
      if (!this.pendingToolCallInFlight) return;
      if (!this.controller.allowBridgingOutput()) return;
      this.sendClientContent(
        `Speak ONLY this single short bridging line naturally: "${SILENCE_BRIDGE_LINE}"`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
    }, SILENCE_BRIDGE_DELAY_MS);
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
      this.stallNudgesThisTurn += 1;
      if (this.stallNudgesThisTurn > 2) {
        this.awaitingPostToolAudio = false;
        this.controller.abortSuppressedTurnToWaiting();
        return;
      }
      const field = this.controller.getCurrentField();
      const details = this.collectedState.getDetails();
      const isExistingFlow =
        details.intent === 'reschedule' ||
        details.intent === 'cancel' ||
        details.intent === 'inquiry';
      const shortLine = this.buildCleanLineForCurrentStep(field, details);
      this.controller.beginForcedCleanStepLineTurn();
      this.sendClientContent(
        isExistingFlow
          ? `The caller has been waiting 3 seconds. Immediately respond in 1 short natural sentence. ${this.buildExistingBookingGuidance(details)}`
          : `The caller has been waiting 3 seconds with no audio. Immediately speak ONLY this clean short second-person line verbatim: "${shortLine}". ${this.getLanguageDirective()}`,
        true
      );
      this.armTurnStallTimer(this.waitingWatchdogMs);
    }, delayMs);
  }

  private clearTurnStallTimer(): void {
    if (this.turnStallTimer) {
      clearTimeout(this.turnStallTimer);
      this.turnStallTimer = null;
    }
  }

  private handleSilenceAction(action: SilenceAction): void {
    if (this.stopped) return;
    if (action.kind === 'reminder') {
      const field = action.field;
      // On confirm step after summary, ask "Kya ye jaankari sahi hai?" once more (never save on silence!)
      if (field === 'confirm' && this.summarySpokenForCurrentState && !this.savedBooking) {
        this.nonYesConfirmAttempts += 1;
        this.sendClientContent(
          `The caller has been silent after the summary. Do NOT save the booking. Ask ONLY this line verbatim: "Kya ye jaankari sahi hai?"`,
          true
        );
        return;
      }
      // Cap "Sorry, sunai nahi diya" to at most ONCE per step; after that ask short step question directly!
      const line = !this.controller.hasClarificationBeenUsed(field)
        ? CLARIFICATION_LINE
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

  private handleWatchdogTimeout(action: WatchdogTimeoutAction): void {
    if (this.stopped) return;
    this.clearBridgingTimer();
    this.clearTurnStallTimer();
    this.sendClientContent(
      `Speak this exact polite closing line cleanly and stop: "${action.closingLine}"`,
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
      isSlotConflictTurn: this.isSlotConflictTurn,
      lastCallerInvalidPhoneDigits:
        this.collectedState.getLastCallerInvalidPhoneDigits(),
      now: this.getNowDate(),
    });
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

  async stop(
    reason = 'Session ended',
    endReason: CallEndReason = 'caller_ended'
  ): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    this.clearBridgingTimer();
    this.clearTurnStallTimer();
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

    const durationSeconds = Math.max(
      1,
      Math.round((Date.now() - this.startedAtMs) / 1000)
    );
    const usage = this.usageTracker.finalize(this.config.geminiPricing);

    console.info(
      `[VoiceSession ${this.sessionId}] Stopped | model=${this.getModelName()} | end_reason=${endReason} | duration=${durationSeconds}s | turns=${this.fullHistory.getLength()} | cost_inr=${usage.gemini_cost_inr ?? 'n/a'} | text_in=${usage.text_input_tokens ?? 0} | audio_in=${usage.audio_input_tokens ?? 0} | audio_out=${usage.audio_output_tokens ?? 0}`
    );

    if (!this.callLogPersisted && this.repo.saveCallLog) {
      this.callLogPersisted = true;
      try {
        await this.repo.saveCallLog({
          session_id: this.sessionId,
          mode: this.mode,
          model_name: this.getModelName(),
          patient_name:
            this.collectedState.getDetails().name ||
            this.followupTask?.patient_name ||
            null,
          started_at: this.startedAt,
          ended_at: new Date().toISOString(),
          duration_seconds: durationSeconds,
          end_reason: endReason,
          end_message: reason,
          transcript_count: this.transcript.length,
          matched_booking_id: this.matchedBookingId,
          audio_input_tokens: usage.audio_input_tokens,
          audio_output_tokens: usage.audio_output_tokens,
          text_input_tokens: usage.text_input_tokens,
          text_output_tokens: usage.text_output_tokens,
          thinking_tokens: usage.thinking_tokens,
          gemini_cost_usd: usage.gemini_cost_usd,
          gemini_cost_inr: usage.gemini_cost_inr,
          recording_objection: this.recordingObjection,
          recording_objection_note: this.recordingObjectionNote,
        });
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
    this.transport.sendEvent({ type: 'closed', reason });
    this.transport.close();
  }
}
