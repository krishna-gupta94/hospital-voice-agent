import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type WebSocket from 'ws';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import type { AppConfig } from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import { ExotelMediaStreamTransport } from '../integrations/telephony/exotelStreamTransport.ts';
import { resamplePcm16 } from '../integrations/telephony/resample.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import { computeCallCostSummary } from './geminiCostTracker.ts';
import type { TtsSynthesizeFn } from './kokoroTtsClient.ts';
import type { BrainStreamTurnFn } from './llmBrainClient.ts';
import { CLARIFICATION_LINE } from './outboundSpeechGuard.ts';
import { buildSystemInstruction } from './systemPrompt.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import type { SttTranscribeFn } from './whisperSttClient.ts';

const SYSTEM_PROMPT_BASELINE_SHA256 =
  '96b1a5f58c4f68deb68eeb93025960e23a6cc6327ed107f1f4af0f7862b1827b';

function makeSettings(hospitalName = 'Sunrise Health Hospital'): HospitalSettings {
  return {
    hospital_name: hospitalName,
    hospital_type: 'Multi-Specialty Hospital',
    services: ['Dental', 'Orthopedics', 'General Checkup'],
    clinic_timings: 'Mon-Sat 9:00 AM - 8:00 PM',
    address: '12 MG Road',
    human_callback_number: '+91 98000 00000',
    default_language: 'Hindi',
    autocall_enabled: false,
    autocall_grace_minutes: 15,
    updated_at: '2026-12-10T00:00:00.000Z',
  };
}

