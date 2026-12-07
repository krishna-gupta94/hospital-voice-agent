import crypto from 'node:crypto';
import {
  ActivityHandling,
  EndSensitivity,
  InteractionStatus,
  Modality,
  StartSensitivity,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  INITIAL_COLLECTED_DETAILS,
  type ActiveCallSnapshot,
  type BookingRecord,
  type CallEndReason,
  type CallMode,
  type CollectedDetails,
  type DoctorRecord,
  type FollowupCallTask,
  type HospitalSettings,
  type TranscriptEntry,
} from '../../shared/types';
import type { AppConfig } from '../config/env';
import type { ClinicDataStore } from '../db/clinicRepository';
import { CachedClinicDataStore } from '../db/clinicCache';
import type { BookingSyncHook } from '../integrations/sync/syncHook';
import type { AudioTransport } from '../integrations/telephony/transport';
import type { RealtimeSyncHub } from '../realtime/syncHub';
import { getLiveAiClient } from './geminiLiveClient';
import {
  buildFollowupSystemInstruction,
  buildSystemInstruction,
  getSpokenHospitalName,
} from './systemPrompt';
import { buildAgentFunctionDeclarations, executeAgentTool } from './tools';
import {
  ConversationController,
  type IntakeFieldKey,
  type OffTopicRedirectAction,
  type SilenceAction,
  type WatchdogTimeoutAction,
} from './conversationController';
import { classifyCallerUtterance } from './inactivityWatchdog';
import {
  computeCallCostSummary,
  SessionUsageTracker,
} from './geminiCostTracker';
import {
  resolveGeminiThinkingConfig,
  type ResolvedGeminiThinkingConfig,
} from './thinkingConfig';
import { SessionLatencyTracker } from './latencyTracker';
import { CallCollectedState } from './collectedState';
import { SessionContextManager } from './contextManager';
import { LiveSessionHandover } from './sessionHandover';
import {
  deduplicateReplySentences,
  evaluateReplyCompleteness,
  isFalseBookingConfirmationReply,
  isRepeatedGreetingUtterance,
  isUnexpectedCancellationReply,
  sanitizeAgentUtterance,
} from './replyCompleteness';
import {
  CLARIFICATION_LINE,
  PLAIN_STEP_QUESTION,
  SILENCE_BRIDGE_DELAY_MS,
  SILENCE_BRIDGE_LINE,
  SessionToolCache,
  validateOutboundSpeech,
} from './outboundSpeechGuard';

const FIELD_DESCRIPTIONS: Record<IntakeFieldKey, string> = {
  greeting: 'how you can assist them today',
  name: "the patient's full name",
  age: "the patient's age",
  phone: 'their 10-digit phone number',
  service: 'which service or health concern they need an appointment for',
  doctor: 'which matched doctor they want to book with',
  date: 'their preferred appointment date',
  time: 'their preferred appointment time',
  confirm: 'whether the full appointment summary is correct',
};

const CALLER_UTTERANCE_SETTLE_MS = 250;
const TOOL_BRIDGING_LINE_DELAY_MS = SILENCE_BRIDGE_DELAY_MS;
const CALLER_BRIDGING_LINE_DELAY_MS = SILENCE_BRIDGE_DELAY_MS;
const TURN_STALL_NUDGE_MS = 10_000;
const POST_BRIDGE_STALL_NUDGE_MS = 4_500;
const MAX_RECOVERY_ATTEMPTS_PER_TURN = 2;
const LIVE_COMPRESSION_TRIGGER_TOKENS = '2600';
const LIVE_COMPRESSION_TARGET_TOKENS = '1300';
const MAX_BUFFERED_AUDIO_DURING_COMPACTION = 60;
export const VOICE_AUDIO_RMS_THRESHOLD = 0.018;
const VOICE_AUDIO_NOTIFY_THROTTLE_MS = 250;
const VOICE_AUDIO_IDLE_MS = 2000;

