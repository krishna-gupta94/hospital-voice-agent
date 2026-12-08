/**
 * Exotel Voicebot-applet WebSocket media stream bridge implementing `AudioTransport`.
 *
 * ============================================================================
 * EXOTEL WIRE-FORMAT ASSUMPTIONS (verify against first live call logs!)
 * ============================================================================
 * 1. Audio encoding: Both inbound and outbound `media.payload` are base64-encoded
 *    raw mono PCM signed 16-bit little-endian (slin / linear16) at 8,000 Hz
 *    (no WAV header, no G.711 mu-law/A-law companding).
 * 2. Start frame schema:
 *    `{"event":"start","sequenceNumber":"1","start":{"callSid":"...","streamSid":"...","accountSid":"...","from":"...","to":"...","customParameters":{...}},"streamSid":"..."}`
 *    We read `streamSid` from `frame.streamSid || frame.start?.streamSid` and also
 *    capture `frame.streamSid` defensively on `media` frames if `start` omits it.
 * 3. Inbound media frame schema:
 *    `{"event":"media","sequenceNumber":"...","media":{"track":"inbound","chunk":"...","payload":"<base64>"},"streamSid":"..."}`
 *    If `media.track` is present and not `"inbound"` (e.g. `"outbound"`), the frame
 *    is ignored; if `media.track` is omitted, it is treated as inbound caller audio.
 * 4. Outbound media frame schema:
 *    `{"event":"media","streamSid":"<id>","media":{"payload":"<base64 8k PCM>"}}`
 *    Note: `sequenceNumber` / `chunk` / `timestamp` are omitted on outbound frames
 *    per Exotel Voicebot bidi-stream docs; add them if Exotel logs require them.
 * 5. Outbound pacing & chunk size:
 *    100 ms chunks = 1,600 bytes (8,000 Hz × 2 bytes/sample × 0.1 s), sent on a
 *    100 ms real-time interval. If Exotel expects 20 ms (320 B) or 3200 B chunks,
 *    adjust `DEFAULT_OUTBOUND_CHUNK_BYTES` / `DEFAULT_OUTBOUND_INTERVAL_MS`.
 * 6. Playback completion:
 *    Exotel does not emit a playback-finished callback without explicit `mark`
 *    round-trips, so `onAgentPlaybackDone` fires one pacing interval after the
 *    last queued outbound chunk is transmitted (real-time drain = playback done).
 * 7. Stop / hangup semantics:
 *    Inbound `{"event":"stop",...}` invokes `onClose`. Calling `transport.close()`
 *    closes the WebSocket with code 1000 so the Exotel Voicebot applet advances or
 *    ends the PSTN leg (no Exotel REST hangup API call is made here).
 * 8. Side-channel / barge-in clear:
 *    `sendEvent(event)` is a safe no-op (debug-logged when `EXOTEL_STREAM_LOG=1`).
 *    No Exotel `clear` control frame is sent on `interrupted` yet until live call
 *    logs confirm Exotel's exact `clear` frame support.
 * ============================================================================
 */

import WebSocket from 'ws';
import { AdaptiveSpeechVad } from '../../../shared/speechVad.ts';
import type { ServerWsEvent } from '../../../shared/types.ts';
import { pcm16LeBufferToFloat32, resamplePcm16 } from './resample.ts';
import type { AudioTransport } from './transport.ts';

export const EXOTEL_SAMPLE_RATE = 8000;
export const AGENT_INPUT_SAMPLE_RATE = 16000;
export const AGENT_OUTPUT_SAMPLE_RATE = 24000;

/** 8 kHz × 2 bytes/sample × 0.1 s = 1,600 bytes per 100 ms real-time chunk. */
export const DEFAULT_OUTBOUND_CHUNK_BYTES = 1600;
export const DEFAULT_OUTBOUND_INTERVAL_MS = 100;

/** Matches `CALLER_SILENCE_END_MS` in `src/audio/pcmAudioEngine.ts`. */
export const EXOTEL_VAD_SILENCE_END_MS = 1200;

export interface ExotelCallMetadata {
  callSid: string;
  streamSid: string;
  accountSid: string;
  from: string;
  to: string;
  customParameters: Record<string, unknown>;
}

