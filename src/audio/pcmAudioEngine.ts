/**
 * Browser Web Audio engine for Gemini Live API with noise-proof playback:
 * - Captures microphone audio with browser echoCancellation & noiseSuppression enabled
 * - Runs multi-feature Speech-Probability VAD (AdaptiveSpeechVad) with adaptive noise floor
 *   so street/traffic noise, horns, door slams, and coughs stay below trigger
 * - NEVER pauses, ducks, or cuts off agent audio mid-sentence on background noise:
 *     The agent's short 1-2 sentence reply always plays smoothly to completion.
 *     While playing, echo-gated human speech (if any) is forwarded to Gemini so
 *     the server can buffer inputTranscription and evaluate it cleanly right after
 *     `onPlaybackComplete()` fires.
 */

import { AdaptiveSpeechVad } from '../../shared/speechVad';

export interface PcmAudioEngineCallbacks {
  onMicPcm16k: (base64Pcm: string) => void;
  onInputLevel: (rmsLevel: number) => void;
  onPlaybackChange: (isPlaying: boolean) => void;
  onCallerSpeechStart: () => void;
  onCallerSpeechEnd: () => void;
  onPlaybackComplete: () => void;
}

const CALLER_SILENCE_END_MS = 1200;
const POST_PLAYBACK_ECHO_TAIL_MS = 450;
const PLAYBACK_DRAIN_GRACE_MS = 280;
const PLAYBACK_BARGE_IN_MIN_RMS = 0.095;
const PLAYBACK_BARGE_IN_CONSECUTIVE_FRAMES = 4;

function downsampleTo16k(
  input: Float32Array,
  sourceSampleRate: number
): Float32Array {
  if (sourceSampleRate === 16000) return input;
  const ratio = sourceSampleRate / 16000;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const exactIndex = i * ratio;
    const low = Math.floor(exactIndex);
    const high = Math.min(low + 1, input.length - 1);
    const weight = exactIndex - low;
    result[i] = input[low] * (1 - weight) + input[high] * weight;
  }
  return result;
}