/**
 * Computes normalized RMS energy [0..1] for a base64-encoded 16-bit signed
 * little-endian PCM chunk. Used to detect genuine caller voice activity on
 * incoming audio frames so the inactivity watchdog always resets while the
 * caller is speaking, even before ASR transcription arrives.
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

export class VoiceAgentSession {
  readonly sessionId = `CALL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  private readonly transport: AudioTransport;
  private readonly repo: ClinicDataStore;
  private readonly syncHook: BookingSyncHook;
  private readonly syncHub: RealtimeSyncHub;
  private readonly config: AppConfig;
  private readonly settings: HospitalSettings;
  private readonly mode: CallMode;
  private readonly followupTask: FollowupCallTask | null;
  private readonly followupAppointment: BookingRecord | null;
  private readonly controller: ConversationController;
  private readonly startedAt = new Date().toISOString();
  private readonly startedAtMs = Date.now();
  private readonly usageTracker = new SessionUsageTracker();
  private readonly latency: SessionLatencyTracker;
  private readonly thinkingSetting: ResolvedGeminiThinkingConfig;

  private readonly sessionHandover = new LiveSessionHandover<Session>({
    maxBufferedFrames: MAX_BUFFERED_AUDIO_DURING_COMPACTION,
  });
  private activeDoctors: DoctorRecord[] = [];
  private transcript: TranscriptEntry[] = [];
  private readonly collectedState: CallCollectedState;
  private readonly contextManager = new SessionContextManager({
    maxRecentVerbatimTurns: 3,
    periodicCompactInterval: 5,
  });

  private compressionEnabled = true;
  private hasReceivedAnyModelAudio = false;
  private completedCallerTurns = 0;

  private activeCallerDraftId: string | null = null;
  private activeCallerDraft = '';
  private evaluatedCallerDraftLength = 0;
  private callerDraftSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAgentDraftId: string | null = null;
  private activeAgentDraft = '';

  // Mid-sentence recovery & anti-stall state (Problems 1, 3, & 5)
  private pendingToolCallInFlight = false;
  private awaitingPostToolAudio = false;
  private turnInterruptedByServer = false;
  private turnReceivedAudio = false;
  private recoveryAttemptsForTurn = 0;
  private pendingRequiredDoctors: Array<{ doctor_name: string; specializations: string }> = [];
  private doctorListFollowupSent = false;
  private lastCallerUtteranceText = '';
  private turnStallTimer: ReturnType<typeof setTimeout> | null = null;
  private stallNudgeSentForTurn = false;
  private callerBridgingTimer: ReturnType<typeof setTimeout> | null = null;
  private bridgingSentForTurn = false;
  private lastVoiceAudioNotifyAtMs = 0;
  private voiceAudioIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private callerSpokeAudioInTurn = false;
  private repeatedGreetingSuppressedInTurn = false;
  private readonly toolCache = new SessionToolCache();
  private savedBookingRecord: BookingRecord | null = null;
  private pendingGuardSuppression: {
    reason: string;
    replacement?: string;
    detail?: string;
  } | null = null;
  private lastBookingToolFailure: {
    toolName: string;
    conflict: boolean;
    reason: string;
  } | null = null;

  // Buffered caller speech captured while AGENT_SPEAKING (evaluated ONLY after playback completes)
  private bufferedCallerDuringPlayback = '';
  // Buffered caller speech during 5-second CLOSING window
  private closingCallerDraft = '';
  private followupResolved = false;
  private publishedToHub = false;
  private closed = false;

  constructor(options: {
    transport: AudioTransport;
    repo: ClinicDataStore;
    syncHook: BookingSyncHook;
    syncHub: RealtimeSyncHub;
    config: AppConfig;
    settings: HospitalSettings;
    mode?: CallMode;
    followupTask?: FollowupCallTask | null;
    followupAppointment?: BookingRecord | null;
  }) {
    this.transport = options.transport;
    this.repo = options.repo;
    this.syncHook = options.syncHook;
    this.syncHub = options.syncHub;
    this.config = options.config;
    this.latency = new SessionLatencyTracker(this.sessionId);
    this.thinkingSetting = resolveGeminiThinkingConfig(
      options.config.geminiThinkingLevel
    );
    this.settings = options.settings;
    this.mode = options.mode ?? 'inbound';
    this.followupTask = options.followupTask ?? null;
    this.followupAppointment = options.followupAppointment ?? null;

    if (this.mode === 'followup' && this.followupTask) {
      this.collectedState = new CallCollectedState({
        ...INITIAL_COLLECTED_DETAILS,
        intent: 'followup',
        name: this.followupTask.patient_name,
        age:
          this.followupAppointment && this.followupAppointment.age !== null
            ? String(this.followupAppointment.age)
            : '',
        phone: this.followupTask.patient_phone,
        service: this.followupTask.service_or_problem,
        doctor_name: this.followupTask.doctor_name || '',
        date: this.followupTask.appointment_date,
        time: this.followupTask.appointment_time,
        matchedBookingId: this.followupTask.appointment_id,
      });
    } else {
      this.collectedState = new CallCollectedState();
    }

    this.controller = new ConversationController(
      {
        onStateChange: () => {
          this.publishLiveSnapshot();
        },
        onSilenceAction: (action) => {
          this.handleSilenceAction(action);
        },
        onWatchdogLog: (msg) => {
          console.info(`[VoiceSession ${this.sessionId}] ${msg}`);
        },
        onOffTopicRedirect: (action) => {
          this.handleOffTopicRedirect(action);
        },
        onWatchdogTimeout: (action) => {
          this.handleWatchdogTimeout(action);
        },
        onAutoEndCall: (reason, endReasonCode) => {
          const isGoodbye = endReasonCode === 'closing_clear_goodbye';
          if (isGoodbye) {
            const goodbyeText = (
              this.closingCallerDraft || this.bufferedCallerDuringPlayback
            ).trim();
            this.closingCallerDraft = '';
            this.bufferedCallerDuringPlayback = '';
            if (goodbyeText) {
              this.pushFinalCallerTranscript(goodbyeText);
            }
          } else {
            this.closingCallerDraft = '';
            this.bufferedCallerDuringPlayback = '';
          }

          console.info(
            `[VoiceSession ${this.sessionId}] Auto-ending call (end_reason=${endReasonCode}): ${reason}`
          );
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
          this.stop(reason, endReasonCode);
        },
      },
      {
        inactivityTimeoutMs: this.config.inactivityTimeoutSeconds * 1_000,
        maxCallDurationMs: this.config.maxCallDurationSeconds * 1_000,
        mode: this.mode,
      }
    );
  }

  private get geminiSession(): Session | null {
    return this.sessionHandover.getActiveSession();
  }

  private get details(): CollectedDetails {
    return this.collectedState.getDetails();
  }

  /**
   * Synchronizes the outbound speech guard context with the controller so
   * mid-stream checks always validate against the exact live collectedState & savedBooking.
   */
  private syncControllerGuardContext(): void {
    this.controller.syncGuardContext({
      details: this.collectedState.getDetails(),
      savedBooking: this.savedBookingRecord,
      lockedFields: this.collectedState.getLockedFieldSet(),
      hospitalCallbackNumber: this.settings.human_callback_number,
      isSlotConflictTurn: Boolean(this.lastBookingToolFailure?.conflict),
    });
  }

  /**
   * Rule 1 (Each Question Once): returns the plain step question ONLY if that
   * step's question has never been emitted in this call; otherwise returns the
   * short clarification line so the full question is NEVER repeated.
   */
  private getStepOrClarificationLine(field: IntakeFieldKey): string {
    return this.controller.hasStepQuestionBeenEmitted(field)
      ? CLARIFICATION_LINE
      : PLAIN_STEP_QUESTION[field];
  }

  /**
   * Syncs confirmation lock & single-field caller-volunteered change state
   * between CallCollectedState and ConversationController.
   */
  private syncConfirmationLockState(): void {
    const pendingChange = this.collectedState.getPendingFieldChange();
    if (pendingChange) {
      this.controller.unlockForSingleFieldChange(pendingChange.field);
    } else if (
      this.details.confirmed &&
      !this.collectedState.isReconfirmationRequired()
    ) {
      this.controller.lockConfirmation();
    }
    this.syncControllerGuardContext();
  }

  /**
   * Pushes the single-source-of-truth collected state to the caller panel,
   * live admin portal, and ConversationController (strict forward-only locking).
   */
  private syncStateToClients(syncController = true): void {
    const current = this.collectedState.getDetails();
    this.contextManager.pruneCapturedFieldTurns(current);
    if (syncController) {
      this.controller.syncDetails(current);
    }
    this.syncConfirmationLockState();
    if (!this.controller.isWatchdogClosing()) {
      this.controller.onCallerActivity('state_update');
    }
    this.transport.sendEvent({
      type: 'details',
      details: current,
    });
    this.publishLiveSnapshot(true);
  }

  private buildCallSnapshot(): ActiveCallSnapshot {
    return {
      sessionId: this.sessionId,
      hospitalName: getSpokenHospitalName(this.settings),
      mode: this.mode,
      followupId: this.followupTask?.id ?? null,
      startedAt: this.startedAt,
      details: this.details,
      transcript: this.getFullTranscriptSnapshot(),
    };
  }

  private publishLiveSnapshot(detailsChanged = false): void {
    if (this.closed || !this.publishedToHub) return;
    const snapshot = this.buildCallSnapshot();
    if (detailsChanged) {
      this.syncHub.notifyCallDetailsUpdated(snapshot);
    } else {
      this.syncHub.notifyCallUpdated(snapshot);
    }
  }

  async start(): Promise<void> {
    this.transport.onAudioPcm16k((base64Pcm16k) => {
      if (this.closed) return;

      // Reset inactivity watchdog on real voice energy in incoming PCM16 frames
      const ctrlState = this.controller.getState();
      if (
        ctrlState !== 'AGENT_SPEAKING' &&
        ctrlState !== 'CLOSING' &&
        !this.controller.isWatchdogClosing()
      ) {
        const rms = computePcm16Base64Rms(base64Pcm16k);
        if (rms >= VOICE_AUDIO_RMS_THRESHOLD) {
          this.callerSpokeAudioInTurn = true;
          const nowMs = Date.now();
          if (nowMs - this.lastVoiceAudioNotifyAtMs >= VOICE_AUDIO_NOTIFY_THROTTLE_MS) {
            this.lastVoiceAudioNotifyAtMs = nowMs;
            this.clearCallerBridgingTimer();
            this.clearTurnStallWatchdog();
            this.controller.onCallerActivity('audio_vad');
          }
          this.armVoiceAudioIdleTimer();
        }
      }

      // Buffer mic audio briefly while a milestone context compaction reconnect completes
      if (this.sessionHandover.isCompacting() || !this.geminiSession) {
        if (this.sessionHandover.isCompacting()) {
          this.sessionHandover.bufferAudioFrame(base64Pcm16k);
        }
        return;
      }

      try {
        this.geminiSession.sendRealtimeInput({
          audio: {
            data: base64Pcm16k,
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      } catch (err) {
        console.error(
          `[VoiceSession ${this.sessionId}] Failed forwarding mic audio:`,
          err
        );
      }
    });

    // Browser speech-start VAD immediately resets watchdog & pauses silence timers
    this.transport.onCallerSpeechStart(() => {
      if (this.closed) return;
      this.callerSpokeAudioInTurn = true;
      this.clearCallerBridgingTimer();
      this.clearTurnStallWatchdog();
      this.clearVoiceAudioIdleTimer();
      this.controller.onCallerActivity('audio_vad');
    });

    this.transport.onCallerSpeechEnd(() => {
      if (this.closed) return;
      this.clearVoiceAudioIdleTimer();
      this.latency.markCallerTurnEnded(this.controller.getCurrentField());
      const hadMeaningful = this.evaluatePendingCallerDraft();
      this.controller.onCallerSpeechEnded();
      if (
        (hadMeaningful || this.callerSpokeAudioInTurn) &&
        !this.pendingToolCallInFlight &&
        this.controller.getState() !== 'AGENT_SPEAKING' &&
        this.controller.getState() !== 'CLOSING'
      ) {
        this.bridgingSentForTurn = false;
        this.stallNudgeSentForTurn = false;
        this.armCallerBridgingTimer();
        this.armTurnStallWatchdog();
      }
    });

    this.transport.onAgentPlaybackDone(() => {
      if (this.closed) return;
      const buffered = this.bufferedCallerDuringPlayback;
      this.bufferedCallerDuringPlayback = '';

      const responseId = this.controller.getCurrentResponseId();
      const outcome = this.controller.onAgentPlaybackDone(responseId, buffered);

      if (outcome.action === 'handle_buffered_speech') {
        console.info(
          `[VoiceSession ${this.sessionId}] Post-playback buffered caller speech: "${outcome.bufferedText}"`
        );
        this.pushFinalCallerTranscript(outcome.bufferedText);

        if (!this.closed && this.geminiSession) {
          this.latency.markCallerTurnEnded(
            `${this.controller.getCurrentField()}_buffered`
          );
          this.stallNudgeSentForTurn = false;
          this.armTurnStallWatchdog();
          try {
            const stateSummary = this.contextManager.buildCompactStateSummary(
              this.details,
              this.controller.getCurrentField()
            );
            this.geminiSession.sendClientContent({
              turns: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `[Buffered] ${stateSummary}. Caller: "${outcome.bufferedText}". Reply in 1-2 short complete sentences without re-asking captured fields.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Failed forwarding buffered caller speech:`,
              err
            );
          }
        }
      } else if (outcome.action === 'enter_closing') {
        this.closingCallerDraft = '';
        this.clearTurnStallWatchdog();
        console.info(
          `[VoiceSession ${this.sessionId}] Entering 5s CLOSING window after completed work`
        );
        this.publishLiveSnapshot();
      } else if (outcome.action === 'wait_for_caller') {
        void this.maybeCompactLiveContext();
      }
    });

    this.transport.onEndCall(() => {
      this.stop('Caller ended the call', 'caller_ended');
    });

    this.transport.onClose((reason) => {
      this.stop(`Transport closed (${reason})`, 'transport_closed');
    });

    let liveAi;
    try {
      liveAi = getLiveAiClient(this.config.geminiApiKey);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Gemini API key error';
      console.error(`[VoiceSession ${this.sessionId}] Setup error:`, message);
      this.transport.sendEvent({ type: 'error', message });
      this.stop('Missing Gemini API key', 'error');
      return;
    }

    const model = this.config.geminiLiveModel;
    const voice = this.config.geminiLiveVoice;
    const hospitalName = getSpokenHospitalName(this.settings);

    try {
      // Prefetch settings, active doctors, and booked slots into RAM before audio starts (<50ms tools)
      if (this.repo instanceof CachedClinicDataStore) {
        await this.repo.prefetch();
      }
      this.activeDoctors = await this.repo.listDoctors({ activeOnly: true });

      if (this.mode === 'followup' && this.followupTask) {
        await this.repo.updateFollowupStatus(this.followupTask.id, 'calling');
        void Promise.all([
          this.repo.listAppointments(),
          this.repo.listFollowups(),
        ])
          .then(([allAppts, allFollowups]) => {
            this.syncHub.notifyAppointmentsChanged(allAppts);
            this.syncHub.notifyFollowupsChanged(allFollowups);
          })
          .catch((err) => {
            console.error(
              `[VoiceSession ${this.sessionId}] Follow-up status broadcast error:`,
              err
            );
          });
      }

      console.info(
        `[VoiceSession ${this.sessionId}] Session start | model=${model} | thinking=${this.thinkingSetting.summary} (GEMINI_THINKING_LEVEL=${this.config.geminiThinkingLevel}) | voice=${voice} | hospital="${hospitalName}" | mode=${this.mode} | compression=2.6k->1.3k+milestone | vad=HIGH/500ms | inactivityTimeout=${this.config.inactivityTimeoutSeconds}s | maxDuration=${this.config.maxCallDurationSeconds}s`
      );

      const isFollowup = this.mode === 'followup' && this.followupTask !== null;
      const buildInstructionForConnection = (isCompactionResume: boolean): string =>
        isFollowup
          ? buildFollowupSystemInstruction(
              this.settings,
              this.activeDoctors,
              this.followupTask!,
              this.followupAppointment,
              new Date(),
              { isCompactionResume }
            )
          : buildSystemInstruction(this.settings, this.activeDoctors, new Date(), {
              isCompactionResume,
            });

      const connectLiveSession = async (
        useCompression: boolean,
        generation: number,
        extraSummary?: string
      ): Promise<Session> => {
        const isCompactionResume = Boolean(extraSummary);
        const baseInstruction = buildInstructionForConnection(isCompactionResume);
        const finalInstruction = extraSummary
          ? `${baseInstruction}\n\nMid-Call Context (greeting ALREADY spoken — NEVER repeat the greeting; resume with a short continuation line and ask ONLY the Next missing field; NEVER copy old bookings or switch to cancel unless explicitly asked):\n${extraSummary}`
          : baseInstruction;

        return liveAi.live.connect({
          model,
          config: {
            responseModalities: [Modality.AUDIO],
            ...(this.thinkingSetting.thinkingConfig
              ? { thinkingConfig: this.thinkingSetting.thinkingConfig }
              : {}),
            ...(useCompression
              ? {
                  contextWindowCompression: {
                    triggerTokens: LIVE_COMPRESSION_TRIGGER_TOKENS,
                    slidingWindow: {
                      targetTokens: LIVE_COMPRESSION_TARGET_TOKENS,
                    },
                  },
                }
              : {}),
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voice,
                },
              },
            },
            // Never cut off agent mid-sentence on background noise (NO_INTERRUPTION + LOW start),
            // while detecting end-of-speech rapidly (HIGH end + 500ms silence + 80ms padding)
            realtimeInputConfig: {
              activityHandling: ActivityHandling.NO_INTERRUPTION,
              automaticActivityDetection: {
                startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
                prefixPaddingMs: 80,
                silenceDurationMs: 500,
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction: finalInstruction,
            tools: [
              {
                functionDeclarations: buildAgentFunctionDeclarations(
                  this.settings,
                  this.mode,
                  { nonBlocking: this.thinkingSetting.requiresNonBlockingTools }
                ),
              },
            ],
          },
          callbacks: {
            onopen: () => {
              console.info(
                `[VoiceSession ${this.sessionId}] Gemini Live session open (gen=${generation}, model=${model}, thinking=${this.thinkingSetting.level}, compression=${useCompression ? 'on' : 'fallback_refresh'}, hospital="${hospitalName}", mode=${this.mode})`
              );
            },
            onmessage: (message: LiveServerMessage) => {
              if (
                this.sessionHandover.getActiveGeneration() > 0 &&
                !this.sessionHandover.isActiveGeneration(generation)
              ) {
                return;
              }
              void this.handleGeminiMessage(message);
            },
            onerror: (event: ErrorEvent) => {
              if (
                this.sessionHandover.isCompacting() ||
                (this.sessionHandover.getActiveGeneration() > 0 &&
                  !this.sessionHandover.isActiveGeneration(generation))
              ) {
                return;
              }
              const detail =
                event?.message ||
                'Gemini Live connection encountered an error.';
              console.error(
                `[VoiceSession ${this.sessionId}] Gemini Live error (gen=${generation}):`,
                detail
              );
              if (
                useCompression &&
                !this.hasReceivedAnyModelAudio &&
                /compression|sliding|context|invalid/i.test(detail)
              ) {
                return;
              }
              this.transport.sendEvent({
                type: 'error',
                message: `Gemini Live error: ${detail}`,
              });
            },
            onclose: (event: CloseEvent) => {
              // Ignore close events from retired/superseded sessions (e.g. async close after
              // milestone compaction handover) or while a compaction swap is in flight!
              if (
                this.sessionHandover.isCompacting() ||
                (this.sessionHandover.getActiveGeneration() > 0 &&
                  !this.sessionHandover.isActiveGeneration(generation))
              ) {
                console.info(
                  `[VoiceSession ${this.sessionId}] Retired Gemini Live session closed cleanly (gen=${generation}, activeGen=${this.sessionHandover.getActiveGeneration()})`
                );
                return;
              }

              const code = event?.code ?? 1000;
              const reason = event?.reason || 'Connection closed';
              console.info(
                `[VoiceSession ${this.sessionId}] Gemini Live closed (gen=${generation}, code=${code}, reason=${reason})`
              );

              // Automatic fallback if model rejects contextWindowCompression on connect
              if (
                !this.closed &&
                useCompression &&
                !this.hasReceivedAnyModelAudio &&
                (code === 1007 || /compression|sliding|context/i.test(reason))
              ) {
                console.warn(
                  `[VoiceSession ${this.sessionId}] contextWindowCompression rejected (${code}); reconnecting without sliding compression`
                );
                this.compressionEnabled = false;
                void this.reconnectWithoutCompression(
                  connectLiveSession,
                  kickoffPrompt
                );
                return;
              }

              if (!this.closed && code !== 1000) {
                this.transport.sendEvent({
                  type: 'error',
                  message: `Gemini Live connection dropped (code ${code}${reason ? `: ${reason}` : ''}). Please click Start Call to reconnect.`,
                });
              }
              this.stop(`Gemini session closed (${code})`, 'gemini_closed');
            },
          },
        });
      };

      const kickoffPrompt = isFollowup
        ? `Follow-up call connected for ${this.followupTask!.patient_name}. Say the opening greeting once, then listen.`
        : `Call connected for ${hospitalName}. Say the opening greeting once, then listen.`;

      this.connectLiveSessionFn = connectLiveSession;
      const initialGen = this.sessionHandover.reserveGeneration();
      const initialSession = await connectLiveSession(true, initialGen);
      this.sessionHandover.installInitialSession(initialSession, initialGen);

      this.transport.sendEvent({
        type: 'ready',
        sessionId: this.sessionId,
        model,
        voice,
        thinkingLevel: this.thinkingSetting.level,
        hospitalName,
        mode: this.mode,
        followupId: this.followupTask?.id ?? null,
      });
      this.transport.sendEvent({
        type: 'details',
        details: this.details,
      });

      this.publishedToHub = true;
      this.syncHub.notifyCallStarted(this.buildCallSnapshot());

      // Enter AGENT_SPEAKING for the one-time opening greeting
      this.syncControllerGuardContext();
      this.controller.beginInitialGreeting();
      this.latency.markCallerTurnEnded('greeting');
      this.geminiSession?.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: kickoffPrompt }],
          },
        ],
        turnComplete: true,
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Failed to connect to Gemini Live API';
      console.error(
        `[VoiceSession ${this.sessionId}] Connect failed:`,
        error
      );
      this.transport.sendEvent({
        type: 'error',
        message: `Could not connect to Gemini Live API: ${message}`,
      });
      this.stop('Gemini connect error', 'error');
    }
  }

  private connectLiveSessionFn:
    | ((
        useCompression: boolean,
        generation: number,
        extraSummary?: string
      ) => Promise<Session>)
    | null = null;

  private async reconnectWithoutCompression(
    connectFn: (
      useCompression: boolean,
      generation: number,
      extraSummary?: string
    ) => Promise<Session>,
    kickoffPrompt: string
  ): Promise<void> {
    if (this.closed) return;
    const result = await this.sessionHandover.performHandover({
      openReplacement: (gen) => connectFn(false, gen),
      closeSession: (sess) => sess.close(),
      replayAudioFrame: (sess, frame) => {
        sess.sendRealtimeInput({
          audio: { data: frame, mimeType: 'audio/pcm;rate=16000' },
        });
      },
      isCallClosed: () => this.closed,
    });

    if (result.ok && result.session) {
      this.latency.markCallerTurnEnded('greeting');
      result.session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: kickoffPrompt }] }],
        turnComplete: true,
      });
    } else if (!this.closed) {
      console.error(
        `[VoiceSession ${this.sessionId}] Compression fallback reconnect failed:`,
        result.error
      );
      this.stop('Gemini compression fallback failed', 'error');
    }
  }

  /**
   * Deterministic mid-call context compaction:
   * Drops accumulated raw transcript turns from the Live API window once
   * milestone fields are captured in `collectedState`, resuming cleanly with
   * ONLY the compact `collectedState` summary + last <=3 un-pruned turns.
   *
   * Uses generational handover so the retired session's async `onclose(1000)`
   * can NEVER end the live call, and if the replacement fails to connect the
   * call seamlessly continues on the existing Live session.
   */
  private async maybeCompactLiveContext(): Promise<void> {
    if (
      this.closed ||
      !this.connectLiveSessionFn ||
      this.sessionHandover.isCompacting() ||
      this.pendingToolCallInFlight ||
      this.controller.isWatchdogClosing() ||
      this.controller.getState() !== 'WAITING_FOR_CALLER'
    ) {
      return;
    }

    const decision = this.contextManager.shouldCompactSession(
      this.details,
      this.completedCallerTurns
    );
    if (!decision.shouldCompact) return;

    const connectFn = this.connectLiveSessionFn;
    const compacted = this.contextManager.buildCompactedContextBlock(
      this.details,
      this.controller.getCurrentField()
    );

    const handover = await this.sessionHandover.performHandover({
      openReplacement: (gen) =>
        connectFn(this.compressionEnabled, gen, compacted.promptBlock),
      closeSession: (sess) => sess.close(),
      replayAudioFrame: (sess, frame) => {
        sess.sendRealtimeInput({
          audio: {
            data: frame,
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      },
      isCallClosed: () => this.closed,
    });

    if (handover.ok) {
      this.contextManager.markCompacted(
        this.completedCallerTurns,
        decision.reason
      );
      console.info(
        `[VoiceSession ${this.sessionId}] Context compacted (${decision.reason}, gen=${handover.generation}, turn=${this.completedCallerTurns}, field=${this.controller.getCurrentField()}, droppedTurns=${compacted.droppedTurnCount}, keptRecent=${compacted.recentTurns.length}, summaryTokens~${compacted.estimatedTokens}, replayedAudioFrames=${handover.replayedFrames})`
      );
    } else if (handover.fallbackKeptExisting) {
      console.warn(
        `[VoiceSession ${this.sessionId}] Context compaction fallback — replacement session failed, continuing seamlessly on existing gen=${handover.generation} (replayedAudioFrames=${handover.replayedFrames}):`,
        handover.error instanceof Error ? handover.error.message : handover.error
      );
    }
  }

  private scheduleCallerDraftEvaluation(): void {
    this.clearCallerDraftSettleTimer();
    this.callerDraftSettleTimer = setTimeout(() => {
      this.callerDraftSettleTimer = null;
      this.evaluatePendingCallerDraft();
    }, CALLER_UTTERANCE_SETTLE_MS);
  }

  private clearCallerDraftSettleTimer(): void {
    if (this.callerDraftSettleTimer !== null) {
      clearTimeout(this.callerDraftSettleTimer);
      this.callerDraftSettleTimer = null;
    }
  }

  private clearTurnStallWatchdog(): void {
    if (this.turnStallTimer !== null) {
      clearTimeout(this.turnStallTimer);
      this.turnStallTimer = null;
    }
  }

  private clearCallerBridgingTimer(): void {
    if (this.callerBridgingTimer !== null) {
      clearTimeout(this.callerBridgingTimer);
      this.callerBridgingTimer = null;
    }
  }

  private clearVoiceAudioIdleTimer(): void {
    if (this.voiceAudioIdleTimer !== null) {
      clearTimeout(this.voiceAudioIdleTimer);
      this.voiceAudioIdleTimer = null;
    }
  }

  private armVoiceAudioIdleTimer(): void {
    this.clearVoiceAudioIdleTimer();
    this.voiceAudioIdleTimer = setTimeout(() => {
      this.voiceAudioIdleTimer = null;
      if (
        !this.closed &&
        this.controller.getState() === 'CALLER_SPEAKING'
      ) {
        this.evaluatePendingCallerDraft();
        this.controller.onCallerSpeechEnded();
        if (!this.pendingToolCallInFlight) {
          this.armCallerBridgingTimer();
          this.armTurnStallWatchdog();
        }
      }
    }, VOICE_AUDIO_IDLE_MS);
  }

  /**
   * Fires at most ONE short polite bridging line ("Ek second, check kar rahi hoon…")
   * if response generation takes longer than ~6.5s so the caller never sits in long dead silence
   * and never receives a repeated step question or duplicate bridging line.
   */
  private armCallerBridgingTimer(delayMs = CALLER_BRIDGING_LINE_DELAY_MS): void {
    this.clearCallerBridgingTimer();
    if (
      this.closed ||
      !this.geminiSession ||
      this.bridgingSentForTurn ||
      this.pendingToolCallInFlight ||
      this.controller.isWatchdogClosing() ||
      this.controller.getState() === 'CLOSING' ||
      this.controller.getState() === 'AGENT_SPEAKING'
    ) {
      return;
    }

    this.callerBridgingTimer = setTimeout(() => {
      this.callerBridgingTimer = null;
      if (
        this.closed ||
        !this.geminiSession ||
        this.bridgingSentForTurn ||
        this.pendingToolCallInFlight ||
        this.controller.isGeminiTurnStreaming() ||
        this.controller.isWatchdogClosing() ||
        this.controller.getState() === 'CLOSING' ||
        this.controller.getState() === 'AGENT_SPEAKING'
      ) {
        return;
      }

      if (!this.controller.allowBridgingOutput()) {
        return;
      }
      this.bridgingSentForTurn = true;
      this.latency.markBridgingLineSpoken();
      console.info(
        `[VoiceSession ${this.sessionId}] Caller reply exceeded ${delayMs}ms — speaking bridging line once`
      );
      try {
        this.geminiSession.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: `[SYSTEM BRIEF BRIDGING LINE] Say ONLY this exact short bridging line once (NEVER repeat any step question): "${SILENCE_BRIDGE_LINE}"`,
                },
              ],
            },
          ],
          turnComplete: true,
        });
      } catch {
        // Non-fatal if session is already responding
      }
    }, delayMs);
  }

  /**
   * Anti-silence watchdog: if Gemini emits neither audio nor a tool call
   * within 2.2s after the caller finishes speaking, nudge Gemini on the
   * exact current step (or gently re-ask if caller audio had no transcript)
   * so the caller NEVER sits in dead silence and NEVER skips a field.
   */
  private armTurnStallWatchdog(delayMs = TURN_STALL_NUDGE_MS): void {
    this.clearTurnStallWatchdog();
    if (
      this.closed ||
      !this.geminiSession ||
      this.controller.isWatchdogClosing() ||
      this.controller.getState() === 'CLOSING' ||
      this.stallNudgeSentForTurn
    ) {
      return;
    }

    this.turnStallTimer = setTimeout(() => {
      this.turnStallTimer = null;
      if (
        this.closed ||
        !this.geminiSession ||
        this.pendingToolCallInFlight ||
        this.controller.isGeminiTurnStreaming() ||
        this.controller.isWatchdogClosing() ||
        this.controller.getState() === 'CLOSING'
      ) {
        return;
      }

      this.stallNudgeSentForTurn = true;
      this.clearCallerBridgingTimer();
      const currentField = this.controller.getCurrentField();
      const stateSummary = this.contextManager.buildCompactStateSummary(
        this.details,
        currentField
      );
      const fieldDesc =
        this.mode === 'followup'
          ? 'whether everything is alright and if they want to reschedule'
          : FIELD_DESCRIPTIONS[currentField];

      const hasCallerWords = Boolean(this.lastCallerUtteranceText.trim());
      console.info(
        `[VoiceSession ${this.sessionId}] Turn stalled >${delayMs}ms (field=${currentField}, hasCallerWords=${hasCallerWords}) — sending concise nudge`
      );
      this.controller.beginRecoveryTurn();
      const unheardLine = this.getStepOrClarificationLine(currentField);
      const pendingChangePrompt =
        this.collectedState.buildSingleFieldReconfirmPrompt();
      const nudgeText = pendingChangePrompt
        ? `[Single-Field-Change] Say ONLY this short single-field confirmation: "${pendingChangePrompt}"`
        : hasCallerWords
          ? `[Nudge] ${stateSummary}. Caller: "${this.lastCallerUtteranceText}". Reply concisely for "${currentField}" (${fieldDesc}) without re-asking captured fields or repeating an already-asked question.`
          : `[Unheard] ${stateSummary}. "${currentField}" is empty — do not skip. Say ONLY: "${unheardLine}"`;
      try {
        this.geminiSession.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: nudgeText,
                },
              ],
            },
          ],
          turnComplete: true,
        });
      } catch (err) {
        console.error(
          `[VoiceSession ${this.sessionId}] Failed sending turn stall nudge:`,
          err
        );
      }
    }, delayMs);
  }

  /**
   * Evaluates the accumulated caller transcript draft once it settles (or right
   * before Gemini begins speaking/calling a tool).
   * - Updates CallCollectedState IMMEDIATELY (single source of truth -> zero panel lag).
   * - Syncs ConversationController strictly forward so locked fields are NEVER re-asked.
   */
  private evaluatePendingCallerDraft(): boolean {
    this.clearCallerDraftSettleTimer();
    if (this.closed || this.controller.isWatchdogClosing()) return false;

    const draft = this.activeCallerDraft.trim();
    if (!draft || draft.length === this.evaluatedCallerDraftLength) return false;

    this.evaluatedCallerDraftLength = draft.length;
    this.lastCallerUtteranceText = draft;
    this.stallNudgeSentForTurn = false;
    this.lastBookingToolFailure = null;

    // 1. Ingest into single-source-of-truth BEFORE advancing currentField so classification sees the field being answered
    const preField = this.controller.getCurrentField();
    const { changed, newlyCaptured } = this.collectedState.ingestCallerUtterance(
      draft,
      preField,
      this.activeDoctors
    );

    // 2. Push clean values to panel immediately (0ms lag!)
    if (changed) {
      this.syncStateToClients(false);
    }

    // 3. Classify caller utterance for inactivity watchdog & output gating
    let isMeaningful = false;
    if (newlyCaptured.length > 0) {
      // Valid booking field captured -> guaranteed meaningful response, NEVER off-topic!
      this.controller.onCallerSpeechDetected();
      isMeaningful = true;
    } else {
      const outcome = this.controller.onCallerTranscript(draft);
      isMeaningful = outcome.action === 'meaningful';
    }

    // 4. Advance ConversationController strictly forward now that locked fields are updated
    this.controller.syncDetails(this.details);

    if (isMeaningful && !this.pendingToolCallInFlight) {
      this.armCallerBridgingTimer();
      this.armTurnStallWatchdog();
    }
    return isMeaningful;
  }

  private handleSilenceAction(action: SilenceAction): void {
    if (
      this.closed ||
      !this.geminiSession ||
      this.pendingToolCallInFlight ||
      this.controller.isGeminiTurnStreaming()
    ) {
      return;
    }

    const stateSummary = this.contextManager.buildCompactStateSummary(
      this.details,
      action.field
    );

    let promptText: string;
    if (action.kind === 'inactivity_warning') {
      promptText = `[Inactivity Warning] Say ONCE word-for-word, then wait: "${action.warningLine}"`;
    } else if (action.kind === 'reminder') {
      const reminderLine = this.getStepOrClarificationLine(action.field);
      promptText = `[10s Silence] ${stateSummary}. Stay on "${action.field}". Say ONLY this short line ONCE (do NOT repeat full question if already asked): "${reminderLine}"`;
    } else {
      promptText = `[Silence Wait] Do not re-ask. Say ONCE: "Lagta hai aap kuch soch rahe hain, main intezaar karti hoon, jab ready ho batayein." (or English equivalent).`;
    }

    console.info(
      `[VoiceSession ${this.sessionId}] Silence/watchdog prompt -> ${action.kind} (field=${action.field})`
    );

    try {
      this.geminiSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: promptText }],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Failed sending silence prompt:`,
        err
      );
    }
  }

  private handleOffTopicRedirect(action: OffTopicRedirectAction): void {
    if (
      this.closed ||
      !this.geminiSession ||
      this.pendingToolCallInFlight ||
      this.controller.isGeminiTurnStreaming()
    ) {
      return;
    }

    const stateSummary = this.contextManager.buildCompactStateSummary(
      this.details,
      action.field
    );
    const promptText = `[Off-Topic] ${stateSummary}. Redirect caller ("${action.callerText}") back to "${action.field}" ONCE: "${action.redirectLine}"`;

    try {
      this.geminiSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: promptText }],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Failed sending off-topic redirect:`,
        err
      );
    }
  }

  private handleWatchdogTimeout(action: WatchdogTimeoutAction): void {
    if (this.closed || !this.geminiSession) return;

    const promptText = `[Auto-Close:${action.reason}] Say ONCE word-for-word then stop: "${action.closingLine}"`;

    try {
      this.geminiSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: promptText }],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      console.error(
        `[VoiceSession ${this.sessionId}] Failed sending watchdog closing line:`,
        err
      );
    }
  }

  private async handleGeminiMessage(message: LiveServerMessage): Promise<void> {
    if (this.closed) return;

    // 0. Capture real Gemini Live usageMetadata (zero extra API calls) & context token size
    if (message.usageMetadata) {
      this.usageTracker.recordUsageMetadata(message.usageMetadata);
      this.latency.recordContextTokens(message.usageMetadata.promptTokenCount);
    }

    const content = message.serverContent;

    // 0b. Detect server-side interruption mid-generation (Problem 1)
    if (
      content?.interrupted &&
      this.controller.getState() === 'AGENT_SPEAKING' &&
      !this.pendingToolCallInFlight
    ) {
      this.turnInterruptedByServer = true;
    }

    // 1. Caller speech transcription (inputAudioTranscription)
    const inputChunk = content?.inputTranscription?.text;
    if (inputChunk && inputChunk.trim()) {
      const currentState = this.controller.getState();

      if (this.controller.isWatchdogClosing()) {
        // Call is closing after watchdog timeout — ignore trailing caller noise/audio
      } else if (currentState === 'AGENT_SPEAKING') {
        // Never interrupt or pause agent audio mid-sentence — buffer and evaluate after playback!
        this.bufferedCallerDuringPlayback = this.appendTranscriptChunk(
          this.bufferedCallerDuringPlayback,
          inputChunk
        );
      } else if (currentState === 'CLOSING') {
        this.closingCallerDraft = this.appendTranscriptChunk(
          this.closingCallerDraft,
          inputChunk
        );
        const outcome = this.controller.onClosingCallerTranscript(
          this.closingCallerDraft
        );
        if (outcome === 'reopen_conversation') {
          this.activeCallerDraftId = `c-${crypto.randomBytes(3).toString('hex')}`;
          this.activeCallerDraft = this.closingCallerDraft;
          this.evaluatedCallerDraftLength = this.activeCallerDraft.length;
          this.closingCallerDraft = '';
          this.transport.sendEvent({
            type: 'transcript',
            entry: {
              id: this.activeCallerDraftId,
              speaker: 'caller',
              text: this.activeCallerDraft,
              timestamp: new Date().toISOString(),
            },
          });
          // Capture any post-save date/time change stated during the closing window immediately
          const reopenedIngest = this.collectedState.ingestCallerUtterance(
            this.activeCallerDraft,
            'confirm',
            this.activeDoctors
          );
          if (reopenedIngest.changed) {
            this.syncStateToClients(true);
          } else {
            this.publishLiveSnapshot();
          }
        }
      } else {
        const candidateDraft = this.appendTranscriptChunk(
          this.activeCallerDraft,
          inputChunk
        );
        const preCheck = classifyCallerUtterance(
          candidateDraft,
          this.controller.getCurrentField(),
          this.mode
        );

        // Pure noise / non-speech ASR tags (e.g. [noise], (applause), uh) are ignored completely
        if (preCheck.category !== 'noise_or_empty') {
          // ANY non-noise partial/final caller transcript immediately resets the inactivity watchdog!
          this.clearCallerBridgingTimer();
          this.clearTurnStallWatchdog();
          this.controller.onCallerActivity('partial_transcript');
          this.flushAgentDraft();
          if (!this.activeCallerDraftId) {
            this.activeCallerDraftId = `c-${crypto.randomBytes(3).toString('hex')}`;
          }
          this.activeCallerDraft = candidateDraft;
          this.transport.sendEvent({
            type: 'transcript',
            entry: {
              id: this.activeCallerDraftId,
              speaker: 'caller',
              text: this.activeCallerDraft,
              timestamp: new Date().toISOString(),
            },
          });

          // Live zero-lag panel update as caller speaks clean fields (refines across chunks before locking on settle)
          const liveIngest = this.collectedState.ingestCallerUtterance(
            candidateDraft,
            this.controller.getCurrentField(),
            this.activeDoctors,
            new Date(),
            { lockFields: false }
          );
          if (liveIngest.changed) {
            this.syncStateToClients(false);
          } else {
            this.publishLiveSnapshot();
          }

          // Debounce full classification briefly so multi-chunk utterances are judged whole
          this.scheduleCallerDraftEvaluation();
        }
      }
    }

    // 2. Model audio chunks (24kHz 16-bit PCM) — gated by ConversationController
    const parts = content?.modelTurn?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        // Ensure any settled caller draft is evaluated before gating model output
        this.evaluatePendingCallerDraft();
        const gate = this.controller.shouldForwardModelAudio();
        if (!gate.allowed) {
          continue;
        }
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        this.clearVoiceAudioIdleTimer();
        this.callerSpokeAudioInTurn = false;
        this.awaitingPostToolAudio = false;
        this.hasReceivedAnyModelAudio = true;
        this.turnReceivedAudio = true;
        this.latency.markFirstModelAudio();
        this.flushCallerDraft();
        this.transport.sendAudioPcm24k(part.inlineData.data);
      }
    }

    // 3. Model speech transcription (outputAudioTranscription) — sanitized & checked by Repetition Guard
    const outputChunk = content?.outputTranscription?.text;
    if (outputChunk) {
      this.evaluatePendingCallerDraft();
      const rawCandidate = this.appendTranscriptChunk(
        this.activeAgentDraft,
        outputChunk
      );
      const candidate = sanitizeAgentUtterance(rawCandidate);
      const guard = this.controller.checkModelUtteranceText(candidate);
      if (guard.suppress) {
        if (guard.reason === 'intra_turn_repeat_guard') {
          const cleanFirst = guard.cleanedText || deduplicateReplySentences(candidate).cleaned;
          console.info(
            `[VoiceSession ${this.sessionId}] Outgoing dedup guard clipped intra-turn repeat; kept: "${cleanFirst}"`
          );
          if (cleanFirst && cleanFirst !== this.activeAgentDraft) {
            this.activeAgentDraft = cleanFirst;
            if (this.activeAgentDraftId) {
              this.transport.sendEvent({
                type: 'transcript',
                entry: {
                  id: this.activeAgentDraftId,
                  speaker: 'agent',
                  text: this.activeAgentDraft,
                  timestamp: new Date().toISOString(),
                },
              });
            }
            this.publishLiveSnapshot();
          }
        } else if (guard.reason === 'repeated_greeting_guard') {
          console.warn(
            `[VoiceSession ${this.sessionId}] Once-only greeting guard suppressed repeated greeting: "${candidate}"`
          );
          this.repeatedGreetingSuppressedInTurn = true;
          this.activeAgentDraft = '';
          this.activeAgentDraftId = null;
          this.transport.sendEvent({ type: 'interrupted' });
          this.publishLiveSnapshot();
        } else if (
          guard.reason === 'invented_phone_readback' ||
          guard.reason === 'mismatched_phone_readback' ||
          guard.reason === 'invented_date_readback' ||
          guard.reason === 'mismatched_date_readback' ||
          guard.reason === 'invented_time_readback' ||
          guard.reason === 'mismatched_time_readback' ||
          guard.reason === 'confirmation_already_locked' ||
          guard.reason === 'single_field_reconfirm_only' ||
          guard.reason === 'locked_field_reask' ||
          guard.reason === 'out_of_order_step' ||
          guard.reason === 'step_question_already_asked'
        ) {
          console.warn(
            `[VoiceSession ${this.sessionId}] Outbound speech guard (${guard.reason}) blocked utterance: "${candidate}"${guard.guardDetail ? ` (${guard.guardDetail})` : ''}`
          );
          this.pendingGuardSuppression = {
            reason: guard.reason,
            replacement: guard.replacement,
            detail: guard.guardDetail,
          };
          this.activeAgentDraft = '';
          this.activeAgentDraftId = null;
          this.transport.sendEvent({ type: 'interrupted' });
          this.publishLiveSnapshot();
        } else if (
          guard.reason === 'duplicate_utterance_guard' ||
          guard.reason === 'cross_turn_repeat_guard'
        ) {
          console.info(
            `[VoiceSession ${this.sessionId}] Repetition guard (${guard.reason}) suppressed duplicate utterance: "${candidate}"`
          );
          this.activeAgentDraft = '';
          this.activeAgentDraftId = null;
          this.transport.sendEvent({ type: 'interrupted' });
          this.publishLiveSnapshot();
        }
      } else {
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        this.clearVoiceAudioIdleTimer();
        this.callerSpokeAudioInTurn = false;
        this.awaitingPostToolAudio = false;
        this.flushCallerDraft();
        if (!this.activeAgentDraftId) {
          this.activeAgentDraftId = `a-${crypto.randomBytes(3).toString('hex')}`;
        }
        this.activeAgentDraft = candidate;
        this.transport.sendEvent({
          type: 'transcript',
          entry: {
            id: this.activeAgentDraftId,
            speaker: 'agent',
            text: this.activeAgentDraft,
            timestamp: new Date().toISOString(),
          },
        });

        // Keep panel doctor & phone readbacks synced in real time with the exact doctor being discussed
        if (
          this.collectedState.ingestAgentUtterance(candidate, this.activeDoctors)
        ) {
          this.syncStateToClients(true);
        } else {
          this.publishLiveSnapshot();
        }
      }
    }

    // 4. Gemini function calling tools (RAM-cached reads + parallel execution + 750ms bridging line + async portal sync)
    const functionCalls = message.toolCall?.functionCalls ?? [];
    if (functionCalls.length > 0 && this.geminiSession) {
      this.clearCallerBridgingTimer();
      this.clearTurnStallWatchdog();
      this.clearVoiceAudioIdleTimer();
      this.evaluatePendingCallerDraft();
      this.flushCallerDraft();
      this.flushAgentDraft();
      this.pendingToolCallInFlight = true;

      // If any tool takes > 6.5s, speak AT MOST ONE short bridging line while it finishes
      let bridgingTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        bridgingTimer = null;
        if (this.closed || !this.geminiSession || this.bridgingSentForTurn) {
          return;
        }
        if (!this.controller.allowBridgingOutput()) {
          return;
        }
        this.bridgingSentForTurn = true;
        this.latency.markBridgingLineSpoken();
        console.info(
          `[VoiceSession ${this.sessionId}] Tool exceeded ${TOOL_BRIDGING_LINE_DELAY_MS}ms — speaking bridging line once`
        );
        try {
          this.geminiSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[SYSTEM SLOW TOOL WAIT] Say ONLY this exact short bridging phrase once while the lookup finishes (NEVER repeat any step question): "${SILENCE_BRIDGE_LINE}"`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        } catch {
          // Non-fatal if session is mid-tool-response
        }
      }, TOOL_BRIDGING_LINE_DELAY_MS);

      const executed = await Promise.all(
        functionCalls.map(async (call) => {
          const toolName = call.name || 'unknown';
          const args = (call.args ?? {}) as Record<string, unknown>;
          const startedMs = Date.now();
          const sessionCached = this.toolCache.get(toolName, args);
          if (sessionCached) {
            const elapsedMs = Date.now() - startedMs;
            console.info(
              `[VoiceSession ${this.sessionId}] Tool call (session cache HIT): ${toolName}`,
              JSON.stringify(args)
            );
            this.latency.recordToolCall(toolName, elapsedMs, true);
            return { call, toolName, result: sessionCached };
          }
          console.info(
            `[VoiceSession ${this.sessionId}] Tool call: ${toolName}`,
            JSON.stringify(args)
          );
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
            getTranscript: () => this.getFullTranscriptSnapshot(),
            getDetails: () => this.details,
            setDetails: (next) => {
              this.collectedState.applyToolPatch(next, {
                allowOverwriteLocked:
                  toolName === 'save_booking' || toolName === 'update_booking',
                lockDoctor: toolName === 'save_booking',
              });
              this.syncStateToClients(true);
            },
          });
          this.toolCache.set(toolName, args, result);
          const elapsedMs = Date.now() - startedMs;
          this.latency.recordToolCall(toolName, elapsedMs, result.cached);
          return { call, toolName, result };
        })
      );

      if (bridgingTimer !== null) {
        clearTimeout(bridgingTimer);
        bridgingTimer = null;
      }

      const functionResponses = executed.map(({ call, toolName, result }) => ({
        id: call.id,
        name: toolName,
        response: result.response,
      }));

      // Send tool response to Gemini IMMEDIATELY — never block voice on portal broadcasts!
      this.turnReceivedAudio = false;
      this.turnInterruptedByServer = false;
      this.awaitingPostToolAudio = true;
      this.controller.beginPostToolResponse();
      if (!this.closed && this.geminiSession) {
        this.geminiSession.sendToolResponse({ functionResponses });
      }
      this.pendingToolCallInFlight = false;

      // Post-tool state updates & asynchronous portal sync
      let needAppointmentsBroadcast = false;
      let needFollowupsBroadcast = false;

      for (const { toolName, result } of executed) {
        // When 2+ doctors match, clear any unconfirmed stale doctor so the panel waits for the caller's choice,
        // and record all matched doctors so Problem 5 safeguard guarantees ALL of them are named aloud!
        if (toolName === 'get_doctors_for_problem' && result.response.ok === true) {
          const matchedDocs = Array.isArray(result.response.doctors)
            ? (result.response.doctors as Array<{
                doctor_name?: string;
                specializations?: string;
              }>)
            : [];
          if (matchedDocs.length > 0) {
            this.pendingRequiredDoctors = matchedDocs
              .filter((d) => Boolean(d.doctor_name))
              .map((d) => ({
                doctor_name: String(d.doctor_name),
                specializations: String(d.specializations || ''),
              }));
            this.doctorListFollowupSent = false;
          }
          if (matchedDocs.length > 1) {
            if (this.collectedState.clearUnconfirmedDoctor()) {
              this.syncStateToClients(false);
            }
          }
        }

        this.controller.onToolCall(toolName, this.details);

        if (toolName === 'save_booking' || toolName === 'update_booking') {
          if (result.response.ok === true) {
            this.lastBookingToolFailure = null;
            this.toolCache.invalidateSchedules();
            if (result.booking) {
              this.savedBookingRecord = result.booking;
            }
            this.collectedState.markConfirmedByCaller();
            this.controller.lockConfirmation();
            this.syncControllerGuardContext();
          } else {
            this.lastBookingToolFailure = {
              toolName,
              conflict: Boolean(result.response.conflict),
              reason: String(result.response.error || result.summary),
            };
            this.syncControllerGuardContext();
          }
        }

        if (
          result.response.ok === true &&
          (toolName === 'save_booking' ||
            toolName === 'update_booking' ||
            toolName === 'cancel_booking')
        ) {
          if (toolName === 'cancel_booking') {
            this.toolCache.invalidateSchedules();
          }
          this.controller.markWorkCompleteForClosing();
        }

        if (
          this.mode === 'followup' &&
          result.response.ok === true &&
          (toolName === 'save_no_show_reason' ||
            toolName === 'update_booking' ||
            toolName === 'cancel_booking')
        ) {
          this.followupResolved = true;
          if (toolName === 'save_no_show_reason') {
            this.controller.markWorkCompleteForClosing();
          }
        }

        if (toolName !== 'update_collected_details') {
          const entry: TranscriptEntry = {
            id: `sys-${crypto.randomBytes(3).toString('hex')}`,
            speaker: 'system',
            text: result.summary,
            timestamp: new Date().toISOString(),
          };
          this.transcript.push(entry);
          this.transport.sendEvent({ type: 'transcript', entry });
          this.publishLiveSnapshot();
        }

        if (result.bookingsChanged || result.followupsChanged) {
          if (result.action) {
            this.transport.sendEvent({
              type: 'booking_updated',
              action: result.action,
              booking: result.booking,
            });
          }
          if (
            toolName === 'save_booking' &&
            result.response.ok === true &&
            result.booking
          ) {
            this.syncHub.notifyBookingCreated(result.booking);
          }
          if (result.bookingsChanged) needAppointmentsBroadcast = true;
          if (result.followupsChanged) needFollowupsBroadcast = true;
        }
      }

      // Guard against post-tool silent hang (>2.2s after tool response with no audio)
      this.stallNudgeSentForTurn = false;
      this.armTurnStallWatchdog(2200);

      if (needAppointmentsBroadcast || needFollowupsBroadcast) {
        void Promise.all([
          needAppointmentsBroadcast
            ? this.repo.listAppointments()
            : Promise.resolve(null),
          needFollowupsBroadcast
            ? this.repo.listFollowups()
            : Promise.resolve(null),
        ])
          .then(([allAppointments, allFollowups]) => {
            if (allAppointments) {
              this.syncHub.notifyAppointmentsChanged(allAppointments);
            }
            if (allFollowups) {
              this.syncHub.notifyFollowupsChanged(allFollowups);
            }
          })
          .catch((syncErr) => {
            console.error(
              `[VoiceSession ${this.sessionId}] Failed broadcasting MongoDB change:`,
              syncErr
            );
          });
      }
    }

    // 5. Turn complete -> verify complete reply (Problem 1), finalize utterance, print [Latency] log, & notify browser
    const interactionStatus = content?.interactionStatus;
    const isFinalTurnComplete = this.thinkingSetting.extendedThinkingEnabled
      ? interactionStatus === InteractionStatus.IDLE ||
        (Boolean(content?.turnComplete) &&
          interactionStatus !== InteractionStatus.IN_PROGRESS)
      : Boolean(content?.turnComplete);

    if (isFinalTurnComplete) {
      // Never finalize mid-tool-call or on a pre-tool empty turnComplete
      if (
        this.pendingToolCallInFlight ||
        (this.awaitingPostToolAudio &&
          !this.turnReceivedAudio &&
          !this.activeAgentDraft.trim())
      ) {
        return;
      }

      if (this.controller.getState() !== 'AGENT_SPEAKING') {
        this.evaluatePendingCallerDraft();
        this.flushCallerDraft();
      }

      const finalText = deduplicateReplySentences(this.activeAgentDraft).cleaned;
      this.activeAgentDraft = finalText;
      const completeness = evaluateReplyCompleteness(
        finalText,
        this.controller.getCurrentField(),
        {
          interruptedByServer: this.turnInterruptedByServer,
          hadAudio: this.turnReceivedAudio,
        }
      );

      // Safeguard (Problem 1): if reply cut off mid-sentence or generation failed, recover SAME step immediately!
      if (
        !completeness.complete &&
        this.recoveryAttemptsForTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN &&
        !this.controller.isWatchdogClosing() &&
        !this.closed &&
        this.geminiSession &&
        (this.controller.getState() === 'AGENT_SPEAKING' ||
          this.turnReceivedAudio ||
          finalText.length > 0)
      ) {
        this.recoveryAttemptsForTurn += 1;
        this.turnInterruptedByServer = false;
        this.turnReceivedAudio = false;
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        const currentField = this.controller.getCurrentField();
        const stateSummary = this.contextManager.buildCompactStateSummary(
          this.details,
          currentField
        );
        const fieldDesc =
          this.mode === 'followup'
            ? 'whether everything is alright and if they want to reschedule'
            : FIELD_DESCRIPTIONS[currentField];

        console.warn(
          `[VoiceSession ${this.sessionId}] Incomplete reply detected (${completeness.reason}: "${finalText}") — auto-recovering same step (attempt ${this.recoveryAttemptsForTurn}/${MAX_RECOVERY_ATTEMPTS_PER_TURN}, field=${currentField})`
        );

        // Clear incomplete draft so transcript shows the clean completed sentence
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.controller.beginRecoveryTurn();

        try {
          this.geminiSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Recover] Cut off ("${finalText || 'empty'}"). ${stateSummary}. Give full 1-2 sentence reply for "${currentField}" (${fieldDesc}); no repeats or re-asking.`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        } catch (err) {
          console.error(
            `[VoiceSession ${this.sessionId}] Recovery prompt failed:`,
            err
          );
        }
        return;
      }

      // Safeguard (Wrong-Branch Cancellation Guard):
      // Never let a booking call derail into cancellation unless the caller explicitly asked to cancel!
      if (
        this.mode === 'inbound' &&
        finalText &&
        this.recoveryAttemptsForTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN &&
        !this.controller.isWatchdogClosing() &&
        !this.controller.isPendingCloseAfterPlayback() &&
        !this.closed &&
        this.geminiSession &&
        isUnexpectedCancellationReply(finalText, this.details.intent)
      ) {
        this.recoveryAttemptsForTurn += 1;
        this.turnInterruptedByServer = false;
        this.turnReceivedAudio = false;
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        const currentField = this.controller.getCurrentField();
        const stateSummary = this.contextManager.buildCompactStateSummary(
          this.details,
          currentField
        );
        console.warn(
          `[VoiceSession ${this.sessionId}] Wrong-branch guard: blocked unexpected cancellation reply ("${finalText}") — redirecting to booking step "${currentField}"`
        );
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.controller.beginRecoveryTurn();
        try {
          this.geminiSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Booking-Only] Caller is BOOKING, NOT cancelling. ${stateSummary}. Ask ONLY for "${currentField}" (${FIELD_DESCRIPTIONS[currentField]}) in 1 polite complete sentence.`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        } catch (err) {
          console.error(
            `[VoiceSession ${this.sessionId}] Wrong-branch recovery prompt failed:`,
            err
          );
        }
        return;
      }

      // Safeguard (Fix 5 — Once-Only Greeting Across Compaction):
      // If a repeated greeting was suppressed mid-stream or detected at turn-complete,
      // immediately continue on the current missing field without repeating the greeting!
      if (
        (this.repeatedGreetingSuppressedInTurn ||
          (this.controller.hasGreetingBeenSpoken() &&
            finalText &&
            isRepeatedGreetingUtterance(finalText))) &&
        this.recoveryAttemptsForTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN &&
        !this.controller.isWatchdogClosing() &&
        !this.closed &&
        this.geminiSession
      ) {
        this.repeatedGreetingSuppressedInTurn = false;
        this.recoveryAttemptsForTurn += 1;
        this.turnInterruptedByServer = false;
        this.turnReceivedAudio = false;
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        const currentField = this.controller.getCurrentField();
        const stateSummary = this.contextManager.buildCompactStateSummary(
          this.details,
          currentField
        );
        const confirmHint =
          currentField === 'confirm'
            ? ` Summary to confirm: ${this.collectedState.buildConfirmationSummary()}.`
            : '';
        console.warn(
          `[VoiceSession ${this.sessionId}] Once-only greeting safeguard: recovering with continuation on "${currentField}"`
        );
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.controller.beginRecoveryTurn();
        try {
          this.geminiSession.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Continue-No-Greeting] Greeting ALREADY spoken — NEVER greet again. ${stateSummary}.${confirmHint} Continue with 1 short polite sentence asking ONLY for "${currentField}" (${FIELD_DESCRIPTIONS[currentField]}).`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        } catch (err) {
          console.error(
            `[VoiceSession ${this.sessionId}] No-greeting continuation prompt failed:`,
            err
          );
        }
        return;
      }

      // Safeguard (Fix 3 — SAID = DONE):
      // Never allow a spoken claim of "book ho gaya / confirm kar raha hoon" when the
      // underlying save_booking/update_booking tool just failed or hit a slot conflict!
      if (
        this.lastBookingToolFailure &&
        finalText &&
        this.recoveryAttemptsForTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN &&
        !this.controller.isWatchdogClosing() &&
        !this.closed &&
        this.geminiSession &&
        isFalseBookingConfirmationReply(finalText)
      ) {
        const failure = this.lastBookingToolFailure;
        this.recoveryAttemptsForTurn += 1;
        this.turnInterruptedByServer = false;
        this.turnReceivedAudio = false;
        this.clearCallerBridgingTimer();
        this.clearTurnStallWatchdog();
        console.warn(
          `[VoiceSession ${this.sessionId}] SAID=DONE guard: blocked false confirmation ("${finalText}") after ${failure.toolName} failed (conflict=${failure.conflict})`
        );
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
        this.controller.beginRecoveryTurn();
        const correctionText = failure.conflict
          ? `[Slot-Conflict] The slot was BLOCKED (NOT booked). NEVER say confirmed or booked. Politely apologize, state that this time slot is already booked, and ask for another time or date in 1 short sentence.`
          : `[Not-Saved] Booking was NOT saved yet (${failure.reason}). NEVER say confirmed or booked. Follow the missing/re-confirm instruction in 1 short sentence.`;
        try {
          this.geminiSession.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: correctionText }] }],
            turnComplete: true,
          });
        } catch (err) {
          console.error(
            `[VoiceSession ${this.sessionId}] SAID=DONE recovery prompt failed:`,
            err
          );
        }
        return;
      }

      // Safeguard (Fix Prompt #5 — Outbound Speech Guard Recovery):
      // Recover cleanly whenever a mid-stream or final-turn utterance violated:
      // - Rule 1: Step question already asked -> speak short clarification line only
      // - Rule 2: Invented/mismatched phone, date, or time readback -> never invent, use collectedState only
      // - Rule 3: Confirmation already locked -> proceed directly to save_booking or closing line only;
      //           or single-field change -> re-confirm ONLY that one changed field
      // - Rule 4: Out-of-order step / locked-field re-ask -> stay on exact current step
      if (
        this.mode === 'inbound' &&
        this.recoveryAttemptsForTurn < MAX_RECOVERY_ATTEMPTS_PER_TURN &&
        !this.controller.isWatchdogClosing() &&
        !this.closed &&
        this.geminiSession
      ) {
        let violation = this.pendingGuardSuppression;
        this.pendingGuardSuppression = null;

        if (!violation && finalText && !this.controller.isPendingCloseAfterPlayback()) {
          const finalVerdict = validateOutboundSpeech({
            text: finalText,
            details: this.details,
            savedBooking: this.savedBookingRecord,
            currentStep: this.controller.getCurrentField(),
            stepQuestionsEmitted: this.controller.getStepQuestionsEmitted(),
            lockedFields: this.collectedState.getLockedFieldSet(),
            confirmationLocked: this.controller.isConfirmationLocked(),
            pendingChangeField: this.controller.getPendingChangeField(),
            hospitalCallbackNumber: this.settings.human_callback_number,
            isSlotConflictTurn: Boolean(this.lastBookingToolFailure?.conflict),
          });
          if (!finalVerdict.allowed && finalVerdict.reason) {
            violation = {
              reason: finalVerdict.reason,
              replacement: finalVerdict.replacement,
              detail: finalVerdict.detail,
            };
          }
        }

        if (violation) {
          this.recoveryAttemptsForTurn += 1;
          this.turnInterruptedByServer = false;
          this.turnReceivedAudio = false;
          this.clearCallerBridgingTimer();
          this.clearTurnStallWatchdog();
          const currentField = this.controller.getCurrentField();
          const stateSummary = this.contextManager.buildCompactStateSummary(
            this.details,
            currentField
          );
          let recoveryPrompt: string;

          if (violation.reason === 'confirmation_already_locked') {
            if (!this.savedBookingRecord) {
              recoveryPrompt = `[Confirmed-Save-Now] Caller ALREADY confirmed — NEVER ask confirmation again. Call save_booking NOW with ONLY these details: ${this.collectedState.buildConfirmationSummary()}.`;
            } else {
              recoveryPrompt = `[Already-Booked] Booking ${this.savedBookingRecord.id} is ALREADY saved and confirmed. NEVER ask confirmation or any field again. Say ONLY a 1-sentence polite closing thank-you.`;
            }
          } else if (violation.reason === 'single_field_reconfirm_only') {
            const singlePrompt =
              this.collectedState.buildSingleFieldReconfirmPrompt() ||
              CLARIFICATION_LINE;
            recoveryPrompt = `[Single-Field-Reconfirm] Re-confirm ONLY the changed field (NEVER recite all details or ask another field). Say ONLY: "${singlePrompt}"`;
          } else if (
            violation.reason === 'step_question_already_asked' ||
            violation.reason === 'invented_phone_readback' ||
            violation.reason === 'invented_date_readback' ||
            violation.reason === 'invented_time_readback'
          ) {
            const safeLine =
              violation.replacement ||
              this.getStepOrClarificationLine(currentField);
            recoveryPrompt = `[Speech-Guard:${violation.reason}] NEVER invent digits, dates, or times and NEVER repeat an already-asked question. Say ONLY: "${safeLine}"`;
          } else if (
            violation.reason === 'mismatched_phone_readback' ||
            violation.reason === 'mismatched_date_readback' ||
            violation.reason === 'mismatched_time_readback'
          ) {
            recoveryPrompt = `[Exact-Readback-Only] Read back ONLY the exact captured details from THIS call (never alter phone/date/time): ${this.collectedState.buildConfirmationSummary()}.`;
          } else {
            const safeLine = this.getStepOrClarificationLine(currentField);
            const confirmHint =
              currentField === 'confirm' && !this.controller.isConfirmationLocked()
                ? ` Confirm ONLY these details from THIS call once: ${this.collectedState.buildConfirmationSummary()}.`
                : '';
            recoveryPrompt = `[Strict-Order:${violation.reason}] ${stateSummary}.${confirmHint} Do NOT ask out-of-order or locked fields. Say ONLY: "${safeLine}"`;
          }

          console.warn(
            `[VoiceSession ${this.sessionId}] Fix #5 outbound guard recovery (${violation.reason}, field=${currentField})${violation.detail ? ` — ${violation.detail}` : ''}`
          );
          this.activeAgentDraft = '';
          this.activeAgentDraftId = null;
          this.controller.beginRecoveryTurn();
          try {
            this.geminiSession.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: recoveryPrompt }] }],
              turnComplete: true,
            });
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Fix #5 guard recovery prompt failed:`,
              err
            );
          }
          return;
        }
      }

      // Safeguard (Problem 5): when get_doctors_for_problem returned active doctors,
      // verify ALL matched doctors were actually named aloud (catches both pre-tool empathy
      // turnComplete swallowing the tool reply and model skipping 1 of 2+ matched doctors!)
      if (
        this.pendingRequiredDoctors.length > 0 &&
        !this.doctorListFollowupSent &&
        !this.controller.isWatchdogClosing() &&
        !this.closed &&
        this.geminiSession
      ) {
        const lowerReply = finalText.toLowerCase();
        const missingDocs = this.pendingRequiredDoctors.filter((d) => {
          const clean = d.doctor_name.toLowerCase().replace(/^dr\.?\s*/i, '').trim();
          const parts = clean.split(/\s+/).filter((p) => p.length >= 3);
          const surname = parts[parts.length - 1] || clean;
          return !lowerReply.includes(clean) && !lowerReply.includes(surname);
        });

        if (missingDocs.length > 0) {
          this.doctorListFollowupSent = true;
          this.turnInterruptedByServer = false;
          this.turnReceivedAudio = false;
          this.clearTurnStallWatchdog();
          const listStr = this.pendingRequiredDoctors
            .map((d) => `${d.doctor_name} (${d.specializations})`)
            .join('; ');
          console.info(
            `[VoiceSession ${this.sessionId}] Matched doctor safeguard: missing [${missingDocs
              .map((d) => d.doctor_name)
              .join(', ')}] in reply — prompting Gemini to name ALL matched doctors`
          );
          // Flush any valid empathy text already spoken, then immediately speak the complete doctor list
          if (finalText && completeness.complete) {
            this.flushAgentDraft();
          } else {
            this.activeAgentDraft = '';
            this.activeAgentDraftId = null;
          }
          this.controller.beginRecoveryTurn();
          try {
            this.geminiSession.sendClientContent({
              turns: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `[Doctors] Matched: ${listStr}. Name ALL ${this.pendingRequiredDoctors.length} doctors clearly & ask which to book first.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          } catch (err) {
            console.error(
              `[VoiceSession ${this.sessionId}] Matched doctor safeguard prompt failed:`,
              err
            );
          }
          return;
        }
        // All matched doctors were named!
        this.pendingRequiredDoctors = [];
        this.doctorListFollowupSent = false;
      }

      // Reset per-turn recovery flags and finalize cleanly
      this.recoveryAttemptsForTurn = 0;
      this.repeatedGreetingSuppressedInTurn = false;
      this.pendingGuardSuppression = null;
      this.turnInterruptedByServer = false;
      this.turnReceivedAudio = false;
      this.awaitingPostToolAudio = false;
      this.stallNudgeSentForTurn = false;
      this.callerSpokeAudioInTurn = false;
      this.pendingRequiredDoctors = [];
      this.doctorListFollowupSent = false;
      this.clearCallerBridgingTimer();
      this.clearTurnStallWatchdog();
      this.clearVoiceAudioIdleTimer();

      const { wasSuppressed, isBridging } =
        this.controller.onGeminiTurnComplete(finalText);

      if (wasSuppressed) {
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
      } else if (isBridging) {
        // Bridging phrase finished — flush its text to transcript, keep bridgingSentForTurn=true
        // so at most ONE bridging line fires per gap, and arm post-bridge stall recovery so
        // the call can NEVER sit in 24-48s dead silence!
        this.flushAgentDraft();
        this.armTurnStallWatchdog(POST_BRIDGE_STALL_NUDGE_MS);
      } else {
        this.bridgingSentForTurn = false;
        this.flushAgentDraft();
        this.latency.flushTurn();
        this.transport.sendEvent({ type: 'agent_turn_complete' });
      }
      this.publishLiveSnapshot();
    }
  }

  private appendTranscriptChunk(existing: string, incoming: string): string {
    if (!existing) return incoming.trimStart();
    if (!incoming) return existing;
    const needsSpace =
      !existing.endsWith(' ') &&
      !incoming.startsWith(' ') &&
      !/^[,.;!?।]/.test(incoming);
    return needsSpace ? `${existing} ${incoming}` : `${existing}${incoming}`;
  }

  private pushFinalCallerTranscript(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const fieldBeforeIngest = this.controller.getCurrentField();
    this.completedCallerTurns += 1;
    this.lastCallerUtteranceText = trimmed;
    const entry: TranscriptEntry = {
      id: this.activeCallerDraftId ?? `c-${crypto.randomBytes(3).toString('hex')}`,
      speaker: 'caller',
      text: trimmed,
      timestamp: new Date().toISOString(),
    };
    this.activeCallerDraftId = null;
    this.transcript.push(entry);
    this.transport.sendEvent({ type: 'transcript', entry });

    // Single source of truth extraction + strict forward-only controller sync
    const { changed } = this.collectedState.ingestCallerUtterance(
      trimmed,
      fieldBeforeIngest,
      this.activeDoctors
    );
    this.contextManager.recordTurn('caller', trimmed, fieldBeforeIngest);
    this.contextManager.pruneCapturedFieldTurns(this.details);

    if (changed) {
      this.syncStateToClients(true);
    } else {
      this.controller.syncDetails(this.details);
      this.publishLiveSnapshot();
    }
  }

  private flushCallerDraft(): void {
    this.clearCallerDraftSettleTimer();
    const text = this.activeCallerDraft.trim();
    this.evaluatedCallerDraftLength = 0;
    if (!text) {
      this.activeCallerDraftId = null;
      return;
    }
    this.activeCallerDraft = '';
    this.pushFinalCallerTranscript(text);
  }

  private flushAgentDraft(): void {
    const text = deduplicateReplySentences(this.activeAgentDraft).cleaned;
    if (!text) {
      this.activeAgentDraftId = null;
      return;
    }
    const entry: TranscriptEntry = {
      id: this.activeAgentDraftId ?? `a-${crypto.randomBytes(3).toString('hex')}`,
      speaker: 'agent',
      text,
      timestamp: new Date().toISOString(),
    };
    this.activeAgentDraft = '';
    this.activeAgentDraftId = null;
    this.transcript.push(entry);
    this.transport.sendEvent({ type: 'transcript', entry });
    this.contextManager.recordTurn(
      'agent',
      text,
      this.controller.getCurrentField()
    );
    this.contextManager.pruneCapturedFieldTurns(this.details);
    if (this.collectedState.ingestAgentUtterance(text, this.activeDoctors)) {
      this.syncStateToClients(true);
    } else {
      this.publishLiveSnapshot();
    }
  }

  private getFullTranscriptSnapshot(): TranscriptEntry[] {
    const snapshot = [...this.transcript];
    if (this.activeCallerDraft.trim()) {
      snapshot.push({
        id: this.activeCallerDraftId ?? 'caller-draft',
        speaker: 'caller',
        text: this.activeCallerDraft.trim(),
        timestamp: new Date().toISOString(),
      });
    }
    const sanitizedAgentDraft = sanitizeAgentUtterance(this.activeAgentDraft);
    if (sanitizedAgentDraft) {
      snapshot.push({
        id: this.activeAgentDraftId ?? 'agent-draft',
        speaker: 'agent',
        text: sanitizedAgentDraft,
        timestamp: new Date().toISOString(),
      });
    }
    return snapshot;
  }

  stop(reason: string, endReasonCode: CallEndReason = 'caller_ended'): void {
    if (this.closed) return;
    this.closed = true;
    this.clearCallerDraftSettleTimer();
    this.clearCallerBridgingTimer();
    this.clearTurnStallWatchdog();
    this.clearVoiceAudioIdleTimer();
    this.controller.dispose();
    this.flushCallerDraft();
    this.flushAgentDraft();
    this.latency.flushTurn({ force: true });

    const endedAt = new Date().toISOString();
    const durationSeconds = Math.max(
      0,
      Math.round((Date.now() - this.startedAtMs) / 1000)
    );

    const usage = this.usageTracker.finalize(this.config.geminiPricing);

    if (this.publishedToHub) {
      this.publishedToHub = false;
      this.syncHub.notifyCallEnded(this.sessionId);
    }

    if (this.repo.saveCallLog) {
      void this.repo
        .saveCallLog({
          session_id: this.sessionId,
          mode: this.mode,
          model_name: this.config.geminiLiveModel,
          patient_name: this.details.name.trim() || null,
          started_at: this.startedAt,
          ended_at: endedAt,
          duration_seconds: durationSeconds,
          end_reason: endReasonCode,
          end_message: reason,
          transcript_count: this.transcript.length,
          matched_booking_id: this.details.matchedBookingId || null,
          audio_input_tokens: usage.audio_input_tokens,
          audio_output_tokens: usage.audio_output_tokens,
          text_input_tokens: usage.text_input_tokens,
          text_output_tokens: usage.text_output_tokens,
          thinking_tokens: usage.thinking_tokens,
          thinking_level: this.thinkingSetting.level,
          gemini_cost_inr: usage.gemini_cost_inr,
        })
        .then(async () => {
          if (this.repo.listCallLogs) {
            const logs = await this.repo.listCallLogs();
            this.syncHub.notifyCallLogsChanged(
              logs,
              computeCallCostSummary(logs)
            );
          }
        })
        .catch((err) => {
          console.error(
            `[VoiceSession ${this.sessionId}] Failed saving call log:`,
            err instanceof Error ? err.message : err
          );
        });
    }

    if (
      this.mode === 'followup' &&
      this.followupTask &&
      !this.followupResolved
    ) {
      const taskId = this.followupTask.id;
      void this.repo
        .updateFollowupStatus(taskId, 'not_answered')
        .then(async () => {
          const [allAppts, allFollowups] = await Promise.all([
            this.repo.listAppointments(),
            this.repo.listFollowups(),
          ]);
          this.syncHub.notifyAppointmentsChanged(allAppts);
          this.syncHub.notifyFollowupsChanged(allFollowups);
        })
        .catch((err) => {
          console.error(
            `[VoiceSession ${this.sessionId}] Failed marking unanswered follow-up:`,
            err
          );
        });
    }

    const activeSess = this.sessionHandover.getActiveSession();
    this.sessionHandover.clear();
    try {
      activeSess?.close();
    } catch {
      // Ignore close race conditions
    }

    this.transport.sendEvent({ type: 'closed', reason });
    this.transport.close();
    const costLabel =
      usage.gemini_cost_inr !== null
        ? `₹${usage.gemini_cost_inr.toFixed(2)} (audio_in=${usage.audio_input_tokens}, audio_out=${usage.audio_output_tokens}, text_in=${usage.text_input_tokens}, text_out=${usage.text_output_tokens}, thinking=${usage.thinking_tokens})`
        : 'null (no usage metadata received)';
    console.info(
      `[VoiceSession ${this.sessionId}] Stopped (model=${this.config.geminiLiveModel}, thinking=${this.thinkingSetting.level}, end_reason=${endReasonCode}, duration=${durationSeconds}s, gemini_cost=${costLabel}): ${reason}`
    );
  }
}
