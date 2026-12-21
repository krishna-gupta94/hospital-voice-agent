import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { SipConfig } from '../../config/env.ts';
import type { AudioTransport } from '../telephony/transport.ts';
import {
  getLocalNonLoopbackIpv4,
  isLoopbackOrPrivateIp,
  SipRtpAudioTransport,
} from './rtpTransport.ts';
import {
  buildDigestAuthorizationHeader,
  buildSdpAudioAnswer,
  ensureToTag,
  extractGrantedExpires,
  extractSipUriFromHeader,
  extractTagParam,
  extractSipTcpFrames,
  generateIceCredentials,
  getHeader,
  getHeaderValues,
  parseCseq,
  parseDigestChallenge,
  parseSdpAudioOffer,
  parseSdpIceOffer,
  parseSipMessage,
  parseViaRportAndReceived,
  serializeSipRequest,
  serializeSipResponse,
  type BuildSdpIceAnswerOptions,
  type SipMessage,
} from './sipProtocol.ts';

export interface SipCallContext {
  callId: string;
  callerUri: string;
  codec: 'PCMA' | 'PCMU';
}

export interface SipRegistrationStatus {
  enabled: boolean;
  registered: boolean;
  username: string;
  domain: string;
  transport: 'udp' | 'tcp';
  lastError: string | null;
  expiresSeconds: number;
  activeCallId: string | null;
}

export interface SipBridgeOptions {
  sipConfig: SipConfig;
  onIncomingCall: (
    transport: AudioTransport,
    context: SipCallContext
  ) => Promise<void>;
  enableStun?: boolean;
  registerIntervalOverrideMs?: number;
  keepaliveIntervalMs?: number;
  registerTimeoutMs?: number;
}

