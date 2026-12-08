/**
 * Pure TypeScript mono PCM16LE resampling & conversion utilities.
 * Zero external or native dependencies (no ffmpeg, no sox, no audio npm packages).
 */

/**
 * Resamples mono signed 16-bit little-endian PCM audio between arbitrary sample rates
 * using linear interpolation.
 *
 * - Truncates any stray trailing odd byte so Int16LE reads never throw.
 * - Returns an empty Buffer for empty/sub-sample input or invalid sample rates.
 */
export function resamplePcm16(
  input: Buffer,
  fromRate: number,
  toRate: number
): Buffer {
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    throw new RangeError(
      `Invalid sample rates for resamplePcm16: fromRate=${fromRate}, toRate=${toRate}`
    );
  }

  const inputSamples = Math.floor(input.byteLength / 2);
  if (inputSamples === 0) {
    return Buffer.alloc(0);
  }

  if (fromRate === toRate) {
    return Buffer.from(input.subarray(0, inputSamples * 2));
  }

  const ratio = fromRate / toRate;
  const outputSamples = Math.max(1, Math.round((inputSamples * toRate) / fromRate));
  const output = Buffer.allocUnsafe(outputSamples * 2);

  for (let i = 0; i < outputSamples; i++) {
    const exactIndex = i * ratio;
    const low = Math.floor(exactIndex);
    const high = Math.min(low + 1, inputSamples - 1);
    const weight = exactIndex - low;

    const lowSample = input.readInt16LE(low * 2);
    const highSample = input.readInt16LE(high * 2);
    const interpolated = lowSample + (highSample - lowSample) * weight;
    const clamped = Math.max(-32768, Math.min(32767, Math.round(interpolated)));
    output.writeInt16LE(clamped, i * 2);
  }

  return output;
}

/**
 * Converts a mono signed 16-bit little-endian PCM Buffer into normalized Float32 samples (-1..1)
 * for direct consumption by `AdaptiveSpeechVad`.
 */
export function pcm16LeBufferToFloat32(input: Buffer): Float32Array {
  const sampleCount = Math.floor(input.byteLength / 2);
  const float32 = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    float32[i] = input.readInt16LE(i * 2) / 32768;
  }
  return float32;
}
