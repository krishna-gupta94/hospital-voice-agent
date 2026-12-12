/**
 * Client for the self-hosted Kokoro-82M ONNX TTS sidecar (127.0.0.1:8002).
 *
 * Splits controller-approved Hindi/Hinglish/English replies into speakable sentences
 * and streams 24 kHz mono PCM16LE audio chunks directly into AudioTransport.sendAudioPcm24k(...).
 */

export interface KokoroHealthStatus {
  ok: boolean;
  loaded: boolean;
  voice: string | null;
  sampleRate: number | null;
  error?: string;
}

export interface TtsSynthesizeOptions {
  voice?: string;
  speed?: number;
  lang?: string;
  signal?: AbortSignal;
  onChunk: (base64Pcm24k: string) => void;
}

export interface TtsSynthesizeResult {
  chunksSent: number;
  firstAudioMs: number | null;
  totalMs: number;
}

export type TtsSynthesizeFn = (
  text: string,
  options: TtsSynthesizeOptions
) => Promise<TtsSynthesizeResult>;

/**
 * Splits a controller-approved reply into speakable sentences so Kokoro starts
 * emitting 24 kHz PCM audio on the first sentence without waiting for the rest.
 * Preserves abbreviations like "Dr." / "Mr." / "Mrs." / "St." and decimal/time digits.
 */
export function splitIntoSpeakableSentences(text: string): string[] {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  // Protect common title abbreviations from sentence splitting
  const protectedText = cleaned.replace(
    /\b(Dr|Mr|Mrs|Ms|St|Prof|Sr|Jr)\./gi,
    '$1\u0000'
  );

  const rawParts = protectedText
    .split(/(?<=[।?!.])\s+|\n+/)
    .map((s) => s.replace(/\u0000/g, '.').trim())
    .filter(Boolean);

  if (rawParts.length === 0) return [cleaned];

  // Merge tiny trailing fragments (< 3 chars) into the preceding sentence
  const merged: string[] = [];
  for (const part of rawParts) {
    if (merged.length > 0 && part.length < 3) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

export class KokoroTtsClient {
  private readonly baseUrl: string;
  private readonly defaultVoice: string;
  private readonly synthesizeOverride: TtsSynthesizeFn | null;

  constructor(options: {
    baseUrl: string;
    voice: string;
    synthesizeFn?: TtsSynthesizeFn | null;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.defaultVoice = options.voice || 'hf_alpha';
    this.synthesizeOverride = options.synthesizeFn ?? null;
  }

  async synthesizeSentence(
    sentence: string,
    options: TtsSynthesizeOptions
  ): Promise<TtsSynthesizeResult> {
    if (this.synthesizeOverride) {
      return this.synthesizeOverride(sentence, options);
    }

    const clean = sentence.trim();
    if (!clean) {
      return { chunksSent: 0, firstAudioMs: null, totalMs: 0 };
    }

    const t0 = Date.now();
    const response = await fetch(`${this.baseUrl}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: clean,
        voice: options.voice || this.defaultVoice,
        speed: options.speed ?? 1.0,
        lang: options.lang,
      }),
      signal: options.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        `Kokoro TTS HTTP ${response.status}: ${errText.slice(0, 200)}`
      );
    }

    let chunksSent = 0;
    let firstAudioMs: number | null = null;

    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      const usableLen = buf.length - (buf.length % 2);
      if (usableLen > 0) {
        firstAudioMs = Math.max(0, Date.now() - t0);
        options.onChunk(buf.subarray(0, usableLen).toString('base64'));
        chunksSent = 1;
      }
      return {
        chunksSent,
        firstAudioMs,
        totalMs: Math.max(0, Date.now() - t0),
      };
    }

    const reader = response.body.getReader();
    let leftoverByte: Buffer | null = null;

    try {
      while (true) {
        if (options.signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;

        let chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (leftoverByte) {
          chunkBuf = Buffer.concat([leftoverByte, chunkBuf]);
          leftoverByte = null;
        }
        // Maintain 2-byte PCM16LE sample alignment across stream chunks
        if (chunkBuf.length % 2 === 1) {
          leftoverByte = chunkBuf.subarray(chunkBuf.length - 1);
          chunkBuf = chunkBuf.subarray(0, chunkBuf.length - 1);
        }
        if (chunkBuf.length === 0) continue;

        if (firstAudioMs === null) {
          firstAudioMs = Math.max(0, Date.now() - t0);
        }
        options.onChunk(chunkBuf.toString('base64'));
        chunksSent += 1;
      }
    } finally {
      reader.releaseLock();
    }

    return {
      chunksSent,
      firstAudioMs,
      totalMs: Math.max(0, Date.now() - t0),
    };
  }

  async synthesizeText(
    text: string,
    options: TtsSynthesizeOptions
  ): Promise<TtsSynthesizeResult> {
    const sentences = splitIntoSpeakableSentences(text);
    const t0 = Date.now();
    let totalChunks = 0;
    let firstAudioMs: number | null = null;

    for (const sentence of sentences) {
      if (options.signal?.aborted) break;
      const res = await this.synthesizeSentence(sentence, {
        ...options,
        onChunk: (b64) => {
          if (firstAudioMs === null) {
            firstAudioMs = Math.max(0, Date.now() - t0);
          }
          options.onChunk(b64);
        },
      });
      totalChunks += res.chunksSent;
    }

    return {
      chunksSent: totalChunks,
      firstAudioMs,
      totalMs: Math.max(0, Date.now() - t0),
    };
  }

  async checkHealth(timeoutMs = 700): Promise<KokoroHealthStatus> {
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
          voice: null,
          sampleRate: null,
          error: `HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as {
        ok?: boolean;
        loaded?: boolean;
        voice?: string;
        sample_rate?: number;
      };
      return {
        ok: Boolean(data.ok),
        loaded: Boolean(data.loaded),
        voice: data.voice ?? null,
        sampleRate: typeof data.sample_rate === 'number' ? data.sample_rate : null,
      };
    } catch (err) {
      return {
        ok: false,
        loaded: false,
        voice: null,
        sampleRate: null,
        error: err instanceof Error ? err.message : 'unreachable',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
