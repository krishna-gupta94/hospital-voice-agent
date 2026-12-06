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
import type { BookingSyncHook } from '../integrations/sync/syncHook';
import type { AudioTransport } from '../integrations/telephony/transport';
import type { RealtimeSyncHub } from '../realtime/syncHub';
import { getLiveAiClient } from './geminiLiveClient';
import {
  buildFollowupGreeting,
  buildFollowupSystemInstruction,
  buildHospitalGreeting,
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

const FIELD_DESCRIPTIONS: Record<IntakeFieldKey, string> = {
  greeting: 'how you can assist them today',
  name: "the patient's full name",
  age: "the patient's age",
  phone: 'their 10-digit phone number',
  service: 'which service or health concern they need an appointment for',
  date: 'their preferred appointment date',
  time: 'their preferred appointment time',
  confirm: 'whether the full appointment summary is correct',
};

const CALLER_UTTERANCE_SETTLE_MS = 650;

function summarizeCollected(details: CollectedDetails): string {
  const known: string[] = [];
  if (details.name) known.push(`name=${details.name}`);
  if (details.age) known.push(`age=${details.age}`);
  if (details.phone) known.push(`phone=${details.phone}`);
  if (details.service) known.push(`service=${details.service}`);
  if (details.doctor_name) known.push(`doctor=${details.doctor_name}`);
  if (details.date) known.push(`date=${details.date}`);
  if (details.time) known.push(`time=${details.time}`);
  if (details.noShowReason)
    known.push(`no_show_reason=${details.noShowReason}`);
  return known.length > 0 ? known.join(', ') : 'none yet';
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
  private readonly thinkingSetting: ResolvedGeminiThinkingConfig;

  private geminiSession: Session | null = null;
  private activeDoctors: DoctorRecord[] = [];
  private transcript: TranscriptEntry[] = [];
  private details: CollectedDetails = { ...INITIAL_COLLECTED_DETAILS };

  private activeCallerDraftId: string | null = null;
  private activeCallerDraft = '';
  private evaluatedCallerDraftLength = 0;
  private callerDraftSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAgentDraftId: string | null = null;
  private activeAgentDraft = '';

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
    this.thinkingSetting = resolveGeminiThinkingConfig(
      options.config.geminiThinkingLevel
    );
    this.settings = options.settings;
    this.mode = options.mode ?? 'inbound';
    this.followupTask = options.followupTask ?? null;
    this.followupAppointment = options.followupAppointment ?? null;

    if (this.mode === 'followup' && this.followupTask) {
      this.details = {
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
      };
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

  private buildCallSnapshot(): ActiveCallSnapshot {
    return {
      sessionId: this.sessionId,
      hospitalName: getSpokenHospitalName(this.settings),
      mode: this.mode,
      followupId: this.followupTask?.id ?? null,
      startedAt: this.startedAt,
      details: { ...this.details },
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
      if (this.closed || !this.geminiSession) return;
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

    // Raw browser VAD alone NEVER resets the 10s reminder or 30s inactivity watchdog
    this.transport.onCallerSpeechStart(() => {
      if (this.closed) return;
      this.controller.onRawVadActivity();
    });

    this.transport.onCallerSpeechEnd(() => {
      if (this.closed) return;
      this.evaluatePendingCallerDraft();
      this.controller.onCallerSpeechEnded();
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
          try {
            this.geminiSession.sendClientContent({
              turns: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `[Caller spoke while you were finishing your previous reply] The caller said: "${outcome.bufferedText}". Respond naturally and concisely to what they said.`,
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
        console.info(
          `[VoiceSession ${this.sessionId}] Entering 5s CLOSING window after completed work`
        );
        this.publishLiveSnapshot();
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
      this.activeDoctors = await this.repo.listDoctors({ activeOnly: true });

      if (this.mode === 'followup' && this.followupTask) {
        await this.repo.updateFollowupStatus(this.followupTask.id, 'calling');
        const [allAppts, allFollowups] = await Promise.all([
          this.repo.listAppointments(),
          this.repo.listFollowups(),
        ]);
        this.syncHub.notifyAppointmentsChanged(allAppts);
        this.syncHub.notifyFollowupsChanged(allFollowups);
      }

      console.info(
        `[VoiceSession ${this.sessionId}] Session start | model=${model} | thinking=${this.thinkingSetting.summary} (GEMINI_THINKING_LEVEL=${this.config.geminiThinkingLevel}) | voice=${voice} | hospital="${hospitalName}" | mode=${this.mode} | inactivityTimeout=${this.config.inactivityTimeoutSeconds}s | maxDuration=${this.config.maxCallDurationSeconds}s`
      );

      const isFollowup = this.mode === 'followup' && this.followupTask !== null;
      const greeting = isFollowup
        ? buildFollowupGreeting(this.settings, this.followupTask!)
        : buildHospitalGreeting(this.settings);
      const systemInstruction = isFollowup
        ? buildFollowupSystemInstruction(
            this.settings,
            this.activeDoctors,
            this.followupTask!,
            this.followupAppointment
          )
        : buildSystemInstruction(this.settings, this.activeDoctors);

      this.geminiSession = await liveAi.live.connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          ...(this.thinkingSetting.thinkingConfig
            ? { thinkingConfig: this.thinkingSetting.thinkingConfig }
            : {}),
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voice,
              },
            },
          },
          // Never cut off agent mid-sentence on background noise; evaluate buffered
          // caller speech cleanly right after the agent's 1-2 sentence reply completes
          realtimeInputConfig: {
            activityHandling: ActivityHandling.NO_INTERRUPTION,
            automaticActivityDetection: {
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
              endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
              prefixPaddingMs: 250,
              silenceDurationMs: 1200,
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction,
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
              `[VoiceSession ${this.sessionId}] Gemini Live session open (model=${model}, thinking=${this.thinkingSetting.level}, hospital="${hospitalName}", mode=${this.mode})`
            );
          },
          onmessage: (message: LiveServerMessage) => {
            void this.handleGeminiMessage(message);
          },
          onerror: (event: ErrorEvent) => {
            const detail =
              event?.message || 'Gemini Live connection encountered an error.';
            console.error(
              `[VoiceSession ${this.sessionId}] Gemini Live error:`,
              detail
            );
            this.transport.sendEvent({
              type: 'error',
              message: `Gemini Live error: ${detail}`,
            });
          },
          onclose: (event: CloseEvent) => {
            const code = event?.code ?? 1000;
            const reason = event?.reason || 'Connection closed';
            console.info(
              `[VoiceSession ${this.sessionId}] Gemini Live closed (code=${code}, reason=${reason})`
            );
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
      this.controller.beginInitialGreeting();
      const kickoffPrompt = isFollowup
        ? `The courtesy no-show follow-up call for ${this.followupTask!.patient_name} (${hospitalName}) has just connected. Say the EXACT opening greeting ONCE word for word, then stop and listen silently: "${greeting}"`
        : `The incoming phone call has just connected for ${hospitalName}. Greet the caller right now using the EXACT required greeting word for word ONCE, then stop and wait silently: "${greeting}"`;

      this.geminiSession.sendClientContent({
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

  /**
   * Evaluates the accumulated caller transcript draft once it settles (or right
   * before Gemini begins speaking/calling a tool). Prevents partial-chunk false
   * timer resets when a caller speaks off-topic sentences.
   */
  private evaluatePendingCallerDraft(): void {
    this.clearCallerDraftSettleTimer();
    if (this.closed || this.controller.isWatchdogClosing()) return;

    const draft = this.activeCallerDraft.trim();
    if (!draft || draft.length === this.evaluatedCallerDraftLength) return;

    this.evaluatedCallerDraftLength = draft.length;
    this.controller.onCallerTranscript(draft);
  }

  private handleSilenceAction(action: SilenceAction): void {
    if (this.closed || !this.geminiSession) return;

    const alreadyKnown = summarizeCollected(this.details);
    const fieldDesc =
      this.mode === 'followup'
        ? 'whether everything is alright and if they would like to reschedule their appointment'
        : FIELD_DESCRIPTIONS[action.field];

    const promptText =
      action.kind === 'reminder'
        ? `[SYSTEM 10-second silence reminder — 1 of 1 allowed] The caller has not given a meaningful response for 10 seconds. Already collected: ${alreadyKnown}. Repeat ONLY your question asking for ${fieldDesc} exactly ONCE in a shorter, simpler form in the caller's current language. Do NOT repeat any previous acknowledgement and do NOT ask for already-collected details. Stop immediately after asking.`
        : `[SYSTEM Second 10-second silence — final waiting notice] The caller is still silent after another 10 seconds. Do NOT ask the question a third time. Say ONLY ONE short polite line and then stay silent: if the conversation is in Hindi/Hinglish say "Lagta hai aap kuch soch rahe hain, main intezaar karti hoon, jab ready ho batayein." If the conversation is in English say "It sounds like you're thinking — I'll wait quietly, please tell me whenever you're ready."`;

    console.info(
      `[VoiceSession ${this.sessionId}] 10s silence timer -> ${action.kind} (field=${action.field})`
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
    if (this.closed || !this.geminiSession) return;

    const promptText = `[SYSTEM Off-topic caller — 1 polite redirect allowed] The caller spoke about something unrelated ("${action.callerText}") instead of answering your current question (${FIELD_DESCRIPTIONS[action.field]}). Do NOT chat about the off-topic subject. Politely bring them back to the booking flow ONCE using this exact short line (or natural English equivalent if the conversation is strictly in English), then stop and listen: "${action.redirectLine}"`;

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

    const promptText = `[SYSTEM AUTOMATIC CALL CLOSE — reason: ${action.reason}] The call is ending now due to ${action.reason === 'max_duration' ? 'maximum call duration' : 'inactivity'}. Say ONLY this exact polite closing line ONCE word for word and then STOP talking immediately: "${action.closingLine}"`;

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

    // 0. Capture real Gemini Live usageMetadata (zero extra API calls)
    if (message.usageMetadata) {
      this.usageTracker.recordUsageMetadata(message.usageMetadata);
    }

    const content = message.serverContent;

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
          this.publishLiveSnapshot();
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
          this.publishLiveSnapshot();

          // Debounce evaluation briefly so multi-chunk off-topic sentences are judged whole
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
        this.flushCallerDraft();
        this.transport.sendAudioPcm24k(part.inlineData.data);
      }
    }

    // 3. Model speech transcription (outputAudioTranscription) — checked by Repetition Guard
    const outputChunk = content?.outputTranscription?.text;
    if (outputChunk) {
      this.evaluatePendingCallerDraft();
      const candidate = this.appendTranscriptChunk(
        this.activeAgentDraft,
        outputChunk
      );
      const guard = this.controller.checkModelUtteranceText(candidate);
      if (guard.suppress) {
        if (guard.reason === 'duplicate_utterance_guard') {
          console.info(
            `[VoiceSession ${this.sessionId}] Repetition guard suppressed duplicate utterance: "${candidate}"`
          );
          this.activeAgentDraft = '';
          this.activeAgentDraftId = null;
          this.transport.sendEvent({ type: 'interrupted' });
          this.publishLiveSnapshot();
        }
      } else {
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
        this.publishLiveSnapshot();
      }
    }

    // 4. Gemini function calling tools (all backed by MongoDB via ClinicDataStore)
    const functionCalls = message.toolCall?.functionCalls ?? [];
    if (functionCalls.length > 0 && this.geminiSession) {
      this.evaluatePendingCallerDraft();
      this.flushCallerDraft();
      this.flushAgentDraft();

      const functionResponses = [];

      for (const call of functionCalls) {
        const toolName = call.name || 'unknown';
        const args = (call.args ?? {}) as Record<string, unknown>;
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
          getTranscript: () => this.getFullTranscriptSnapshot(),
          getDetails: () => this.details,
          setDetails: (next) => {
            this.details = next;
            this.transport.sendEvent({
              type: 'details',
              details: this.details,
            });
            this.publishLiveSnapshot(true);
          },
        });

        this.controller.onToolCall(toolName, this.details);

        // Arm dedicated 5-second CLOSING window once primary work completes
        if (
          result.response.ok === true &&
          (toolName === 'save_booking' ||
            toolName === 'update_booking' ||
            toolName === 'cancel_booking')
        ) {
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
          try {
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

            const [allAppointments, allFollowups] = await Promise.all([
              this.repo.listAppointments(),
              this.repo.listFollowups(),
            ]);

            if (result.bookingsChanged) {
              this.syncHub.notifyAppointmentsChanged(allAppointments);
            }
            if (result.followupsChanged) {
              this.syncHub.notifyFollowupsChanged(allFollowups);
            }
          } catch (syncErr) {
            console.error(
              `[VoiceSession ${this.sessionId}] Failed broadcasting MongoDB change:`,
              syncErr
            );
          }
        }

        functionResponses.push({
          id: call.id,
          name: toolName,
          response: result.response,
        });
      }

      if (!this.closed && this.geminiSession) {
        this.geminiSession.sendToolResponse({ functionResponses });
      }
    }

    // 5. Turn complete -> finalize utterance & wait for browser playback completion
    // In extended reasoning modes (LOW/MEDIUM/HIGH), inspect interactionStatus so
    // intermediate spoken updates during background tool execution don't close the turn early.
    const interactionStatus = content?.interactionStatus;
    const isFinalTurnComplete = this.thinkingSetting.extendedThinkingEnabled
      ? interactionStatus === InteractionStatus.IDLE ||
        (Boolean(content?.turnComplete) &&
          interactionStatus !== InteractionStatus.IN_PROGRESS)
      : Boolean(content?.turnComplete);

    if (isFinalTurnComplete) {
      if (this.controller.getState() !== 'AGENT_SPEAKING') {
        this.evaluatePendingCallerDraft();
        this.flushCallerDraft();
      }
      const finalText = this.activeAgentDraft.trim();
      const { wasSuppressed } = this.controller.onGeminiTurnComplete(finalText);

      if (wasSuppressed) {
        this.activeAgentDraft = '';
        this.activeAgentDraftId = null;
      } else {
        this.flushAgentDraft();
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
    const entry: TranscriptEntry = {
      id: this.activeCallerDraftId ?? `c-${crypto.randomBytes(3).toString('hex')}`,
      speaker: 'caller',
      text: trimmed,
      timestamp: new Date().toISOString(),
    };
    this.activeCallerDraftId = null;
    this.transcript.push(entry);
    this.transport.sendEvent({ type: 'transcript', entry });
    this.publishLiveSnapshot();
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
    const text = this.activeAgentDraft.trim();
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
    this.publishLiveSnapshot();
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
    if (this.activeAgentDraft.trim()) {
      snapshot.push({
        id: this.activeAgentDraftId ?? 'agent-draft',
        speaker: 'agent',
        text: this.activeAgentDraft.trim(),
        timestamp: new Date().toISOString(),
      });
    }
    return snapshot;
  }

  stop(reason: string, endReasonCode: CallEndReason = 'caller_ended'): void {
    if (this.closed) return;
    this.closed = true;
    this.clearCallerDraftSettleTimer();
    this.controller.dispose();
    this.flushCallerDraft();
    this.flushAgentDraft();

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

    try {
      this.geminiSession?.close();
    } catch {
      // Ignore close race conditions
    }
    this.geminiSession = null;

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
