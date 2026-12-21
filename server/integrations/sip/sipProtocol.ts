import crypto from 'node:crypto';
import type { G711Codec } from './g711.ts';

export interface SipMessage {
  kind: 'request' | 'response';
  method?: string;
  requestUri?: string;
  statusCode?: number;
  reasonPhrase?: string;
  version: string;
  headers: Map<string, string[]>;
  body: string;
}

export interface DigestChallenge {
  scheme: 'Digest';
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
  stale?: boolean;
}

export interface ParsedSdpOffer {
  connectionIp: string;
  mediaPort: number;
  codec: G711Codec;
  payloadType: number;
  telephoneEventPt: number | null;
}

export interface ParsedSdpIceOffer {
  isIceOffer: boolean;
  remoteIceUfrag: string;
  remoteIcePwd: string;
  hasBundle: boolean;
  hasRtcpMux: boolean;
}

export interface BuildSdpIceAnswerOptions {
  iceUfrag: string;
  icePwd: string;
  hostCandidateIp: string;
  hostCandidatePort: number;
  srflxCandidateIp?: string;
  srflxCandidatePort?: number;
  srflxRelAddr?: string;
  srflxRelPort?: number;
  includeBundle?: boolean;
  includeRtcpMux?: boolean;
}

const COMPACT_HEADER_MAP: Record<string, string> = {
  i: 'call-id',
  m: 'contact',
  e: 'content-encoding',
  l: 'content-length',
  c: 'content-type',
  f: 'from',
  s: 'subject',
  k: 'supported',
  t: 'to',
  v: 'via',
};

export function normalizeHeaderName(name: string): string {
  const lower = name.trim().toLowerCase();
  return COMPACT_HEADER_MAP[lower] || lower;
}

export function getHeaderValues(msg: SipMessage, name: string): string[] {
  return msg.headers.get(normalizeHeaderName(name)) ?? [];
}

export function getHeader(msg: SipMessage, name: string): string {
  const vals = getHeaderValues(msg, name);
  return vals[0] ?? '';
}

export function parseSipMessage(rawInput: string | Buffer): SipMessage | null {
  const raw = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : rawInput;
  const trimmedStart = raw.replace(/^(?:\r\n)+/, '');
  if (!trimmedStart.trim()) return null;

  const sepIdx = trimmedStart.indexOf('\r\n\r\n');
  const altSepIdx = sepIdx < 0 ? trimmedStart.indexOf('\n\n') : -1;
  const splitAt = sepIdx >= 0 ? sepIdx : altSepIdx;
  const headerPart =
    splitAt >= 0 ? trimmedStart.slice(0, splitAt) : trimmedStart;
  const bodyPart =
    splitAt >= 0
      ? trimmedStart.slice(splitAt + (sepIdx >= 0 ? 4 : 2))
      : '';

  const rawLines = headerPart.split(/\r?\n/);
  if (rawLines.length === 0) return null;

  // Unfold folded SIP header lines (RFC 3261 LWS continuation)
  const lines: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += ` ${line.trim()}`;
    } else if (line.trim().length > 0) {
      lines.push(line);
    }
  }
  if (lines.length === 0) return null;

  const startLine = lines[0].trim();
  let kind: 'request' | 'response';
  let method: string | undefined;
  let requestUri: string | undefined;
  let statusCode: number | undefined;
  let reasonPhrase: string | undefined;
  let version = 'SIP/2.0';

  if (startLine.startsWith('SIP/')) {
    kind = 'response';
    const m = startLine.match(/^(SIP\/\d+\.\d+)\s+(\d{3})(?:\s+(.*))?$/);
    if (!m) return null;
    version = m[1];
    statusCode = Number(m[2]);
    reasonPhrase = (m[3] || '').trim();
  } else {
    kind = 'request';
    const m = startLine.match(/^([A-Z]+)\s+(\S+)\s+(SIP\/\d+\.\d+)$/);
    if (!m) return null;
    method = m[1];
    requestUri = m[2];
    version = m[3];
  }

  const headers = new Map<string, string[]>();
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    const key = normalizeHeaderName(lines[i].slice(0, colon));
    const val = lines[i].slice(colon + 1).trim();
    const list = headers.get(key) ?? [];
    list.push(val);
    headers.set(key, list);
  }

  return {
    kind,
    method,
    requestUri,
    statusCode,
    reasonPhrase,
    version,
    headers,
    body: bodyPart,
  };
}

