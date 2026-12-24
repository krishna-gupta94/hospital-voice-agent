import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { after, describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import {
  type BookingRecord,
  type BookingStatus,
  type CallLogRecord,
  type DashboardCounts,
  type DoctorRecord,
  type FollowupCallTask,
  type FollowupTaskStatus,
  type FollowupTrigger,
  type HospitalSettings,
} from '../../../shared/types.ts';
import { loadConfig, parseSipProxyTarget, type AppConfig } from '../../config/env.ts';
import {
  buildAppointmentId,
  computeDashboardCounts,
  findDoctorCode,
  formatDoctorCode,
  isFormattedAppointmentId,
  type ClinicDataStore,
  type CreateAppointmentInput,
  type CreateDoctorInput,
  type UpdateDoctorInput,
  type UpdateHospitalSettingsInput,
} from '../../db/clinicRepository.ts';
import { RealtimeSyncHub } from '../../realtime/syncHub.ts';
import { VoiceAgentSession } from '../../agent/voiceSession.ts';
import {
  decodeG711ToPcm16Le,
  encodePcm16LeToG711,
} from './g711.ts';
import {
  buildStunBindingRequest,
  buildStunBindingRequestWithIce,
  computeStunFingerprint,
  computeStunMessageIntegrity,
  parseStunBindingResponse,
  SipRtpAudioTransport,
} from './rtpTransport.ts';
import { SipBridgeService } from './sipBridge.ts';
import {
  buildDigestAuthorizationHeader,
  buildSdpAudioAnswer,
  extractSipTcpFrames,
  getHeader,
  parseDigestChallenge,
  parseSdpAudioOffer,
  parseSdpIceOffer,
  parseSipMessage,
  serializeSipRequest,
  serializeSipResponse,
  type SipMessage,
} from './sipProtocol.ts';

const TEST_NOW = new Date('2026-12-17T15:00:00+05:30');

function createBaseConfig(sipOverrides?: Partial<NonNullable<AppConfig['telephony']['sip']>>): AppConfig {
  const cfg = loadConfig({
    NODE_ENV: 'test',
    GEMINI_API_KEY: 'test-sip-key',
    SIP_USERNAME: sipOverrides?.username ?? '',
    SIP_PASSWORD: sipOverrides?.password ?? '',
    SIP_DOMAIN: sipOverrides?.domain ?? '',
    SIP_PROXY: sipOverrides?.proxy ?? '',
    SIP_PORT: String(sipOverrides?.port ?? 5060),
    SIP_TRANSPORT: sipOverrides?.transport ?? 'udp',
    SIP_PUBLIC_IP: sipOverrides?.publicIp ?? '127.0.0.1',
    SIP_RTP_PORT_MIN: String(sipOverrides?.rtpPortMin ?? 10000),
    SIP_RTP_PORT_MAX: String(sipOverrides?.rtpPortMax ?? 20000),
  });
  if (sipOverrides && cfg.telephony.sip) {
    Object.assign(cfg.telephony.sip, sipOverrides);
  }
  return cfg;
}

function createInMemoryStore(): {
  repo: ClinicDataStore;
  bookings: BookingRecord[];
  callLogs: CallLogRecord[];
  settings: HospitalSettings;
} {
  const settings: HospitalSettings = {
    hospital_name: 'ENOVA HOSPITAL',
    hospital_type: 'hospital',
    services: ['General Physician', 'Dentist'],
    clinic_timings: 'Mon-Sun 9:00 AM - 9:00 PM',
    address: 'Bareilly',
    human_callback_number: '+91 9876500000',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 15,
    updated_at: TEST_NOW.toISOString(),
  };

  const doctors: DoctorRecord[] = [
    {
      id: 'DOC-1',
      code: '01',
      doctor_name: 'Dr. Meera Deshmukh',
      specializations_text: 'General Physician — fever, cold',
      specialization_tags: ['general', 'fever', 'cold'],
      consultation_days: 'Mon-Sun',
      consultation_timings: '10:00 AM - 8:00 PM',
      consultation_fee: '₹500',
      active: true,
      created_at: TEST_NOW.toISOString(),
      updated_at: TEST_NOW.toISOString(),
    },
  ];
  const bookings: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];
  const followups: FollowupCallTask[] = [];
  const daySeq = new Map<string, number>();

  const repo: ClinicDataStore = {
    async getSettings() {
      return { ...settings };
    },
    async updateSettings(input: UpdateHospitalSettingsInput) {
      return { ...settings, ...input };
    },
    async listDoctors(opts) {
      return (opts?.activeOnly ? doctors.filter((d) => d.active) : doctors).map((d) => ({ ...d }));
    },
    async getDoctorById(id) {
      return doctors.find((d) => d.id === id) ?? null;
    },
    async createDoctor(input: CreateDoctorInput) {
      const code = formatDoctorCode(doctors.length + 1);
      const doc: DoctorRecord = {
        id: `DOC-${code}`,
        code,
        doctor_name: input.doctor_name,
        specializations_text: input.specializations_text ?? '',
        specialization_tags: input.specialization_tags ?? [],
        consultation_days: input.consultation_days,
        consultation_timings: input.consultation_timings,
        consultation_fee: input.consultation_fee ?? null,
        active: input.active ?? true,
        created_at: TEST_NOW.toISOString(),
        updated_at: TEST_NOW.toISOString(),
      };
      doctors.push(doc);
      return doc;
    },
    async updateDoctor(_id: string, _input: UpdateDoctorInput) {
      return null;
    },
    async deleteDoctor() {
      return false;
    },
    async findDoctorsForProblem() {
      return doctors;
    },
    async findDoctorByName(name) {
      return doctors.find((d) => d.doctor_name.toLowerCase().includes(name.toLowerCase())) ?? null;
    },
    async listAppointments() {
      return bookings.map((b) => ({ ...b }));
    },
    async getAppointmentById(id) {
      return bookings.find((b) => b.id === id) ?? null;
    },
    async findAppointments(query) {
      return bookings.filter((b) => (query.id ? b.id === query.id : true));
    },
    async checkSlotConflict() {
      return null;
    },
    async createAppointment(input: CreateAppointmentInput) {
      const nextSeq = (daySeq.get(input.appointment_date) ?? 0) + 1;
      daySeq.set(input.appointment_date, nextSeq);
      const code = findDoctorCode(doctors, input.doctor_name ?? '');
      const id =
        input.id && isFormattedAppointmentId(input.id)
          ? input.id
          : buildAppointmentId(input.appointment_date, code, nextSeq);
      const rec: BookingRecord = {
        id,
        patient_name: input.patient_name,
        age: input.age ?? null,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name ?? '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source ?? 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        full_transcript: input.full_transcript ?? [],
        created_at: TEST_NOW.toISOString(),
        updated_at: TEST_NOW.toISOString(),
      };
      bookings.push(rec);
      return { booking: rec };
    },
    async rescheduleAppointment(id, input) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return { notFound: true };
      found.appointment_date = input.new_date;
      found.appointment_time = input.new_time;
      return { booking: found };
    },
    async updateAppointmentStatus(id, status: BookingStatus) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.status = status;
      return found;
    },
    async updateAppointmentFields(id, updates) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      Object.assign(found, updates);
      return found;
    },
    async cancelAppointment(id) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.status = 'cancelled';
      return found;
    },
    async saveNoShowReason(id, reason) {
      const found = bookings.find((b) => b.id === id);
      if (!found) return null;
      found.no_show_reason = reason;
      return found;
    },
    async getDashboardCounts(): Promise<DashboardCounts> {
      return computeDashboardCounts(bookings, '2026-12-17');
    },
    async listFollowups() {
      return followups;
    },
    async getFollowupById(id) {
      return followups.find((f) => f.id === id) ?? null;
    },
    async enqueueFollowup(appointmentId: string, trigger: FollowupTrigger) {
      const task: FollowupCallTask = {
        id: `FUP-${followups.length + 1}`,
        appointment_id: appointmentId,
        patient_name: 'Caller',
        patient_phone: '9876543210',
        appointment_date: '2026-12-18',
        appointment_time: '10:00 AM',
        service_or_problem: 'General',
        doctor_name: 'Dr. Meera Deshmukh',
        trigger,
        status: 'queued',
        no_show_reason: null,
        created_at: TEST_NOW.toISOString(),
        completed_at: null,
      };
      followups.push(task);
      return { task };
    },
    async updateFollowupStatus(id, status: FollowupTaskStatus) {
      const task = followups.find((f) => f.id === id);
      if (!task) return null;
      task.status = status;
      return task;
    },
    async countAppointments() {
      return bookings.length;
    },
    async upsertActiveCallLog(log: CallLogRecord) {
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async saveCallLog(log: CallLogRecord) {
      const idx = callLogs.findIndex((l) => l.session_id === log.session_id);
      if (idx >= 0) callLogs[idx] = { ...log };
      else callLogs.unshift({ ...log });
    },
    async listCallLogs() {
      return callLogs.map((l) => ({ ...l }));
    },
  };

  return { repo, bookings, callLogs, settings };
}