export interface ExotelTimerAdapter {
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

export interface ExotelMediaStreamTransportOptions {
  /** Bytes per outbound media frame (must be even; default 1600 = 100ms @ 8kHz PCM16). */
  outboundChunkBytes?: number;
  /** Real-time pacing interval in ms (default 100ms). */
  outboundIntervalMs?: number;
  /** VAD hangover silence duration in ms before firing onCallerSpeechEnd (default 1200ms). */
  vadSilenceEndMs?: number;
  /** Optional verbose frame logging override (defaults to EXOTEL_STREAM_LOG=1|true). */
  verboseLog?: boolean;
  /** Optional timer adapter for deterministic unit tests. */
  timers?: ExotelTimerAdapter;
}

interface ExotelStartPayload {
  callSid?: unknown;
  streamSid?: unknown;
  accountSid?: unknown;
  from?: unknown;
  to?: unknown;
  customParameters?: unknown;
}

interface ExotelMediaPayload {
  track?: unknown;
  chunk?: unknown;
  payload?: unknown;
}

interface ExotelInboundFrame {
  event?: unknown;
  sequenceNumber?: unknown;
  streamSid?: unknown;
  start?: ExotelStartPayload;
  media?: ExotelMediaPayload;
  stop?: Record<string, unknown>;
}

const DEFAULT_TIMERS: ExotelTimerAdapter = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

function isEnvVerboseLogEnabled(): boolean {
  const raw = (process.env.EXOTEL_STREAM_LOG || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export class ExotelMediaStreamTransport implements AudioTransport {
  readonly transportType = 'exotel' as const;

  callSid = '';
  streamSid = '';
  accountSid = '';
  from = '';
  to = '';
  customParameters: Record<string, unknown> = {};

  private readonly ws: WebSocket;
  private readonly outboundChunkBytes: number;
  private readonly outboundIntervalMs: number;
  private readonly vadSilenceEndMs: number;
  private readonly verboseLog: boolean;
  private readonly timers: ExotelTimerAdapter;
  private readonly vad = new AdaptiveSpeechVad();

  private audioHandler: ((base64Pcm16k: string) => void) | null = null;
  private callerSpeechStartHandler: (() => void) | null = null;
  private callerSpeechEndHandler: (() => void) | null = null;
  private playbackDoneHandler: (() => void) | null = null;
  private endCallHandler: (() => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;

  // Outbound paced byte queue (8 kHz PCM16LE)
  private outboundQueue: Buffer[] = [];
  private outboundQueuedBytes = 0;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private sentChunkSinceLastDrain = false;

  // Inbound VAD hangover tracking
  private callerSpeaking = false;
  private callerSilenceMs = 0;

  private closeNotified = false;

  constructor(ws: WebSocket, options?: ExotelMediaStreamTransportOptions) {
    this.ws = ws;
    const rawChunkBytes = options?.outboundChunkBytes ?? DEFAULT_OUTBOUND_CHUNK_BYTES;
    this.outboundChunkBytes = Math.max(2, rawChunkBytes - (rawChunkBytes % 2));
    this.outboundIntervalMs = Math.max(1, options?.outboundIntervalMs ?? DEFAULT_OUTBOUND_INTERVAL_MS);
    this.vadSilenceEndMs = Math.max(0, options?.vadSilenceEndMs ?? EXOTEL_VAD_SILENCE_END_MS);
    this.verboseLog = options?.verboseLog ?? isEnvVerboseLogEnabled();
    this.timers = options?.timers ?? DEFAULT_TIMERS;

    this.ws.on('message', (raw) => {
      this.handleRawMessage(raw);
    });

    this.ws.on('close', (code, reasonBuf) => {
      this.stopDrainTimer(true);
      const reason = reasonBuf?.toString() || `code ${code}`;
      console.info(
        `[ExotelTransport] WebSocket closed (callSid=${this.callSid || 'n/a'}, streamSid=${this.streamSid || 'n/a'}, reason=${reason})`
      );
      this.notifyCloseOnce(reason);
    });

    this.ws.on('error', (err) => {
      this.stopDrainTimer(true);
      console.error(
        `[ExotelTransport] WebSocket error (callSid=${this.callSid || 'n/a'}, streamSid=${this.streamSid || 'n/a'}):`,
        err
      );
      this.notifyCloseOnce(err.message || 'WebSocket error');
    });
  }

  getMetadata(): ExotelCallMetadata {
    return {
      callSid: this.callSid,
      streamSid: this.streamSid,
      accountSid: this.accountSid,
      from: this.from,
      to: this.to,
      customParameters: { ...this.customParameters },
    };
  }

  private handleRawMessage(raw: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch (err) {
      console.warn('[ExotelTransport] Ignoring malformed JSON frame:', err);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn('[ExotelTransport] Ignoring non-object JSON frame');
      return;
    }

    const frame = parsed as ExotelInboundFrame;
    const eventName = asNonEmptyString(frame.event);
    if (!eventName) {
      console.warn('[ExotelTransport] Ignoring frame with missing event name');
      return;
    }

    switch (eventName) {
      case 'start':
        this.handleStartFrame(frame);
        break;
      case 'media':
        this.handleMediaFrame(frame);
        break;
      case 'stop':
        this.handleStopFrame(frame);
        break;
      default:
        console.info(
          `[ExotelTransport] Ignoring unhandled event "${eventName}" (streamSid=${asNonEmptyString(frame.streamSid) || this.streamSid || 'n/a'})`
        );
        break;
    }
  }

  private handleStartFrame(frame: ExotelInboundFrame): void {
    const start = frame.start && typeof frame.start === 'object' ? frame.start : {};
    this.callSid = asNonEmptyString(start.callSid) || this.callSid;
    this.streamSid =
      asNonEmptyString(frame.streamSid) ||
      asNonEmptyString(start.streamSid) ||
      this.streamSid;
    this.accountSid = asNonEmptyString(start.accountSid) || this.accountSid;
    this.from = asNonEmptyString(start.from) || this.from;
    this.to = asNonEmptyString(start.to) || this.to;
    if (
      start.customParameters &&
      typeof start.customParameters === 'object' &&
      !Array.isArray(start.customParameters)
    ) {
      this.customParameters = {
        ...(start.customParameters as Record<string, unknown>),
      };
    }

    console.info(
      `[ExotelTransport] Stream started | callSid=${this.callSid || 'n/a'} | streamSid=${this.streamSid || 'n/a'} | from=${this.from || 'n/a'} | to=${this.to || 'n/a'}`
    );
  }

  private handleMediaFrame(frame: ExotelInboundFrame): void {
    const frameStreamSid = asNonEmptyString(frame.streamSid);
    if (!this.streamSid && frameStreamSid) {
      this.streamSid = frameStreamSid;
    }

    const media = frame.media;
    if (!media || typeof media !== 'object') {
      return;
    }

    const track = asNonEmptyString(media.track).toLowerCase();
    if (track && track !== 'inbound') {
      return;
    }

    const payload = typeof media.payload === 'string' ? media.payload : '';
    if (!payload) {
      return;
    }

    const pcm8kRaw = Buffer.from(payload, 'base64');
    const evenLen = pcm8kRaw.byteLength - (pcm8kRaw.byteLength % 2);
    if (evenLen < 2) {
      return;
    }
    const pcm8k =
      evenLen === pcm8kRaw.byteLength ? pcm8kRaw : pcm8kRaw.subarray(0, evenLen);

    if (this.verboseLog) {
      console.debug(
        `[ExotelTransport] Inbound media frame | chunk=${asNonEmptyString(media.chunk) || 'n/a'} | bytes8k=${pcm8k.byteLength}`
      );
    }

    // Drive caller speech start/end using shared AdaptiveSpeechVad on 8 kHz inbound audio
    this.processInboundVad(pcm8k);

    // Resample 8 kHz PCM16LE -> 16 kHz PCM16LE for VoiceAgentSession / Gemini Live
    const pcm16k = resamplePcm16(pcm8k, EXOTEL_SAMPLE_RATE, AGENT_INPUT_SAMPLE_RATE);
    if (pcm16k.byteLength > 0) {
      this.audioHandler?.(pcm16k.toString('base64'));
    }
  }

  private handleStopFrame(frame: ExotelInboundFrame): void {
    const streamSid = asNonEmptyString(frame.streamSid) || this.streamSid || 'n/a';
    console.info(
      `[ExotelTransport] Stream stop received | callSid=${this.callSid || 'n/a'} | streamSid=${streamSid}`
    );
    this.stopDrainTimer(true);
    this.notifyCloseOnce('Exotel stream stopped');
  }

  private processInboundVad(pcm8k: Buffer): void {
    const samples = pcm16LeBufferToFloat32(pcm8k);
    if (samples.length === 0) return;

    const frameMs = (samples.length / EXOTEL_SAMPLE_RATE) * 1000;
    const isAgentDraining = this.drainTimer !== null || this.outboundQueuedBytes > 0;
    const echoRef = isAgentDraining ? 0.14 : 0;

    const metrics = this.vad.analyzeFrame(samples, EXOTEL_SAMPLE_RATE, echoRef);
    if (metrics.isLikelyHumanSpeech) {
      this.callerSilenceMs = 0;
      if (!this.callerSpeaking) {
        this.callerSpeaking = true;
        this.callerSpeechStartHandler?.();
      }
    } else if (this.callerSpeaking) {
      this.callerSilenceMs += frameMs;
      if (this.callerSilenceMs >= this.vadSilenceEndMs) {
        this.callerSpeaking = false;
        this.callerSilenceMs = 0;
        this.callerSpeechEndHandler?.();
      }
    }
  }

  sendAudioPcm24k(base64Pcm24k: string): void {
    if (!base64Pcm24k || this.ws.readyState !== WebSocket.OPEN) return;

    const pcm24k = Buffer.from(base64Pcm24k, 'base64');
    if (pcm24k.byteLength < 2) return;

    const pcm8k = resamplePcm16(pcm24k, AGENT_OUTPUT_SAMPLE_RATE, EXOTEL_SAMPLE_RATE);
    if (pcm8k.byteLength < 2) return;

    this.outboundQueue.push(pcm8k);
    this.outboundQueuedBytes += pcm8k.byteLength;

    // If a drain timer is already active, simply append to the queue without restarting it
    if (this.drainTimer === null) {
      this.drainNextChunk();
      if (this.sentChunkSinceLastDrain || this.outboundQueuedBytes > 0) {
        this.drainTimer = this.timers.setInterval(() => {
          this.drainNextChunk();
        }, this.outboundIntervalMs);
      }
    }
  }

  private drainNextChunk(): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.stopDrainTimer(true);
      return;
    }

    if (this.outboundQueuedBytes === 0) {
      const shouldFirePlaybackDone = this.sentChunkSinceLastDrain;
      this.stopDrainTimer(false);
      if (shouldFirePlaybackDone) {
        this.playbackDoneHandler?.();
      }
      return;
    }

    const bytesToTake = Math.min(this.outboundChunkBytes, this.outboundQueuedBytes);
    const alignedBytes = bytesToTake - (bytesToTake % 2);
    if (alignedBytes < 2) {
      this.outboundQueue = [];
      this.outboundQueuedBytes = 0;
      const shouldFirePlaybackDone = this.sentChunkSinceLastDrain;
      this.stopDrainTimer(false);
      if (shouldFirePlaybackDone) {
        this.playbackDoneHandler?.();
      }
      return;
    }

    const chunk = this.dequeueBytes(alignedBytes);
    const frame = {
      event: 'media',
      streamSid: this.streamSid,
      media: {
        payload: chunk.toString('base64'),
      },
    };

    try {
      this.ws.send(JSON.stringify(frame));
      this.sentChunkSinceLastDrain = true;
      if (this.verboseLog) {
        console.debug(
          `[ExotelTransport] Outbound media chunk sent | streamSid=${this.streamSid || 'n/a'} | bytes8k=${chunk.byteLength} | queuedRemaining=${this.outboundQueuedBytes}`
        );
      }
    } catch (err) {
      console.error('[ExotelTransport] Failed to send outbound media frame:', err);
      this.stopDrainTimer(true);
    }
  }

  private dequeueBytes(byteCount: number): Buffer {
    const out = Buffer.allocUnsafe(byteCount);
    let offset = 0;

    while (offset < byteCount && this.outboundQueue.length > 0) {
      const head = this.outboundQueue[0];
      const needed = byteCount - offset;
      if (head.byteLength <= needed) {
        head.copy(out, offset);
        offset += head.byteLength;
        this.outboundQueue.shift();
      } else {
        head.copy(out, offset, 0, needed);
        this.outboundQueue[0] = head.subarray(needed);
        offset += needed;
      }
    }

    this.outboundQueuedBytes = Math.max(0, this.outboundQueuedBytes - offset);
    return out;
  }

  private stopDrainTimer(clearQueue: boolean): void {
    if (this.drainTimer !== null) {
      this.timers.clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    this.sentChunkSinceLastDrain = false;
    if (clearQueue) {
      this.outboundQueue = [];
      this.outboundQueuedBytes = 0;
    }
  }

  private notifyCloseOnce(reason: string): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closeHandler?.(reason);
  }

  sendEvent(event: ServerWsEvent): void {
    // Exotel streams have no side-channel for portal UI events (portal sync uses syncHub).
    if (this.verboseLog) {
      console.debug(
        `[ExotelTransport] Ignoring side-channel event "${event.type}" (streamSid=${this.streamSid || 'n/a'})`
      );
    }
  }

  onAudioPcm16k(handler: (base64Pcm16k: string) => void): void {
    this.audioHandler = handler;
  }

  onCallerSpeechStart(handler: () => void): void {
    this.callerSpeechStartHandler = handler;
  }

  onCallerSpeechEnd(handler: () => void): void {
    this.callerSpeechEndHandler = handler;
  }

  onAgentPlaybackDone(handler: () => void): void {
    this.playbackDoneHandler = handler;
  }

  onEndCall(handler: () => void): void {
    this.endCallHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.stopDrainTimer(true);
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      console.info(
        `[ExotelTransport] Closing WebSocket (code 1000, callSid=${this.callSid || 'n/a'}, streamSid=${this.streamSid || 'n/a'})`
      );
      this.ws.close(1000, 'Session ended');
    }
  }

  /**
   * Optional helper if callers trigger end-call explicitly through the transport
   * (satisfies `onEndCall` registration while keeping `close()` as the hangup hook).
   */
  requestEndCall(): void {
    this.endCallHandler?.();
    this.close();
  }
}
