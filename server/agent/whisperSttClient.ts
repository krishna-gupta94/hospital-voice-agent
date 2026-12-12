/**
 * Client for the self-hosted faster-whisper STT sidecar (127.0.0.1:8001).
 *
 * Accepts 16 kHz mono signed 16-bit little-endian PCM buffers gathered from
 * AudioTransport.onAudioPcm16k(...) and returns transcribed Hindi/Hinglish/English text.
 */

export interface SttTranscriptionResult {
  text: string;
  language: string;
  languageProbability?: number;
  durationMs: number;
  sttLatencyMs: number;
}

export interface WhisperHealthStatus {
  ok: boolean;
  loaded: boolean;
  model: string | null;
  computeType: string | null;
  error?: string;
}

export type SttTranscribeFn = (
  pcm16Buffer: Buffer,
  options?: { language?: string | null; signal?: AbortSignal }
) => Promise<SttTranscriptionResult>;

export class WhisperSttClient {
  private readonly baseUrl: string;
  private readonly transcribeOverride: SttTranscribeFn | null;

  constructor(options: {
    baseUrl: string;
    transcribeFn?: SttTranscribeFn | null;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.transcribeOverride = options.transcribeFn ?? null;
  }

  async transcribePcm16k(
    pcm16Buffer: Buffer,
    options?: { language?: string | null; signal?: AbortSignal }
  ): Promise<SttTranscriptionResult> {
    if (this.transcribeOverride) {
      return this.transcribeOverride(pcm16Buffer, options);
    }

    if (!pcm16Buffer || pcm16Buffer.length < 640) {
      return {
        text: '',
        language: options?.language ?? 'hi',
        durationMs: 0,
        sttLatencyMs: 0,
      };
    }

    const t0 = Date.now();
    const url = options?.language
      ? `${this.baseUrl}/transcribe?language=${encodeURIComponent(options.language)}`
      : `${this.baseUrl}/transcribe`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/pcm;rate=16000',
      },
      body: new Uint8Array(pcm16Buffer),
      signal: options?.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        `faster-whisper STT HTTP ${response.status}: ${errText.slice(0, 200)}`
      );
    }

    const payload = (await response.json()) as {
      text?: string;
      language?: string;
      language_probability?: number;
      duration_ms?: number;
    };

    const sttLatencyMs = Math.max(0, Date.now() - t0);
    return {
      text: (payload.text ?? '').trim(),
      language: payload.language ?? options?.language ?? 'hi',
      languageProbability: payload.language_probability,
      durationMs:
        typeof payload.duration_ms === 'number'
          ? payload.duration_ms
          : sttLatencyMs,
      sttLatencyMs,
    };
  }

  async checkHealth(timeoutMs = 700): Promise<WhisperHealthStatus> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          loaded: false,
          model: null,
          computeType: null,
          error: `HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as {
        ok?: boolean;
        loaded?: boolean;
        model?: string;
        compute_type?: string;
      };
      return {
        ok: Boolean(data.ok),
        loaded: Boolean(data.loaded),
        model: data.model ?? null,
        computeType: data.compute_type ?? null,
      };
    } catch (err) {
      return {
        ok: false,
        loaded: false,
        model: null,
        computeType: null,
        error: err instanceof Error ? err.message : 'unreachable',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