interface PendingRegisterWaiter {
  cseq: number;
  resolve: (msg: SipMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveSipDialog {
  callId: string;
  callerUri: string;
  fromHeader: string;
  toHeader: string;
  localTag: string;
  remoteTag: string;
  remoteTargetUri: string;
  routeSet: string[];
  localCseq: number;
  transport: SipRtpAudioTransport;
  inviteMsg: SipMessage;
  answered: boolean;
  ended: boolean;
  remoteSourceHost: string;
  remoteSourcePort: number;
  advertisedMediaIp?: string;
  advertisedMediaPort?: number;
  iceAnswer?: BuildSdpIceAnswerOptions | null;
}

function makeBranch(): string {
  return `z9hG4bK-${crypto.randomBytes(6).toString('hex')}`;
}

function makeTag(): string {
  return crypto.randomBytes(6).toString('hex');
}

function makeCallId(host: string): string {
  return `${crypto.randomBytes(8).toString('hex')}@${host || 'dentline'}`;
}

export class SipBridgeService {
  private readonly cfg: SipConfig;
  private readonly onIncomingCall: SipBridgeOptions['onIncomingCall'];
  private readonly enableStun: boolean;
  private readonly registerIntervalOverrideMs?: number;
  private readonly keepaliveIntervalMs: number;
  private readonly registerTimeoutMs: number;

  private udpSocket: dgram.Socket | null = null;
  private tcpSocket: net.Socket | null = null;
  private tcpReadBuffer: Buffer = Buffer.alloc(0);

  private localBindIp = '0.0.0.0';
  private localSipPort = 0;
  private advertisedIp = '127.0.0.1';
  private advertisedPort = 5060;
  private targetHost = '';
  private targetPort = 5060;

  private readonly regCallId: string;
  private readonly regLocalTag = makeTag();
  private regCseq = 1;
  private authNc = 0;

  private registered = false;
  private lastError: string | null = null;
  private grantedExpires = 300;
  private stopped = false;
  private startingCall = false;
  private activeDialog: ActiveSipDialog | null = null;

  private registerAttemptInFlight = false;
  private pendingRegister: PendingRegisterWaiter | null = null;
  private reregisterTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private backoffAttempt = 0;

  constructor(options: SipBridgeOptions) {
    this.cfg = options.sipConfig;
    this.onIncomingCall = options.onIncomingCall;
    this.enableStun = options.enableStun ?? true;
    this.registerIntervalOverrideMs = options.registerIntervalOverrideMs;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 25_000;
    this.registerTimeoutMs = options.registerTimeoutMs ?? 4_000;
    this.regCallId = makeCallId(this.cfg.domain || 'dentline');
  }

  getStatus(): SipRegistrationStatus {
    return {
      enabled: this.cfg.enabled,
      registered: this.registered,
      username: this.cfg.username,
      domain: this.cfg.domain,
      transport: this.cfg.transport,
      lastError: this.lastError,
      expiresSeconds: this.grantedExpires,
      activeCallId: this.activeDialog?.callId ?? null,
    };
  }

  async start(): Promise<void> {
    if (!this.cfg.enabled) {
      console.info(
        '[SIP] SIP bridge disabled (missing SIP_USERNAME, SIP_PASSWORD, or SIP_DOMAIN in .env).'
      );
      return;
    }

    this.stopped = false;
    await this.resolveSignalingTarget();
    this.advertisedIp =
      this.cfg.publicIp || getLocalNonLoopbackIpv4() || '127.0.0.1';

    console.info(
      `[SIP] Initializing inbound SIP bridge | user=${this.cfg.username} | domain=${this.cfg.domain} | target=${this.targetHost}:${this.targetPort} | transport=${this.cfg.transport.toUpperCase()}`
    );

    try {
      await this.openSignalingSocket();
      this.startKeepaliveTimer();
      await this.performRegisterCycle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      console.error(`[SIP] Startup connection failed (${msg}) — retrying with backoff`);
      this.scheduleBackoffRetry();
    }
  }

  private async resolveSignalingTarget(): Promise<void> {
    let host = this.cfg.proxyHost || this.cfg.domain;
    let port = this.cfg.proxyPort || this.cfg.port || 5060;

    // If no explicit SIP_PROXY was configured, try DNS SRV for standard SIP domains (like sip.linphone.org)
    if (!this.cfg.proxy && this.cfg.domain && this.cfg.domain !== '127.0.0.1') {
      const srvPrefix =
        this.cfg.transport === 'tcp' ? '_sip._tcp.' : '_sip._udp.';
      try {
        const records = await dns.resolveSrv(`${srvPrefix}${this.cfg.domain}`);
        if (records && records.length > 0) {
          records.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
          if (records[0].name) {
            host = records[0].name;
            port = records[0].port || port;
          }
        }
      } catch {
        // SRV lookup is optional; fall back silently to domain:port
      }
    }

    // Resolve hostname to IPv4 so dgram UDP / net TCP never fail on dual-stack hosts
    if (host && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      try {
        const res = await dns.lookup(host, { family: 4 });
        if (res?.address) host = res.address;
      } catch {
        // Keep hostname so OS/retry handles transient DNS errors
      }
    }

    this.targetHost = host;
    this.targetPort = port;
  }

  private async openSignalingSocket(): Promise<void> {
    this.closeSignalingSockets();

    if (this.cfg.transport === 'tcp') {
      await new Promise<void>((resolve, reject) => {
        const socket = new net.Socket();
        this.tcpSocket = socket;
        this.tcpReadBuffer = Buffer.alloc(0);
        let settled = false;

        const connectTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            socket.destroy();
            reject(
              new Error(
                `TCP connection timeout to ${this.targetHost}:${this.targetPort}`
              )
            );
          }
        }, 6_000);

        socket.once('connect', () => {
          clearTimeout(connectTimer);
          const addr = socket.address();
          if (addr && typeof addr === 'object' && 'port' in addr && typeof addr.port === 'number') {
            this.localSipPort = addr.port;
            this.advertisedPort = addr.port;
            if (!this.cfg.publicIp && typeof addr.address === 'string' && addr.address && addr.address !== '0.0.0.0') {
              this.localBindIp = addr.address;
              if (addr.address === '127.0.0.1' && this.targetHost === '127.0.0.1') {
                this.advertisedIp = '127.0.0.1';
              }
            }
          }
          settled = true;
          resolve();
        });

        socket.on('data', (chunk: Buffer) => {
          this.tcpReadBuffer = Buffer.concat([this.tcpReadBuffer, chunk]);
          const { messages, remaining } = extractSipTcpFrames(this.tcpReadBuffer);
          this.tcpReadBuffer = remaining;
          for (const msg of messages) {
            void this.handleIncomingSipMessage(
              msg,
              this.targetHost,
              this.targetPort
            );
          }
        });

        socket.on('error', (err) => {
          clearTimeout(connectTimer);
          if (!settled) {
            settled = true;
            reject(err);
            return;
          }
          if (!this.stopped) {
            this.registered = false;
            this.lastError = `TCP socket error: ${err.message}`;
            console.warn(`[SIP] ${this.lastError} — scheduling reconnect`);
            this.scheduleBackoffRetry();
          }
        });

        socket.on('close', () => {
          if (!this.stopped && settled) {
            this.registered = false;
            this.lastError = 'TCP signaling connection closed';
            console.warn('[SIP] TCP connection closed — scheduling reconnect');
            this.scheduleBackoffRetry();
          }
        });

        socket.connect(this.targetPort, this.targetHost);
      });
      return;
    }

