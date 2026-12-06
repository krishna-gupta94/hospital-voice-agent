/**
 * Lightweight, WebRTC/Silero-inspired multi-feature Speech-Probability VAD
 * with adaptive noise floor and tonal-horn / traffic-rumble / transient rejection.
 *
 * Pure TypeScript so it runs identically in the browser AudioContext callback
 * and in Node.js unit tests.
 */

export interface VadFrameMetrics {
  rms: number;
  voicebandRms: number;
  voicebandRatio: number;
  zeroCrossingRate: number;
  tonalityScore: number; // High (~0.9+) for pure steady car horns / sirens
  snrRatio: number;
  noiseFloorRms: number;
  speechProbability: number; // 0..1
  isLikelyHumanSpeech: boolean;
}

export interface AdaptiveSpeechVadOptions {
  initialNoiseFloor?: number;
  minSpeechProbability?: number;
}

/**
 * Simple 1st-order band-pass filter approximating human voiceband (300 Hz – 3400 Hz)
 * to strip low-frequency traffic rumble / door thuds and high-frequency hiss.
 */
function extractVoiceband(
  samples: Float32Array,
  sampleRate: number
): Float32Array {
  const out = new Float32Array(samples.length);
  if (samples.length === 0) return out;

  const dt = 1 / sampleRate;
  // High-pass ~300 Hz
  const rcHp = 1 / (2 * Math.PI * 300);
  const alphaHp = rcHp / (rcHp + dt);
  // Low-pass ~3400 Hz
  const rcLp = 1 / (2 * Math.PI * 3400);
  const alphaLp = dt / (rcLp + dt);

  let prevIn = samples[0];
  let prevHp = 0;
  let prevLp = 0;

  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const hp = alphaHp * (prevHp + x - prevIn);
    prevIn = x;
    prevHp = hp;

    const lp = prevLp + alphaLp * (hp - prevLp);
    prevLp = lp;
    out[i] = lp;
  }

  return out;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

function computeZeroCrossingRate(samples: Float32Array): number {
  if (samples.length < 2) return 0;
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    if (
      (samples[i - 1] >= 0 && samples[i] < 0) ||
      (samples[i - 1] < 0 && samples[i] >= 0)
    ) {
      crossings++;
    }
  }
  return crossings / (samples.length - 1);
}

/**
 * Estimates spectral tonality (narrowband steadiness) using normalized
 * autocorrelation across car-horn / siren pitch lags (250 Hz – 1800 Hz).
 * Pure steady horns produce peak normalized autocorrelation > 0.90 across
 * consecutive sub-frames with very low envelope modulation; human speech has
 * richer formants, pauses, and syllabic amplitude variation.
 */
function computeTonalityAndModulation(
  voiceband: Float32Array,
  sampleRate: number
): { tonality: number; envelopeCv: number } {
  const n = voiceband.length;
  if (n < 64) return { tonality: 0, envelopeCv: 0 };

  // 1. Sub-frame envelope coefficient of variation (horns have flat envelope; speech fluctuates)
  const subCount = 4;
  const subLen = Math.floor(n / subCount);
  let meanEnv = 0;
  const envs: number[] = [];
  for (let s = 0; s < subCount; s++) {
    let sumSq = 0;
    const start = s * subLen;
    for (let i = start; i < start + subLen; i++) {
      sumSq += voiceband[i] * voiceband[i];
    }
    const r = Math.sqrt(sumSq / subLen);
    envs.push(r);
    meanEnv += r;
  }
  meanEnv /= subCount;

  let variance = 0;
  for (const e of envs) {
    variance += (e - meanEnv) * (e - meanEnv);
  }
  const envelopeCv =
    meanEnv > 1e-6 ? Math.sqrt(variance / subCount) / meanEnv : 0;

  // 2. Peak normalized autocorrelation in horn/siren band (250 Hz - 1500 Hz)
  let energy = 0;
  const windowLen = Math.min(n, 512);
  for (let i = 0; i < windowLen; i++) {
    energy += voiceband[i] * voiceband[i];
  }
  if (energy < 1e-8) return { tonality: 0, envelopeCv };

  const minLag = Math.max(4, Math.floor(sampleRate / 1500));
  const maxLag = Math.min(Math.floor(windowLen / 2), Math.floor(sampleRate / 250));
  let peakCorr = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    const limit = windowLen - lag;
    for (let i = 0; i < limit; i++) {
      const a = voiceband[i];
      const b = voiceband[i + lag];
      dot += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    if (denom > 1e-8) {
      const corr = dot / denom;
      if (corr > peakCorr) peakCorr = corr;
    }
  }

  return { tonality: Math.max(0, Math.min(1, peakCorr)), envelopeCv };
}

export class AdaptiveSpeechVad {
  private noiseFloorRms: number;
  private readonly minSpeechProbability: number;
  private recentEnergyHistory: number[] = [];

