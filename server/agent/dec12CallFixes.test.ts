import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
  ServerWsEvent,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { CallCollectedState, resolveDateFromSpeech } from './collectedState.ts';
import {
  CLARIFICATION_LINE,
  SHORT_STEP_QUESTION,
  validateOutboundSpeech,
} from './outboundSpeechGuard.ts';
import { evaluateReplyCompleteness } from './replyCompleteness.ts';
import { executeAgentTool } from './tools.ts';
import { VoiceAgentSession } from './voiceSession.ts';

// Reference date matching the real Dec 12, 2026 test calls (Saturday, 12 Dec 2026 -> coming Thursday is 17 Dec 2026)
const DEC_12_2026 = new Date('2026-12-12T12:15:00+05:30');

const NEELDEV_SETTINGS: HospitalSettings = {
  hospital_name: 'Neeldev Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental Care', 'Orthopedics', 'General Medicine'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '42 Civil Lines, Jaipur',
  human_callback_number: '+91 98290 11223',
  default_language: 'Hindi/Hinglish',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-12T00:00:00.000Z',
};

const NEELDEV_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-vikram',
    doctor_name: 'Dr. Vikram Patel',
    specializations_text: 'Orthopedics, Bone & Joint, Leg Injury, Fracture',
    specialization_tags: ['orthopedics', 'bone', 'joint', 'leg injury', 'fracture'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 7:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-meera',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dental, Root Canal, Tooth Pain, Scaling',
    specialization_tags: ['dental', 'tooth pain', 'root canal', 'scaling'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    geminiApiKey: 'test-key-dec12',
    geminiLiveModel: 'gemini-3.8-live',
    voiceModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    geminiPricing: {
      audioInputUsdPer1M: 3,
      audioOutputUsdPer1M: 12,
      textInputUsdPer1M: 0.5,
      textOutputUsdPer1M: 2,
      usdInrRate: 85,
    },
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    mongodbUri: '',
    adminPasscode: 'test-passcode',
    adminPortalPassword: 'test-passcode',
    portalSessionSecret: 'test-secret',
    telephony: {
      exotel: { accountSid: '', apiKey: '', apiToken: '', subdomain: '', callerId: '' },
      plivo: { authId: '', authToken: '', phoneNumber: '' },
      twilio: { accountSid: '', authToken: '', phoneNumber: '' },
    },
    externalSync: {
      googleCalendarId: '',
      googleSheetsSpreadsheetId: '',
      googleSheetsRange: '',
    },
    timezone: 'Asia/Kolkata',
  };
}

function makeFakePcm16Base64(amplitude = 0.08, samples = 160): string {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const sample = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * i) / 24));
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString('base64');
}

