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
import type { AppConfig } from '../config/env.ts';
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
    onCallerSpeechEnd: () => {},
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
    emitPlaybackDone: () => playbackDoneCb?.(),
  };
}

function createTestConfig(): AppConfig {
  return {
    port: 3000,
    geminiApiKey: 'test-key',
    voiceModel: 'gemini-3.8-live',
    geminiLiveModel: 'gemini-3.8-live',
    geminiLiveVoice: 'Kore',
    mongodbUri: 'mongodb://localhost/test',
    adminPortalPassword: 'test',
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    geminiPricing: {
      usdToInr: 85,
      textInputPer1MUsd: 0.5,
      textOutputPer1MUsd: 2.0,
      audioInputPer1MUsd: 3.0,
      audioOutputPer1MUsd: 12.0,
    },
  } as unknown as AppConfig;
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
    // Cut-off replies across all 4 flows MUST be flagged incomplete
    assert.equal(
      isIncompleteHindiAgentReply('आपके नाम से कोई एक्टिव').incomplete,
      true,
      'Exact reported bug ("आपके नाम से कोई एक्टिव") must trigger recovery'
    );
    assert.equal(
      isIncompleteHindiAgentReply('जी बिल्कुल, आपकी अपॉइंटमेंट डॉक्टर विक्रम').incomplete,
      true
    );
    assert.equal(
      isIncompleteHindiAgentReply('कृपया अपना रजिस्टर्ड').incomplete,
      true
    );
    assert.equal(
      isIncompleteHindiAgentReply('आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं').incomplete,
      true
    );
    assert.equal(
      isIncompleteHindiAgentReply('आपकी उम्र').incomplete,
      true
    );
    assert.equal(
      isIncompleteHindiAgentReply('आपका 10 डिजिट').incomplete,
      true
    );

    // Complete Hindi sentences MUST NOT trigger false recovery
    assert.equal(
      isIncompleteHindiAgentReply(
        'आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है। कृपया अपना रजिस्टर्ड मोबाइल नंबर बताइए।'
      ).incomplete,
      false
    );
    assert.equal(
      isIncompleteHindiAgentReply('कृपया अपना पूरा नाम बताइए').incomplete,
      false
    );
    assert.equal(
      isIncompleteHindiAgentReply('आपकी अपॉइंटमेंट कन्फर्म हो गई है').incomplete,
      false
    );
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

  it('Cancel & Lookup flow: post-find_booking "आपके नाम से कोई एक्टिव अपॉइंटमेंट नहीं मिल रही है, कृपया अपना रजिस्टर्ड मोबाइल नंबर बताइए" NEVER gets chopped off, and cut-off recovery works even with stray noise', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createRepo([]);
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const clientPrompts: string[] = [];
    let forwardedMicFrames = 0;
    const fakeAudio24k = makePcm16Base64(0.05);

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
        emitServerMsg.fn = params.callbacks?.onmessage ?? null;
        params.callbacks?.onopen?.();
        setImmediate(() => {
          emitServerMsg.fn?.({ setupComplete: {} } as LiveServerMessage);
        });
        return {
          sendRealtimeInput: () => {
            forwardedMicFrames += 1;
          },
          sendClientContent: (payload: {
            turns?: Array<{ parts?: Array<{ text?: string }> }>;
          }) => {
            const text = payload.turns?.[0]?.parts?.[0]?.text || '';
            clientPrompts.push(text);
          },
          sendToolResponse: () => {},
          close: () => {},
        } as unknown as Session;
      },
    });

    try {
      await session.start();
      // Greeting
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller says "कैंसिल" -> agent asks for name or registered mobile number
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'मुझे मेरी अपॉइंटमेंट कैंसिल करनी है।' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'जी बिल्कुल। कृपया अपना रजिस्टर्ड मोबाइल नंबर या पूरा नाम बताइए।',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(session.getCollectedDetails().intent, 'cancel');

      // Caller gives name -> Gemini calls find_booking (0 matches)
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'मेरा नाम कृष्णा कनक है।' },
        },
      } as LiveServerMessage);

      const micBeforeTool = forwardedMicFrames;
      emitServerMsg.fn?.({
        toolCall: {
          functionCalls: [
            { id: 'fc-find-zero', name: 'find_booking', args: { name: 'कृष्णा कनक' } },
          ],
        },
      } as unknown as LiveServerMessage);
      // Ambient noise mic frame during tool / post-tool window MUST NOT be forwarded to Gemini!
      fakeTransport.emitMicFrame(makePcm16Base64(0.03));
      await new Promise((r) => setTimeout(r, 30));
      fakeTransport.emitMicFrame(makePcm16Base64(0.03));
      assert.equal(
        forwardedMicFrames,
        micBeforeTool,
        'Ambient room noise during tool execution and post-tool reply startup must be gated from Gemini'
      );

      // Post-tool reply shares 0 active matches and asks for registered mobile number (similar tail to previous turn!)
      // MUST NOT be interrupted by cross_turn_repeat_guard or out_of_order_step!
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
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

      // Now simulate Gemini actually stopping early at "आपके नाम से कोई एक्टिव" with interrupted:true + stray noise
      const promptsBeforeCutoff = clientPrompts.length;
      emitServerMsg.fn?.({
        serverContent: {
          inputTranscription: { text: 'अरे मेरा नंबर चेक करो।' },
        },
      } as LiveServerMessage);
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: { text: 'आपके नाम से कोई एक्टिव' },
          interrupted: true,
        },
      } as LiveServerMessage);
      // Stray noise chunk arrives right after interrupted — MUST NOT kill recovery!
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: '...' } },
      } as LiveServerMessage);

      await new Promise((r) => setTimeout(r, 450));
      assert.ok(
        clientPrompts.length > promptsBeforeCutoff,
        'Cut-off "आपके नाम से कोई एक्टिव" MUST auto-recover even when stray noise follows interrupted:true'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });

  it('Registration & Booking flow: merges paused Hindi caller speech cleanly and intra-turn repeat drops ONLY tail without chopping first sentence audio', async () => {
    const fakeTransport = createFakeTransport();
    const { repo } = createRepo([]);
    const syncHub = new RealtimeSyncHub();
    const emitServerMsg = { fn: null as ((msg: LiveServerMessage) => void) | null };
    const fakeAudio24k = makePcm16Base64(0.05);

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
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      // Caller starts booking with a 500ms mid-sentence pause ("मुझे अपॉइंटमेंट..." + "...बुक करनी है।")
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: 'मुझे अपॉइंटमेंट' } },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 450));
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: ' बुक करनी है। मेरा नाम कृष्णा' } },
      } as LiveServerMessage);
      await new Promise((r) => setTimeout(r, 450));
      emitServerMsg.fn?.({
        serverContent: { inputTranscription: { text: ' शर्मा है।' } },
      } as LiveServerMessage);

      // Agent replies with a repeated tail sentence -> intra_turn_repeat_guard MUST NOT emit { type: 'interrupted' }!
      emitServerMsg.fn?.({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: fakeAudio24k, mimeType: 'audio/pcm;rate=24000' } }],
          },
          outputTranscription: {
            text: 'धन्यवाद कृष्णा जी, आपकी उम्र कितनी है? आपकी उम्र कितनी है?',
          },
          turnComplete: true,
        },
      } as LiveServerMessage);
      fakeTransport.emitPlaybackDone();

      assert.equal(
        session.getCollectedDetails().name,
        'कृष्णा शर्मा',
        'Multi-pause Hindi name across 450ms pauses must be captured in full without premature flush'
      );
      assert.equal(
        fakeTransport.events.filter((e) => e.type === 'interrupted').length,
        0,
        'intra_turn_repeat_guard MUST NOT send interrupted event that chops off clean first sentence playback'
      );
    } finally {
      await session.stop('test done', 'caller_ended');
    }
  });
});