    // UDP signaling socket
    await new Promise<void>((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.udpSocket = sock;

      const onErr = (err: Error) => {
        sock.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        sock.removeListener('error', onErr);
        const addr = sock.address();
        this.localSipPort = addr.port;
        this.advertisedPort = addr.port;
        if (this.targetHost === '127.0.0.1' && !this.cfg.publicIp) {
          this.advertisedIp = '127.0.0.1';
        }
        resolve();
      };

      sock.once('error', onErr);
      sock.once('listening', onListen);

      sock.on('message', (buf, rinfo) => {
        const text = buf.toString('utf8');
        if (!text.trim()) return; // Ignore NAT keepalive CRLFs
        const msg = parseSipMessage(buf);
        if (!msg) return;
        void this.handleIncomingSipMessage(msg, rinfo.address, rinfo.port);
      });

      sock.on('error', (err) => {
        if (!this.stopped) {
          this.registered = false;
          this.lastError = `UDP socket error: ${err.message}`;
          console.warn(`[SIP] ${this.lastError}`);
        }
      });

      sock.bind(this.cfg.localPort || 0, '0.0.0.0');
    });
  }

  private closeSignalingSockets(): void {
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // Ignore close errors
      }
      this.udpSocket = null;
    }
    if (this.tcpSocket) {
      try {
        this.tcpSocket.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.tcpSocket = null;
      this.tcpReadBuffer = Buffer.alloc(0);
    }
  }

  private async sendSipRaw(
    payload: string,
    host = this.targetHost,
    port = this.targetPort
  ): Promise<void> {
    if (this.stopped) return;
    if (this.cfg.transport === 'tcp') {
      if (!this.tcpSocket || this.tcpSocket.destroyed) {
        throw new Error('SIP TCP socket is not connected');
      }
      await new Promise<void>((resolve, reject) => {
        this.tcpSocket!.write(payload, 'utf8', (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      return;
    }

    if (!this.udpSocket) {
      throw new Error('SIP UDP socket is not bound');
    }
    const buf = Buffer.from(payload, 'utf8');
    await new Promise<void>((resolve, reject) => {
      this.udpSocket!.send(buf, port, host, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private startKeepaliveTimer(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.keepaliveIntervalMs <= 0) return;

    this.keepaliveTimer = setInterval(() => {
      if (this.stopped || !this.registered) return;
      void this.sendSipRaw('\r\n\r\n').catch(() => {
        // Re-registration / reconnect handles transport drop
      });
    }, this.keepaliveIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  private scheduleBackoffRetry(): void {
    if (this.stopped) return;
    if (this.reregisterTimer) {
      clearTimeout(this.reregisterTimer);
      this.reregisterTimer = null;
    }
    if (this.backoffTimer) return;

    const delayMs = Math.min(60_000, 2_000 * Math.pow(2, this.backoffAttempt));
    this.backoffAttempt = Math.min(this.backoffAttempt + 1, 5);
    console.info(`[SIP] Reconnecting/re-registering in ${Math.round(delayMs / 1000)}s...`);

    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null;
      if (this.stopped) return;
      void (async () => {
        try {
          if (
            (this.cfg.transport === 'tcp' &&
              (!this.tcpSocket || this.tcpSocket.destroyed)) ||
            (this.cfg.transport === 'udp' && !this.udpSocket)
          ) {
            await this.resolveSignalingTarget();
            await this.openSignalingSocket();
          }
          await this.performRegisterCycle();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = msg;
          console.error(`[SIP] Reconnect failed: ${msg}`);
          this.scheduleBackoffRetry();
        }
      })();
    }, delayMs);
    this.backoffTimer.unref?.();
  }

  private scheduleReregistration(expiresSeconds: number): void {
    if (this.reregisterTimer) {
      clearTimeout(this.reregisterTimer);
      this.reregisterTimer = null;
    }
    if (this.stopped) return;

    const delayMs =
      this.registerIntervalOverrideMs ??
      Math.max(15_000, Math.floor(expiresSeconds * 0.75) * 1000);

    this.reregisterTimer = setTimeout(() => {
      this.reregisterTimer = null;
      if (!this.stopped) {
        void this.performRegisterCycle();
      }
    }, delayMs);
    this.reregisterTimer.unref?.();
  }

  private buildRegisterRequest(params: {
    cseq: number;
    expires: number;
    authHeaderName?: 'Authorization' | 'Proxy-Authorization';
    authHeaderValue?: string;
  }): string {
    const proto = this.cfg.transport.toUpperCase();
    const protoLower = this.cfg.transport;
    const reqUri =
      this.cfg.port !== 5060 && !this.cfg.proxy
        ? `sip:${this.cfg.domain}:${this.cfg.port}`
        : `sip:${this.cfg.domain}`;
    const aor = `<sip:${this.cfg.username}@${this.cfg.domain}>`;
    const contact = `<sip:${this.cfg.username}@${this.advertisedIp}:${this.advertisedPort};transport=${protoLower}>`;

    const headers: Array<[string, string]> = [
      [
        'Via',
        `SIP/2.0/${proto} ${this.advertisedIp}:${this.advertisedPort};branch=${makeBranch()};rport`,
      ],
      ['Max-Forwards', '70'],
      ['From', `${aor};tag=${this.regLocalTag}`],
      ['To', aor],
      ['Call-ID', this.regCallId],
      ['CSeq', `${params.cseq} REGISTER`],
      ['Contact', contact],
      ['Expires', String(params.expires)],
      ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS'],
      ['User-Agent', 'DentLine-VoiceAgent/1.0'],
    ];

    if (params.authHeaderName && params.authHeaderValue) {
      headers.push([params.authHeaderName, params.authHeaderValue]);
    }

    return serializeSipRequest({
      method: 'REGISTER',
      requestUri: reqUri,
      headers,
    });
  }

  private async sendRegisterAndAwait(
    rawPayload: string,
    cseq: number
  ): Promise<SipMessage> {
    if (this.pendingRegister) {
      clearTimeout(this.pendingRegister.timer);
      this.pendingRegister.reject(new Error('Superseded by newer REGISTER'));
      this.pendingRegister = null;
    }

    return new Promise<SipMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRegister?.cseq === cseq) {
          this.pendingRegister = null;
          reject(
            new Error(
              `REGISTER timed out waiting for ${this.targetHost}:${this.targetPort}`
            )
          );
        }
      }, this.registerTimeoutMs);

      this.pendingRegister = { cseq, resolve, reject, timer };
      void this.sendSipRaw(rawPayload).catch((err) => {
        if (this.pendingRegister?.cseq === cseq) {
          clearTimeout(timer);
          this.pendingRegister = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private applyNatViaObservation(msg: SipMessage): void {
    if (this.cfg.publicIp) return;
    const via = getHeader(msg, 'via');
    if (!via) return;
    const { received, rport } = parseViaRportAndReceived(via);
    if (received && (!isLoopbackOrPrivateIp(received) || this.targetHost === '127.0.0.1')) {
      this.advertisedIp = received;
    }
    if (rport && rport > 0) {
      this.advertisedPort = rport;
    }
  }

  async performRegisterCycle(expiresOverride?: number): Promise<boolean> {
    if (this.stopped || !this.cfg.enabled) return false;
    if (this.registerAttemptInFlight) return this.registered;
    this.registerAttemptInFlight = true;

    try {
      const requestedExpires = expiresOverride ?? 300;
      const cseq1 = this.regCseq++;
      const req1 = this.buildRegisterRequest({
        cseq: cseq1,
        expires: requestedExpires,
      });

      let res = await this.sendRegisterAndAwait(req1, cseq1);
      this.applyNatViaObservation(res);

      // Handle 401 Unauthorized / 407 Proxy Authentication Required (up to 2 attempts for stale nonces)
      let authRetries = 0;
      while ((res.statusCode === 401 || res.statusCode === 407) && authRetries < 2) {
        authRetries += 1;
        const isProxyAuth = res.statusCode === 407;
        const challengeHeader = getHeader(
          res,
          isProxyAuth ? 'proxy-authenticate' : 'www-authenticate'
        );
        const challenge = parseDigestChallenge(challengeHeader);
        if (!challenge) {
          throw new Error(
            `SIP ${res.statusCode} ${res.reasonPhrase || ''} missing Digest challenge`
          );
        }

        const reqUri =
          this.cfg.port !== 5060 && !this.cfg.proxy
            ? `sip:${this.cfg.domain}:${this.cfg.port}`
            : `sip:${this.cfg.domain}`;
        this.authNc += 1;
        const authValue = buildDigestAuthorizationHeader({
          challenge,
          username: this.cfg.username,
          password: this.cfg.password,
          method: 'REGISTER',
          uri: reqUri,
          ncCount: this.authNc,
        });

        const cseqAuth = this.regCseq++;
        const reqAuth = this.buildRegisterRequest({
          cseq: cseqAuth,
          expires: requestedExpires,
          authHeaderName: isProxyAuth ? 'Proxy-Authorization' : 'Authorization',
          authHeaderValue: authValue,
        });
        res = await this.sendRegisterAndAwait(reqAuth, cseqAuth);
        this.applyNatViaObservation(res);
      }

      if (res.statusCode === 200) {
        if (requestedExpires === 0) {
          this.registered = false;
          console.info(
            `[SIP] Unregistered cleanly | user=${this.cfg.username} | domain=${this.cfg.domain}`
          );
          return true;
        }
        const granted = extractGrantedExpires(res, requestedExpires);
        this.grantedExpires = granted;
        this.registered = true;
        this.lastError = null;
        this.backoffAttempt = 0;
        console.info(
          `[SIP] Registration succeeded | user=${this.cfg.username} | domain=${this.cfg.domain} | server=${this.targetHost}:${this.targetPort} | transport=${this.cfg.transport.toUpperCase()} | expires=${granted}s | contact=${this.advertisedIp}:${this.advertisedPort}`
        );
        this.scheduleReregistration(granted);
        return true;
      }

      const reason = `${res.statusCode ?? 0} ${res.reasonPhrase || 'Unknown failure'}`.trim();
      this.registered = false;
      this.lastError = `Registration rejected: ${reason}`;
      console.error(
        `[SIP] Registration failed | user=${this.cfg.username} | domain=${this.cfg.domain} | reason=${reason}`
      );
      this.scheduleBackoffRetry();
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.registered = false;
      this.lastError = msg;
      console.error(
        `[SIP] Registration error | user=${this.cfg.username} | domain=${this.cfg.domain} | reason=${msg}`
      );
      this.scheduleBackoffRetry();
      return false;
    } finally {
      this.registerAttemptInFlight = false;
    }
  }

  private async handleIncomingSipMessage(
    msg: SipMessage,
    srcHost: string,
    srcPort: number
  ): Promise<void> {
    if (msg.kind === 'response') {
      const cseq = parseCseq(getHeader(msg, 'cseq'));
      if (
        cseq.method === 'REGISTER' &&
        this.pendingRegister &&
        this.pendingRegister.cseq === cseq.seq
      ) {
        if ((msg.statusCode ?? 0) < 200) {
          // Ignore 100 Trying provisional on REGISTER
          return;
        }
        const waiter = this.pendingRegister;
        this.pendingRegister = null;
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
      return;
    }

    const method = (msg.method || '').toUpperCase();
    switch (method) {
      case 'INVITE':
        await this.handleIncomingInvite(msg, srcHost, srcPort);
        break;
      case 'ACK':
        this.handleIncomingAck(msg);
        break;
      case 'BYE':
        await this.handleIncomingBye(msg, srcHost, srcPort);
        break;
      case 'CANCEL':
        await this.handleIncomingCancel(msg, srcHost, srcPort);
        break;
      case 'OPTIONS':
        await this.handleIncomingOptions(msg, srcHost, srcPort);
        break;
      default:
        await this.sendSimpleResponse(msg, 405, 'Method Not Allowed', srcHost, srcPort);
        break;
    }
  }

  private buildResponseHeaders(
    req: SipMessage,
    extraHeaders: Array<[string, string]> = [],
    toTag?: string
  ): Array<[string, string]> {
    const headers: Array<[string, string]> = [];
    for (const via of getHeaderValues(req, 'via')) {
      headers.push(['Via', via]);
    }
    for (const rr of getHeaderValues(req, 'record-route')) {
      headers.push(['Record-Route', rr]);
    }
    const fromHeader = getHeader(req, 'from');
    if (fromHeader) headers.push(['From', fromHeader]);
    const rawTo = getHeader(req, 'to');
    if (rawTo) {
      headers.push(['To', toTag ? ensureToTag(rawTo, toTag) : rawTo]);
    }
    const callId = getHeader(req, 'call-id');
    if (callId) headers.push(['Call-ID', callId]);
    const cseq = getHeader(req, 'cseq');
    if (cseq) headers.push(['CSeq', cseq]);
    headers.push(['User-Agent', 'DentLine-VoiceAgent/1.0']);
    headers.push(...extraHeaders);
    return headers;
  }

  private async sendSimpleResponse(
    req: SipMessage,
    statusCode: number,
    reasonPhrase: string,
    srcHost: string,
    srcPort: number,
    extraHeaders: Array<[string, string]> = [],
    toTag?: string,
    body?: string
  ): Promise<void> {
    const raw = serializeSipResponse({
      statusCode,
      reasonPhrase,
      headers: this.buildResponseHeaders(req, extraHeaders, toTag),
      body,
    });
    await this.sendSipRaw(raw, srcHost, srcPort);
  }

  private async handleIncomingOptions(
    req: SipMessage,
    srcHost: string,
    srcPort: number
  ): Promise<void> {
    await this.sendSimpleResponse(
      req,
      200,
      'OK',
      srcHost,
      srcPort,
      [
        ['Accept', 'application/sdp'],
        ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS'],
      ],
      makeTag()
    );
  }

  private async handleIncomingInvite(
    req: SipMessage,
    srcHost: string,
    srcPort: number
  ): Promise<void> {
    const callId = getHeader(req, 'call-id') || makeCallId(this.cfg.domain);
    const fromHeader = getHeader(req, 'from');
    const callerUri = extractSipUriFromHeader(fromHeader) || 'unknown';
    const localTag = makeTag();

    // Handle re-INVITE on the currently active call cleanly (return current 200 OK SDP)
    if (this.activeDialog && this.activeDialog.callId === callId) {
      const offer = parseSdpAudioOffer(req.body);
      if (offer && this.activeDialog.answered) {
        const sdp = buildSdpAudioAnswer({
          publicIp: this.activeDialog.advertisedMediaIp || this.advertisedIp,
          rtpPort:
            this.activeDialog.advertisedMediaPort ||
            this.activeDialog.transport.getLocalPort(),
          codec: this.activeDialog.transport.codec,
          payloadType: this.activeDialog.transport.payloadType,
          telephoneEventPt: offer.telephoneEventPt,
          ice: this.activeDialog.iceAnswer ?? null,
        });
        const contact = `<sip:${this.cfg.username}@${this.advertisedIp}:${this.advertisedPort};transport=${this.cfg.transport}>`;
        await this.sendSimpleResponse(
          req,
          200,
          'OK',
          srcHost,
          srcPort,
          [
            ['Contact', contact],
            ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS'],
            ['Content-Type', 'application/sdp'],
          ],
          this.activeDialog.localTag,
          sdp
        );
      }
      return;
    }

    // Send 100 Trying immediately
    await this.sendSimpleResponse(req, 100, 'Trying', srcHost, srcPort).catch(() => {});

    // Single concurrent call guard -> respond 486 Busy Here without crashing or disrupting active call
    if (this.activeDialog || this.startingCall) {
      console.info(
        `[SIP] Incoming call rejected (line busy) | callId=${callId} | from=${callerUri}`
      );
      await this.sendSimpleResponse(
        req,
        486,
        'Busy Here',
        srcHost,
        srcPort,
        [],
        localTag
      ).catch(() => {});
      return;
    }

    const offer = parseSdpAudioOffer(req.body);
    if (!offer) {
      console.warn(
        `[SIP] Rejected incoming call (no supported PCMA/PCMU SDP offer) | callId=${callId} | from=${callerUri}`
      );
      await this.sendSimpleResponse(
        req,
        488,
        'Not Acceptable Here',
        srcHost,
        srcPort,
        [],
        localTag
      ).catch(() => {});
      return;
    }

    const iceOffer = parseSdpIceOffer(req.body);
    const localIceCreds = iceOffer.isIceOffer ? generateIceCredentials() : null;

    this.startingCall = true;
    let rtpTransport: SipRtpAudioTransport | null = null;

    try {
      console.info(
        `[SIP] Incoming call | callId=${callId} | from=${callerUri} | offeredCodec=${offer.codec} (${offer.payloadType}) | remoteRtp=${offer.connectionIp}:${offer.mediaPort} | ice=${iceOffer.isIceOffer ? 'ice-lite' : 'none'}`
      );

      rtpTransport = new SipRtpAudioTransport({
        callId,
        codec: offer.codec,
        payloadType: offer.payloadType,
        remoteEndpoint: { host: offer.connectionIp, port: offer.mediaPort },
        publicIpOverride: this.cfg.publicIp || this.advertisedIp,
        rtpPortMin: this.cfg.rtpPortMin,
        rtpPortMax: this.cfg.rtpPortMax,
        iceUfrag: localIceCreds?.iceUfrag,
        icePwd: localIceCreds?.icePwd,
        remoteIceUfrag: iceOffer.remoteIceUfrag,
        onHangupRequested: () => {
          void this.handleAgentInitiatedHangup(callId);
        },
      });

      const rawTo = ensureToTag(getHeader(req, 'to'), localTag);
      const contactHeader = getHeader(req, 'contact');
      const remoteTargetUri =
        extractSipUriFromHeader(contactHeader) || callerUri;
      const routeSet = [...getHeaderValues(req, 'record-route')].reverse();

      const dialog: ActiveSipDialog = {
        callId,
        callerUri,
        fromHeader,
        toHeader: rawTo,
        localTag,
        remoteTag: extractTagParam(fromHeader),
        remoteTargetUri,
        routeSet,
        localCseq: 1,
        transport: rtpTransport,
        inviteMsg: req,
        answered: false,
        ended: false,
        remoteSourceHost: srcHost,
        remoteSourcePort: srcPort,
      };
      this.activeDialog = dialog;

      // Send 180 Ringing briefly while binding RTP + STUN probe (~50-350ms)
      await this.sendSimpleResponse(
        req,
        180,
        'Ringing',
        srcHost,
        srcPort,
        [],
        localTag
      ).catch(() => {});

      const mediaEndpoint = await rtpTransport.bindAndResolveMediaEndpoint(
        this.cfg.publicIp || this.advertisedIp,
        this.enableStun
      );

      // If caller cancelled while we were binding/STUN-probing, abort cleanly
      if (dialog.ended || this.activeDialog !== dialog) {
        rtpTransport.disposeSocket();
        return;
      }

      const iceAnswer: BuildSdpIceAnswerOptions | null = localIceCreds
        ? {
            iceUfrag: localIceCreds.iceUfrag,
            icePwd: localIceCreds.icePwd,
            hostCandidateIp: mediaEndpoint.ip,
            hostCandidatePort: mediaEndpoint.localPort,
            srflxCandidateIp: mediaEndpoint.stunIp,
            srflxCandidatePort: mediaEndpoint.stunPort,
            srflxRelAddr: mediaEndpoint.localIp,
            srflxRelPort: mediaEndpoint.localPort,
            includeBundle: iceOffer.hasBundle,
            includeRtcpMux: iceOffer.hasRtcpMux,
          }
        : null;

      dialog.advertisedMediaIp = mediaEndpoint.ip;
      dialog.advertisedMediaPort = mediaEndpoint.port;
      dialog.iceAnswer = iceAnswer;

      const sdpAnswer = buildSdpAudioAnswer({
        publicIp: mediaEndpoint.ip,
        rtpPort: mediaEndpoint.port,
        codec: offer.codec,
        payloadType: offer.payloadType,
        telephoneEventPt: offer.telephoneEventPt,
        ice: iceAnswer,
      });

      const localContact = `<sip:${this.cfg.username}@${this.advertisedIp}:${this.advertisedPort};transport=${this.cfg.transport}>`;
      await this.sendSimpleResponse(
        req,
        200,
        'OK',
        srcHost,
        srcPort,
        [
          ['Contact', localContact],
          ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS'],
          ['Content-Type', 'application/sdp'],
        ],
        localTag,
        sdpAnswer
      );
      dialog.answered = true;

      console.info(
        `[SIP] Call answered | callId=${callId} | from=${callerUri} | codec=${offer.codec}/8000 | localRtp=${mediaEndpoint.ip}:${mediaEndpoint.port} (localPort=${mediaEndpoint.localPort}) -> remoteRtp=${offer.connectionIp}:${offer.mediaPort} | ice=${iceAnswer ? 'ice-lite' : 'none'}`
      );

      // Punch NAT pinhole immediately and maintain 500 ms keepalive silence
      rtpTransport.sendNatKeepaliveSilence();

      // Start the standard VoiceAgentSession (same prompt, guards, MongoDB, Gemini Live!)
      await this.onIncomingCall(rtpTransport, {
        callId,
        callerUri,
        codec: offer.codec,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[SIP] Failed to answer/start voice session for callId=${callId}: ${msg}`
      );
      if (this.activeDialog?.callId === callId) {
        if (this.activeDialog.answered) {
          await this.sendSipBye(this.activeDialog).catch(() => {});
        } else {
          await this.sendSimpleResponse(
            req,
            500,
            'Server Internal Error',
            srcHost,
            srcPort,
            [],
            localTag
          ).catch(() => {});
        }
        this.activeDialog.ended = true;
        this.activeDialog = null;
      }
      rtpTransport?.disposeSocket();
    } finally {
      this.startingCall = false;
    }
  }

  private handleIncomingAck(req: SipMessage): void {
    const callId = getHeader(req, 'call-id');
    if (this.activeDialog && this.activeDialog.callId === callId) {
      this.activeDialog.transport.sendNatKeepaliveSilence();
    }
  }

  private async handleIncomingBye(
    req: SipMessage,
    srcHost: string,
    srcPort: number
  ): Promise<void> {
    const callId = getHeader(req, 'call-id');
    await this.sendSimpleResponse(req, 200, 'OK', srcHost, srcPort).catch(() => {});

    const dialog = this.activeDialog;
    if (!dialog || dialog.callId !== callId) {
      return;
    }
    if (dialog.ended) return;

    dialog.ended = true;
    this.activeDialog = null;
    console.info(
      `[SIP] Hangup | callId=${callId} | by=caller (received SIP BYE) | from=${dialog.callerUri}`
    );
    dialog.transport.notifyRemoteHangup('Caller hung up (SIP BYE)');
  }

  private async handleIncomingCancel(
    req: SipMessage,
    srcHost: string,
    srcPort: number
  ): Promise<void> {
    const callId = getHeader(req, 'call-id');
    await this.sendSimpleResponse(req, 200, 'OK', srcHost, srcPort).catch(() => {});

    const dialog = this.activeDialog;
    if (!dialog || dialog.callId !== callId) {
      return;
    }
    if (dialog.ended) return;

    dialog.ended = true;
    this.activeDialog = null;
    console.info(
      `[SIP] Call cancelled by caller | callId=${callId} | by=caller (received SIP CANCEL)`
    );
    await this.sendSimpleResponse(
      dialog.inviteMsg,
      487,
      'Request Terminated',
      dialog.remoteSourceHost,
      dialog.remoteSourcePort,
      [],
      dialog.localTag
    ).catch(() => {});
    dialog.transport.notifyRemoteHangup('Caller cancelled before answer (SIP CANCEL)');
  }

  private async handleAgentInitiatedHangup(callId: string): Promise<void> {
    const dialog = this.activeDialog;
    if (!dialog || dialog.callId !== callId || dialog.ended) {
      return;
    }
    dialog.ended = true;
    this.activeDialog = null;

    if (dialog.answered) {
      console.info(
        `[SIP] Hangup | callId=${callId} | by=agent (sending SIP BYE) | from=${dialog.callerUri}`
      );
      await this.sendSipBye(dialog).catch((err) => {
        console.warn(`[SIP] Failed sending BYE for callId=${callId}:`, err);
      });
    } else {
      console.info(
        `[SIP] Call ended before answer | callId=${callId} | by=agent`
      );
    }
  }

  private async sendSipBye(dialog: ActiveSipDialog): Promise<void> {
    const proto = this.cfg.transport.toUpperCase();
    const requestUri = dialog.remoteTargetUri || dialog.callerUri;
    const headers: Array<[string, string]> = [
      [
        'Via',
        `SIP/2.0/${proto} ${this.advertisedIp}:${this.advertisedPort};branch=${makeBranch()};rport`,
      ],
      ['Max-Forwards', '70'],
    ];
    for (const r of dialog.routeSet) {
      headers.push(['Route', r]);
    }
    // Note: in our UAS dialog, our local identity is `To` (with localTag) and remote caller is `From`
    headers.push(['From', dialog.toHeader]);
    headers.push(['To', dialog.fromHeader]);
    headers.push(['Call-ID', dialog.callId]);
    headers.push(['CSeq', `${dialog.localCseq++} BYE`]);
    headers.push(['User-Agent', 'DentLine-VoiceAgent/1.0']);

    const raw = serializeSipRequest({
      method: 'BYE',
      requestUri,
      headers,
    });
    await this.sendSipRaw(
      raw,
      dialog.remoteSourceHost || this.targetHost,
      dialog.remoteSourcePort || this.targetPort
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reregisterTimer) {
      clearTimeout(this.reregisterTimer);
      this.reregisterTimer = null;
    }
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.pendingRegister) {
      clearTimeout(this.pendingRegister.timer);
      this.pendingRegister.reject(new Error('SIP bridge stopping'));
      this.pendingRegister = null;
    }

    if (this.activeDialog && !this.activeDialog.ended) {
      const d = this.activeDialog;
      d.ended = true;
      this.activeDialog = null;
      if (d.answered) {
        await this.sendSipBye(d).catch(() => {});
      }
      d.transport.notifyRemoteHangup('Server shutting down');
    }

    if (this.registered && this.cfg.enabled) {
      this.stopped = false; // Allow single unregister packet send
      await Promise.race([
        this.performRegisterCycle(0).catch(() => false),
        new Promise((r) => setTimeout(r, 800)),
      ]);
      this.stopped = true;
    }

    this.registered = false;
    this.closeSignalingSockets();
  }
}