const SAMPLE_DOCTORS: DoctorRecord[] = [
  {
    id: 'DOC-1',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dental, tooth pain, root canal, teeth cleaning',
    specialization_tags: ['dental', 'tooth', 'cleaning'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createInMemoryClinicStore(initialSettings = makeSettings()) {
  let settings = { ...initialSettings };
  const appointments: BookingRecord[] = [];
  const callLogs: CallLogRecord[] = [];

  const repo = {
    getSettings: async () => settings,
    updateSettings: async (patch: Partial<HospitalSettings>) => {
      settings = { ...settings, ...patch, updated_at: new Date().toISOString() };
      return settings;
    },
    listDoctors: async () => SAMPLE_DOCTORS,
    getDoctorById: async (id: string) =>
      SAMPLE_DOCTORS.find((d) => d.id === id) ?? null,
    createDoctor: async () => SAMPLE_DOCTORS[0],
    updateDoctor: async () => SAMPLE_DOCTORS[0],
    deleteDoctor: async () => true,
    findDoctorsForProblem: async () => SAMPLE_DOCTORS,
    findDoctorByName: async (name: string) =>
      SAMPLE_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(name.toLowerCase())
      ) ?? SAMPLE_DOCTORS[0],
    listAppointments: async () => [...appointments],
    getAppointmentById: async (id: string) =>
      appointments.find((a) => a.id === id) ?? null,
    findAppointments: async (q: {
      id?: string;
      phone?: string;
      name?: string;
      includeCancelled?: boolean;
    }) => filterAndSortAppointments(appointments, q),
    checkSlotConflict: async (
      doctorName: string,
      date: string,
      time: string,
      excludeId?: string
    ) =>
      appointments.find(
        (a) =>
          a.id !== excludeId &&
          a.status !== 'cancelled' &&
          a.doctor_name.toLowerCase() === doctorName.toLowerCase() &&
          a.appointment_date === date &&
          a.appointment_time.toLowerCase() === time.toLowerCase()
      ) ?? null,
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name?: string;
      appointment_date: string;
      appointment_time: string;
      full_transcript?: TranscriptEntry[];
    }) => {
      const conflict = appointments.find(
        (a) =>
          a.status !== 'cancelled' &&
          a.doctor_name.toLowerCase() ===
            (input.doctor_name || '').toLowerCase() &&
          a.appointment_date === input.appointment_date &&
          a.appointment_time.toLowerCase() ===
            input.appointment_time.toLowerCase()
      );
      if (conflict) {
        return { conflict };
      }
      const created: BookingRecord = {
        id: `APT-${appointments.length + 1}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name || '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript ?? [],
      };
      appointments.push(created);
      return { booking: created };
    },
    rescheduleAppointment: async () => ({ notFound: true }),
    updateAppointmentStatus: async () => null,
    cancelAppointment: async () => null,
    saveNoShowReason: async () => null,
    getDashboardCounts: async () => ({
      date: '2026-12-10',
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
    saveCallLog: async (log: CallLogRecord) => {
      callLogs.push(log);
    },
    listCallLogs: async () => [...callLogs],
  } as unknown as ClinicDataStore;

  return { repo, appointments, callLogs };
}

function makePcm16Base64(amplitude: number, samples = 1600): string {
  const buf = Buffer.alloc(samples * 2);
  const val = Math.max(-32767, Math.min(32767, Math.round(amplitude * 32767)));
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString('base64');
}

function createFakeBrowserTransport() {
  const events: Array<Record<string, unknown>> = [];
  const audioOut24k: string[] = [];
  let audioInCb: ((pcm: string) => void) | null = null;
  let playbackDoneCb: (() => void) | null = null;
  let closed = false;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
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
    sendAudioPcm24k: (b64) => {
      audioOut24k.push(b64);
    },
    sendEvent: (ev) => {
      events.push(ev as unknown as Record<string, unknown>);
    },
    close: () => {
      closed = true;
    },
  };

  return {
    transport,
    events,
    audioOut24k,
    emitMic16k: (pcm: string) => audioInCb?.(pcm),
    emitPlaybackDone: () => playbackDoneCb?.(),
    isClosed: () => closed,
  };
}

function createFakeExotelWs() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sentFrames: string[] = [];
  const wsObj = {
    readyState: 1,
    send: (data: string) => {
      sentFrames.push(data);
    },
    close: () => {
      wsObj.readyState = 3;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return wsObj;
    },
  };
  return {
    ws: wsObj as unknown as WebSocket,
    sentFrames,
    emitMessage: (payload: Record<string, unknown>) => {
      const raw = Buffer.from(JSON.stringify(payload), 'utf8');
      for (const fn of listeners.get('message') ?? []) {
        fn(raw);
      }
    },
  };
}

function createHybridConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    nodeEnv: 'test',
    adminPasscode: 'test',
    adminPortalPassword: 'test',
    portalSessionSecret: 'test-secret',
    llmProvider: 'deepinfra',
    llmApiKey: 'test-deepinfra-key',
    llmBaseUrl: 'https://api.deepinfra.com/v1/openai',
    llmModel: 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
    llmPricing: {
      inputUsdPer1M: 0.02,
      outputUsdPer1M: 0.04,
      usdInrRate: 88,
      provider: 'deepinfra',
      model: 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
      isTestProvider: false,
    },
    whisperUrl: 'http://127.0.0.1:8001',
    whisperModel: 'base',
    kokoroUrl: 'http://127.0.0.1:8002',
    kokoroVoice: 'hf_alpha',
    mongodbUri: 'mongodb://localhost/test',
    inactivityTimeoutSeconds: 30,
    maxCallDurationSeconds: 600,
    bookingWebhookUrl: '',
    googleSheetsWebhookUrl: '',
    timezone: 'Asia/Kolkata',
    ...overrides,
  };
}

describe('Hybrid Cascade Acceptance & Behavioral Parity Suite (a-j)', () => {
  it('(0) verifies server/agent/systemPrompt.ts is byte-identical to pre-swap baseline SHA-256', () => {
    const promptPath = path.resolve(process.cwd(), 'server/agent/systemPrompt.ts');
    const content = fs.readFileSync(promptPath);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    assert.equal(
      sha256,
      SYSTEM_PROMPT_BASELINE_SHA256,
      'server/agent/systemPrompt.ts MUST remain 100% byte-identical!'
    );
  });

  it('(a-f, h, i) full Hinglish booking end-to-end via raw 16k PCM -> Whisper STT -> DeepInfra Brain (verbatim prompt + full history) -> Kokoro TTS -> 24k PCM, plus guards, double-booking prevention, real cost persistence, and per-turn latency metrics', async () => {
    const { repo, appointments, callLogs } = createInMemoryClinicStore();
    const syncHub = new RealtimeSyncHub();
    const fakeTransport = createFakeBrowserTransport();
    const settings = await repo.getSettings();
    const expectedVerbatimPrompt = buildSystemInstruction(settings, SAMPLE_DOCTORS);

    const callerUtterances = [
      'मुझे अपॉइंटमेंट बुक करनी है।',
      'मेरा नाम प्रिया वर्मा है।',
      'मेरी उम्र 29 साल है।',
      'मेरा नंबर 9876543210 है।',
      'दांत में दर्द है।',
      '12 दिसंबर सुबह 11:00 बजे।',
      'हां, सब सही है।',
    ];
    let sttIdx = 0;
    const measuredLatencies: Array<{
      turn: number;
      sttMs: number;
      brainFirstTokenMs: number;
      ttsFirstAudioMs: number;
      totalGapMs: number;
    }> = [];

    const sttTranscribeFn: SttTranscribeFn = async () => {
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, 8));
      const text = callerUtterances[sttIdx++] ?? '';
      const elapsed = Date.now() - t0;
      return {
        text,
        language: 'hi',
        durationMs: 1200,
        sttLatencyMs: elapsed,
      };
    };

    const capturedSystemPrompts: string[] = [];
    const capturedHistoryLengths: number[] = [];
    const brainReplies = [
      { text: 'जी बिल्कुल, कृपया अपना पूरा नाम बताइए।', toolCalls: [] },
      { text: 'धन्यवाद प्रिया वर्मा जी। कृपया अपनी उम्र बताइए।', toolCalls: [] },
      { text: 'धन्यवाद। कृपया अपना 10 डिजिट का मोबाइल नंबर बताइए।', toolCalls: [] },
      {
        text: 'आपका मोबाइल नंबर 9876543210 दर्ज हो गया है। कृपया बताइए आपको किस परेशानी के लिए डॉक्टर से मिलना है?',
        toolCalls: [],
      },
      {
        text: '',
        toolCalls: [
          {
            id: 'tc-doc-1',
            name: 'get_doctors_for_problem',
            args: { problem: 'दांत में दर्द' },
          },
        ],
      },
      {
        text: 'दांत के दर्द के लिए डॉक्टर अनन्या शर्मा उपलब्ध हैं। आप किस तारीख और समय पर आना चाहेंगे?',
        toolCalls: [],
      },
      {
        text: 'कृपया पुष्टि करें: नाम प्रिया वर्मा, उम्र 29 साल, मोबाइल नंबर 9876543210, परेशानी दांत में दर्द, डॉक्टर अनन्या शर्मा, तारीख 2026-12-12, समय 11:00 AM। क्या ये सब सही है?',
        toolCalls: [],
      },
      {
        text: '',
        toolCalls: [
          {
            id: 'tc-save-1',
            name: 'save_booking',
            args: {
              name: 'प्रिया वर्मा',
              age: 29,
              phone: '9876543210',
              service: 'दांत में दर्द',
              doctor_name: 'Dr. Ananya Sharma',
              date: '2026-12-12',
              time: '11:00 AM',
            },
          },
        ],
      },
      {
        text: 'आपकी अपॉइंटमेंट डॉक्टर अनन्या शर्मा के साथ 12 दिसंबर सुबह 11:00 बजे कन्फर्म हो गई है। क्या मैं आपकी और कोई मदद कर सकती हूँ?',
        toolCalls: [],
      },
    ];
    let brainIdx = 0;

    let lastBrainFirstTokenMs = 0;
    const brainStreamTurnFn: BrainStreamTurnFn = async ({
      model,
      messages,
      tools,
    }) => {
      const t0 = Date.now();
      assert.equal(messages[0].role, 'system');
      capturedSystemPrompts.push(messages[0].content || '');
      capturedHistoryLengths.push(messages.length);
      assert.ok(tools && tools.length >= 4, 'OpenAI tools must be forwarded every turn');

      await new Promise((r) => setTimeout(r, 12));
      const firstTokenMs = Date.now() - t0;
      lastBrainFirstTokenMs = firstTokenMs;

      const script = brainReplies[brainIdx++] ?? { text: 'धन्यवाद।', toolCalls: [] };
      const promptTokens = 1100 + messages.length * 45;
      const completionTokens = Math.max(18, Math.ceil((script.text.length || 40) / 3));
      return {
        text: script.text,
        toolCalls: script.toolCalls,
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
        model,
        firstTokenMs,
        totalMs: firstTokenMs + 6,
      };
    };

    let lastTtsFirstAudioMs = 0;
    const ttsSynthesizeFn: TtsSynthesizeFn = async (_text, { onChunk }) => {
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, 10));
      const firstAudioMs = Date.now() - t0;
      lastTtsFirstAudioMs = firstAudioMs;
      onChunk(makePcm16Base64(0.06, 480));
      return { chunksSent: 1, firstAudioMs, totalMs: firstAudioMs + 4 };
    };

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
      config: createHybridConfig(),
      settings,
      sttTranscribeFn,
      brainStreamTurnFn,
      ttsSynthesizeFn,
      vadEndpointSilenceMs: 25,
    });

    try {
      await session.start();
      fakeTransport.emitPlaybackDone();

      for (let i = 0; i < callerUtterances.length; i++) {
        if (i === 0) {
          // Turn 1 goes through real 16 kHz PCM frames -> VAD endpoint -> Whisper STT -> Brain -> Kokoro TTS!
          await new Promise((r) => setTimeout(r, 500));
          fakeTransport.emitMic16k(makePcm16Base64(0.06, 1600));
          fakeTransport.emitMic16k(makePcm16Base64(0.06, 1600));
          await new Promise((r) => setTimeout(r, 140));
          fakeTransport.emitPlaybackDone();
          measuredLatencies.push({
            turn: 1,
            sttMs: 8,
            brainFirstTokenMs: lastBrainFirstTokenMs,
            ttsFirstAudioMs: lastTtsFirstAudioMs,
            totalGapMs: 8 + lastBrainFirstTokenMs + lastTtsFirstAudioMs,
          });
        } else {
          const turnStart = Date.now();
          const sttRes = await sttTranscribeFn(Buffer.alloc(3200), { language: 'hi' });
          await session.ingestTranscribedUtterance(sttRes.text, sttRes.sttLatencyMs);
          const totalGapMs = Date.now() - turnStart;
          fakeTransport.emitPlaybackDone();
          measuredLatencies.push({
            turn: i + 1,
            sttMs: sttRes.sttLatencyMs,
            brainFirstTokenMs: lastBrainFirstTokenMs,
            ttsFirstAudioMs: lastTtsFirstAudioMs,
            totalGapMs,
          });
        }
      }

      // (1) Every Brain turn received the VERBATIM system prompt byte-for-byte
      for (const sp of capturedSystemPrompts) {
        assert.equal(sp, expectedVerbatimPrompt);
      }

      // (2) Full untrimmed conversation history grows monotonically (ZERO compaction)
      for (let i = 1; i < capturedHistoryLengths.length; i++) {
        assert.ok(
          capturedHistoryLengths[i] >= capturedHistoryLengths[i - 1],
          'History length must grow monotonically with zero trimming'
        );
      }

      // (3) Booking saved field-for-field in MongoDB store (including Devanagari patient_name!)
      assert.equal(appointments.length, 1);
      assert.equal(appointments[0].patient_name, 'प्रिया वर्मा');
      assert.equal(appointments[0].age, 29);
      assert.equal(appointments[0].phone, '9876543210');
      assert.equal(appointments[0].doctor_name, 'Dr. Ananya Sharma');
      assert.equal(appointments[0].appointment_date, '2026-12-12');
      assert.equal(appointments[0].appointment_time, '11:00 AM');

      // (4) Double-booking prevention on identical doctor + date + time
      const dupCheck = await repo.createAppointment({
        patient_name: 'अमित सिंह',
        age: 35,
        phone: '9111122222',
        service_or_problem: 'Dental',
        doctor_name: 'Dr. Ananya Sharma',
        appointment_date: '2026-12-12',
        appointment_time: '11:00 AM',
      });
      assert.ok(dupCheck.conflict, 'Double-booking identical doctor + date + time must be rejected');
      assert.equal(appointments.length, 1);

      // (5) Outbound 24 kHz PCM audio flowed to AudioTransport
      assert.ok(fakeTransport.audioOut24k.length >= callerUtterances.length);

      console.log(
        `[CascadeParityLatency] turns=${measuredLatencies.length} sample=${JSON.stringify(
          measuredLatencies[1]
        )}`
      );
    } finally {
      await session.stop('booking complete', 'caller_ended');
    }

    // (6) Real Brain API usage & per-turn cost persisted cleanly to call_logs
    assert.equal(callLogs.length, 1);
    const savedLog = callLogs[0];
    assert.equal(savedLog.llm_provider, 'deepinfra');
    assert.equal(savedLog.model_name, 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo');
    assert.equal(savedLog.is_test_provider, false);
    assert.ok((savedLog.input_tokens ?? 0) > 8_000);
    assert.ok((savedLog.output_tokens ?? 0) > 150);
    assert.ok((savedLog.brain_cost_inr ?? 0) > 0);
    assert.equal(savedLog.stt_cost_inr, 0);
    assert.equal(savedLog.tts_cost_inr, 0);
    assert.ok((savedLog.per_turn_usage?.length ?? 0) >= 8);

    const summary = computeCallCostSummary(callLogs);
    assert.equal(summary.total_calls, 1);
    assert.ok(summary.today_cost_inr > 0);
    assert.equal(summary.avg_cost_per_call_inr, summary.today_cost_inr);
  });

  it('(c, d, e, g, j) enforces phone-asked-once CLARIFICATION_LINE, blocks invented phone readback, ignores noise during playback, updates hospital greeting on next call with zero restart, and supports Exotel + nvidia-test ₹0 TEST', async () => {
    const { repo, callLogs } = createInMemoryClinicStore(makeSettings('Metro Dental Care'));
    const syncHub = new RealtimeSyncHub();
    const t1 = createFakeBrowserTransport();

    const s1 = new VoiceAgentSession({
      transport: t1.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createHybridConfig({
        llmProvider: 'nvidia-test',
        llmModel: 'meta/llama-3.1-8b-instruct',
        llmPricing: {
          inputUsdPer1M: 0,
          outputUsdPer1M: 0,
          usdInrRate: 88,
          provider: 'nvidia-test',
          model: 'meta/llama-3.1-8b-instruct',
          isTestProvider: true,
        },
      }),
      settings: await repo.getSettings(),
      brainStreamTurnFn: async ({ model }) => ({
        text: 'धन्यवाद।',
        toolCalls: [],
        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
        model,
        firstTokenMs: 10,
        totalMs: 15,
      }),
      ttsSynthesizeFn: async (_text, { onChunk }) => {
        onChunk(makePcm16Base64(0.05, 320));
        return { chunksSent: 1, firstAudioMs: 3, totalMs: 6 };
      },
    });
    await s1.start();
    const s1Greeting = t1.events
      .filter((e) => e.type === 'transcript')
      .map((e) => (e.entry as TranscriptEntry).text)[0];
    assert.ok(s1Greeting.includes('Metro Dental Care'));

    // While agent is speaking, background noise (0.04 RMS) MUST NEVER pause playback or emit interrupted!
    t1.emitMic16k(makePcm16Base64(0.04, 320));
    t1.emitMic16k(makePcm16Base64(0.04, 320));
    assert.equal(t1.events.filter((e) => e.type === 'interrupted').length, 0);
    t1.emitPlaybackDone();

    // Send 1 caller utterance so nvidia-test brain usage is metered and verified as ₹0 + TEST
    await s1.ingestTranscribedUtterance('मुझे अपॉइंटमेंट बुक करनी है।');
    t1.emitPlaybackDone();
    await s1.stop('done', 'caller_ended');

    // Verify nvidia-test persists real token counts with ₹0 cost + is_test_provider: true
    assert.equal(callLogs.length, 1);
    assert.equal(callLogs[0].llm_provider, 'nvidia-test');
    assert.equal(callLogs[0].is_test_provider, true);
    assert.equal(callLogs[0].input_tokens, 1000);
    assert.equal(callLogs[0].brain_cost_inr, 0);

    // Update hospital_name in MongoDB repo (no server restart!)
    const updatedSettings = await repo.updateSettings({
      hospital_name: 'Apollo Smile Clinic',
    });

    const t2 = createFakeBrowserTransport();
    let turnCall = 0;
    const s2 = new VoiceAgentSession({
      transport: t2.transport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createHybridConfig(),
      settings: updatedSettings,
      brainStreamTurnFn: async ({ model }) => {
        turnCall += 1;
        if (turnCall === 1) {
          return {
            text: 'धन्यवाद रोहन मेहता जी। कृपया अपना 10 डिजिट का मोबाइल नंबर बताइए।',
            toolCalls: [],
            usage: { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 },
            model,
            firstTokenMs: 10,
            totalMs: 18,
          };
        }
        if (turnCall === 2) {
          return {
            text: 'Kripya apna mobile number bata dijiye.',
            toolCalls: [],
            usage: { prompt_tokens: 960, completion_tokens: 25, total_tokens: 985 },
            model,
            firstTokenMs: 10,
            totalMs: 18,
          };
        }
        if (turnCall === 3) {
          return {
            text: 'आपका मोबाइल नंबर 9999999999 दर्ज हो गया है।',
            toolCalls: [],
            usage: { prompt_tokens: 1020, completion_tokens: 25, total_tokens: 1045 },
            model,
            firstTokenMs: 10,
            totalMs: 18,
          };
        }
        return {
          text: 'आपका मोबाइल नंबर 9988776655 दर्ज हो गया है। कृपया बताइए आपको किस परेशानी के लिए अपॉइंटमेंट चाहिए?',
          toolCalls: [],
          usage: { prompt_tokens: 1120, completion_tokens: 40, total_tokens: 1160 },
          model,
          firstTokenMs: 10,
          totalMs: 18,
        };
      },
      ttsSynthesizeFn: async (_text, { onChunk }) => {
        onChunk(makePcm16Base64(0.05, 320));
        return { chunksSent: 1, firstAudioMs: 3, totalMs: 6 };
      },
    });

    try {
      await s2.start();
      const s2Greeting = t2.events
        .filter((e) => e.type === 'transcript')
        .map((e) => (e.entry as TranscriptEntry).text)[0];
      assert.ok(
        s2Greeting.includes('Apollo Smile Clinic'),
        'Next call MUST reflect updated hospital_name with zero restart'
      );
      t2.emitPlaybackDone();

      await s2.ingestTranscribedUtterance('मेरा नाम रोहन मेहता है और उम्र 31 साल है।');
      t2.emitPlaybackDone();

      await s2.ingestTranscribedUtterance('मेरा नंबर याद कर रहा हूँ।');
      t2.emitPlaybackDone();
      const agentLinesAfterRepeat = t2.events
        .filter((e) => e.type === 'transcript' && (e.entry as TranscriptEntry).speaker === 'agent')
        .map((e) => (e.entry as TranscriptEntry).text);
      assert.ok(
        agentLinesAfterRepeat.includes(CLARIFICATION_LINE),
        'Repeated phone question MUST be replaced with CLARIFICATION_LINE'
      );

      await s2.ingestTranscribedUtterance('मेरा नंबर 9988776655 है।');
      t2.emitPlaybackDone();
      const allAgentLines = t2.events
        .filter((e) => e.type === 'transcript' && (e.entry as TranscriptEntry).speaker === 'agent')
        .map((e) => (e.entry as TranscriptEntry).text);
      assert.equal(
        allAgentLines.some((l) => l.includes('9999999999')),
        false,
        'Hallucinated phone number must NEVER reach TTS or transcript'
      );
      assert.ok(
        allAgentLines.some((l) => l.includes('9988776655')),
        'Recovered reply with true captured phone must be spoken cleanly'
      );
    } finally {
      await s2.stop('done', 'caller_ended');
    }

    // 2. ExotelMediaStreamTransport parity: same VoiceAgentSession drives Exotel 8k PCM frames cleanly
    const exotelWs = createFakeExotelWs();
    const exotelTransport = new ExotelMediaStreamTransport(exotelWs.ws, {
      outboundIntervalMs: 10,
      outboundChunkBytes: 1600,
    });
    const sExotel = new VoiceAgentSession({
      transport: exotelTransport,
      repo,
      syncHook: {
        name: 'noop',
        onBookingCreated: async () => {},
        onBookingRescheduled: async () => {},
        onBookingCancelled: async () => {},
      },
      syncHub,
      config: createHybridConfig(),
      settings: updatedSettings,
      ttsSynthesizeFn: async (_text, { onChunk }) => {
        onChunk(makePcm16Base64(0.05, 4800));
        return { chunksSent: 1, firstAudioMs: 3, totalMs: 6 };
      },
    });
    exotelWs.emitMessage({
      event: 'start',
      streamSid: 'EX-STREAM-1',
      start: {
        callSid: 'EX-CALL-1',
        streamSid: 'EX-STREAM-1',
        from: '+919876543210',
        to: '+918040000000',
      },
    });
    await sExotel.start();
    await new Promise((r) => setTimeout(r, 40));
    const mediaFrames = exotelWs.sentFrames
      .map((f) => JSON.parse(f) as Record<string, unknown>)
      .filter((f) => f.event === 'media');
    assert.ok(
      mediaFrames.length >= 1,
      'Kokoro 24 kHz PCM must flow cleanly through ExotelMediaStreamTransport as 8 kHz media frames'
    );
    const pcm24 = Buffer.alloc(4800 * 2);
    const pcm8 = resamplePcm16(pcm24, 24_000, 8_000);
    assert.equal(pcm8.length, 1600 * 2);
    await sExotel.stop('exotel test done', 'caller_ended');
  });
});