function createMockRepo(doctors: DoctorRecord[] = NEELDEV_DOCTORS): {
  repo: ClinicDataStore;
  bookings: BookingRecord[];
} {
  const bookings: BookingRecord[] = [];
  let seq = 1;

  const repo = {
    backend: 'local' as const,
    init: async () => {},
    getSettings: async () => ({ ...NEELDEV_SETTINGS }),
    updateSettings: async (s: HospitalSettings) => s,
    listDoctors: async (opts?: { activeOnly?: boolean }) =>
      opts?.activeOnly ? doctors.filter((d) => d.active) : [...doctors],
    findDoctorByName: async (q: string) =>
      doctors.find((d) =>
        d.doctor_name.toLowerCase().includes(q.toLowerCase())
      ) ?? null,
    createDoctor: async (d: DoctorRecord) => d,
    updateDoctor: async () => null,
    deleteDoctor: async () => false,
    listAppointments: async () => [...bookings],
    getAppointmentById: async (id: string) =>
      bookings.find((b) => b.id === id) ?? null,
    findAppointments: async () => [...bookings],
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
      source: 'agent_call' | 'portal_manual' | 'followup_call';
      full_transcript?: Array<{ id: string; speaker: 'caller' | 'agent' | 'system'; text: string; timestamp: string }>;
    }) => {
      const record: BookingRecord = {
        id: `APT-DEC12-${seq++}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source,
        no_show_reason: null,
        followup_status: 'none',
        created_at: DEC_12_2026.toISOString(),
        updated_at: DEC_12_2026.toISOString(),
        full_transcript: input.full_transcript ?? [],
      };
      bookings.push(record);
      return { booking: record };
    },
    updateAppointment: async () => ({ booking: null }),
    cancelAppointment: async () => null,
    listFollowups: async () => [],
    createFollowup: async () => {
      throw new Error('not used');
    },
    updateFollowup: async () => null,
    saveCallLog: async () => {},
    listCallLogs: async () => [],
  } as unknown as ClinicDataStore;

  return { repo, bookings };
}

function createMockTransport() {
  const events: ServerWsEvent[] = [];
  const audioOutTimestamps: number[] = [];
  const handlers: {
    onAudioPcm16k?: (base64Pcm16k: string) => void;
    onPlaybackDone?: () => void;
    onCallerSpeechStart?: () => void;
    onCallerSpeechEnd?: () => void;
    onEndCall?: () => void;
    onClose?: (reason: string) => void;
  } = {};

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k: () => {
      audioOutTimestamps.push(Date.now());
    },
    sendEvent: (ev) => {
      events.push(ev);
    },
    onAudioPcm16k: (h) => {
      handlers.onAudioPcm16k = h;
    },
    onAgentPlaybackDone: (h) => {
      handlers.onPlaybackDone = h;
    },
    onCallerSpeechStart: (h) => {
      handlers.onCallerSpeechStart = h;
    },
    onCallerSpeechEnd: (h) => {
      handlers.onCallerSpeechEnd = h;
    },
    onEndCall: (h) => {
      handlers.onEndCall = h;
    },
    onClose: (h) => {
      handlers.onClose = h;
    },
    close: () => {},
  };

  return {
    transport,
    events,
    audioOutTimestamps,
    emitPlaybackDone: () => handlers.onPlaybackDone?.(),
    emitCallerSpeechEnd: () => handlers.onCallerSpeechEnd?.(),
  };
}

/** Extracts the verbatim quoted line from a server recovery/watchdog prompt. */
function extractVerbatimLine(prompt: string): string | null {
  const match = prompt.match(/verbatim:\s*"([^"]+)"/i);
  return match ? match[1] : null;
}

describe('Dec 12, 2026 Real Call Fixes — 6 Acceptance Tests', () => {
  it('Test 1: caller gives name, next line is guard-blocked -> clean age question heard within <= 3s, no silence gap > 3s anywhere in the call', async () => {
    const fakeTransport = createMockTransport();
    const { repo } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const sentClientPrompts: Array<{ text: string; atMs: number }> = [];
    const fakeAudio = makeFakePcm16Base64();

    // Measure every waiting silence gap (caller turn settled -> first agent audio forwarded)
    let callerTurnSettledAt = 0;
    const measuredSilenceGapsMs: number[] = [];

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const text = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            if (!text) return;
            sentClientPrompts.push({ text, atMs: Date.now() });
            // Simulate Gemini immediately speaking the server-mandated verbatim recovery/watchdog line
            const verbatim = extractVerbatimLine(text);
            if (verbatim) {
              setTimeout(() => {
                emitServerMsg.fn?.({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
                    },
                    outputTranscription: { text: verbatim },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              }, 35);
            }
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      // Opening greeting
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller gives full name
      const audioCountBeforeNameReply = fakeTransport.audioOutTimestamps.length;
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'Mera naam Rohit Sharma hai.' } },
      } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      callerTurnSettledAt = Date.now();

      // Agent emits a GUARD-BLOCKED line (jumps out-of-order to phone before age!)
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'Kripya apna 10-digit mobile number batayein.' },
          turnComplete: true,
        },
      } as LiveServerMessage);

      // Caller draft must have flushed into state BEFORE guard evaluated the agent line
      assert.equal(session.getCollectedDetails().name, 'Rohit Sharma');

      // Wait briefly for the automatic clean replacement line to arrive
      await new Promise((r) => setTimeout(r, 120));

      const agentTranscripts = fakeTransport.events
        .filter((e) => e.type === 'transcript' && e.entry.speaker === 'agent')
        .map((e) => (e.type === 'transcript' ? e.entry.text : ''));

      assert.ok(
        agentTranscripts.some((t) => t.includes('Aapki umar kitni hai?')),
        `Expected clean second-person age question after guard block, got: ${JSON.stringify(agentTranscripts)}`
      );
      assert.ok(
        !agentTranscripts.some((t) => /patient\s+ki\s+umar/i.test(t)),
        'Must NEVER speak third-person "patient ki umar"'
      );

      // Measure gap from caller turn end -> recovery audio playing
      const newAudioTimestamps = fakeTransport.audioOutTimestamps.slice(
        audioCountBeforeNameReply
      );
      assert.ok(newAudioTimestamps.length > 0, 'Agent audio must play after guard recovery');
      const gap1 = newAudioTimestamps[newAudioTimestamps.length - 1] - callerTurnSettledAt;
      measuredSilenceGapsMs.push(gap1);
      fakeTransport.emitPlaybackDone();

      // Now also test the 3-second waiting watchdog when Gemini stays silent after caller's age turn!
      // Uses real production 900ms settle + 3000ms total waiting watchdog budget!
      const audioCountBeforeAgeReply = fakeTransport.audioOutTimestamps.length;
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: '28 saal' } },
      } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      const ageSettledAt = Date.now();

      // Wait for real caller settle (~900ms), then assert age is captured BEFORE watchdog fires
      await new Promise((r) => setTimeout(r, 980));
      assert.equal(session.getCollectedDetails().age, '28');

      // Simulate Gemini sending NOTHING at all — 3-second waiting watchdog must trigger and speak phone question <= 3.1s from caller turn end
      await new Promise((r) => setTimeout(r, 2200));
      const watchdogAudioTs = fakeTransport.audioOutTimestamps.slice(audioCountBeforeAgeReply);
      assert.ok(
        watchdogAudioTs.length > 0,
        '3-second waiting watchdog MUST speak clean short question when model stays silent'
      );
      const gap2 = watchdogAudioTs[0] - ageSettledAt;
      measuredSilenceGapsMs.push(gap2);

      const longestSilenceGapMs = Math.max(...measuredSilenceGapsMs);
      console.info(
        `[DEC12-METRIC] Test 1 longest silence gap = ${longestSilenceGapMs}ms (guard-recovery=${gap1}ms, 3s-watchdog=${gap2}ms)`
      );
      assert.ok(
        gap1 <= 3000,
        `Guard-blocked recovery gap (${gap1}ms) MUST be <= 3000ms`
      );
      assert.ok(
        longestSilenceGapMs <= 3000,
        `Longest waiting silence gap (${longestSilenceGapMs}ms) must be <= 3000ms`
      );
    } finally {
      await session.stop('test 1 done', 'caller_ended');
    }
  });

  it('Test 2: age fragment ("sale") keeps step on age, rejects half-lines & third-person, allows short re-ask with max 1 "Sorry, sunai nahi diya"', async () => {
    const fakeTransport = createMockTransport();
    const { repo } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();

    // Unit check: half-line fragments from Test 2 MUST be flagged incomplete
    assert.equal(evaluateReplyCompleteness('Ji, kripya apna', 'age').complete, false);
    assert.equal(evaluateReplyCompleteness('Kripya patient ki', 'age').complete, false);

    // Unit check: third-person "Kripya patient ki umar batayein." MUST be blocked and replaced with second person
    const thirdPersonVerdict = validateOutboundSpeech({
      text: 'Kripya patient ki umar batayein.',
      details: {
        intent: 'booking',
        name: 'Rohit Sharma',
        age: '',
        phone: '',
        service: '',
        doctor_name: '',
        date: '',
        time: '',
        matchedBookingId: '',
        noShowReason: '',
        confirmed: false,
      },
      currentStep: 'age',
      stepQuestionsEmitted: new Set(['name', 'age']),
      lockedFields: new Set(['name']),
      confirmationLocked: false,
    });
    assert.equal(thirdPersonVerdict.allowed, false);
    assert.equal(thirdPersonVerdict.reason, 'third_person_address');
    assert.equal(thirdPersonVerdict.replacement, 'Aapki umar kitni hai?');

    // Unit check: re-asking age in short form while age is STILL EMPTY MUST BE ALLOWED!
    const shortReaskVerdict = validateOutboundSpeech({
      text: 'Aapki umar kitni hai?',
      details: {
        intent: 'booking',
        name: 'Rohit Sharma',
        age: '',
        phone: '',
        service: '',
        doctor_name: '',
        date: '',
        time: '',
        matchedBookingId: '',
        noShowReason: '',
        confirmed: false,
      },
      currentStep: 'age',
      stepQuestionsEmitted: new Set(['name', 'age']),
      lockedFields: new Set(['name']),
      confirmationLocked: false,
    });
    assert.equal(
      shortReaskVerdict.allowed,
      true,
      'Short-form age re-ask MUST be allowed when age was never validly captured'
    );

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const text = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            const verbatim = extractVerbatimLine(text);
            if (verbatim) {
              setTimeout(() => {
                emitServerMsg.fn?.({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }],
                    },
                    outputTranscription: { text: verbatim },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              }, 20);
            }
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      // Greeting -> Name -> Age asked
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'Mera naam Rohit Sharma hai.' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Ji Rohit ji, aapki umar kitni hai?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller age reply heard only as fragment "sale"
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'sale' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      assert.equal(session.getCollectedDetails().age, '', 'Invalid fragment "sale" MUST NOT populate age');

      // Agent wrongly tries to jump to phone -> guard blocks & replaces with clean second-person age question!
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Kripya apna 10-digit mobile number batayein.' },
          turnComplete: true,
        },
      } as LiveServerMessage);

      await new Promise((r) => setTimeout(r, 80));
      fakeTransport.emitPlaybackDone();

      // Even if model next emits a half-line "Kripya patient ki" -> discarded and replaced cleanly with "Aapki umar kitni hai?"
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'haan?' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Kripya patient ki' },
          turnComplete: true,
        },
      } as LiveServerMessage);

      await new Promise((r) => setTimeout(r, 80));

      const finalAgentLines = fakeTransport.events
        .filter((e) => e.type === 'transcript' && e.entry.speaker === 'agent')
        .map((e) => (e.type === 'transcript' ? e.entry.text : ''));

      const ageReasks = finalAgentLines.filter((l) => /aapki umar kitni hai/i.test(l));
      assert.ok(ageReasks.length >= 2, `Expected clean second-person age re-asks, got: ${JSON.stringify(finalAgentLines)}`);
      assert.ok(
        !finalAgentLines.some((l) => /mobile number/i.test(l)),
        'Must NEVER jump ahead to phone before valid age is captured'
      );
      const sorryCount = finalAgentLines.filter((l) => /sunai nahi diya/i.test(l)).length;
      assert.ok(sorryCount <= 1, `"Sorry, sunai nahi diya" must appear at most once per step (got ${sorryCount})`);
    } finally {
      await session.stop('test 2 done', 'caller_ended');
    }
  });

  it('Test 3: caller says "Thursday shaam 5 baje" -> state.date = coming Thursday (2026-12-17), confirms date in words, booking completes with no dead air', async () => {
    // Verify BOTH Roman & Devanagari weekday resolution relative to Sat 12 Dec 2026 -> Thu 17 Dec 2026
    assert.equal(resolveDateFromSpeech('Thursday shaam 5 baje', DEC_12_2026), '2026-12-17');
    assert.equal(resolveDateFromSpeech('थर्सडे शाम 5 बजे', DEC_12_2026), '2026-12-17');
    assert.equal(resolveDateFromSpeech('गुरुवार शाम 5 बजे', DEC_12_2026), '2026-12-17');

    const fakeTransport = createMockTransport();
    const { repo, bookings } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();
    const silenceGapsMs: number[] = [];

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    const runTurn = async (callerText: string, agentReply: string) => {
      const audioIdxBefore = fakeTransport.audioOutTimestamps.length;
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: callerText } },
      } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      const settledAt = Date.now();

      await new Promise((r) => setTimeout(r, 20));
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: agentReply },
          turnComplete: true,
        },
      } as LiveServerMessage);
      const firstAudio = fakeTransport.audioOutTimestamps[audioIdxBefore];
      assert.ok(firstAudio, `Expected agent audio for turn "${callerText}" -> "${agentReply}"`);
      silenceGapsMs.push(firstAudio - settledAt);
      fakeTransport.emitPlaybackDone();
    };

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      await runTurn('Mera naam Amit Verma hai.', 'Ji Amit ji, aapki umar kitni hai?');
      await runTurn('31 saal', 'Dhanyavaad, kripya apna 10-digit mobile number batayein.');
      await runTurn('9876543210', 'Aapko kya pareshani hai?');
      await runTurn('Pair mein chot lagi hai.', 'Dr. Vikram Patel Orthopedics ke liye Mon-Sat 10 AM se 7 PM available hain. Kya main unke saath book kar doon?');
      await runTurn('Haan ji, unke saath kar dijiye.', 'Kis tareekh ko aana chahenge?');

      // Caller says "Thursday shaam 5 baje" -> state.date = 2026-12-17, state.time = 5:00 PM IMMEDIATELY!
      await runTurn(
        'Thursday shaam 5 baje',
        'Amit Verma, umar 31, 98765 43210, Dr. Vikram Patel, 17 December shaam 5:00 baje — Kya ye jaankari sahi hai?'
      );

      assert.equal(session.getCollectedDetails().date, '2026-12-17');
      assert.equal(session.getCollectedDetails().time, '5:00 PM');
      const interruptedCount = fakeTransport.events.filter((e) => e.type === 'interrupted').length;
      assert.equal(interruptedCount, 0, 'Date readback for 17 December MUST NOT be blocked as invented_date_readback');

      // Caller explicitly says yes -> save_booking succeeds!
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'Haan, bilkul sahi hai.' } },
      } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      const confirmSettledAt = Date.now();
      const audioIdxBeforeSave = fakeTransport.audioOutTimestamps.length;

      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-save-dec17',
              name: 'save_booking',
              args: {
                name: 'Amit Verma',
                age: 31,
                phone: '9876543210',
                service: session.getCollectedDetails().service,
                doctor_name: 'Dr. Vikram Patel',
                date: '2026-12-17',
                time: '5:00 PM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 35));

      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'Aapki appointment Dr. Vikram Patel ke saath 17 December 2026 ko 5:00 PM par book ho gayi hai. Dhanyavaad!',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      const saveAudioAt = fakeTransport.audioOutTimestamps[audioIdxBeforeSave];
      assert.ok(saveAudioAt, 'Final confirmation audio must play');
      silenceGapsMs.push(saveAudioAt - confirmSettledAt);

      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].appointment_date, '2026-12-17');
      assert.equal(bookings[0].appointment_time, '5:00 PM');

      const longestSilenceGapMs = Math.max(...silenceGapsMs);
      console.info(`[DEC12-METRIC] Test 3 longest silence gap = ${longestSilenceGapMs}ms`);
      assert.ok(longestSilenceGapMs <= 3000, `Test 3 longest silence gap (${longestSilenceGapMs}ms) must be <= 3000ms`);
    } finally {
      await session.stop('test 3 done', 'caller_ended');
    }
  });

  it('Test 4: two problems (tooth + leg injury) both kept & addressed; doctor NOT assumed before caller yes; invented praise ("best hain") blocked', async () => {
    const state = new CallCollectedState();
    state.ingestCallerUtterance('Mera naam Neha Singh hai.', 'name', NEELDEV_DOCTORS, DEC_12_2026);
    state.ingestCallerUtterance('27 saal', 'age', NEELDEV_DOCTORS, DEC_12_2026);
    state.ingestCallerUtterance('9876501234', 'phone', NEELDEV_DOCTORS, DEC_12_2026);

    // Caller gives TWO problems together
    state.ingestCallerUtterance(
      'Mujhe daant mein dard hai aur pair mein chot lagi hai.',
      'service',
      NEELDEV_DOCTORS,
      DEC_12_2026
    );
    const svc = state.getDetails().service.toLowerCase();
    assert.ok(svc.includes('daant'), 'Tooth problem must be kept in state.service');
    assert.ok(svc.includes('pair') || svc.includes('chot'), 'Leg injury half MUST NOT be dropped from state.service');

    // Tool call matches BOTH specialties AND does NOT silently set details.doctor_name
    const { repo } = createMockRepo();
    let toolDetails = state.getDetails();
    const docRes = await executeAgentTool(
      'get_doctors_for_problem',
      { problem_or_specialization: toolDetails.service },
      {
        settings: NEELDEV_SETTINGS,
        repo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        mode: 'inbound',
        getTranscript: () => [],
        getDetails: () => toolDetails,
        setDetails: (next) => {
          toolDetails = next;
        },
      }
    );
    assert.equal(docRes.response.ok, true);
    assert.equal(docRes.response.matched_count, 2);
    assert.equal(toolDetails.doctor_name, '', 'Tool MUST NOT silently commit doctor_name before caller says yes');
    const groups = docRes.response.problem_groups as Array<{ problem: string; doctors: string[] }>;
    assert.equal(groups.length, 2, 'Both dental and orthopedic problem groups must be returned');

    // Even with a single-doctor hospital (tooth matched, leg injury unmatched), unmatched second problem is surfaced explicitly!
    const { repo: dentalOnlyRepo } = createMockRepo([NEELDEV_DOCTORS[1]]);
    const singleMatchRes = await executeAgentTool(
      'get_doctors_for_problem',
      { problem_or_specialization: 'daant mein dard aur pair mein chot' },
      {
        settings: NEELDEV_SETTINGS,
        repo: dentalOnlyRepo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        mode: 'inbound',
        getTranscript: () => [],
        getDetails: () => toolDetails,
        setDetails: (next) => {
          toolDetails = next;
        },
      }
    );
    assert.equal(toolDetails.doctor_name, '', 'Single-doctor lookup MUST NOT auto-set doctor_name without caller yes');
    assert.equal(singleMatchRes.response.suggested_doctor, 'Dr. Meera Deshmukh');
    assert.ok(
      (singleMatchRes.response.unmatched_problems as string[]).length >= 1,
      'Unmatched second problem (leg injury) must be explicitly surfaced for reception callback'
    );

    // Invented praise ("Dr. Vikram Patel best hain") MUST be blocked by outboundSpeechGuard
    const praiseVerdict = validateOutboundSpeech({
      text: 'Dr. Vikram Patel best hain, kya unke saath book kar doon?',
      details: state.getDetails(),
      currentStep: 'doctor',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_12_2026,
    });
    assert.equal(praiseVerdict.allowed, false);
    assert.equal(praiseVerdict.reason, 'invented_doctor_praise');

    // Agent suggests Dr. Vikram Patel -> doctor_name STILL empty until caller says yes!
    state.ingestAgentUtterance(
      'Pair ki chot ke liye Dr. Vikram Patel available hain aur daant ke liye Dr. Meera Deshmukh. Kya pehle Dr. Vikram Patel ke saath book kar doon?',
      [NEELDEV_DOCTORS[0]]
    );
    assert.equal(state.getDetails().doctor_name, '', 'Agent suggestion MUST NOT commit doctor_name before caller says yes');
    assert.equal(state.getNextUnlockedField(true), 'doctor', 'Step MUST remain on doctor until caller confirms');

    // Out-of-order attempt to ask date BEFORE caller says yes to doctor MUST be blocked!
    const jumpToDateVerdict = validateOutboundSpeech({
      text: 'Kis tareekh ko aana chahenge?',
      details: state.getDetails(),
      currentStep: 'doctor',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service']),
      lockedFields: state.getLockedFieldSet(),
      confirmationLocked: false,
      now: DEC_12_2026,
    });
    assert.equal(jumpToDateVerdict.allowed, false);
    assert.equal(jumpToDateVerdict.reason, 'out_of_order_step');

    // Caller says explicit yes -> NOW doctor_name locks & step advances to date!
    state.ingestCallerUtterance('Haan ji, Dr. Vikram Patel ke saath kar dijiye.', 'doctor', NEELDEV_DOCTORS, DEC_12_2026);
    assert.equal(state.getDetails().doctor_name, 'Dr. Vikram Patel');
    assert.equal(state.getNextUnlockedField(true), 'date');
  });

  it('Test 5: caller does not say yes to summary (unrelated "WhatsApp hai" or silence) -> nothing saved; asks once more, then offers callback', async () => {
    const fakeTransport = createMockTransport();
    const { repo, bookings } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const sentPrompts: string[] = [];
    const fakeAudio = makeFakePcm16Base64();

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      callerSettleMs: 25,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (arg: { turns?: Array<{ parts?: Array<{ text?: string }> }> }) => {
            const text = arg?.turns?.[0]?.parts?.[0]?.text ?? '';
            if (!text) return;
            sentPrompts.push(text);
            const verbatim = extractVerbatimLine(text);
            if (verbatim) {
              setTimeout(() => {
                emitServerMsg.fn?.({
                  serverContent: {
                    modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
                    outputTranscription: { text: verbatim },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              }, 15);
            }
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Collect all 7 details up to summary
      const turns: Array<[string, string]> = [
        ['Mera naam Priya Mehta hai.', 'Ji Priya ji, aapki umar kitni hai?'],
        ['29 saal', 'Aapka 10-digit mobile number batayein.'],
        ['9876543210', 'Aapko kya pareshani hai?'],
        ['Daant mein dard hai.', 'Dr. Meera Deshmukh available hain, kya unke saath book kar doon?'],
        ['Haan ji, kar dijiye.', 'Kis tareekh ko aana chahenge?'],
        [
          'Kal subah 11 baje',
          'Priya Mehta, umar 29, 98765 43210, Dr. Meera Deshmukh, 13 December subah 11:00 baje — Kya ye jaankari sahi hai?',
        ],
      ];
      for (const [caller, agent] of turns) {
        emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: caller } } } as LiveServerMessage);
        fakeTransport.emitCallerSpeechEnd();
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Premature save_booking attempt BEFORE caller says yes -> MUST BE BLOCKED!
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-premature-save',
              name: 'save_booking',
              args: {
                name: 'Priya Mehta',
                age: 29,
                phone: '9876543210',
                service: session.getCollectedDetails().service,
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-13',
                time: '11:00 AM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(bookings.length, 0, 'Premature save_booking at summary time MUST be blocked');

      // Caller replies unrelated "WhatsApp hai" (NOT yes!) -> still 0 saved; agent asks once more!
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'WhatsApp hai' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      await new Promise((r) => setTimeout(r, 90));
      fakeTransport.emitPlaybackDone();

      assert.equal(session.getCollectedDetails().confirmed, false);
      assert.equal(bookings.length, 0, 'Unrelated "WhatsApp hai" MUST NOT confirm or save booking');
      assert.ok(
        sentPrompts.some((p) => p.includes('Kya ye jaankari sahi hai?')),
        'After 1st non-yes, agent must ask "Kya ye jaankari sahi hai?" once more'
      );

      // Even if model tries save_booking after "WhatsApp hai" -> STILL BLOCKED!
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-after-whatsapp',
              name: 'save_booking',
              args: {
                name: 'Priya Mehta',
                age: 29,
                phone: '9876543210',
                service: session.getCollectedDetails().service,
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-13',
                time: '11:00 AM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 40));
      fakeTransport.emitPlaybackDone();
      assert.equal(bookings.length, 0, 'save_booking after unrelated reply MUST stay blocked');

      // 2nd non-yes reply -> agent politely offers reception callback WITHOUT saving!
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'ek minute dekhta hoon' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      await new Promise((r) => setTimeout(r, 90));

      assert.equal(bookings.length, 0, 'Nothing may be saved when caller never confirmed');
      assert.ok(
        sentPrompts.some((p) => /callback/i.test(p) && p.includes(NEELDEV_SETTINGS.human_callback_number)),
        `After 2nd non-yes, agent must offer reception callback without saving. Prompts: ${JSON.stringify(sentPrompts)}`
      );
    } finally {
      await session.stop('test 5 done', 'caller_ended');
    }
  });

  it('Test 6: full happy-path booking — each question once, name never overwritten by "हेलो आप क्या पूछ रही हैं?", confirmation spoken once, saved record matches spoken summary', async () => {
    const fakeTransport = createMockTransport();
    const { repo, bookings } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();

    // Verify unsent WhatsApp/SMS confirmation promise is blocked by guard
    const smsPromiseVerdict = validateOutboundSpeech({
      text: 'Aapki appointment book ho gayi hai, WhatsApp par confirmation message aa jayega.',
      details: {
        intent: 'booking',
        name: 'Suresh Kumar',
        age: '40',
        phone: '98765 43210',
        service: 'Daant mein dard',
        doctor_name: 'Dr. Meera Deshmukh',
        date: '2026-12-14',
        time: '11:00 AM',
        matchedBookingId: '',
        noShowReason: '',
        confirmed: true,
      },
      currentStep: 'confirm',
      stepQuestionsEmitted: new Set(['name', 'age', 'phone', 'service', 'doctor', 'date', 'time', 'confirm']),
      lockedFields: new Set(['name', 'age', 'phone', 'service', 'doctor_name', 'date', 'time']),
      confirmationLocked: true,
    });
    assert.equal(smsPromiseVerdict.allowed, false);
    assert.equal(smsPromiseVerdict.reason, 'unsent_confirmation_promise');

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      liveConnectFn: async (params) => {
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller first asks "हेलो आप क्या पूछ रही हैं?" -> MUST NOT overwrite name!
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'हेलो आप क्या पूछ रही हैं?' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();
      assert.equal(session.getCollectedDetails().name, '', 'Question "हेलो आप क्या पूछ रही हैं?" MUST NEVER populate name');

      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Kripya apna poora naam batayein.' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      const happyTurns: Array<[string, string]> = [
        ['Mera naam Suresh Kumar hai.', 'Ji Suresh ji, aapki umar kitni hai?'],
        ['40 saal', 'Dhanyavaad, kripya apna 10-digit mobile number batayein.'],
        ['9876543210', 'Aapko kya pareshani hai?'],
        ['Daant mein dard hai.', 'Dr. Meera Deshmukh Mon-Sat 10 AM se 6 PM available hain. Kya unke saath book kar doon?'],
        ['Haan ji, kar dijiye.', 'Kis tareekh ko aana chahenge?'],
        ['Monday subah 11 baje', 'Suresh Kumar, umar 40, 98765 43210, Daant mein dard, Dr. Meera Deshmukh, 14 December subah 11:00 baje — Kya ye jaankari sahi hai?'],
      ];
      for (const [caller, agent] of happyTurns) {
        emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: caller } } } as LiveServerMessage);
        fakeTransport.emitCallerSpeechEnd();
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Even if caller asks "हेलो आप क्या पूछ रही हैं?" later, locked name MUST stay "Suresh Kumar"
      assert.equal(session.getCollectedDetails().name, 'Suresh Kumar');
      assert.equal(session.getCollectedDetails().date, '2026-12-14');
      assert.equal(session.getCollectedDetails().time, '11:00 AM');

      // Caller confirms -> save_booking -> final confirmation spoken EXACTLY ONCE
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'Haan, bilkul sahi hai.' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();

      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-happy-save',
              name: 'save_booking',
              args: {
                name: 'Suresh Kumar',
                age: 40,
                phone: '9876543210',
                service: session.getCollectedDetails().service,
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-14',
                time: '11:00 AM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 35));

      const finalConfLine =
        'Suresh Kumar ji, aapki appointment Dr. Meera Deshmukh ke saath 14 December 2026 ko 11:00 AM par book ho gayi hai. Dhanyavaad!';
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: finalConfLine },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(bookings.length, 1);
      const saved = bookings[0];
      assert.equal(saved.patient_name, 'Suresh Kumar');
      assert.equal(saved.age, 40);
      assert.equal(saved.phone, '9876543210');
      assert.equal(saved.doctor_name, 'Dr. Meera Deshmukh');
      assert.equal(saved.appointment_date, '2026-12-14');
      assert.equal(saved.appointment_time, '11:00 AM');
      assert.ok(saved.service_or_problem.toLowerCase().includes('daant'));

      const spokenAgentLines = session
        .getFullHistory()
        .filter((h) => h.speaker === 'agent')
        .map((h) => h.text);

      // Each question asked once, summary asked once, final confirmation spoken once
      assert.equal(spokenAgentLines.filter((l) => /poora naam/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /umar kitni hai/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /mobile number/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /kya pareshani hai/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /kis tareekh/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /jaankari sahi hai/i.test(l)).length, 1);
      assert.equal(spokenAgentLines.filter((l) => /book ho gayi hai/i.test(l)).length, 1);
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Happy-path booking must have ZERO guard interruptions'
      );
      assert.equal(SHORT_STEP_QUESTION.age, 'Aapki umar kitni hai?');
      assert.equal(CLARIFICATION_LINE.includes('Sorry, sunai nahi diya'), false);
    } finally {
      await session.stop('test 6 done', 'caller_ended');
    }
  });

  it('Test 7: full pure Gemini Live (gemini-3.8-live, no thinkingConfig) mock booking call — captures all fields, reads phone digit-by-digit, saves ONLY after explicit yes, speaks confirmation from saved record, and auto-hangs up after goodbye + 5s silence', async () => {
    const fakeTransport = createMockTransport();
    const { repo, bookings } = createMockRepo();
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio = makeFakePcm16Base64();
    let capturedModel = '';
    let hasThinkingConfig = true;

    const session = new VoiceAgentSession({
      transport: fakeTransport.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createTestConfig(),
      settings: NEELDEV_SETTINGS,
      now: DEC_12_2026,
      liveConnectFn: async (params) => {
        capturedModel = params.model;
        hasThinkingConfig = 'thinkingConfig' in (params.config ?? {});
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: () => {},
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      assert.equal(capturedModel, 'gemini-3.8-live');
      assert.equal(hasThinkingConfig, false, 'Must NEVER send thinkingConfig to gemini-3.8-live');

      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Neeldev Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      const steps: Array<[string, string]> = [
        ['Mujhe appointment book karni hai.', 'Ji zaroor, kripya apna poora naam batayein.'],
        ['Mera naam Kavita Joshi hai.', 'Ji Kavita ji, aapki umar kitni hai?'],
        ['34 saal', 'Dhanyavaad, kripya apna 10-digit mobile number batayein.'],
        ['9876543210', 'Confirm kar rahi hoon: 9, 8, 7, 6, 5, 4, 3, 2, 1, 0. Aapko kya pareshani hai?'],
        ['Daant mein dard hai.', 'Oh, ye sun kar bura laga. Dr. Meera Deshmukh Mon-Sat 10 AM se 6 PM available hain. Kya unke saath book kar doon?'],
        ['Haan ji.', 'Kis tareekh ko aana chahenge?'],
        ['Monday subah 11 baje', 'Kavita Joshi, umar 34, mobile 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, Daant mein dard, Dr. Meera Deshmukh, 14 December subah 11:00 baje — Kya ye jaankari sahi hai?'],
      ];

      for (const [caller, agent] of steps) {
        emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: caller } } } as LiveServerMessage);
        fakeTransport.emitCallerSpeechEnd();
        emitServerMsg.fn?.({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
            outputTranscription: { text: agent },
            turnComplete: true,
          },
        } as LiveServerMessage);
        fakeTransport.emitPlaybackDone();
      }

      // Must NOT save before explicit yes
      assert.equal(bookings.length, 0);

      // Caller says explicit yes -> save_booking executes
      emitServerMsg.fn?.({ serverContent: { inputTranscription: { text: 'Haan, bilkul sahi hai.' } } } as LiveServerMessage);
      fakeTransport.emitCallerSpeechEnd();

      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            {
              id: 'tc-pure-live-save',
              name: 'save_booking',
              args: {
                name: 'Kavita Joshi',
                age: 34,
                phone: '9876543210',
                service: session.getCollectedDetails().service,
                doctor_name: 'Dr. Meera Deshmukh',
                date: '2026-12-14',
                time: '11:00 AM',
              },
            },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 35));

      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].patient_name, 'Kavita Joshi');
      assert.equal(bookings[0].age, 34);
      assert.equal(bookings[0].phone, '9876543210');
      assert.equal(bookings[0].doctor_name, 'Dr. Meera Deshmukh');
      assert.equal(bookings[0].appointment_date, '2026-12-14');
      assert.equal(bookings[0].appointment_time, '11:00 AM');

      // Agent speaks confirmation from saved record + thank-you + Namaste
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'Kavita Joshi ji, aapki appointment Dr. Meera Deshmukh ke saath 14 December 2026 ko 11:00 AM par book ho gayi hai. Dhanyavaad, Namaste!',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Wait up to 2s after closing playback -> call MUST end automatically (never 5s silence timeout)!
      await new Promise((r) => setTimeout(r, 1_500));

      const autoHangup = fakeTransport.events.find((e) => e.type === 'auto_hangup');
      assert.ok(autoHangup, 'Call MUST end by itself within <= 2s after closing goodbye');
      if (autoHangup && autoHangup.type === 'auto_hangup') {
        assert.equal(autoHangup.reason, 'closing_clear_goodbye');
      }

      const agentLines = session
        .getFullHistory()
        .filter((h) => h.speaker === 'agent')
        .map((h) => h.text);
      assert.ok(
        agentLines.some((l) => l.includes('9, 8, 7, 6, 5, 4, 3, 2, 1, 0')),
        'Phone must be read back digit by digit'
      );
      assert.ok(
        agentLines.some((l) => l.includes('Kavita Joshi') && l.includes('Dr. Meera Deshmukh') && l.includes('11:00 AM')),
        'Spoken confirmation must match the saved record'
      );
    } finally {
      await session.stop('test 7 cleanup', 'caller_ended');
    }
  });
});
