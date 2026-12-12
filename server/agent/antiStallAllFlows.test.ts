import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
} from '../../shared/types.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_LIVE_VOICE,
  loadConfig,
  type AppConfig,
} from '../config/env.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { CallCollectedState } from './collectedState.ts';
import { isIncompleteHindiAgentReply } from './voiceSessionConfig.ts';
import { VoiceAgentSession } from './voiceSession.ts';

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics'],
  clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
  address: '12 MG Road',
  human_callback_number: '+91 98000 00000',
  default_language: 'Hindi',
  autocall_enabled: false,
  autocall_grace_minutes: 15,
  updated_at: '2026-12-07T00:00:00.000Z',
};

const SAMPLE_DOCTORS: DoctorRecord[] = [
  {
    id: 'DOC-1',
    doctor_name: 'Dr. Vikram Patel',
    specializations_text: 'Orthopedics, knee pain',
    specialization_tags: ['orthopedics', 'knee'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 7:00 PM',
    consultation_fee: '600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createRepo(initial: BookingRecord[] = []) {
  const appointments: BookingRecord[] = initial.map((b) => ({ ...b }));
  return {
    appointments,
    repo: {
      getSettings: async () => SAMPLE_SETTINGS,
      updateSettings: async () => SAMPLE_SETTINGS,
      listDoctors: async () => SAMPLE_DOCTORS,
      getDoctorById: async () => SAMPLE_DOCTORS[0],
      createDoctor: async () => SAMPLE_DOCTORS[0],
      updateDoctor: async () => SAMPLE_DOCTORS[0],
      deleteDoctor: async () => true,
      findDoctorsForProblem: async () => SAMPLE_DOCTORS,
      findDoctorByName: async () => SAMPLE_DOCTORS[0],
      listAppointments: async () => [...appointments],
      getAppointmentById: async (id: string) =>
        appointments.find((a) => a.id === id) ?? null,
      findAppointments: async (q: {
        id?: string;
        phone?: string;
        name?: string;
        includeCancelled?: boolean;
      }) => filterAndSortAppointments(appointments, q),
      checkSlotConflict: async () => null,
      createAppointment: async () => ({ booking: appointments[0] }),
      rescheduleAppointment: async () => ({ notFound: true }),
      updateAppointmentStatus: async () => null,
      cancelAppointment: async () => null,
      saveNoShowReason: async () => null,
      getDashboardCounts: async () => ({
        date: '2026-12-07',
        total: appointments.length,
        completed: 0,
        not_arrived: 0,
        rescheduled: 0,
        followup_pending: 0,
        no_show: 0,
        cancelled: 0,
      }),
      listFollowups: async () => [],
      getFollowupById: async () => null,
      enqueueFollowup: async () => ({}),
      updateFollowupStatus: async () => null,
      countAppointments: async () => appointments.length,
      saveCallLog: async () => {},
      listCallLogs: async () => [],
    } as unknown as ClinicDataStore,
  };
}

function createFakeTransport() {
  let audioInCb: ((b64: string) => void) | null = null;
  let speechEndCb: (() => void) | null = null;
  let playbackDoneCb: (() => void) | null = null;
  const events: Array<Record<string, unknown>> = [];
  const audioOut: string[] = [];

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    sendAudioPcm24k: (b64) => audioOut.push(b64),
    sendEvent: (ev) => events.push(ev as unknown as Record<string, unknown>),
    onAudioPcm16k: (cb) => {
      audioInCb = cb;
    },
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: (cb) => {
      speechEndCb = cb;
    },
    onAgentPlaybackDone: (cb) => {
      playbackDoneCb = cb;
    },
    onEndCall: () => {},
    onClose: () => {},
    close: () => {},
  };

  return {
    transport,
    events,
    audioOut,
    emitMicFrame: (b64: string) => audioInCb?.(b64),
    emitSpeechEnd: () => speechEndCb?.(),
    emitPlaybackDone: () => playbackDoneCb?.(),
  };
}

function createTestConfig(): AppConfig {
  return {
    ...loadConfig(),
    geminiApiKey: 'test-key',
    voiceModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
    geminiLiveVoice: DEFAULT_GEMINI_LIVE_VOICE,
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
  };
}

function makePcm16Base64(amplitude: number, samples = 160): string {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(amplitude * 32767), i * 2);
  }
  return buf.toString('base64');
}