function makeFakePcm24kBase64(durationMs = 40): string {
  const samples = Math.round((24000 * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 6000), i * 2);
  }
  return buf.toString('base64');
}

function md5Hex(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function verifyDigestAuth(
  authHeader: string,
  username: string,
  password: string,
  realm: string,
  nonce: string,
  method: string,
  uri: string
): boolean {
  const m = authHeader.match(/response="([^"]+)"/i);
  const ncMatch = authHeader.match(/nc=([0-9a-fA-F]+)/i);
  const cnonceMatch = authHeader.match(/cnonce="([^"]+)"/i);
  const qopMatch = authHeader.match(/qop=([^,\s]+)/i);
  if (!m) return false;
  const ha1 = md5Hex(`${username}:${realm}:${password}`);
  const ha2 = md5Hex(`${method}:${uri}`);
  const expected = qopMatch
    ? md5Hex(`${ha1}:${nonce}:${ncMatch?.[1] ?? '00000001'}:${cnonceMatch?.[1] ?? ''}:${qopMatch[1]}:${ha2}`)
    : md5Hex(`${ha1}:${nonce}:${ha2}`);
  return m[1] === expected;
}

describe('Inbound SIP Bridge (Linphone / BSNL WINGS)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('parses SIP env vars for Linphone and BSNL proxy:port, and disables cleanly when missing', async () => {
    const disabledCfg = loadConfig({});
    assert.equal(disabledCfg.telephony.sip?.enabled, false);
    assert.equal(disabledCfg.telephony.sip?.port, 5060);
    assert.equal(disabledCfg.telephony.sip?.transport, 'udp');

    // Should start & stop smoothly without throwing when SIP env is unset
    const disabledBridge = new SipBridgeService({
      sipConfig: disabledCfg.telephony.sip!,
      onIncomingCall: async () => {},
    });
    await disabledBridge.start();
    assert.equal(disabledBridge.getStatus().enabled, false);
    assert.equal(disabledBridge.getStatus().registered, false);
    await disabledBridge.stop();

    // Linphone config
    const linphoneCfg = loadConfig({
      SIP_USERNAME: 'dentline_test',
      SIP_PASSWORD: 'super-secret-password',
      SIP_DOMAIN: 'sip.linphone.org',
    });
    assert.equal(linphoneCfg.telephony.sip?.enabled, true);
    assert.equal(linphoneCfg.telephony.sip?.proxyHost, 'sip.linphone.org');
    assert.equal(linphoneCfg.telephony.sip?.proxyPort, 5060);

    // BSNL WINGS config (+91 number, circle domain, proxy on port 80, TCP)
    const bsnlCfg = loadConfig({
      SIP_USERNAME: '+919876543210',
      SIP_PASSWORD: 'bsnl-secret-password',
      SIP_DOMAIN: 'up.wings.bsnl.in',
      SIP_PROXY: '10.11.12.13:80',
      SIP_TRANSPORT: 'tcp',
    });
    assert.equal(bsnlCfg.telephony.sip?.enabled, true);
    assert.equal(bsnlCfg.telephony.sip?.username, '+919876543210');
    assert.equal(bsnlCfg.telephony.sip?.domain, 'up.wings.bsnl.in');
    assert.equal(bsnlCfg.telephony.sip?.proxyHost, '10.11.12.13');
    assert.equal(bsnlCfg.telephony.sip?.proxyPort, 80);
    assert.equal(bsnlCfg.telephony.sip?.transport, 'tcp');

    assert.deepEqual(parseSipProxyTarget('sip:202.1.2.3:80;lr', 'bsnl.in', 5060), {
      host: '202.1.2.3',
      port: 80,
    });
  });

  it('encodes & decodes 8 kHz G.711 PCMA and PCMU audio accurately', () => {
    const pcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i += 1) {
      pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 500 * i) / 8000) * 12000), i * 2);
    }

    for (const codec of ['PCMA', 'PCMU'] as const) {
      const encoded = encodePcm16LeToG711(pcm, codec);
      assert.equal(encoded.byteLength, 160);
      const decoded = decodeG711ToPcm16Le(encoded, codec);
      assert.equal(decoded.byteLength, 320);

      let maxDiff = 0;
      for (let i = 0; i < 160; i += 1) {
        const diff = Math.abs(pcm.readInt16LE(i * 2) - decoded.readInt16LE(i * 2));
        if (diff > maxDiff) maxDiff = diff;
      }
      assert.ok(maxDiff < 900, `${codec} quantization error too high: ${maxDiff}`);
    }
  });

  it('parses Digest auth challenges, TCP SIP frames, STUN XOR-MAPPED-ADDRESS, and SDP PCMA/PCMU offers', () => {
    const challenge = parseDigestChallenge(
      'Digest realm="sip.linphone.org", nonce="abc123", qop="auth", opaque="op1", algorithm=MD5'
    );
    assert.ok(challenge);
    const auth = buildDigestAuthorizationHeader({
      challenge,
      username: 'alice',
      password: 'secret',
      method: 'REGISTER',
      uri: 'sip:sip.linphone.org',
      ncCount: 1,
      cnonce: 'deadbeef',
    });
    assert.equal(
      verifyDigestAuth(
        auth,
        'alice',
        'secret',
        'sip.linphone.org',
        'abc123',
        'REGISTER',
        'sip:sip.linphone.org'
      ),
      true
    );

    // TCP split frames + CRLF keepalive
    const req1 = serializeSipRequest({
      method: 'OPTIONS',
      requestUri: 'sip:alice@127.0.0.1',
      headers: [
        ['Via', 'SIP/2.0/TCP 127.0.0.1:5060;branch=z9hG4bK-1'],
        ['From', '<sip:bob@127.0.0.1>;tag=1'],
        ['To', '<sip:alice@127.0.0.1>'],
        ['Call-ID', 'opt-1'],
        ['CSeq', '1 OPTIONS'],
      ],
    });
    const req2 = serializeSipRequest({
      method: 'BYE',
      requestUri: 'sip:alice@127.0.0.1',
      headers: [
        ['Via', 'SIP/2.0/TCP 127.0.0.1:5060;branch=z9hG4bK-2'],
        ['From', '<sip:bob@127.0.0.1>;tag=1'],
        ['To', '<sip:alice@127.0.0.1>;tag=2'],
        ['Call-ID', 'call-1'],
        ['CSeq', '2 BYE'],
      ],
    });
    const streamBuf = Buffer.from(`\r\n\r\n${req1}${req2}`, 'utf8');
    const splitA = extractSipTcpFrames(streamBuf.subarray(0, streamBuf.byteLength - 10));
    assert.equal(splitA.messages.length, 1);
    assert.equal(splitA.messages[0].method, 'OPTIONS');
    const splitB = extractSipTcpFrames(
      Buffer.concat([splitA.remaining, streamBuf.subarray(streamBuf.byteLength - 10)])
    );
    assert.equal(splitB.messages.length, 1);
    assert.equal(splitB.messages[0].method, 'BYE');

    // STUN XOR-MAPPED-ADDRESS (198.51.100.42:41234)
    const txId = crypto.randomBytes(12);
    void buildStunBindingRequest(txId);
    const stunResp = Buffer.alloc(32);
    stunResp.writeUInt16BE(0x0101, 0);
    stunResp.writeUInt16BE(12, 2);
    stunResp.writeUInt32BE(0x2112a442, 4);
    txId.copy(stunResp, 8, 0, 12);
    stunResp.writeUInt16BE(0x0020, 20);
    stunResp.writeUInt16BE(8, 22);
    stunResp[24] = 0;
    stunResp[25] = 0x01;
    stunResp.writeUInt16BE(41234 ^ 0x2112, 26);
    const ipInt = ((198 << 24) | (51 << 16) | (100 << 8) | 42) >>> 0;
    stunResp.writeUInt32BE((ipInt ^ 0x2112a442) >>> 0, 28);
    assert.deepEqual(parseStunBindingResponse(stunResp, txId), {
      publicIp: '198.51.100.42',
      publicPort: 41234,
    });

    // SDP offer/answer negotiation
    const offer = parseSdpAudioOffer(
      [
        'v=0',
        'o=- 1 1 IN IP4 203.0.113.5',
        's=Linphone',
        'c=IN IP4 203.0.113.5',
        't=0 0',
        'm=audio 7078 RTP/AVP 8 0 101',
        'a=rtpmap:8 PCMA/8000',
        'a=rtpmap:0 PCMU/8000',
        'a=rtpmap:101 telephone-event/8000',
      ].join('\r\n')
    );
    assert.deepEqual(offer, {
      connectionIp: '203.0.113.5',
      mediaPort: 7078,
      codec: 'PCMA',
      payloadType: 8,
      telephoneEventPt: 101,
    });
    const ans = buildSdpAudioAnswer({
      publicIp: '198.51.100.42',
      rtpPort: 41234,
      codec: 'PCMA',
      payloadType: 8,
      telephoneEventPt: 101,
    });
    assert.match(ans, /c=IN IP4 198\.51\.100\.42/);
    assert.match(ans, /m=audio 41234 RTP\/AVP 8 101/);
  });

  it('registers over UDP with Digest auth, re-registers, answers INVITE, rejects 2nd call with 486 Busy, streams PCMA RTP both ways, saves sip_call booking, and handles agent & caller BYE', async () => {
    const { repo, bookings, callLogs, settings } = createInMemoryStore();
    const syncHub = new RealtimeSyncHub();

    // Mock SIP Registrar + Caller UAC on 127.0.0.1 UDP
    const serverSock = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => serverSock.bind(0, '127.0.0.1', resolve));
    const registrarPort = serverSock.address().port;
    cleanups.push(async () => {
      try { serverSock.close(); } catch {}
    });

    const callerRtpSock = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => callerRtpSock.bind(0, '127.0.0.1', resolve));
    const callerRtpPort = callerRtpSock.address().port;
    cleanups.push(async () => {
      try { callerRtpSock.close(); } catch {}
    });

    const receivedRtpPackets: Buffer[] = [];
    callerRtpSock.on('message', (pkt) => receivedRtpPackets.push(pkt));

    let bridgePeer: { address: string; port: number } | null = null;
    let bridgeContactUri = '';
    let registerSuccessCount = 0;
    let receivedByeFromAgent = false;
    const responsesByCallId = new Map<string, SipMessage[]>();
    let resolveNextRegister200: (() => void) | null = null;

    const NONCE = 'linphone-nonce-1';
    serverSock.on('message', (buf, rinfo) => {
      const msg = parseSipMessage(buf);
      if (!msg) return;
      if (msg.kind === 'response') {
        const cid = getHeader(msg, 'call-id');
        const list = responsesByCallId.get(cid) ?? [];
        list.push(msg);
        responsesByCallId.set(cid, list);
        return;
      }

      const method = (msg.method || '').toUpperCase();
      if (method === 'REGISTER') {
        const authHdr = getHeader(msg, 'authorization');
        if (
          !authHdr ||
          !verifyDigestAuth(
            authHdr,
            'bridge_user',
            'secret_pass_never_logged',
            'sip.linphone.org',
            NONCE,
            'REGISTER',
            msg.requestUri || 'sip:sip.linphone.org'
          )
        ) {
          const challengeResp = serializeSipResponse({
            statusCode: 401,
            reasonPhrase: 'Unauthorized',
            headers: [
              ['Via', `${getHeader(msg, 'via')};received=${rinfo.address};rport=${rinfo.port}`],
              ['From', getHeader(msg, 'from')],
              ['To', `${getHeader(msg, 'to')};tag=srv1`],
              ['Call-ID', getHeader(msg, 'call-id')],
              ['CSeq', getHeader(msg, 'cseq')],
              ['WWW-Authenticate', `Digest realm="sip.linphone.org", nonce="${NONCE}", qop="auth", algorithm=MD5`],
            ],
          });
          serverSock.send(challengeResp, rinfo.port, rinfo.address);
          return;
        }

        bridgePeer = { address: rinfo.address, port: rinfo.port };
        bridgeContactUri = getHeader(msg, 'contact');
        const exp = Number.parseInt(getHeader(msg, 'expires') || '300', 10);
        if (exp > 0) registerSuccessCount += 1;
        const okResp = serializeSipResponse({
          statusCode: 200,
          reasonPhrase: 'OK',
          headers: [
            ['Via', `${getHeader(msg, 'via')};received=${rinfo.address};rport=${rinfo.port}`],
            ['From', getHeader(msg, 'from')],
            ['To', `${getHeader(msg, 'to')};tag=srv1`],
            ['Call-ID', getHeader(msg, 'call-id')],
            ['CSeq', getHeader(msg, 'cseq')],
            ['Contact', `${bridgeContactUri};expires=${exp}`],
            ['Expires', String(exp)],
          ],
        });
        serverSock.send(okResp, rinfo.port, rinfo.address);
        if (exp > 0) {
          resolveNextRegister200?.();
          resolveNextRegister200 = null;
        }
      } else if (method === 'BYE') {
        receivedByeFromAgent = true;
        const okBye = serializeSipResponse({
          statusCode: 200,
          reasonPhrase: 'OK',
          headers: [
            ['Via', getHeader(msg, 'via')],
            ['From', getHeader(msg, 'from')],
            ['To', getHeader(msg, 'to')],
            ['Call-ID', getHeader(msg, 'call-id')],
            ['CSeq', getHeader(msg, 'cseq')],
          ],
        });
        serverSock.send(okBye, rinfo.port, rinfo.address);
      }
    });

    const cfg = createBaseConfig({
      enabled: true,
      username: 'bridge_user',
      password: 'secret_pass_never_logged',
      domain: 'sip.linphone.org',
      proxy: `127.0.0.1:${registrarPort}`,
      proxyHost: '127.0.0.1',
      proxyPort: registrarPort,
      port: registrarPort,
      transport: 'udp',
      publicIp: '127.0.0.1',
    });

    const liveMsgRef: { fn: ((m: LiveServerMessage) => void) | null } = { fn: null };
    const inboundAudioChunks: string[] = [];
    const sessions: VoiceAgentSession[] = [];
    const fakeOutAudio = makeFakePcm24kBase64(40);

    const bridge = new SipBridgeService({
      sipConfig: cfg.telephony.sip!,
      enableStun: false,
      registerIntervalOverrideMs: 120,
      keepaliveIntervalMs: 0,
      onIncomingCall: async (transport) => {
        const session = new VoiceAgentSession({
          transport,
          repo,
          syncHook: {
            name: 'noop',
            onBookingCreated: async () => {},
            onBookingRescheduled: async () => {},
            onBookingCancelled: async () => {},
          },
          syncHub,
          config: cfg,
          settings,
          now: TEST_NOW,
          callerSettleMs: 1,
          liveConnectFn: async (params) => {
            liveMsgRef.fn = params.callbacks?.onmessage ?? null;
            params.callbacks?.onopen?.();
            setImmediate(() => {
              liveMsgRef.fn?.({ setupComplete: {} } as LiveServerMessage);
            });
            return {
              sendRealtimeInput: (inp: { audio?: { data?: string }; media?: { data?: string } }) => {
                const payload = inp?.audio?.data ?? inp?.media?.data;
                if (payload) inboundAudioChunks.push(payload);
              },
              sendClientContent: () => {},
              sendToolResponse: () => {},
              close: () => {},
            } as unknown as Session;
          },
        });
        sessions.push(session);
        await session.start();
      },
    });
    cleanups.push(async () => bridge.stop());

    const regPromise = new Promise<void>((resolve) => {
      resolveNextRegister200 = resolve;
    });
    await bridge.start();
    await regPromise;
    assert.equal(bridge.getStatus().registered, true);

    // Wait for automatic keep-alive re-registration to fire at least once
    await new Promise((r) => setTimeout(r, 170));
    assert.ok(registerSuccessCount >= 2, `Expected re-registration, got ${registerSuccessCount}`);

    // Caller UAC sends INVITE #1 with PCMA SDP
    const peer = bridgePeer as { address: string; port: number } | null;
    assert.ok(peer);
    const call1Id = 'sip-call-1@127.0.0.1';
    const invite1 = serializeSipRequest({
      method: 'INVITE',
      requestUri: `sip:bridge_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-inv1`],
        ['Max-Forwards', '70'],
        ['From', '"Caller One" <sip:caller1@sip.linphone.org>;tag=c1tag'],
        ['To', '<sip:bridge_user@sip.linphone.org>'],
        ['Call-ID', call1Id],
        ['CSeq', '1 INVITE'],
        ['Contact', `<sip:caller1@127.0.0.1:${registrarPort}>`],
        ['Content-Type', 'application/sdp'],
      ],
      body: [
        'v=0',
        'o=- 1 1 IN IP4 127.0.0.1',
        's=LinphoneCall',
        'c=IN IP4 127.0.0.1',
        't=0 0',
        `m=audio ${callerRtpPort} RTP/AVP 8 101`,
        'a=rtpmap:8 PCMA/8000',
        'a=rtpmap:101 telephone-event/8000',
      ].join('\r\n'),
    });
    serverSock.send(invite1, peer.port, peer.address);

    // Wait for 200 OK with SDP
    let ok200: SipMessage | undefined;
    for (let i = 0; i < 60; i += 1) {
      ok200 = responsesByCallId.get(call1Id)?.find((m) => m.statusCode === 200);
      if (ok200) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(ok200, 'Expected 200 OK for INVITE #1');
    const answerOffer = parseSdpAudioOffer(ok200!.body);
    assert.ok(answerOffer);
    assert.equal(answerOffer!.codec, 'PCMA');

    // Send ACK
    const ack1 = serializeSipRequest({
      method: 'ACK',
      requestUri: `sip:bridge_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-ack1`],
        ['From', '"Caller One" <sip:caller1@sip.linphone.org>;tag=c1tag'],
        ['To', getHeader(ok200!, 'to')],
        ['Call-ID', call1Id],
        ['CSeq', '1 ACK'],
      ],
    });
    serverSock.send(ack1, peer.port, peer.address);

    // Simultaneous Call #2 must get 486 Busy Here without disturbing Call #1
    const call2Id = 'sip-call-2-busy@127.0.0.1';
    const invite2 = serializeSipRequest({
      method: 'INVITE',
      requestUri: `sip:bridge_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-inv2`],
        ['From', '"Caller Two" <sip:caller2@sip.linphone.org>;tag=c2tag'],
        ['To', '<sip:bridge_user@sip.linphone.org>'],
        ['Call-ID', call2Id],
        ['CSeq', '1 INVITE'],
        ['Content-Type', 'application/sdp'],
      ],
      body: `v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=C2\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio ${callerRtpPort} RTP/AVP 8\r\na=rtpmap:8 PCMA/8000\r\n`,
    });
    serverSock.send(invite2, peer.port, peer.address);
    let busy486: SipMessage | undefined;
    for (let i = 0; i < 40; i += 1) {
      busy486 = responsesByCallId.get(call2Id)?.find((m) => m.statusCode === 486);
      if (busy486) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(busy486, 'Expected 486 Busy Here for second simultaneous call');

    // Emit agent audio -> verify caller receives PCMA RTP packets back!
    liveMsgRef.fn?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: fakeOutAudio, mimeType: 'audio/pcm;rate=24000' } }],
        },
        outputTranscription: { text: 'नमस्ते, ENOVA HOSPITAL में आपका स्वागत है।' },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(receivedRtpPackets.length >= 2, 'Expected outbound PCMA RTP packets to caller');
    assert.equal(receivedRtpPackets[0][1] & 0x7f, 8); // PT 8 (PCMA)

    // Wait past post-playback and model-reply-start echo guard (1400ms) before caller speaks
    await new Promise((r) => setTimeout(r, 1500));

    // Caller sends inbound PCMA RTP frames -> verify decoded & resampled 16k audio reaches Gemini session!
    const inPcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i += 1) {
      inPcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / 8000) * 9000), i * 2);
    }
    const inG711 = encodePcm16LeToG711(inPcm, 'PCMA');
    for (let seq = 1; seq <= 3; seq += 1) {
      const inRtp = Buffer.alloc(12 + inG711.byteLength);
      inRtp[0] = 0x80;
      inRtp[1] = 8;
      inRtp.writeUInt16BE(seq, 2);
      inRtp.writeUInt32BE(seq * 160, 4);
      inRtp.writeUInt32BE(0x12345678, 8);
      inG711.copy(inRtp, 12);
      callerRtpSock.send(inRtp, answerOffer!.mediaPort, answerOffer!.connectionIp);
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(inboundAudioChunks.length >= 1, 'Expected inbound RTP decoded & sent to Gemini Live');

    // Feed caller turns via collectedState through speech-end callback
    for (const [callerText, agentText] of [
      ['Mera naam Suresh Yadav hai', 'आपकी उम्र क्या है?'],
      ['40', 'आपका मोबाइल नंबर क्या है?'],
      ['9876543210', 'आपका नंबर 9-8-7-6-5, 4-3-2-1-0 है, क्या यह सही है?'],
      ['haan sahi hai', 'आपको क्या समस्या है?'],
      ['bukhar hai', 'Dr. Meera Deshmukh उपलब्ध हैं। क्या उनसे अपॉइंटमेंट बुक करें?'],
      ['Dr. Meera Deshmukh', 'कब आना चाहेंगे?'],
      ['kal', 'किस समय?'],
      ['subah 11 baje', 'Suresh Yadav, 40 साल, Dr. Meera Deshmukh, 18 December 11:00 AM — बुक कर दूँ?'],
      ['haan sahi hai', ''],
    ]) {
      liveMsgRef.fn?.({ serverContent: { inputTranscription: { text: callerText } } } as LiveServerMessage);
      (sessions[0] as unknown as { handleCallerSpeechEnd: () => void }).handleCallerSpeechEnd?.();
      await new Promise((r) => setTimeout(r, 15));
      if (agentText) {
        liveMsgRef.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeOutAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agentText },
            turnComplete: true,
          },
        } as LiveServerMessage);
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    liveMsgRef.fn?.({
      toolCall: {
        functionCalls: [
          {
            id: 'fc-sip-1',
            name: 'save_booking',
            args: {
              name: 'Suresh Yadav',
              age: 40,
              phone: '9876543210',
              service: 'bukhar hai',
              doctor_name: 'Dr. Meera Deshmukh',
              date: '2026-12-18',
              time: '11:00 AM',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(bookings.length, 1);
    assert.equal(bookings[0].source, 'sip_call');
    assert.equal(bookings[0].patient_name, 'Suresh Yadav');

    // Agent stops -> must send SIP BYE!
    await sessions[0].stop('Booking completed goodbye', 'closing_clear_goodbye');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(receivedByeFromAgent, true);
    assert.equal(bridge.getStatus().activeCallId, null);
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].call_source, 'sip');
    assert.equal(callLogs[0].matched_booking_id, bookings[0].id);

    // Call #3: caller hangs up via SIP BYE -> must stop VoiceAgentSession cleanly!
    const call3Id = 'sip-call-3-caller-bye@127.0.0.1';
    const invite3 = serializeSipRequest({
      method: 'INVITE',
      requestUri: `sip:bridge_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-inv3`],
        ['From', '"Caller Three" <sip:caller3@sip.linphone.org>;tag=c3tag'],
        ['To', '<sip:bridge_user@sip.linphone.org>'],
        ['Call-ID', call3Id],
        ['CSeq', '1 INVITE'],
        ['Content-Type', 'application/sdp'],
      ],
      body: `v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\ns=C3\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio ${callerRtpPort} RTP/AVP 8\r\na=rtpmap:8 PCMA/8000\r\n`,
    });
    serverSock.send(invite3, peer.port, peer.address);

    let ok3: SipMessage | undefined;
    for (let i = 0; i < 40; i += 1) {
      ok3 = responsesByCallId.get(call3Id)?.find((m) => m.statusCode === 200);
      if (ok3) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(ok3, 'Expected 200 OK for Call #3');

    const bye3 = serializeSipRequest({
      method: 'BYE',
      requestUri: `sip:bridge_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-bye3`],
        ['From', '"Caller Three" <sip:caller3@sip.linphone.org>;tag=c3tag'],
        ['To', getHeader(ok3!, 'to')],
        ['Call-ID', call3Id],
        ['CSeq', '2 BYE'],
      ],
    });
    serverSock.send(bye3, peer.port, peer.address);

    let byeOk3: SipMessage | undefined;
    for (let i = 0; i < 40; i += 1) {
      byeOk3 = responsesByCallId.get(call3Id)?.find((m) => m.statusCode === 200 && getHeader(m, 'cseq').includes('BYE'));
      if (byeOk3) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(byeOk3, 'Expected 200 OK to caller BYE');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bridge.getStatus().activeCallId, null);
    assert.equal(callLogs.length, 2);
    assert.equal(callLogs[0].end_reason, 'caller_ended');
  });

  it('registers over TCP with Proxy-Authorization (407) on non-standard proxy port and answers PCMU call cleanly', async () => {
    const { repo, callLogs, settings } = createInMemoryStore();
    const syncHub = new RealtimeSyncHub();
    const tcpSockets = new Set<net.Socket>();
    let clientTcpSock: net.Socket | null = null;
    let tcpReadBuf: Buffer = Buffer.alloc(0);
    let tcpInviteAnswered = false;
    let tcpRegistered = false;

    const tcpServer = net.createServer((socket) => {
      tcpSockets.add(socket);
      clientTcpSock = socket;
      socket.on('close', () => tcpSockets.delete(socket));
      socket.on('data', (chunk) => {
        tcpReadBuf = Buffer.concat([tcpReadBuf, chunk]);
        const { messages, remaining } = extractSipTcpFrames(tcpReadBuf);
        tcpReadBuf = remaining;
        for (const msg of messages) {
          if (msg.kind === 'response' && msg.statusCode === 200 && getHeader(msg, 'cseq').includes('INVITE')) {
            tcpInviteAnswered = true;
            const ack = serializeSipRequest({
              method: 'ACK',
              requestUri: 'sip:+919876543210@127.0.0.1',
              headers: [
                ['Via', 'SIP/2.0/TCP 127.0.0.1:8088;branch=z9hG4bK-tack'],
                ['From', '<sip:011223344@bsnl.in>;tag=t1'],
                ['To', getHeader(msg, 'to')],
                ['Call-ID', getHeader(msg, 'call-id')],
                ['CSeq', '1 ACK'],
              ],
            });
            socket.write(ack);
          } else if (msg.kind === 'request' && msg.method === 'REGISTER') {
            const pAuth = getHeader(msg, 'proxy-authorization');
            if (!pAuth) {
              socket.write(
                serializeSipResponse({
                  statusCode: 407,
                  reasonPhrase: 'Proxy Authentication Required',
                  headers: [
                    ['Via', getHeader(msg, 'via')],
                    ['From', getHeader(msg, 'from')],
                    ['To', `${getHeader(msg, 'to')};tag=bsnl1`],
                    ['Call-ID', getHeader(msg, 'call-id')],
                    ['CSeq', getHeader(msg, 'cseq')],
                    ['Proxy-Authenticate', 'Digest realm="up.wings.bsnl.in", nonce="bsnl-nonce-80", qop="auth", algorithm=MD5'],
                  ],
                })
              );
              return;
            }
            const okAuth = verifyDigestAuth(
              pAuth,
              '+919876543210',
              'bsnl-pass',
              'up.wings.bsnl.in',
              'bsnl-nonce-80',
              'REGISTER',
              msg.requestUri || 'sip:up.wings.bsnl.in'
            );
            assert.equal(okAuth, true);
            tcpRegistered = true;
            socket.write(
              serializeSipResponse({
                statusCode: 200,
                reasonPhrase: 'OK',
                headers: [
                  ['Via', getHeader(msg, 'via')],
                  ['From', getHeader(msg, 'from')],
                  ['To', `${getHeader(msg, 'to')};tag=bsnl1`],
                  ['Call-ID', getHeader(msg, 'call-id')],
                  ['CSeq', getHeader(msg, 'cseq')],
                  ['Expires', '180'],
                ],
              })
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      for (const s of tcpSockets) s.destroy();
      await new Promise<void>((r) => tcpServer.close(() => r()));
    });

    const cfg = createBaseConfig({
      enabled: true,
      username: '+919876543210',
      password: 'bsnl-pass',
      domain: 'up.wings.bsnl.in',
      proxy: `127.0.0.1:${tcpPort}`,
      proxyHost: '127.0.0.1',
      proxyPort: tcpPort,
      port: tcpPort,
      transport: 'tcp',
      publicIp: '127.0.0.1',
    });

    let activeSession: VoiceAgentSession | null = null;
    const bridge = new SipBridgeService({
      sipConfig: cfg.telephony.sip!,
      enableStun: false,
      keepaliveIntervalMs: 0,
      onIncomingCall: async (transport) => {
        activeSession = new VoiceAgentSession({
          transport,
          repo,
          syncHook: {
            name: 'noop',
            onBookingCreated: async () => {},
            onBookingRescheduled: async () => {},
            onBookingCancelled: async () => {},
          },
          syncHub,
          config: cfg,
          settings,
          now: TEST_NOW,
          liveConnectFn: async (params) => {
            params.callbacks?.onopen?.();
            setImmediate(() => {
              params.callbacks?.onmessage?.({ setupComplete: {} } as LiveServerMessage);
            });
            return {
              sendRealtimeInput: () => {},
              sendClientContent: () => {},
              sendToolResponse: () => {},
              close: () => {},
            } as unknown as Session;
          },
        });
        await activeSession.start();
      },
    });
    cleanups.push(async () => bridge.stop());

    await bridge.start();
    assert.equal(tcpRegistered, true);
    assert.equal(bridge.getStatus().registered, true);
    assert.equal(bridge.getStatus().transport, 'tcp');

    // Send incoming PCMU INVITE over the persistent TCP connection
    assert.ok(clientTcpSock);
    (clientTcpSock as net.Socket).write(
      serializeSipRequest({
        method: 'INVITE',
        requestUri: 'sip:+919876543210@127.0.0.1',
        headers: [
          ['Via', 'SIP/2.0/TCP 127.0.0.1:8088;branch=z9hG4bK-tinv'],
          ['From', '<sip:011223344@bsnl.in>;tag=t1'],
          ['To', '<sip:+919876543210@up.wings.bsnl.in>'],
          ['Call-ID', 'tcp-call-pcmu'],
          ['CSeq', '1 INVITE'],
          ['Content-Type', 'application/sdp'],
        ],
        body: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=BSNL\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n',
      })
    );

    for (let i = 0; i < 40; i += 1) {
      if (tcpInviteAnswered && activeSession) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(tcpInviteAnswered, true);
    assert.ok(activeSession);

    await bridge.stop();
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].call_source, 'sip');
  });

  it('binds RTP sockets strictly inside configured even port range, retries on EADDRINUSE, and handles range exhaustion cleanly', async () => {
    const defaultCfg = loadConfig({});
    assert.equal(defaultCfg.telephony.sip?.rtpPortMin, 10000);
    assert.equal(defaultCfg.telephony.sip?.rtpPortMax, 20000);

    const customCfg = loadConfig({
      SIP_RTP_PORT_MIN: '12001',
      SIP_RTP_PORT_MAX: '12010',
    });
    assert.equal(customCfg.telephony.sip?.rtpPortMin, 12001);
    assert.equal(customCfg.telephony.sip?.rtpPortMax, 12010);

    // Find an unused even port block dynamically via OS, then test range binding + EADDRINUSE retry
    const probeSock = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => probeSock.bind(0, '0.0.0.0', resolve));
    const seedPort = probeSock.address().port;
    probeSock.close();
    const baseEven = Math.max(10000, Math.min(60000, seedPort % 2 === 0 ? seedPort : seedPort + 1));

    // Occupy baseEven so the transport must retry the next even port (baseEven + 2)
    const occupier = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => occupier.bind(baseEven, '0.0.0.0', resolve));
    cleanups.push(async () => {
      try { occupier.close(); } catch {}
    });

    const transport = new SipRtpAudioTransport({
      callId: 'range-retry-test',
      codec: 'PCMU',
      payloadType: 0,
      remoteEndpoint: { host: '127.0.0.1', port: 40000 },
      rtpPortMin: baseEven,
      rtpPortMax: baseEven + 4,
      keepaliveIntervalMs: 0,
    });
    cleanups.push(async () => transport.disposeSocket());

    const endpoint = await transport.bindAndResolveMediaEndpoint('203.0.113.10', false);
    assert.ok(endpoint.localPort >= baseEven && endpoint.localPort <= baseEven + 4);
    assert.equal(endpoint.localPort % 2, 0);
    assert.equal(endpoint.localPort, baseEven + 2);
    assert.equal(endpoint.port, endpoint.localPort);

    // Exhausted 1-port range [baseEven, baseEven] must reject cleanly without crashing
    const exhaustedTransport = new SipRtpAudioTransport({
      callId: 'range-exhausted-test',
      codec: 'PCMU',
      payloadType: 0,
      remoteEndpoint: { host: '127.0.0.1', port: 40000 },
      rtpPortMin: baseEven,
      rtpPortMax: baseEven,
      keepaliveIntervalMs: 0,
    });
    cleanups.push(async () => exhaustedTransport.disposeSocket());
    await assert.rejects(
      exhaustedTransport.bindAndResolveMediaEndpoint('203.0.113.10', false),
      /No available even RTP UDP port/
    );
  });

  it('builds ICE-lite answers (BUNDLE, rtcp-mux, host + srflx candidates) for ICE offers and keeps non-ICE answers byte-compatible', () => {
    // (d) Non-ICE offer produces exact plain SDP shape without ICE/BUNDLE/rtcp-mux lines
    const plainOfferSdp = [
      'v=0',
      'o=- 1 1 IN IP4 10.1.2.3',
      's=BSNL Trunk',
      'c=IN IP4 10.1.2.3',
      't=0 0',
      'm=audio 30000 RTP/AVP 0 101',
      'a=rtpmap:0 PCMU/8000',
      'a=rtpmap:101 telephone-event/8000',
    ].join('\r\n');
    const plainIce = parseSdpIceOffer(plainOfferSdp);
    assert.equal(plainIce.isIceOffer, false);
    assert.equal(plainIce.hasBundle, false);
    assert.equal(plainIce.hasRtcpMux, false);

    const plainAnswer = buildSdpAudioAnswer({
      publicIp: '198.51.100.42',
      rtpPort: 10002,
      codec: 'PCMU',
      payloadType: 0,
      telephoneEventPt: 101,
      sessionId: '1700000000',
      ice: null,
    });
    assert.equal(
      plainAnswer,
      [
        'v=0',
        'o=dentline 1700000000 1700000000 IN IP4 198.51.100.42',
        's=DentLine Voice Receptionist',
        'c=IN IP4 198.51.100.42',
        't=0 0',
        'm=audio 10002 RTP/AVP 0 101',
        'a=rtpmap:0 PCMU/8000',
        'a=ptime:20',
        'a=rtpmap:101 telephone-event/8000',
        'a=fmtp:101 0-16',
        'a=sendrecv',
        '',
      ].join('\r\n')
    );

    // (c) & (f) Flexisip/Linphone IPv6 + ICE + trickle + BUNDLE + rtcp-mux offer
    const linphoneIceOffer = [
      'v=0',
      'o=caller 111 222 IN IP6 2001:db8::1',
      's=Talk',
      'c=IN IP6 2001:db8::1',
      't=0 0',
      'a=group:BUNDLE audio',
      'a=ice-options:trickle',
      'm=audio 7078 RTP/AVP 0 8 101',
      'a=mid:audio',
      'a=rtcp-mux',
      'a=ice-ufrag:AbCd',
      'a=ice-pwd:0123456789abcdefghijklmn',
      'a=candidate:1 1 UDP 2130706431 203.0.113.77 45000 typ host',
      'a=rtpmap:0 PCMU/8000',
      'a=rtpmap:8 PCMA/8000',
      'a=rtpmap:101 telephone-event/8000',
    ].join('\r\n');

    const parsedOffer = parseSdpAudioOffer(linphoneIceOffer);
    assert.ok(parsedOffer);
    assert.equal(parsedOffer!.connectionIp, '203.0.113.77');
    assert.equal(parsedOffer!.mediaPort, 7078);
    assert.equal(parsedOffer!.codec, 'PCMU');
    assert.equal(parsedOffer!.payloadType, 0);
    assert.equal(parsedOffer!.telephoneEventPt, 101);

    const iceMeta = parseSdpIceOffer(linphoneIceOffer);
    assert.equal(iceMeta.isIceOffer, true);
    assert.equal(iceMeta.remoteIceUfrag, 'AbCd');
    assert.equal(iceMeta.hasBundle, true);
    assert.equal(iceMeta.hasRtcpMux, true);

    const iceAnswer = buildSdpAudioAnswer({
      publicIp: '13.200.10.20',
      rtpPort: 10004,
      codec: parsedOffer!.codec,
      payloadType: parsedOffer!.payloadType,
      telephoneEventPt: parsedOffer!.telephoneEventPt,
      ice: {
        iceUfrag: 'Wxyz1234',
        icePwd: 'AbCdEfGhIjKlMnOpQrStUvWx',
        hostCandidateIp: '13.200.10.20',
        hostCandidatePort: 10004,
        srflxCandidateIp: '13.200.10.20',
        srflxCandidatePort: 10004,
        srflxRelAddr: '172.31.1.5',
        srflxRelPort: 10004,
        includeBundle: iceMeta.hasBundle,
        includeRtcpMux: iceMeta.hasRtcpMux,
      },
    });
    assert.match(iceAnswer, /\r\na=ice-lite\r\n/);
    assert.match(iceAnswer, /\r\na=group:BUNDLE audio\r\n/);
    assert.match(iceAnswer, /\r\nm=audio 10004 RTP\/AVP 0 101\r\n/);
    assert.match(iceAnswer, /\r\na=mid:0\r\n/);
    assert.match(iceAnswer, /\r\na=rtcp-mux\r\n/);
    assert.match(iceAnswer, /\r\na=ice-ufrag:Wxyz1234\r\n/);
    assert.match(iceAnswer, /\r\na=ice-pwd:AbCdEfGhIjKlMnOpQrStUvWx\r\n/);
    assert.match(
      iceAnswer,
      /\r\na=candidate:1 1 UDP 2130706431 13\.200\.10\.20 10004 typ host\r\n/
    );
    assert.match(
      iceAnswer,
      /\r\na=candidate:2 1 UDP 1694498815 13\.200\.10\.20 10004 typ srflx raddr 172\.31\.1\.5 rport 10004\r\n/
    );
    assert.match(iceAnswer, /\r\na=end-of-candidates\r\n/);
  });

  it('answers ICE STUN Binding Requests with XOR-MAPPED-ADDRESS + MESSAGE-INTEGRITY + FINGERPRINT, latches USE-CANDIDATE, ignores bad creds, and completes full ICE SIP call', async () => {
    const { repo, callLogs, settings } = createInMemoryStore();
    const syncHub = new RealtimeSyncHub();

    const serverSock = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => serverSock.bind(0, '127.0.0.1', resolve));
    const registrarPort = serverSock.address().port;
    cleanups.push(async () => {
      try { serverSock.close(); } catch {}
    });

    const callerRtpSock = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => callerRtpSock.bind(0, '127.0.0.1', resolve));
    const callerRtpPort = callerRtpSock.address().port;
    cleanups.push(async () => {
      try { callerRtpSock.close(); } catch {}
    });

    const callerStunResponses: Buffer[] = [];
    const callerRtpPackets: Buffer[] = [];
    callerRtpSock.on('message', (pkt) => {
      if ((pkt[0] >> 6) === 0) callerStunResponses.push(pkt);
      else callerRtpPackets.push(pkt);
    });

    let bridgePeer: { address: string; port: number } | null = null;
    const responsesByCallId = new Map<string, SipMessage[]>();
    let resolveReg: (() => void) | null = null;

    serverSock.on('message', (buf, rinfo) => {
      const msg = parseSipMessage(buf);
      if (!msg) return;
      if (msg.kind === 'response') {
        const cid = getHeader(msg, 'call-id');
        const arr = responsesByCallId.get(cid) ?? [];
        arr.push(msg);
        responsesByCallId.set(cid, arr);
        return;
      }
      if (msg.method === 'REGISTER') {
        bridgePeer = { address: rinfo.address, port: rinfo.port };
        serverSock.send(
          serializeSipResponse({
            statusCode: 200,
            reasonPhrase: 'OK',
            headers: [
              ['Via', getHeader(msg, 'via')],
              ['From', getHeader(msg, 'from')],
              ['To', `${getHeader(msg, 'to')};tag=ice-srv`],
              ['Call-ID', getHeader(msg, 'call-id')],
              ['CSeq', getHeader(msg, 'cseq')],
              ['Expires', '300'],
            ],
          }),
          rinfo.port,
          rinfo.address
        );
        resolveReg?.();
        resolveReg = null;
      }
    });

    const cfg = createBaseConfig({
      enabled: true,
      username: 'linphone_user',
      password: 'linphone-secret-never-logged',
      domain: 'sip.linphone.org',
      proxy: `127.0.0.1:${registrarPort}`,
      proxyHost: '127.0.0.1',
      proxyPort: registrarPort,
      port: registrarPort,
      transport: 'udp',
      publicIp: '127.0.0.1',
      rtpPortMin: 18000,
      rtpPortMax: 18040,
    });

    let sessionRef: VoiceAgentSession | null = null;
    const inboundAudioChunks: string[] = [];
    const bridge = new SipBridgeService({
      sipConfig: cfg.telephony.sip!,
      enableStun: false,
      keepaliveIntervalMs: 0,
      onIncomingCall: async (transport) => {
        sessionRef = new VoiceAgentSession({
          transport,
          repo,
          syncHook: {
            name: 'noop',
            onBookingCreated: async () => {},
            onBookingRescheduled: async () => {},
            onBookingCancelled: async () => {},
          },
          syncHub,
          config: cfg,
          settings,
          now: TEST_NOW,
          liveConnectFn: async (params) => {
            params.callbacks?.onopen?.();
            setImmediate(() => {
              params.callbacks?.onmessage?.({ setupComplete: {} } as LiveServerMessage);
            });
            return {
              sendRealtimeInput: (inp: { audio?: { data?: string } }) => {
                if (inp?.audio?.data) inboundAudioChunks.push(inp.audio.data);
              },
              sendClientContent: () => {},
              sendToolResponse: () => {},
              close: () => {},
            } as unknown as Session;
          },
        });
        await sessionRef.start();
      },
    });
    cleanups.push(async () => bridge.stop());

    const regReady = new Promise<void>((resolve) => {
      resolveReg = resolve;
    });
    await bridge.start();
    await regReady;

    const peer = bridgePeer as { address: string; port: number } | null;
    assert.ok(peer);

    const iceCallId = 'ice-linphone-call-1@127.0.0.1';
    const remoteUfrag = 'RemoteUfrag8';
    const remotePwd = 'RemoteIcePassword01234567';
    // Initial SDP advertises a placeholder/different port so STUN USE-CANDIDATE proves latching to callerRtpPort
    const iceInvite = serializeSipRequest({
      method: 'INVITE',
      requestUri: `sip:linphone_user@127.0.0.1:${peer.port}`,
      headers: [
        ['Via', `SIP/2.0/UDP 127.0.0.1:${registrarPort};branch=z9hG4bK-iceinv`],
        ['From', '"Linphone Android" <sip:caller@sip.linphone.org>;tag=lin1'],
        ['To', '<sip:linphone_user@sip.linphone.org>'],
        ['Call-ID', iceCallId],
        ['CSeq', '1 INVITE'],
        ['Content-Type', 'application/sdp'],
      ],
      body: [
        'v=0',
        'o=- 99 99 IN IP6 ::1',
        's=Talk',
        'c=IN IP6 ::1',
        't=0 0',
        'a=group:BUNDLE audio',
        'a=ice-options:trickle',
        'm=audio 49998 RTP/AVP 0 101',
        'a=mid:audio',
        'a=rtcp-mux',
        `a=ice-ufrag:${remoteUfrag}`,
        `a=ice-pwd:${remotePwd}`,
        'a=candidate:1 1 UDP 2130706431 127.0.0.1 49998 typ host',
        'a=rtpmap:0 PCMU/8000',
        'a=rtpmap:101 telephone-event/8000',
      ].join('\r\n'),
    });
    serverSock.send(iceInvite, peer.port, peer.address);

    let ok200: SipMessage | undefined;
    for (let i = 0; i < 60; i += 1) {
      ok200 = responsesByCallId.get(iceCallId)?.find((m) => m.statusCode === 200);
      if (ok200) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(ok200, 'Expected 200 OK to ICE INVITE');

    const answerSdp = ok200!.body;
    assert.match(answerSdp, /\r\na=ice-lite\r\n/);
    assert.match(answerSdp, /\r\na=group:BUNDLE audio\r\n/);
    assert.match(answerSdp, /\r\na=mid:0\r\n/);
    assert.match(answerSdp, /\r\na=rtcp-mux\r\n/);
    assert.match(answerSdp, /\r\na=end-of-candidates\r\n/);

    const ansOffer = parseSdpAudioOffer(answerSdp);
    assert.ok(ansOffer);
    assert.ok(
      ansOffer!.mediaPort >= 18000 && ansOffer!.mediaPort <= 18040 && ansOffer!.mediaPort % 2 === 0,
      `Expected advertised RTP port in [18000..18040] even, got ${ansOffer!.mediaPort}`
    );

    const ansIce = parseSdpIceOffer(answerSdp);
    assert.equal(ansIce.isIceOffer, true);
    assert.ok(ansIce.remoteIceUfrag.length >= 4);
    assert.ok(ansIce.remoteIcePwd.length >= 22);

    // Send invalid-credentials STUN Binding Request -> must be ignored without response or crash
    const badTxId = crypto.randomBytes(12);
    const badStunReq = buildStunBindingRequestWithIce({
      txId: badTxId,
      username: `${ansIce.remoteIceUfrag}:${remoteUfrag}`,
      icePwd: 'WrongPassword123456789012',
      useCandidate: true,
    });
    callerRtpSock.send(badStunReq, ansOffer!.mediaPort, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(callerStunResponses.length, 0);

    // Send valid STUN Binding Request with USE-CANDIDATE -> must reply with XOR-MAPPED-ADDRESS, valid MESSAGE-INTEGRITY & FINGERPRINT
    const goodTxId = crypto.randomBytes(12);
    const goodStunReq = buildStunBindingRequestWithIce({
      txId: goodTxId,
      username: `${ansIce.remoteIceUfrag}:${remoteUfrag}`,
      icePwd: ansIce.remoteIcePwd,
      useCandidate: true,
    });
    callerRtpSock.send(goodStunReq, ansOffer!.mediaPort, '127.0.0.1');

    for (let i = 0; i < 40; i += 1) {
      if (callerStunResponses.length >= 1) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(callerStunResponses.length, 1);

    const stunResp = callerStunResponses[0];
    const mapped = parseStunBindingResponse(stunResp, goodTxId);
    assert.deepEqual(mapped, {
      publicIp: '127.0.0.1',
      publicPort: callerRtpPort,
    });

    // Independently verify MESSAGE-INTEGRITY and FINGERPRINT on the STUN Binding Success Response
    const respLen = stunResp.readUInt16BE(2);
    assert.equal(20 + respLen, stunResp.byteLength);
    let offset = 20;
    let miAttrStart = -1;
    let miBytes: Buffer | null = null;
    let fpAttrStart = -1;
    let fpVal = 0;
    while (offset + 4 <= stunResp.byteLength) {
      const t = stunResp.readUInt16BE(offset);
      const l = stunResp.readUInt16BE(offset + 2);
      if (t === 0x0008) {
        miAttrStart = offset;
        miBytes = stunResp.subarray(offset + 4, offset + 4 + l);
      } else if (t === 0x8028) {
        fpAttrStart = offset;
        fpVal = stunResp.readUInt32BE(offset + 4);
      }
      offset += 4 + ((l + 3) & ~3);
    }
    assert.ok(miAttrStart >= 20 && miBytes);
    assert.deepEqual(
      miBytes,
      computeStunMessageIntegrity(stunResp.subarray(0, miAttrStart), miAttrStart - 20 + 24, ansIce.remoteIcePwd)
    );
    assert.ok(fpAttrStart > miAttrStart);
    assert.equal(fpVal, computeStunFingerprint(stunResp.subarray(0, fpAttrStart), fpAttrStart - 20 + 8));

    // Wait briefly for 500ms keepalive or send silence/outbound RTP -> proves target latched to callerRtpPort (not 49998)!
    await new Promise((r) => setTimeout(r, 560));
    assert.ok(callerRtpPackets.length >= 1, 'Expected RTP packets sent to STUN-latched callerRtpPort');
    assert.equal(callerRtpPackets[0][1] & 0x7f, 0); // PCMU PT 0

    await bridge.stop();
    assert.equal(callLogs.length, 1);
  });
});