/**
 * Extracts complete SIP messages from a TCP stream Buffer, handling keepalive CRLFs,
 * split headers, and exact Content-Length framing.
 */
export function extractSipTcpFrames(incoming: Buffer): {
  messages: SipMessage[];
  remaining: Buffer;
} {
  let buf = incoming;
  const messages: SipMessage[] = [];

  while (buf.byteLength > 0) {
    // Consume leading CRLF keepalives
    while (buf.byteLength >= 2 && buf[0] === 13 && buf[1] === 10) {
      buf = buf.subarray(2);
    }
    if (buf.byteLength === 0) break;

    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd < 0) break;

    const headerBuf = buf.subarray(0, headerEnd);
    const headerText = headerBuf.toString('utf8');
    const parsedHeadersOnly = parseSipMessage(`${headerText}\r\n\r\n`);
    if (!parsedHeadersOnly) {
      // Skip malformed preamble up to next header delimiter
      buf = buf.subarray(headerEnd + 4);
      continue;
    }

    const clRaw = getHeader(parsedHeadersOnly, 'content-length');
    const contentLength = clRaw ? Math.max(0, Number.parseInt(clRaw, 10) || 0) : 0;
    const totalNeeded = headerEnd + 4 + contentLength;
    if (buf.byteLength < totalNeeded) {
      break;
    }

    const fullMsgBuf = buf.subarray(0, totalNeeded);
    const parsedFull = parseSipMessage(fullMsgBuf);
    if (parsedFull) {
      messages.push(parsedFull);
    }
    buf = buf.subarray(totalNeeded);
  }

  return { messages, remaining: buf };
}

export function serializeSipRequest(params: {
  method: string;
  requestUri: string;
  headers: Array<[string, string]>;
  body?: string;
}): string {
  const body = params.body ?? '';
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  const lines = [`${params.method} ${params.requestUri} SIP/2.0`];
  let hasContentLength = false;
  for (const [k, v] of params.headers) {
    if (k.toLowerCase() === 'content-length') hasContentLength = true;
    lines.push(`${k}: ${v}`);
  }
  if (!hasContentLength) {
    lines.push(`Content-Length: ${bodyBytes}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

export function serializeSipResponse(params: {
  statusCode: number;
  reasonPhrase: string;
  headers: Array<[string, string]>;
  body?: string;
}): string {
  const body = params.body ?? '';
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  const lines = [`SIP/2.0 ${params.statusCode} ${params.reasonPhrase}`];
  let hasContentLength = false;
  for (const [k, v] of params.headers) {
    if (k.toLowerCase() === 'content-length') hasContentLength = true;
    lines.push(`${k}: ${v}`);
  }
  if (!hasContentLength) {
    lines.push(`Content-Length: ${bodyBytes}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

export function parseCseq(cseqHeader: string): { seq: number; method: string } {
  const m = cseqHeader.trim().match(/^(\d+)\s+([A-Z]+)$/i);
  if (!m) return { seq: 1, method: '' };
  return { seq: Number(m[1]), method: m[2].toUpperCase() };
}

export function extractTagParam(headerValue: string): string {
  const m = headerValue.match(/;\s*tag=([^;\s>]+)/i);
  return m ? m[1] : '';
}

export function ensureToTag(toHeader: string, tag: string): string {
  if (/;\s*tag=/i.test(toHeader)) return toHeader;
  return `${toHeader};tag=${tag}`;
}

export function extractSipUriFromHeader(headerValue: string): string {
  const angle = headerValue.match(/<([^>]+)>/);
  if (angle) return angle[1].trim();
  const bare = headerValue.trim().split(';')[0].trim();
  return bare;
}

export function parseViaRportAndReceived(viaHeader: string): {
  received?: string;
  rport?: number;
} {
  const recMatch = viaHeader.match(/;\s*received=([^;\s]+)/i);
  const rportMatch = viaHeader.match(/;\s*rport=(\d+)/i);
  return {
    received: recMatch ? recMatch[1] : undefined,
    rport: rportMatch ? Number(rportMatch[1]) : undefined,
  };
}

export function extractGrantedExpires(
  msg: SipMessage,
  fallbackSeconds: number
): number {
  const contacts = getHeaderValues(msg, 'contact');
  for (const c of contacts) {
    const m = c.match(/;\s*expires=(\d+)/i);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) return val;
    }
  }
  const expHeader = getHeader(msg, 'expires');
  if (expHeader) {
    const val = Number.parseInt(expHeader, 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return fallbackSeconds;
}

export function parseDigestChallenge(headerValue: string): DigestChallenge | null {
  const trimmed = headerValue.trim();
  if (!/^Digest\s+/i.test(trimmed)) return null;
  const rest = trimmed.replace(/^Digest\s+/i, '');

  const params = new Map<string, string>();
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rest)) !== null) {
    const key = match[1].toLowerCase();
    const value = match[2] !== undefined ? match[2] : match[3];
    params.set(key, value);
  }

  const realm = params.get('realm') ?? '';
  const nonce = params.get('nonce') ?? '';
  if (!nonce) return null;

  return {
    scheme: 'Digest',
    realm,
    nonce,
    qop: params.get('qop'),
    opaque: params.get('opaque'),
    algorithm: params.get('algorithm'),
    stale: params.get('stale')?.toLowerCase() === 'true',
  };
}