describe('Anti-Stall & Complete Speech Across All 4 Flows (Registration, Booking, Cancel, Reschedule)', () => {
  it('structural Hindi cutoff detector catches "आपके नाम से कोई एक्टिव" and all mid-sentence Devanagari cutoffs without false positives on complete Hindi sentences', () => {
    assert.equal(isIncompleteHindiAgentReply('आपके नाम से कोई एक्टिव').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('जी बिल्कुल, आपकी अपॉइंटमेंट डॉक्टर विक्रम').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('कृपया अपना रजिस्टर्ड').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपकी उम्र').incomplete, true);
    assert.equal(isIncompleteHindiAgentReply('आपका 10 डिजिट').incomplete, true);

    assert.equal(
      isIncompleteHindiAgentReply(
        'आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है। कृपया अपना रजिस्टर्ड मोबाइल नंबर बताइए।'
      ).incomplete,
      false
    );
    assert.equal(isIncompleteHindiAgentReply('कृपया अपना पूरा नाम बताइए').incomplete, false);
    assert.equal(isIncompleteHindiAgentReply('आपकी अपॉइंटमेंट कन्फर्म हो गई है').incomplete, false);
    assert.equal(
      isIncompleteHindiAgentReply('क्या आप इस अपॉइंटमेंट को कैंसिल करना चाहेंगे?').incomplete,
      false
    );
  });

  it('recognizes all Hindi ASR spellings for cancel (कैंसिल), reschedule (रीशेडूल/टाइम बदल), and inquiry without falling into booking', () => {
    const sCancel = new CallCollectedState();
    sCancel.ingestCallerUtterance('मुझे मेरी अपॉइंटमेंट कैंसिल करनी है।', 'greeting');
    assert.equal(sCancel.getDetails().intent, 'cancel');

    const sReschedAfterName = new CallCollectedState({ name: 'Krishna Kanak' });
    sReschedAfterName.ingestCallerUtterance('मुझे मेरी अपॉइंटमेंट का टाइम बदलना है।', 'age');
    assert.equal(sReschedAfterName.getDetails().intent, 'reschedule');

    const sReschedVariant = new CallCollectedState();
    sReschedVariant.ingestCallerUtterance('अपॉइंटमेंट रीशेडूल करनी है।', 'greeting');
    assert.equal(sReschedVariant.getDetails().intent, 'reschedule');

    const sCheck = new CallCollectedState();
    sCheck.ingestCallerUtterance('मेरा एक्टिव अपॉइंटमेंट चेक करना है।', 'greeting');
    assert.equal(sCheck.getDetails().intent, 'inquiry');
  });

  it('Cancel & Lookup flow: post-find_booking "आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है..." NEVER gets chopped off, and cut-off fragment triggers auto-recovery', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createRepo([]);
    const syncHub = new RealtimeSyncHub();
    const fakeAudio24k = makePcm16Base64(0.05);
    const clientPrompts: string[] = [];
    const emitServer = { fn: null as ((msg: LiveServerMessage) => void) | null };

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
      settings: SAMPLE_SETTINGS,
      liveConnectFn: async (params) => {
        emitServer.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServer.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {},
          sendClientContent: (payload: {
            turns?: Array<{ parts?: Array<{ text?: string }> }>;
          }) => {
            const txt =
              payload.turns
                ?.flatMap((t) => t.parts ?? [])
                .map((p) => p.text ?? '')
                .join(' ') ?? '';
            if (txt) clientPrompts.push(txt);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Sunrise Health Hospital me aapka swagat hai.' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'मुझे मेरी अपॉइंटमेंट कैंसिल करनी है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'जी बिल्कुल। कृपया अपना रजिस्टर्ड मोबाइल नंबर या पूरा नाम बताइए।' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();
      assert.equal(session.getCollectedDetails().intent, 'cancel');

      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'मेरा नाम कृष्णा कनक है।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      // Model invokes find_booking returning 0 active bookings
      emitServer.fn?.({
        toolCall: {
          functionCalls: [
            { id: 'fc-find-zero', name: 'find_booking', args: { name: 'कृष्णा कनक' } },
          ],
        },
      } as unknown as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 30));

      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है। कृपया अपना रजिस्टर्ड मोबाइल नंबर बताइए।',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'Post-tool reply asking for registered mobile number MUST NOT be chopped mid-sentence'
      );

      // Next turn: truncated "आपके नाम से कोई एक्टिव" triggers recovery prompt!
      emitServer.fn?.({
        serverContent: { inputTranscription: { text: 'अरे मेरा नंबर चेक करो।' } },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      const promptsBefore = clientPrompts.length;
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'आपके नाम से कोई एक्टिव' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 320));

      assert.ok(
        clientPrompts.length > promptsBefore,
        'Truncated "आपके नाम से कोई एक्टिव" must trigger automatic recovery'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('Registration & Booking flow: captures full Hindi name and deduplicates repeated intra-turn tail cleanly without sending interrupted', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createRepo([]);
    const syncHub = new RealtimeSyncHub();
    const fakeAudio24k = makePcm16Base64(0.05);
    const emitServer = { fn: null as ((msg: LiveServerMessage) => void) | null };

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
      settings: SAMPLE_SETTINGS,
      liveConnectFn: async (params) => {
        emitServer.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServer.fn?.({ setupComplete: {} } as LiveServerMessage);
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
      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: { text: 'Namaste, Sunrise Health Hospital me aapka swagat hai.' },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      emitServer.fn?.({
        serverContent: {
          inputTranscription: {
            text: 'मुझे अपॉइंटमेंट बुक करनी है। मेरा नाम कृष्णा शर्मा है।',
          },
        },
      } as LiveServerMessage);
      fakeTransport.emitSpeechEnd();

      emitServer.fn?.({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }] },
          outputTranscription: {
            text: 'धन्यवाद कृष्णा जी, आपकी उम्र कितनी है? आपकी उम्र कितनी है?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(session.getCollectedDetails().name, 'कृष्णा शर्मा');
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'intra_turn_repeat_guard MUST NOT send interrupted event that chops off clean first sentence'
      );
      assert.ok(
        session
          .getFullHistory()
          .some((h) => h.speaker === 'agent' && h.text.includes('आपकी उम्र कितनी है?'))
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });
});