function float32ToPcm16Base64(samples: Float32Array): string {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(
      i * 2,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true
    );
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const float32 = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

export class PcmAudioEngine {
  private readonly callbacks: PcmAudioEngineCallbacks;
  private readonly vad = new AdaptiveSpeechVad();

  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;

  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private muted = false;
  private stopped = false;

  private turnCompletedPendingDrain = false;
  private agentTurnStreaming = false;
  private playbackDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private activeOutputRms = 0;
  private echoHoldUntilMs = 0;
  private playbackSpeechStreak = 0;

  private callerSpeaking = false;
  private callerSilenceMs = 0;

  constructor(callbacks: PcmAudioEngineCallbacks) {
    this.callbacks = callbacks;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.vad.reset();
    this.turnCompletedPendingDrain = false;
    this.agentTurnStreaming = false;
    this.activeOutputRms = 0;
    this.echoHoldUntilMs = 0;
    this.playbackSpeechStreak = 0;
    this.callerSpeaking = false;
    this.callerSilenceMs = 0;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Microphone API is unavailable in this browser context. Open the test page on http://localhost:3000 (or HTTPS) with a microphone enabled.'
      );
    }

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    this.inputCtx = new AudioContext({ sampleRate: 16000 });
    this.outputCtx = new AudioContext({ sampleRate: 24000 });

    if (this.inputCtx.state === 'suspended') {
      await this.inputCtx.resume();
    }
    if (this.outputCtx.state === 'suspended') {
      await this.outputCtx.resume();
    }

    this.nextStartTime = this.outputCtx.currentTime;

    this.sourceNode = this.inputCtx.createMediaStreamSource(this.mediaStream);
    this.processorNode = this.inputCtx.createScriptProcessor(1024, 1, 1);
    this.silentGain = this.inputCtx.createGain();
    this.silentGain.gain.value = 0;

    this.processorNode.onaudioprocess = (event: AudioProcessingEvent) => {
      if (this.stopped || !this.inputCtx) return;

      const channelData = event.inputBuffer.getChannelData(0);
      const frameMs = (channelData.length / this.inputCtx.sampleRate) * 1000;

      if (this.muted) {
        this.callbacks.onInputLevel(0);
        return;
      }

      const nowMs = performance.now();
      const agentPlaying =
        this.activeSources.size > 0 ||
        this.agentTurnStreaming ||
        nowMs < this.echoHoldUntilMs;

      // Apply a strong echo floor while the agent is speaking so laptop/phone speaker
      // feedback NEVER leaks into Gemini Live and aborts agent sentences mid-word.
      const echoRef = agentPlaying ? Math.max(this.activeOutputRms, 0.14) : 0;
      const metrics = this.vad.analyzeFrame(
        channelData,
        this.inputCtx.sampleRate,
        echoRef
      );
      this.callbacks.onInputLevel(Math.min(1, metrics.rms * 5));

      const pcm16k = downsampleTo16k(channelData, this.inputCtx.sampleRate);
      const base64 = float32ToPcm16Base64(pcm16k);

      if (agentPlaying) {
        if (
          metrics.isLikelyHumanSpeech &&
          metrics.rms >= PLAYBACK_BARGE_IN_MIN_RMS
        ) {
          this.playbackSpeechStreak += 1;
          if (this.playbackSpeechStreak >= PLAYBACK_BARGE_IN_CONSECUTIVE_FRAMES) {
            this.callbacks.onMicPcm16k(base64);
          }
        } else {
          this.playbackSpeechStreak = 0;
        }
        return;
      }

      this.playbackSpeechStreak = 0;

      if (metrics.isLikelyHumanSpeech) {
        this.callerSilenceMs = 0;
        if (!this.callerSpeaking) {
          this.callerSpeaking = true;
          this.callbacks.onCallerSpeechStart();
        }
      } else if (this.callerSpeaking) {
        this.callerSilenceMs += frameMs;
        if (this.callerSilenceMs >= CALLER_SILENCE_END_MS) {
          this.callerSpeaking = false;
          this.callerSilenceMs = 0;
          this.callbacks.onCallerSpeechEnd();
        }
      }

      this.callbacks.onMicPcm16k(base64);
    };

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.silentGain);
    this.silentGain.connect(this.inputCtx.destination);
  }

  enqueueOutputPcm24k(base64Pcm24k: string): void {
    if (this.stopped || !this.outputCtx) return;

    if (this.outputCtx.state === 'suspended') {
      void this.outputCtx.resume();
    }

    const floatSamples = base64Pcm16ToFloat32(base64Pcm24k);
    if (floatSamples.length === 0) return;

    const chunkRms = computeRms(floatSamples);
    this.activeOutputRms = this.activeOutputRms * 0.6 + chunkRms * 0.4;
    this.agentTurnStreaming = true;
    this.turnCompletedPendingDrain = false;
    if (this.playbackDrainTimer !== null) {
      clearTimeout(this.playbackDrainTimer);
      this.playbackDrainTimer = null;
    }

    const audioBuffer = this.outputCtx.createBuffer(
      1,
      floatSamples.length,
      24000
    );
    audioBuffer.copyToChannel(floatSamples, 0);

    const source = this.outputCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.outputCtx.destination);

    const now = this.outputCtx.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now + 0.035;
    }

    const wasEmpty = this.activeSources.size === 0;
    this.activeSources.add(source);
    if (wasEmpty) {
      this.callbacks.onPlaybackChange(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.activeOutputRms = 0;
        this.echoHoldUntilMs = performance.now() + POST_PLAYBACK_ECHO_TAIL_MS;
        if (this.turnCompletedPendingDrain) {
          this.agentTurnStreaming = false;
          this.callbacks.onPlaybackChange(false);
          this.maybeNotifyPlaybackComplete();
        }
      }
    };

    source.start(this.nextStartTime);
    this.nextStartTime += audioBuffer.duration;
  }

  markTurnComplete(): void {
    this.turnCompletedPendingDrain = true;
    if (this.activeSources.size === 0) {
      this.agentTurnStreaming = false;
      this.callbacks.onPlaybackChange(false);
    }
    this.maybeNotifyPlaybackComplete();
  }

  private maybeNotifyPlaybackComplete(): void {
    if (this.stopped) return;
    if (this.activeSources.size > 0) return;
    if (this.turnCompletedPendingDrain) {
      if (this.playbackDrainTimer !== null) {
        clearTimeout(this.playbackDrainTimer);
      }
      // Small drain grace prevents mid-sentence chunk jitter from falsely ending playback
      // or prematurely starting the 5-second post-booking close timer.
      this.playbackDrainTimer = setTimeout(() => {
        this.playbackDrainTimer = null;
        if (this.stopped || this.activeSources.size > 0 || !this.turnCompletedPendingDrain) {
          return;
        }
        this.turnCompletedPendingDrain = false;
        this.agentTurnStreaming = false;
        this.callbacks.onPlaybackComplete();
      }, PLAYBACK_DRAIN_GRACE_MS);
    }
  }

  interruptPlayback(): void {
    this.turnCompletedPendingDrain = false;
    this.agentTurnStreaming = false;
    this.playbackSpeechStreak = 0;
    if (this.playbackDrainTimer !== null) {
      clearTimeout(this.playbackDrainTimer);
      this.playbackDrainTimer = null;
    }
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Already stopped
      }
    }
    this.activeSources.clear();
    this.activeOutputRms = 0;
    if (this.outputCtx) {
      this.nextStartTime = this.outputCtx.currentTime;
    }
    this.callbacks.onPlaybackChange(false);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.callbacks.onInputLevel(0);
    }
  }

  stop(): void {
    this.stopped = true;
    this.interruptPlayback();

    try {
      this.processorNode?.disconnect();
      this.sourceNode?.disconnect();
      this.silentGain?.disconnect();
    } catch {
      // Ignore disconnect races
    }

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }

    if (this.inputCtx) {
      void this.inputCtx.close();
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      void this.outputCtx.close();
      this.outputCtx = null;
    }

    this.callbacks.onInputLevel(0);
  }
}
