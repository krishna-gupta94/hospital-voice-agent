/**
 * Pure TypeScript ITU-T G.711 A-law (PCMA, PT 8) and μ-law (PCMU, PT 0)
 * 8 kHz audio encoders/decoders + PCM16LE Buffer conversions.
 * Zero external or native dependencies.
 */

export type G711Codec = 'PCMA' | 'PCMU';

const ALAW_SIGN_BIT = 0x80;
const ALAW_QUANT_MASK = 0x0f;
const ALAW_SEG_SHIFT = 4;
const ALAW_SEG_MASK = 0x70;
const ALAW_SEG_END = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];

const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;
const ULAW_SEG_END = [0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff];

function searchSegment(val: number, table: number[]): number {
  for (let i = 0; i < table.length; i += 1) {
    if (val <= table[i]) return i;
  }
  return table.length;
}

export function linearToAlawByte(pcmSample: number): number {
  let mask: number;
  let pcm = Math.max(-32768, Math.min(32767, Math.trunc(pcmSample)));

  if (pcm >= 0) {
    mask = 0xd5;
  } else {
    mask = 0x55;
    pcm = -pcm - 1;
    if (pcm < 0) pcm = 0;
  }

  // Convert 16-bit magnitude to 13-bit (>> 3) for ITU-T G.711 A-law segment lookup
  const scaled = pcm >> 3;
  const seg = searchSegment(scaled, ALAW_SEG_END);
  if (seg >= 8) {
    return (0x7f ^ mask) & 0xff;
  }
  const aval = (seg << ALAW_SEG_SHIFT) | (seg < 2 ? (scaled >> 1) & 0x0f : (scaled >> seg) & 0x0f);
  return (aval ^ mask) & 0xff;
}

export function alawByteToLinear(aVal: number): number {
  const input = (aVal & 0xff) ^ 0x55;
  let t = (input & ALAW_QUANT_MASK) << 4;
  const seg = (input & ALAW_SEG_MASK) >> ALAW_SEG_SHIFT;
  switch (seg) {
    case 0:
      t += 8;
      break;
    case 1:
      t += 0x108;
      break;
    default:
      t += 0x108;
      t <<= seg - 1;
      break;
  }
  return input & ALAW_SIGN_BIT ? t : -t;
}

export function linearToUlawByte(pcmSample: number): number {
  let pcm = Math.max(-32768, Math.min(32767, Math.trunc(pcmSample)));
  let mask: number;

  if (pcm < 0) {
    pcm = -pcm;
    mask = 0x7f;
  } else {
    mask = 0xff;
  }

  if (pcm > ULAW_CLIP) pcm = ULAW_CLIP;
  // Convert to 14-bit magnitude + bias (standard Sun/ITU G.711 reference)
  let shifted = (pcm >> 2) + (ULAW_BIAS >> 2);
  if (shifted > 0x1fff) shifted = 0x1fff;

  const seg = searchSegment(shifted, ULAW_SEG_END);
  if (seg >= 8) {
    return (0x7f ^ mask) & 0xff;
  }
  const uval = (seg << 4) | ((shifted >> (seg + 1)) & 0x0f);
  return (uval ^ mask) & 0xff;
}

export function ulawByteToLinear(uVal: number): number {
  const input = ~(uVal & 0xff) & 0xff;
  let t = ((input & 0x0f) << 3) + ULAW_BIAS;
  t <<= (input & 0x70) >> 4;
  return input & 0x80 ? ULAW_BIAS - t : t - ULAW_BIAS;
}

// Precompute decode & lookup tables for O(1) per-sample RTP performance
const ALAW_DECODE_TABLE = new Int16Array(256);
const ULAW_DECODE_TABLE = new Int16Array(256);
for (let i = 0; i < 256; i += 1) {
  ALAW_DECODE_TABLE[i] = alawByteToLinear(i);
  ULAW_DECODE_TABLE[i] = ulawByteToLinear(i);
}

/**
 * Decodes an 8 kHz G.711 (PCMA or PCMU) RTP payload Buffer into mono 16-bit LE PCM.
 */
export function decodeG711ToPcm16Le(payload: Buffer, codec: G711Codec): Buffer {
  const len = payload.byteLength;
  if (len === 0) return Buffer.alloc(0);
  const table = codec === 'PCMA' ? ALAW_DECODE_TABLE : ULAW_DECODE_TABLE;
  const out = Buffer.allocUnsafe(len * 2);
  for (let i = 0; i < len; i += 1) {
    out.writeInt16LE(table[payload[i]], i * 2);
  }
  return out;
}

/**
 * Encodes mono 16-bit LE PCM (8 kHz) into an 8 kHz G.711 (PCMA or PCMU) payload Buffer.
 */
export function encodePcm16LeToG711(pcm16Le: Buffer, codec: G711Codec): Buffer {
  const sampleCount = Math.floor(pcm16Le.byteLength / 2);
  if (sampleCount === 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(sampleCount);
  if (codec === 'PCMA') {
    for (let i = 0; i < sampleCount; i += 1) {
      out[i] = linearToAlawByte(pcm16Le.readInt16LE(i * 2));
    }
  } else {
    for (let i = 0; i < sampleCount; i += 1) {
      out[i] = linearToUlawByte(pcm16Le.readInt16LE(i * 2));
    }
  }
  return out;
}
