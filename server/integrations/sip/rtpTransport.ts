import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { AdaptiveSpeechVad } from '../../../shared/speechVad.ts';
import type { ServerWsEvent } from '../../../shared/types.ts';
import { pcm16LeBufferToFloat32, resamplePcm16 } from '../telephony/resample.ts';
import type { AudioTransport } from '../telephony/transport.ts';
import {
  decodeG711ToPcm16Le,
  encodePcm16LeToG711,
  type G711Codec,
} from './g711.ts';

export const SIP_SAMPLE_RATE = 8000;
export const AGENT_INPUT_SAMPLE_RATE = 16000;
export const AGENT_OUTPUT_SAMPLE_RATE = 24000;

/** 20 ms G.711 packet @ 8000 Hz = 160 samples = 160 bytes */
export const SIP_RTP_FRAME_MS = 20;
export const SIP_RTP_FRAME_BYTES = 160;
export const SIP_VAD_SILENCE_END_MS = 1200;

export const SIP_RTP_PORT_MIN_DEFAULT = 10000;
export const SIP_RTP_PORT_MAX_DEFAULT = 20000;
export const SIP_NAT_KEEPALIVE_MS = 500;

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_FINGERPRINT_XOR = 0x5354554e;
const DEFAULT_STUN_SERVERS: ReadonlyArray<{ host: string; port: number }> = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun1.l.google.com', port: 19302 },
];

