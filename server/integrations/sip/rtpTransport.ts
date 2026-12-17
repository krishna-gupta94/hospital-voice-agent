import crypto from 'node:crypto';
import dgram from 'node:dgram';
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

const STUN_MAGIC_COOKIE = 0x2112a442;
const DEFAULT_STUN_SERVERS: ReadonlyArray<{ host: string; port: number }> = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun1.l.google.com', port: 19302 },
];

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
  vadSilenceEndMs?: number;
  frameIntervalMs?: number;
  onHangupRequested?: () => void;
}

export class SipRtpAudioTransport implements AudioTransport {
  readonly transportType = 'sip' as const;

  readonly callId: string;
  readonly codec: G711Codec;
  readonly payloadType: number;

  private readonly socket: dgram.Socket;
  private readonly vad = new AdaptiveSpeechVad();
  private readonly vadSilenceEndMs: number;
  private readonly frameIntervalMs: number;
  private readonly onHangupRequested?: () => void;

  private localPort = 0;
  private advertisedIp = '127.0.0.1';
  private advertisedPort = 0;
  private remoteEndpoint: RtpEndpoint;
  private symmetricLocked = false;
  private bound = false;
  private closed = false;

  // Outbound RTP state
  private readonly ssrc = crypto.randomBytes(4).readUInt32BE(0);
  private sequenceNumber = crypto.randomBytes(2).readUInt16BE(0);
  private rtpTimestamp = crypto.randomBytes(4).readUInt32BE(0);
  private outboundQueue: Buffer[] = [];
  private outboundQueuedBytes = 0;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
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
    this.vadSilenceEndMs = Math.max(
      0,
      options.vadSilenceEndMs ?? SIP_VAD_SILENCE_END_MS
    );
    this.frameIntervalMs = Math.max(
      5,
      options.frameIntervalMs ?? SIP_RTP_FRAME_MS
    );
    this.onHangupRequested = options.onHangupRequested;

    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (msg, rinfo) => {
      this.handleUdpPacket(msg, rinfo);
    });
    this.socket.on('error', (err) => {
      if (!this.closed) {
        console.warn(`[SIP RTP ${this.callId}] UDP socket error:`, err.message);
      }
    });
  }

  async bindAndResolveMediaEndpoint(
    fallbackPublicIp?: string,
    useStun = true
  ): Promise<{ ip: string; port: number; localPort: number }> {
    if (!this.bound) {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          this.socket.removeListener('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          this.socket.removeListener('error', onErr);
          const addr = this.socket.address();
          this.localPort = addr.port;
          this.bound = true;
          resolve();
        };
        this.socket.once('error', onErr);
        this.socket.once('listening', onListen);
        this.socket.bind(0, '0.0.0.0');
      });
    }

    let resolvedIp =
      (fallbackPublicIp || '').trim() || getLocalNonLoopbackIpv4();
    let resolvedPort = this.localPort;

    // If talking to a loopback test peer, keep local IP/port so local UDP doesn't hairpin
    const isLocalTestPeer = this.remoteEndpoint.host === '127.0.0.1';
    if (useStun && !isLocalTestPeer) {
      const stunRes = await probeStunOnSocket(this.socket, 350);
      if (stunRes) {
        resolvedIp = fallbackPublicIp?.trim() || stunRes.publicIp;
        resolvedPort = stunRes.publicPort;
      }
    }

    this.advertisedIp = resolvedIp;
    this.advertisedPort = resolvedPort;
    return {
      ip: this.advertisedIp,
      port: this.advertisedPort,
      localPort: this.localPort,
    };
  }

  getLocalPort(): number {
    return this.localPort;
  }

  getRemoteEndpoint(): RtpEndpoint {
    return { ...this.remoteEndpoint };
  }

  /**
   * Sends two tiny G.711 comfort-silence RTP packets right after 200 OK
   * to open NAT pinholes immediately in both directions.
   */
  sendNatKeepaliveSilence(): void {
    if (this.closed || !this.bound) return;
    if (!this.remoteEndpoint.host || !this.remoteEndpoint.port) return;
    const silenceByte = this.codec === 'PCMA' ? 0xd5 : 0xff;
    const silencePayload = Buffer.alloc(SIP_RTP_FRAME_BYTES, silenceByte);
    this.transmitRtpPacket(silencePayload, true);
  }

  private handleUdpPacket(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (this.closed || msg.byteLength < 12) return;

    // Check RTP v2 (top two bits === 10 -> 0x80) — ignores STUN packets (0x00) cleanly
    const version = (msg[0] >> 6) & 0x03;
    if (version !== 2) return;

    const padding = (msg[0] & 0x20) !== 0;
    const extension = (msg[0] & 0x10) !== 0;
    const csrcCount = msg[0] & 0x0f;
    const pt = msg[1] & 0x7f;

    // Symmetric RTP NAT adaptation: update remote media destination when carrier/NAT rewrites port
    if (
      !this.symmetricLocked ||
      this.remoteEndpoint.host !== rinfo.address ||
      this.remoteEndpoint.port !== rinfo.port
    ) {
      if (
        this.remoteEndpoint.host !== rinfo.address ||
        this.remoteEndpoint.port !== rinfo.port
      ) {
        console.info(
          `[SIP RTP ${this.callId}] Symmetric RTP updated target ${this.remoteEndpoint.host}:${this.remoteEndpoint.port} -> ${rinfo.address}:${rinfo.port}`
        );
        this.remoteEndpoint = { host: rinfo.address, port: rinfo.port };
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
      !this.remoteEndpoint.host ||
      !this.remoteEndpoint.port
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
    this.stopDrainTimer(true);
    try {
      this.socket.close();
    } catch {
      // Ignore already-closed UDP socket
    }
  }
}