  constructor(options?: AdaptiveSpeechVadOptions) {
    this.noiseFloorRms = options?.initialNoiseFloor ?? 0.008;
    this.minSpeechProbability = options?.minSpeechProbability ?? 0.58;
  }

  reset(initialNoiseFloor = 0.008): void {
    this.noiseFloorRms = initialNoiseFloor;
    this.recentEnergyHistory = [];
  }

  getNoiseFloor(): number {
    return this.noiseFloorRms;
  }

  /**
   * Analyzes one mono Float32 PCM frame and returns speech probability (0..1).
   * Pass `echoOutputRms` (>0 when agent speakers are active) to apply adaptive echo floor.
   */
  analyzeFrame(
    samples: Float32Array,
    sampleRate: number,
    echoOutputRms = 0
  ): VadFrameMetrics {
    const rms = computeRms(samples);
    const voiceband = extractVoiceband(samples, sampleRate);
    const voicebandRms = computeRms(voiceband);
    const voicebandRatio = rms > 1e-6 ? Math.min(1, voicebandRms / rms) : 0;

    // Normalize ZCR to 16 kHz equivalent rate
    const rawZcr = computeZeroCrossingRate(voiceband);
    const zcr16k = rawZcr * (sampleRate / 16000);

    const { tonality, envelopeCv } = computeTonalityAndModulation(
      voiceband,
      sampleRate
    );

    // Effective floor incorporates ambient street noise + speaker echo bleed
    const effectiveFloor = Math.max(
      0.01,
      this.noiseFloorRms,
      echoOutputRms * 0.34
    );
    const snrRatio = voicebandRms / effectiveFloor;

    // Track recent voiceband energy variance across the last ~6 frames (~600ms)
    this.recentEnergyHistory.push(voicebandRms);
    if (this.recentEnergyHistory.length > 6) {
      this.recentEnergyHistory.shift();
    }

    let longModulation = envelopeCv;
    if (this.recentEnergyHistory.length >= 3) {
      const avg =
        this.recentEnergyHistory.reduce((a, b) => a + b, 0) /
        this.recentEnergyHistory.length;
      if (avg > 1e-6) {
        const varSum = this.recentEnergyHistory.reduce(
          (acc, v) => acc + (v - avg) * (v - avg),
          0
        );
        longModulation = Math.max(
          envelopeCv,
          Math.sqrt(varSum / this.recentEnergyHistory.length) / avg
        );
      }
    }

    // Feature 1: SNR above adaptive floor (must clear street/traffic floor clearly)
    const snrScore = Math.max(0, Math.min(1, (snrRatio - 1.35) / 1.4));

    // Feature 2: Human voiceband concentration (rejects low traffic rumble & door thumps)
    const bandScore =
      voicebandRatio >= 0.42
        ? Math.min(1, (voicebandRatio - 0.35) / 0.35)
        : 0;

    // Feature 3: Human speech ZCR band (~0.015 .. 0.24 at 16 kHz)
    let zcrScore = 0;
    if (zcr16k >= 0.015 && zcr16k <= 0.24) {
      zcrScore = 1;
    } else if (zcr16k > 0.24 && zcr16k <= 0.34) {
      zcrScore = (0.34 - zcr16k) / 0.1;
    }

    // Feature 4: Car horn / siren penalty (very high steady tonality + flat intra-frame envelope)
    const isPureHornLike = tonality >= 0.88 && envelopeCv < 0.14;
    // Feature 5: Stationary continuous background noise (steady traffic / AC / fan across 4+ frames)
    const isStationaryBackground =
      this.recentEnergyHistory.length >= 4 &&
      longModulation < 0.08 &&
      envelopeCv < 0.14;
    const noisePenalty = isPureHornLike
      ? 0.15
      : isStationaryBackground
        ? 0.35
        : 1.0;

    const rawProbability =
      (snrScore * 0.48 + bandScore * 0.3 + zcrScore * 0.22) * noisePenalty;

    const speechProbability = Math.max(0, Math.min(1, rawProbability));
    const isLikelyHumanSpeech =
      speechProbability >= this.minSpeechProbability &&
      voicebandRms >= Math.max(0.016, effectiveFloor * 1.65);

    // Adaptive noise floor update:
    // - When not human speech (quiet room, steady traffic, horn), adapt floor smoothly
    //   so continuous street noise gets absorbed into the background floor!
    if ((!isLikelyHumanSpeech || isStationaryBackground) && echoOutputRms < 0.01) {
      const adaptRate = voicebandRms > this.noiseFloorRms ? 0.08 : 0.08;
      this.noiseFloorRms = Math.max(
        0.005,
        Math.min(0.12, this.noiseFloorRms * (1 - adaptRate) + voicebandRms * adaptRate)
      );
    }

    return {
      rms,
      voicebandRms,
      voicebandRatio,
      zeroCrossingRate: zcr16k,
      tonalityScore: tonality,
      snrRatio,
      noiseFloorRms: this.noiseFloorRms,
      speechProbability,
      isLikelyHumanSpeech,
    };
  }
}