// Standard IEEE 802.3 CRC-32 lookup table for RFC 5389 FINGERPRINT
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    crc = (CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeRemoteIpv4(host: string): string {
  const trimmed = (host || '').trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = normalizeRemoteIpv4(ip).split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val >>> 0;
}

export function computeStunMessageIntegrity(
  prefixUpToMi: Buffer,
  adjustedLengthIncludingMi: number,
  icePwd: string
): Buffer {
  const copy = Buffer.from(prefixUpToMi);
  copy.writeUInt16BE(adjustedLengthIncludingMi & 0xffff, 2);
  return crypto
    .createHmac('sha1', Buffer.from(icePwd, 'utf8'))
    .update(copy)
    .digest();
}

export function computeStunFingerprint(
  prefixUpToFp: Buffer,
  adjustedLengthIncludingFp: number
): number {
  const copy = Buffer.from(prefixUpToFp);
  copy.writeUInt16BE(adjustedLengthIncludingFp & 0xffff, 2);
  return (computeCrc32(copy) ^ STUN_FINGERPRINT_XOR) >>> 0;
}

function encodeStunAttr(attrType: number, value: Buffer): Buffer {
  const paddedLen = (value.byteLength + 3) & ~3;
  const out = Buffer.alloc(4 + paddedLen);
  out.writeUInt16BE(attrType & 0xffff, 0);
  out.writeUInt16BE(value.byteLength & 0xffff, 2);
  value.copy(out, 4);
  return out;
}

/**
 * Builds an RFC 5389 / RFC 8445 ICE STUN Binding Request with USERNAME,
 * optional USE-CANDIDATE, MESSAGE-INTEGRITY, and FINGERPRINT.
 */
export function buildStunBindingRequestWithIce(params: {
  txId: Buffer;
  username: string;
  icePwd: string;
  useCandidate?: boolean;
  includeFingerprint?: boolean;
}): Buffer {
  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0001, 0);
  header.writeUInt16BE(0, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  params.txId.copy(header, 8, 0, 12);

  const attrs: Buffer[] = [
    encodeStunAttr(0x0006, Buffer.from(params.username, 'utf8')),
  ];
  if (params.useCandidate) {
    attrs.push(encodeStunAttr(0x0025, Buffer.alloc(0)));
  }

  const beforeMi = Buffer.concat([header, ...attrs]);
  const miMsgLen = beforeMi.byteLength - 20 + 24;
  const hmac = computeStunMessageIntegrity(beforeMi, miMsgLen, params.icePwd);
  const miAttr = encodeStunAttr(0x0008, hmac);
  let full = Buffer.concat([beforeMi, miAttr]);

  if (params.includeFingerprint !== false) {
    const fpMsgLen = full.byteLength - 20 + 8;
    const fpVal = computeStunFingerprint(full, fpMsgLen);
    const fpBuf = Buffer.alloc(4);
    fpBuf.writeUInt32BE(fpVal, 0);
    full = Buffer.concat([full, encodeStunAttr(0x8028, fpBuf)]);
    full.writeUInt16BE(fpMsgLen, 2);
  } else {
    full.writeUInt16BE(miMsgLen, 2);
  }

  return full;
}

export interface StunConnectivityCheckResult {
  valid: boolean;
  useCandidate: boolean;
  reason?: string;
  responsePacket?: Buffer;
}

/**
 * Validates an incoming STUN Binding Request for ICE-lite and constructs
 * a Binding Success Response containing XOR-MAPPED-ADDRESS, MESSAGE-INTEGRITY,
 * and FINGERPRINT per RFC 5389 / RFC 8445.
 */
export function handleStunBindingRequest(params: {
  packet: Buffer;
  remoteAddress: string;
  remotePort: number;
  localIceUfrag: string;
  localIcePwd: string;
  remoteIceUfrag?: string;
}): StunConnectivityCheckResult {
  const { packet, remoteAddress, remotePort, localIceUfrag, localIcePwd, remoteIceUfrag } = params;
  if (packet.byteLength < 20) {
    return { valid: false, useCandidate: false, reason: 'packet too short' };
  }
  if (packet.readUInt16BE(0) !== 0x0001) {
    return { valid: false, useCandidate: false, reason: 'not a binding request' };
  }
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) {
    return { valid: false, useCandidate: false, reason: 'bad magic cookie' };
  }

  const msgLen = packet.readUInt16BE(2);
  const limit = 20 + msgLen;
  if (limit > packet.byteLength || msgLen % 4 !== 0) {
    return { valid: false, useCandidate: false, reason: 'malformed STUN length' };
  }

  let username = '';
  let hasUseCandidate = false;
  let miOffset = -1;
  let miValue: Buffer | null = null;
  let offset = 20;

  while (offset + 4 <= limit) {
    const attrType = packet.readUInt16BE(offset);
    const attrLen = packet.readUInt16BE(offset + 2);
    const valueOffset = offset + 4;
    if (valueOffset + attrLen > limit) {
      return { valid: false, useCandidate: false, reason: 'truncated STUN attribute' };
    }

    if (attrType === 0x0006) {
      username = packet.subarray(valueOffset, valueOffset + attrLen).toString('utf8');
    } else if (attrType === 0x0025) {
      hasUseCandidate = true;
    } else if (attrType === 0x0008 && attrLen === 20) {
      miOffset = offset;
      miValue = packet.subarray(valueOffset, valueOffset + 20);
    }

    const paddedLen = (attrLen + 3) & ~3;
    offset = valueOffset + paddedLen;
  }

  if (!username) {
    return { valid: false, useCandidate: false, reason: 'missing USERNAME attribute' };
  }
  const colonIdx = username.indexOf(':');
  const reqLocalUfrag = colonIdx >= 0 ? username.slice(0, colonIdx) : username;
  const reqRemoteUfrag = colonIdx >= 0 ? username.slice(colonIdx + 1) : '';
  if (reqLocalUfrag !== localIceUfrag) {
    return { valid: false, useCandidate: false, reason: 'local ice-ufrag mismatch' };
  }
  if (remoteIceUfrag && reqRemoteUfrag && reqRemoteUfrag !== remoteIceUfrag) {
    return { valid: false, useCandidate: false, reason: 'remote ice-ufrag mismatch' };
  }

  if (miOffset < 20 || !miValue) {
    return { valid: false, useCandidate: false, reason: 'missing MESSAGE-INTEGRITY' };
  }

  const expectedMi = computeStunMessageIntegrity(
    packet.subarray(0, miOffset),
    miOffset - 20 + 24,
    localIcePwd
  );
  if (!crypto.timingSafeEqual(expectedMi, miValue)) {
    return { valid: false, useCandidate: false, reason: 'MESSAGE-INTEGRITY mismatch' };
  }

  const ipv4Num = ipv4ToUint32(remoteAddress);
  if (ipv4Num === null) {
    return { valid: false, useCandidate: false, reason: 'non-IPv4 remote endpoint' };
  }

  const txId = packet.subarray(8, 20);
  const respHeader = Buffer.alloc(20);
  respHeader.writeUInt16BE(0x0101, 0); // Binding Success Response
  respHeader.writeUInt16BE(0, 2);
  respHeader.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(respHeader, 8, 0, 12);

  const xorAddr = Buffer.alloc(8);
  xorAddr[0] = 0x00;
  xorAddr[1] = 0x01; // IPv4
  xorAddr.writeUInt16BE((remotePort ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, 2);
  xorAddr.writeUInt32BE((ipv4Num ^ STUN_MAGIC_COOKIE) >>> 0, 4);
  const xorAddrAttr = encodeStunAttr(0x0020, xorAddr);

  const beforeMi = Buffer.concat([respHeader, xorAddrAttr]);
  const miRespLen = beforeMi.byteLength - 20 + 24;
  const respHmac = computeStunMessageIntegrity(beforeMi, miRespLen, localIcePwd);
  const miAttr = encodeStunAttr(0x0008, respHmac);

  const beforeFp = Buffer.concat([beforeMi, miAttr]);
  const fpRespLen = beforeFp.byteLength - 20 + 8;
  const fpVal = computeStunFingerprint(beforeFp, fpRespLen);
  const fpBuf = Buffer.alloc(4);
  fpBuf.writeUInt32BE(fpVal, 0);
  const fpAttr = encodeStunAttr(0x8028, fpBuf);

  const responsePacket = Buffer.concat([beforeFp, fpAttr]);
  responsePacket.writeUInt16BE(fpRespLen, 2);

  return {
    valid: true,
    useCandidate: hasUseCandidate,
    responsePacket,
  };
}

export interface RtpEndpoint {
  host: string;
  port: number;
}

export interface StunResult {
  publicIp: string;
  publicPort: number;
}

export function isLoopbackOrPrivateIp(ip: string): boolean {
  const clean = (ip || '').trim();
  if (!clean) return true;
  if (clean === '127.0.0.1' || clean === '::1' || clean === '0.0.0.0') return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  const m172 = clean.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function getLocalNonLoopbackIpv4(): string {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal && iface.address) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

export function buildStunBindingRequest(txId: Buffer): Buffer {
  const req = Buffer.alloc(20);
  req.writeUInt16BE(0x0001, 0); // Binding Request
  req.writeUInt16BE(0, 2); // Message length
  req.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(req, 8, 0, 12);
  return req;
}

export function parseStunBindingResponse(
  packet: Buffer,
  expectedTxId: Buffer
): StunResult | null {
  if (packet.byteLength < 20) return null;
  const msgType = packet.readUInt16BE(0);
  if (msgType !== 0x0101) return null; // Binding Success Response
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (!packet.subarray(8, 20).equals(expectedTxId)) return null;

  const msgLen = packet.readUInt16BE(2);
  const limit = Math.min(packet.byteLength, 20 + msgLen);
  let offset = 20;

  while (offset + 4 <= limit) {
    const attrType = packet.readUInt16BE(offset);
    const attrLen = packet.readUInt16BE(offset + 2);
    const valueOffset = offset + 4;
    if (valueOffset + attrLen > limit) break;

    // 0x0020 XOR-MAPPED-ADDRESS
    if (attrType === 0x0020 && attrLen >= 8 && packet[valueOffset + 1] === 0x01) {
      const xPort = packet.readUInt16BE(valueOffset + 2) ^ (STUN_MAGIC_COOKIE >>> 16);
      const xAddr = packet.readUInt32BE(valueOffset + 4) ^ STUN_MAGIC_COOKIE;
      const ip = [
        (xAddr >>> 24) & 0xff,
        (xAddr >>> 16) & 0xff,
        (xAddr >>> 8) & 0xff,
        xAddr & 0xff,
      ].join('.');
      return { publicIp: ip, publicPort: xPort };
    }

    // 0x0001 MAPPED-ADDRESS fallback
    if (attrType === 0x0001 && attrLen >= 8 && packet[valueOffset + 1] === 0x01) {
      const port = packet.readUInt16BE(valueOffset + 2);
      const ip = [
        packet[valueOffset + 4],
        packet[valueOffset + 5],
        packet[valueOffset + 6],
        packet[valueOffset + 7],
      ].join('.');
      return { publicIp: ip, publicPort: port };
    }

    const paddedLen = (attrLen + 3) & ~3;
    offset = valueOffset + paddedLen;
  }

  return null;
}

/**
 * Probes STUN using an existing bound UDP socket so the returned IP:port
 * reflects that exact socket's NAT mapping.
 */
export async function probeStunOnSocket(
  socket: dgram.Socket,
  timeoutMs = 350,
  servers: ReadonlyArray<{ host: string; port: number }> = DEFAULT_STUN_SERVERS
): Promise<StunResult | null> {
  for (const server of servers) {
    const res = await new Promise<StunResult | null>((resolve) => {
      const txId = crypto.randomBytes(12);
      const req = buildStunBindingRequest(txId);
      let settled = false;

      const cleanup = () => {
        socket.removeListener('message', onMessage);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      }, timeoutMs);
      timer.unref?.();

      const onMessage = (msg: Buffer) => {
        if (settled) return;
        const parsed = parseStunBindingResponse(msg, txId);
        if (!parsed) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(parsed);
      };

      socket.on('message', onMessage);
      socket.send(req, server.port, server.host, (err) => {
        if (err && !settled) {
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve(null);
        }
      });
    });
    if (res) return res;
  }
  return null;
}

export interface SipRtpAudioTransportOptions {
  callId: string;
  codec: G711Codec;
  payloadType: number;
  remoteEndpoint: RtpEndpoint;
  publicIpOverride?: string;
  enableStun?: boolean;
  rtpPortMin?: number;
  rtpPortMax?: number;
  iceUfrag?: string;
  icePwd?: string;
  remoteIceUfrag?: string;
  vadSilenceEndMs?: number;
  frameIntervalMs?: number;
  keepaliveIntervalMs?: number;
  onHangupRequested?: () => void;
}

export class SipRtpAudioTransport implements AudioTransport {
  readonly transportType = 'sip' as const;

  readonly callId: string;
  readonly codec: G711Codec;
  readonly payloadType: number;

  private socket: dgram.Socket | null = null;
  private readonly vad = new AdaptiveSpeechVad();
  private readonly vadSilenceEndMs: number;
  private readonly frameIntervalMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly rtpPortMin: number;
  private readonly rtpPortMax: number;
  private readonly iceUfrag: string;
  private readonly icePwd: string;
  private readonly remoteIceUfrag: string;
  private readonly onHangupRequested?: () => void;

  private localPort = 0;
  private advertisedIp = '127.0.0.1';
  private advertisedPort = 0;
  private remoteEndpoint: RtpEndpoint;
  private symmetricLocked = false;
  private nominatedLocked = false;
  private bound = false;
  private closed = false;

  // Outbound RTP state
  private readonly ssrc = crypto.randomBytes(4).readUInt32BE(0);
  private sequenceNumber = crypto.randomBytes(2).readUInt16BE(0);
  private rtpTimestamp = crypto.randomBytes(4).readUInt32BE(0);
  private outboundQueue: Buffer[] = [];
  private outboundQueuedBytes = 0;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private sentChunkSinceLastDrain = false;
  private nextTalkspurtMarker = true;

  // Inbound VAD state
  private callerSpeaking = false;
  private callerSilenceMs = 0;

  // AudioTransport callbacks
  private audioHandler: ((base64Pcm16k: string) => void) | null = null;
  private callerSpeechStartHandler: (() => void) | null = null;
  private callerSpeechEndHandler: (() => void) | null = null;
  private playbackDoneHandler: (() => void) | null = null;
  private endCallHandler: (() => void) | null = null;
  private closeHandler:
    | ((reason: string, info?: { code?: number; abnormal?: boolean }) => void)
    | null = null;
  private closeNotified = false;

  constructor(options: SipRtpAudioTransportOptions) {
    this.callId = options.callId;
    this.codec = options.codec;
    this.payloadType = options.payloadType;
    this.remoteEndpoint = { ...options.remoteEndpoint };
    const rawMin = Math.max(1, Math.min(65535, Math.round(options.rtpPortMin ?? SIP_RTP_PORT_MIN_DEFAULT)));
    const rawMax = Math.max(1, Math.min(65535, Math.round(options.rtpPortMax ?? SIP_RTP_PORT_MAX_DEFAULT)));
    this.rtpPortMin = Math.min(rawMin, rawMax);
    this.rtpPortMax = Math.max(rawMin, rawMax);
    this.iceUfrag = (options.iceUfrag || '').trim();
    this.icePwd = (options.icePwd || '').trim();
    this.remoteIceUfrag = (options.remoteIceUfrag || '').trim();
    this.vadSilenceEndMs = Math.max(
      0,
      options.vadSilenceEndMs ?? SIP_VAD_SILENCE_END_MS
    );
    this.frameIntervalMs = Math.max(
      5,
      options.frameIntervalMs ?? SIP_RTP_FRAME_MS
    );
    this.keepaliveIntervalMs = Math.max(
      0,
      options.keepaliveIntervalMs ?? SIP_NAT_KEEPALIVE_MS
    );
    this.onHangupRequested = options.onHangupRequested;
  }

  private async bindSocketInEvenRange(): Promise<{ socket: dgram.Socket; port: number }> {
    const firstEven =
      this.rtpPortMin % 2 === 0 ? this.rtpPortMin : this.rtpPortMin + 1;
    let lastError: Error | null = null;

    for (let port = firstEven; port <= this.rtpPortMax; port += 2) {
      if (this.closed) {
        throw new Error('RTP transport closed before socket bind completed');
      }

      const candidate = dgram.createSocket('udp4');
      try {
        await new Promise<void>((resolve, reject) => {
          const onErr = (err: Error) => {
            candidate.removeListener('listening', onListen);
            reject(err);
          };
          const onListen = () => {
            candidate.removeListener('error', onErr);
            resolve();
          };
          candidate.once('error', onErr);
          candidate.once('listening', onListen);
          candidate.bind(port, '0.0.0.0');
        });
        return { socket: candidate, port };
      } catch (err) {
        try {
          candidate.close();
        } catch {
          // Ignore close error on failed bind attempt
        }
        const errCode = (err as NodeJS.ErrnoException)?.code;
        lastError = err instanceof Error ? err : new Error(String(err));
        if (errCode === 'EADDRINUSE' || errCode === 'EACCES') {
          continue;
        }
        throw lastError;
      }
    }

    const detail = lastError ? ` (${lastError.message})` : '';
    throw new Error(
      `No available even RTP UDP port in range ${this.rtpPortMin}..${this.rtpPortMax}${detail}`
    );
  }

  async bindAndResolveMediaEndpoint(
    fallbackPublicIp?: string,
    useStun = true
  ): Promise<{
    ip: string;
    port: number;
    localIp: string;
    localPort: number;
    stunIp?: string;
    stunPort?: number;
  }> {
    if (!this.bound || !this.socket) {
      try {
        const { socket, port } = await this.bindSocketInEvenRange();
        socket.on('message', (msg, rinfo) => {
          this.handleUdpPacket(msg, rinfo);
        });
        socket.on('error', (err) => {
          if (!this.closed) {
            console.warn(`[SIP RTP ${this.callId}] UDP socket error:`, err.message);
          }
        });
        this.socket = socket;
        this.localPort = port;
        this.bound = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[SIP RTP ${this.callId}] Failed to bind RTP UDP socket in ${this.rtpPortMin}..${this.rtpPortMax}: ${msg}`
        );
        throw err;
      }
    }

    const localBindIp = getLocalNonLoopbackIpv4();
    let resolvedIp = (fallbackPublicIp || '').trim() || localBindIp;
    let resolvedPort = this.localPort;
    let stunIp: string | undefined;
    let stunPort: number | undefined;

    // If talking to a loopback test peer, keep local IP/port so local UDP does not hairpin
    const isLocalTestPeer = this.remoteEndpoint.host === '127.0.0.1';
    if (useStun && !isLocalTestPeer && this.socket) {
      const stunRes = await probeStunOnSocket(this.socket, 350);
      if (stunRes) {
        stunIp = stunRes.publicIp;
        stunPort = stunRes.publicPort;
        resolvedIp = fallbackPublicIp?.trim() || stunRes.publicIp;
        resolvedPort = stunRes.publicPort;
      }
    }

    this.advertisedIp = resolvedIp;
    this.advertisedPort = resolvedPort;
    return {
      ip: this.advertisedIp,
      port: this.advertisedPort,
      localIp: localBindIp,
      localPort: this.localPort,
      stunIp,
      stunPort,
    };
  }

  getLocalPort(): number {
    return this.localPort;
  }

  getRemoteEndpoint(): RtpEndpoint {
    return { ...this.remoteEndpoint };
  }

  /**
   * Sends an immediate G.711 comfort-silence RTP packet and starts the
   * 500 ms NAT keepalive timer while no agent audio stream is draining.
   */
  sendNatKeepaliveSilence(): void {
    if (this.closed || !this.bound) return;
    this.emitSilencePacket();
    if (this.keepaliveIntervalMs > 0 && this.keepaliveTimer === null) {
      this.keepaliveTimer = setInterval(() => {
        if (this.closed || !this.bound) {
          this.stopKeepaliveTimer();
          return;
        }
        if (this.drainTimer === null && this.outboundQueuedBytes === 0) {
          this.emitSilencePacket();
        }
      }, this.keepaliveIntervalMs);
      this.keepaliveTimer.unref?.();
    }
  }

  private emitSilencePacket(): void {
    if (this.closed || !this.bound) return;
    if (!this.remoteEndpoint.host || !this.remoteEndpoint.port) return;
    if (!net.isIPv4(this.remoteEndpoint.host)) return;
    const silenceByte = this.codec === 'PCMA' ? 0xd5 : 0xff;
    const silencePayload = Buffer.alloc(SIP_RTP_FRAME_BYTES, silenceByte);
    this.transmitRtpPacket(silencePayload, this.nextTalkspurtMarker);
    this.nextTalkspurtMarker = false;
  }

  private stopKeepaliveTimer(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private handleUdpPacket(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (this.closed || msg.byteLength < 12) return;

    const topBits = (msg[0] >> 6) & 0x03;

    // Handle ICE STUN connectivity checks (first byte 0x00..0x03, Magic Cookie 0x2112a442)
    if (
      topBits === 0 &&
      msg.byteLength >= 20 &&
      msg.readUInt32BE(4) === STUN_MAGIC_COOKIE
    ) {
      if (msg.readUInt16BE(0) === 0x0001 && this.iceUfrag && this.icePwd && this.socket) {
        const remoteIp = normalizeRemoteIpv4(rinfo.address);
        const stunCheck = handleStunBindingRequest({
          packet: msg,
          remoteAddress: remoteIp,
          remotePort: rinfo.port,
          localIceUfrag: this.iceUfrag,
          localIcePwd: this.icePwd,
          remoteIceUfrag: this.remoteIceUfrag || undefined,
        });
        if (!stunCheck.valid || !stunCheck.responsePacket) {
          console.debug(
            `[SIP RTP ${this.callId}] Ignoring STUN Binding Request with invalid ICE credentials from ${rinfo.address}:${rinfo.port} (${stunCheck.reason || 'invalid'})`
          );
          return;
        }

        if (stunCheck.useCandidate || !this.nominatedLocked) {
          if (
            this.remoteEndpoint.host !== remoteIp ||
            this.remoteEndpoint.port !== rinfo.port
          ) {
            console.info(
              `[SIP RTP ${this.callId}] ICE STUN check latched target ${this.remoteEndpoint.host}:${this.remoteEndpoint.port} -> ${remoteIp}:${rinfo.port}${stunCheck.useCandidate ? ' (USE-CANDIDATE)' : ''}`
            );
            this.remoteEndpoint = { host: remoteIp, port: rinfo.port };
          }
          this.symmetricLocked = true;
          if (stunCheck.useCandidate) {
            this.nominatedLocked = true;
          }
        }

        try {
          this.socket.send(stunCheck.responsePacket, rinfo.port, rinfo.address);
        } catch {
          // Ignore send failure during socket teardown
        }
      }
      return;
    }

    // Check RTP v2 (top two bits === 10 -> 0x80)
    if (topBits !== 2) return;

    const padding = (msg[0] & 0x20) !== 0;
    const extension = (msg[0] & 0x10) !== 0;
    const csrcCount = msg[0] & 0x0f;
    const pt = msg[1] & 0x7f;

    // Symmetric RTP NAT adaptation: latch remote media endpoint unless already ICE-nominated
    const remoteIp = normalizeRemoteIpv4(rinfo.address);
    if (
      !this.nominatedLocked &&
      (!this.symmetricLocked ||
        this.remoteEndpoint.host !== remoteIp ||
        this.remoteEndpoint.port !== rinfo.port)
    ) {
      if (
        this.remoteEndpoint.host !== remoteIp ||
        this.remoteEndpoint.port !== rinfo.port
      ) {
        console.info(
          `[SIP RTP ${this.callId}] Symmetric RTP updated target ${this.remoteEndpoint.host}:${this.remoteEndpoint.port} -> ${remoteIp}:${rinfo.port}`
        );
        this.remoteEndpoint = { host: remoteIp, port: rinfo.port };
      }
      this.symmetricLocked = true;
    }

    // Only decode the negotiated PCMA (8) or PCMU (0) payload; ignore DTMF telephone-event etc.
    if (pt !== this.payloadType) {
      return;
    }

    let headerLen = 12 + csrcCount * 4;
    if (msg.byteLength <= headerLen) return;

    if (extension) {
      if (msg.byteLength < headerLen + 4) return;
      const extWords = msg.readUInt16BE(headerLen + 2);
      headerLen += 4 + extWords * 4;
    }

    let endOffset = msg.byteLength;
    if (padding) {
      const padCount = msg[msg.byteLength - 1];
      if (padCount > 0 && msg.byteLength - padCount >= headerLen) {
        endOffset -= padCount;
      }
    }

    if (endOffset <= headerLen) return;
    const g711Payload = msg.subarray(headerLen, endOffset);
    const pcm8k = decodeG711ToPcm16Le(g711Payload, this.codec);
    if (pcm8k.byteLength < 2) return;

    this.processInboundVad(pcm8k);

    const pcm16k = resamplePcm16(pcm8k, SIP_SAMPLE_RATE, AGENT_INPUT_SAMPLE_RATE);
    if (pcm16k.byteLength > 0) {
      this.audioHandler?.(pcm16k.toString('base64'));
    }
  }

  private processInboundVad(pcm8k: Buffer): void {
    const samples = pcm16LeBufferToFloat32(pcm8k);
    if (samples.length === 0) return;

    const frameMs = (samples.length / SIP_SAMPLE_RATE) * 1000;
    const isAgentDraining =
      this.drainTimer !== null || this.outboundQueuedBytes > 0;
    const echoRef = isAgentDraining ? 0.14 : 0;

    const metrics = this.vad.analyzeFrame(samples, SIP_SAMPLE_RATE, echoRef);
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
    if (this.closed || !base64Pcm24k) return;

    const pcm24k = Buffer.from(base64Pcm24k, 'base64');
    if (pcm24k.byteLength < 2) return;

    const pcm8k = resamplePcm16(pcm24k, AGENT_OUTPUT_SAMPLE_RATE, SIP_SAMPLE_RATE);
    if (pcm8k.byteLength < 2) return;

    const encoded = encodePcm16LeToG711(pcm8k, this.codec);
    if (encoded.byteLength === 0) return;

    this.outboundQueue.push(encoded);
    this.outboundQueuedBytes += encoded.byteLength;

    if (this.drainTimer === null) {
      this.nextTalkspurtMarker = true;
      this.drainNextFrame();
      if (this.sentChunkSinceLastDrain || this.outboundQueuedBytes > 0) {
        this.drainTimer = setInterval(() => {
          this.drainNextFrame();
        }, this.frameIntervalMs);
      }
    }
  }

  private drainNextFrame(): void {
    if (this.closed) {
      this.stopDrainTimer(true);
      return;
    }

    if (this.outboundQueuedBytes === 0) {
      const shouldFireDone = this.sentChunkSinceLastDrain;
      this.stopDrainTimer(false);
      if (shouldFireDone) {
        this.playbackDoneHandler?.();
      }
      return;
    }

    const bytesToTake = Math.min(SIP_RTP_FRAME_BYTES, this.outboundQueuedBytes);
    let payload = this.dequeueBytes(bytesToTake);
    // Pad tail frame to 160 bytes with comfort silence if needed so codec cadence stays clean
    if (payload.byteLength < SIP_RTP_FRAME_BYTES) {
      const padded = Buffer.alloc(
        SIP_RTP_FRAME_BYTES,
        this.codec === 'PCMA' ? 0xd5 : 0xff
      );
      payload.copy(padded, 0);
      payload = padded;
    }

    this.transmitRtpPacket(payload, this.nextTalkspurtMarker);
    this.nextTalkspurtMarker = false;
    this.sentChunkSinceLastDrain = true;
  }

  private transmitRtpPacket(payload: Buffer, marker: boolean): void {
    if (
      this.closed ||
      !this.bound ||
      !this.socket ||
      !this.remoteEndpoint.host ||
      !this.remoteEndpoint.port ||
      !net.isIPv4(this.remoteEndpoint.host)
    ) {
      return;
    }

    const packet = Buffer.allocUnsafe(12 + payload.byteLength);
    packet[0] = 0x80; // V=2, P=0, X=0, CC=0
    packet[1] = (marker ? 0x80 : 0x00) | (this.payloadType & 0x7f);
    packet.writeUInt16BE(this.sequenceNumber & 0xffff, 2);
    packet.writeUInt32BE(this.rtpTimestamp >>> 0, 4);
    packet.writeUInt32BE(this.ssrc >>> 0, 8);
    payload.copy(packet, 12);

    this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
    this.rtpTimestamp = (this.rtpTimestamp + payload.byteLength) >>> 0;

    try {
      this.socket.send(
        packet,
        this.remoteEndpoint.port,
        this.remoteEndpoint.host
      );
    } catch {
      // Ignore send failure during socket teardown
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

  private clearOutboundAudio(): void {
    this.stopDrainTimer(true);
  }

  private stopDrainTimer(clearQueue: boolean): void {
    if (this.drainTimer !== null) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    this.sentChunkSinceLastDrain = false;
    if (clearQueue) {
      this.outboundQueue = [];
      this.outboundQueuedBytes = 0;
    }
  }

  sendEvent(event: ServerWsEvent): void {
    if (event.type === 'interrupted') {
      // Flush queued outbound RTP immediately on caller barge-in
      this.clearOutboundAudio();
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

  onClose(
    handler: (
      reason: string,
      info?: { code?: number; abnormal?: boolean }
    ) => void
  ): void {
    this.closeHandler = handler;
  }

  notifyRemoteHangup(reason = 'Caller hung up (SIP BYE)'): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.endCallHandler?.();
    this.closeHandler?.(reason, { code: 1000, abnormal: false });
    this.disposeSocket();
  }

  close(): void {
    const firstClose = !this.closed;
    if (firstClose) {
      this.onHangupRequested?.();
    }
    this.disposeSocket();
  }

  disposeSocket(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopKeepaliveTimer();
    this.stopDrainTimer(true);
    try {
      this.socket?.close();
    } catch {
      // Ignore already-closed UDP socket
    }
    this.socket = null;
  }
}