function hashHex(algo: 'md5' | 'sha256', input: string): string {
  return crypto.createHash(algo).update(input, 'utf8').digest('hex');
}

export function buildDigestAuthorizationHeader(params: {
  challenge: DigestChallenge;
  username: string;
  password: string;
  method: string;
  uri: string;
  ncCount?: number;
  cnonce?: string;
}): string {
  const { challenge, username, password, method, uri } = params;
  const rawAlgo = (challenge.algorithm || 'MD5').trim().toUpperCase();
  const useSha256 = rawAlgo.startsWith('SHA-256');
  const hashAlgo: 'md5' | 'sha256' = useSha256 ? 'sha256' : 'md5';

  const cnonce = params.cnonce ?? crypto.randomBytes(8).toString('hex');
  const ncNum = Math.max(1, params.ncCount ?? 1);
  const nc = ncNum.toString(16).padStart(8, '0');

  let ha1 = hashHex(hashAlgo, `${username}:${challenge.realm}:${password}`);
  if (rawAlgo === 'MD5-SESS' || rawAlgo === 'SHA-256-SESS') {
    ha1 = hashHex(hashAlgo, `${ha1}:${challenge.nonce}:${cnonce}`);
  }
  const ha2 = hashHex(hashAlgo, `${method}:${uri}`);

  // Pick 'auth' if supported in qop list (could be "auth" or "auth,auth-int")
  const qopTokens = (challenge.qop || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const selectedQop = qopTokens.includes('auth') ? 'auth' : '';

  const response = selectedQop
    ? hashHex(
        hashAlgo,
        `${ha1}:${challenge.nonce}:${nc}:${cnonce}:${selectedQop}:${ha2}`
      )
    : hashHex(hashAlgo, `${ha1}:${challenge.nonce}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `algorithm=${challenge.algorithm || 'MD5'}`,
  ];

  if (selectedQop) {
    parts.push(`qop=${selectedQop}`);
    parts.push(`nc=${nc}`);
    parts.push(`cnonce="${cnonce}"`);
  }
  if (challenge.opaque !== undefined) {
    parts.push(`opaque="${challenge.opaque}"`);
  }

  return `Digest ${parts.join(', ')}`;
}

/**
 * Generates RFC 8839 / RFC 8445 compliant ICE credentials (`ice-ufrag` >= 4 chars,
 * `ice-pwd` >= 22 chars) using strictly valid `ice-char` characters `[A-Za-z0-9+/]`.
 */
export function generateIceCredentials(): { iceUfrag: string; icePwd: string } {
  return {
    iceUfrag: crypto.randomBytes(6).toString('base64'),
    icePwd: crypto.randomBytes(18).toString('base64'),
  };
}

/**
 * Extracts ICE, BUNDLE, and rtcp-mux attributes from an incoming SDP offer.
 */
export function parseSdpIceOffer(sdp: string): ParsedSdpIceOffer {
  const lines = sdp
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let inAudioSection = false;
  let seenMediaLine = false;
  let sessionIceUfrag = '';
  let sessionIcePwd = '';
  let mediaIceUfrag = '';
  let mediaIcePwd = '';
  let hasBundle = false;
  let hasRtcpMux = false;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      seenMediaLine = true;
      inAudioSection = line.startsWith('m=audio ');
      continue;
    }

    if (!seenMediaLine && /^a=group:BUNDLE\b/i.test(line)) {
      hasBundle = true;
    } else if (line.startsWith('a=ice-ufrag:')) {
      const val = line.slice('a=ice-ufrag:'.length).trim();
      if (inAudioSection) mediaIceUfrag = val;
      else if (!seenMediaLine) sessionIceUfrag = val;
    } else if (line.startsWith('a=ice-pwd:')) {
      const val = line.slice('a=ice-pwd:'.length).trim();
      if (inAudioSection) mediaIcePwd = val;
      else if (!seenMediaLine) sessionIcePwd = val;
    } else if ((inAudioSection || !seenMediaLine) && /^a=rtcp-mux\b/i.test(line)) {
      hasRtcpMux = true;
    }
  }

  const remoteIceUfrag = mediaIceUfrag || sessionIceUfrag;
  const remoteIcePwd = mediaIcePwd || sessionIcePwd;

  return {
    isIceOffer: remoteIceUfrag.length > 0,
    remoteIceUfrag,
    remoteIcePwd,
    hasBundle,
    hasRtcpMux,
  };
}

/**
 * Parses an incoming SDP offer to extract remote RTP IP, port, and supported
 * G.711 codec (PCMA = PT 8 or PCMU = PT 0).
 * Supports IPv6 session addresses (`c=IN IP6`) by falling back to IPv4 ICE candidates
 * or the IPv6 address when no `c=IN IP4` line is present.
 */
export function parseSdpAudioOffer(sdp: string): ParsedSdpOffer | null {
  const lines = sdp
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let sessionIp4 = '';
  let sessionIp6 = '';
  let mediaIp4 = '';
  let mediaIp6 = '';
  let inAudioSection = false;
  let seenMediaLine = false;
  let mediaPort = 0;
  let offeredPts: number[] = [];
  const rtpmap = new Map<number, string>();
  let bestCandidateIpv4: { ip: string; port: number; priority: number } | null = null;

  for (const line of lines) {
    if (line.startsWith('c=IN IP4 ')) {
      const ip = line.slice('c=IN IP4 '.length).split('/')[0].trim();
      if (inAudioSection) mediaIp4 = ip;
      else if (!seenMediaLine) sessionIp4 = ip;
    } else if (line.startsWith('c=IN IP6 ')) {
      const ip = line.slice('c=IN IP6 '.length).split('/')[0].trim();
      if (inAudioSection) mediaIp6 = ip;
      else if (!seenMediaLine) sessionIp6 = ip;
    } else if (line.startsWith('m=')) {
      seenMediaLine = true;
      if (line.startsWith('m=audio ')) {
        inAudioSection = true;
        const tokens = line.slice('m=audio '.length).trim().split(/\s+/);
        mediaPort = Number.parseInt(tokens[0] || '0', 10) || 0;
        // tokens[1] is proto (RTP/AVP, RTP/SAVP, UDP/TLS/RTP/SAVPF, etc.)
        offeredPts = tokens
          .slice(2)
          .map((t) => Number.parseInt(t, 10))
          .filter((n) => Number.isFinite(n));
      } else {
        inAudioSection = false;
      }
    } else if (inAudioSection && line.startsWith('a=rtpmap:')) {
      const m = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)(?:\/(\d+))?/i);
      if (m) {
        rtpmap.set(Number(m[1]), m[2].toUpperCase());
      }
    } else if (inAudioSection && line.startsWith('a=candidate:')) {
      const m = line.match(
        /^a=candidate:\S+\s+1\s+UDP\s+(\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s+typ\s+\S+/i
      );
      if (m) {
        const priority = Number.parseInt(m[1], 10) || 0;
        const ip = m[2];
        const port = Number.parseInt(m[3], 10) || 0;
        if (
          ip !== '0.0.0.0' &&
          port > 0 &&
          (!bestCandidateIpv4 || priority > bestCandidateIpv4.priority)
        ) {
          bestCandidateIpv4 = { ip, port, priority };
        }
      }
    }
  }

  const connectionIp =
    mediaIp4 || sessionIp4 || bestCandidateIpv4?.ip || mediaIp6 || sessionIp6;
  const effectivePort = mediaPort || bestCandidateIpv4?.port || 0;
  if (!connectionIp || !effectivePort || offeredPts.length === 0) {
    return null;
  }

  let selectedCodec: G711Codec | null = null;
  let selectedPt = -1;
  let telephoneEventPt: number | null = null;

  for (const pt of offeredPts) {
    const codecName = rtpmap.get(pt);
    if (codecName === 'TELEPHONE-EVENT' && telephoneEventPt === null) {
      telephoneEventPt = pt;
      continue;
    }
    if (selectedCodec === null) {
      if (pt === 8 || codecName === 'PCMA') {
        selectedCodec = 'PCMA';
        selectedPt = pt;
      } else if (pt === 0 || codecName === 'PCMU') {
        selectedCodec = 'PCMU';
        selectedPt = pt;
      }
    }
  }

  if (!selectedCodec || selectedPt < 0) {
    return null;
  }

  return {
    connectionIp,
    mediaPort: effectivePort,
    codec: selectedCodec,
    payloadType: selectedPt,
    telephoneEventPt,
  };
}

export function buildSdpAudioAnswer(params: {
  publicIp: string;
  rtpPort: number;
  codec: G711Codec;
  payloadType: number;
  telephoneEventPt?: number | null;
  sessionId?: string;
  ice?: BuildSdpIceAnswerOptions | null;
}): string {
  const sid = params.sessionId || `${Math.floor(Date.now() / 1000)}`;
  const codecName = params.codec === 'PCMA' ? 'PCMA' : 'PCMU';
  const formats =
    params.telephoneEventPt !== null && params.telephoneEventPt !== undefined
      ? `${params.payloadType} ${params.telephoneEventPt}`
      : `${params.payloadType}`;

  const lines = [
    'v=0',
    `o=dentline ${sid} ${sid} IN IP4 ${params.publicIp}`,
    's=DentLine Voice Receptionist',
    `c=IN IP4 ${params.publicIp}`,
    't=0 0',
  ];

  if (params.ice) {
    lines.push('a=ice-lite');
    if (params.ice.includeBundle) {
      lines.push('a=group:BUNDLE audio');
    }
  }

  lines.push(
    `m=audio ${params.rtpPort} RTP/AVP ${formats}`,
    `a=rtpmap:${params.payloadType} ${codecName}/8000`,
    'a=ptime:20'
  );
  if (params.telephoneEventPt !== null && params.telephoneEventPt !== undefined) {
    lines.push(`a=rtpmap:${params.telephoneEventPt} telephone-event/8000`);
    lines.push(`a=fmtp:${params.telephoneEventPt} 0-16`);
  }
  lines.push('a=sendrecv');

  if (params.ice) {
    if (params.ice.includeBundle) {
      lines.push('a=mid:0');
    }
    if (params.ice.includeRtcpMux) {
      lines.push('a=rtcp-mux');
    }
    lines.push(`a=ice-ufrag:${params.ice.iceUfrag}`);
    lines.push(`a=ice-pwd:${params.ice.icePwd}`);
    lines.push(
      `a=candidate:1 1 UDP 2130706431 ${params.ice.hostCandidateIp} ${params.ice.hostCandidatePort} typ host`
    );
    if (
      params.ice.srflxCandidateIp &&
      params.ice.srflxCandidatePort &&
      (params.ice.srflxCandidateIp !== params.ice.hostCandidateIp ||
        params.ice.srflxCandidatePort !== params.ice.hostCandidatePort ||
        (params.ice.srflxRelAddr &&
          params.ice.srflxRelAddr !== params.ice.srflxCandidateIp))
    ) {
      const raddr = params.ice.srflxRelAddr || params.ice.hostCandidateIp;
      const rport = params.ice.srflxRelPort || params.ice.hostCandidatePort;
      lines.push(
        `a=candidate:2 1 UDP 1694498815 ${params.ice.srflxCandidateIp} ${params.ice.srflxCandidatePort} typ srflx raddr ${raddr} rport ${rport}`
      );
    }
    lines.push('a=end-of-candidates');
  }

  return `${lines.join('\r\n')}\r\n`;
}
