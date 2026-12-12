import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import {
  buildCloudflareBaseUrl,
  DEFAULT_CF_3B_INPUT_USD_PER_1M,
  DEFAULT_CF_3B_OUTPUT_USD_PER_1M,
  DEFAULT_CLOUDFLARE_MODEL,
  DEFAULT_LLM_MODEL,
  loadConfig,
  type AppConfig,
} from '../config/env.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import type { BookingSyncHook } from '../integrations/sync/syncHook.ts';
import type { AudioTransport } from '../integrations/telephony/transport.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';
import { filterAndSortAppointments } from '../storage/appointmentMatcher.ts';
import {
  calculateCloudflareNeurons,
  computeCallCostSummary,
} from './geminiCostTracker.ts';
import type { TtsSynthesizeFn } from './kokoroTtsClient.ts';
import {
  BrainApiError,
  LlmBrainClient,
  type BrainChatMessage,
} from './llmBrainClient.ts';
import { buildSystemInstruction } from './systemPrompt.ts';
import { VoiceAgentSession } from './voiceSession.ts';
import type { SttTranscribeFn } from './whisperSttClient.ts';

const SYSTEM_PROMPT_BASELINE_SHA256 =
  '96b1a5f58c4f68deb68eeb93025960e23a6cc6327ed107f1f4af0f7862b1827b';

const NOOP_SYNC_HOOK: BookingSyncHook = {
  name: 'noop',
  onBookingCreated: async () => {},
  onBookingRescheduled: async () => {},
  onBookingCancelled: async () => {},
};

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
      const doctor = input.doctor_name || SAMPLE_DOCTORS[0].doctor_name;
      const conflict = appointments.find(
        (a) =>
          a.status !== 'cancelled' &&
          a.doctor_name.toLowerCase() === doctor.toLowerCase() &&
          a.appointment_date === input.appointment_date &&
          a.appointment_time.toLowerCase() === input.appointment_time.toLowerCase()
      );
      if (conflict) {
        return { booking: null, conflict };
      }
      const record: BookingRecord = {
        id: `APT-${1001 + appointments.length}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: doctor,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        full_transcript: input.full_transcript ?? [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      appointments.push(record);
      return { booking: record, conflict: null };
    },
    rescheduleAppointment: async () => null,
    cancelAppointment: async () => null,
    updateAppointment: async () => null,
    deleteAppointment: async () => false,
    updateFollowupState: async () => null,
    listPendingFollowups: async () => [],
    listCallLogs: async () => [...callLogs],
    saveCallLog: async (record: CallLogRecord) => {
      callLogs.push(record);
      return record;
    },
  } as unknown as ClinicDataStore;

  return {
    repo,
    appointments,
    callLogs,
  };
}

function createFakeBrowserTransport() {
  const events: Array<Record<string, unknown>> = [];
  const audioOut24k: string[] = [];
  let playbackDoneCb: (() => void) | null = null;
  let closeCb: ((reason: string) => void) | null = null;
  let closed = false;

  const transport: AudioTransport = {
    transportType: 'browser-ws',
    onAudioPcm16k: () => {},
    onCallerSpeechStart: () => {},
    onCallerSpeechEnd: () => {},
    onAgentPlaybackDone: (cb) => {
      playbackDoneCb = cb;
    },
    onEndCall: () => {},
    onClose: (cb) => {
      closeCb = cb;
    },
    sendAudioPcm24k: (b64) => {
      audioOut24k.push(b64);
    },
    sendEvent: (ev) => {
      events.push(ev as unknown as Record<string, unknown>);
    },
    close: () => {
      closed = true;
      closeCb?.('closed');
    },
  };

  return {
    transport,
    events,
    audioOut24k,
    emitPlaybackDone: () => playbackDoneCb?.(),
    isClosed: () => closed,
  };
}

interface CfMockCapturedRequest {
  url: string;
  authHeader: string | undefined;
  body: {
    model: string;
    messages: BrainChatMessage[];
    tools?: unknown[];
    tool_choice?: string;
    stream?: boolean;
    stream_options?: { include_usage?: boolean };
  };
}

type CfMockHandler = (
  req: CfMockCapturedRequest,
  callIndex: number,
  res: http.ServerResponse
) => void;

function writeSseChunk(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function writeSseTextReply(
  res: http.ServerResponse,
  model: string,
  text: string,
  usage: { prompt_tokens: number; completion_tokens: number }
): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const words = text.split(' ');
  for (let i = 0; i < words.length; i += 1) {
    const piece = i === 0 ? words[i] : ` ${words[i]}`;
    writeSseChunk(res, {
      model,
      choices: [{ delta: { content: piece }, finish_reason: null }],
    });
  }
  writeSseChunk(res, {
    model,
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
    },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCall(
  res: http.ServerResponse,
  model: string,
  toolCall: {
    id: string;
    name: string;
    arguments: string | Record<string, unknown>;
  },
  usage: { prompt_tokens: number; completion_tokens: number }
): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  writeSseChunk(res, {
    model,
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: toolCall.id,
              type: 'function',
              function: {
                name: toolCall.name,
                arguments: toolCall.arguments,
              },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
    },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startMockCloudflareServer(handler: CfMockHandler): Promise<{
  baseUrl: string;
  accountId: string;
  captured: CfMockCapturedRequest[];
  close: () => Promise<void>;
}> {
  const accountId = 'cf-acc-test-9911';
  const captured: CfMockCapturedRequest[] = [];
  let callIndex = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      const record: CfMockCapturedRequest = {
        url: req.url || '',
        authHeader: req.headers.authorization,
        body,
      };
      captured.push(record);
      const currentIdx = callIndex;
      callIndex += 1;
      handler(record, currentIdx, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/client/v4/accounts/${accountId}/ai/v1`;

  return {
    baseUrl,
    accountId,
    captured,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

function makeFakeTts(spokenTexts: string[]): TtsSynthesizeFn {
  return async (text, options) => {
    spokenTexts.push(text);
    const pcm = Buffer.alloc(1920, 0).toString('base64');
    options.onChunk(pcm);
    return {
      chunksSent: 1,
      firstAudioMs: 4,
      totalMs: 6,
    };
  };
}

const dummyStt: SttTranscribeFn = async () => ({
  text: '',
  language: 'hi',
  durationMs: 100,
  sttLatencyMs: 5,
});

describe('Cloudflare Workers AI (Llama 3.2 3B) Brain Integration & Acceptance Suite', () => {
  it('Test (b): server/agent/systemPrompt.ts is byte-identical (SHA-256 unchanged)', () => {
    const filePath = path.resolve(process.cwd(), 'server/agent/systemPrompt.ts');
    const sha256 = crypto
      .createHash('sha256')
      .update(fs.readFileSync(filePath))
      .digest('hex');
    assert.equal(sha256, SYSTEM_PROMPT_BASELINE_SHA256);
  });

  it('Test (g): LLM_PROVIDER switches cleanly between cloudflare and deepinfra via env config only', () => {
    const cfConfig = loadConfig({
      LLM_PROVIDER: 'cloudflare',
      CLOUDFLARE_ACCOUNT_ID: 'acc-12345',
      CLOUDFLARE_API_TOKEN: 'cf-secret-token-never-logged',
      USD_INR_RATE: '88',
    });

    assert.equal(cfConfig.llmProvider, 'cloudflare');
    assert.equal(cfConfig.llmBaseUrl, buildCloudflareBaseUrl('acc-12345'));
    assert.equal(
      cfConfig.llmBaseUrl,
      'https://api.cloudflare.com/client/v4/accounts/acc-12345/ai/v1'
    );
    assert.equal(cfConfig.llmModel, DEFAULT_CLOUDFLARE_MODEL);
    assert.equal(cfConfig.llmModel, '@cf/meta/llama-3.2-3b-instruct');
    assert.equal(cfConfig.llmApiKey, 'cf-secret-token-never-logged');
    assert.equal(cfConfig.llmPricing.inputUsdPer1M, DEFAULT_CF_3B_INPUT_USD_PER_1M);
    assert.equal(cfConfig.llmPricing.outputUsdPer1M, DEFAULT_CF_3B_OUTPUT_USD_PER_1M);
    assert.equal(cfConfig.llmPricing.isTestProvider, false);

    // Switching back to deepinfra requires ZERO code changes — config only
    const diConfig = loadConfig({
      LLM_PROVIDER: 'deepinfra',
      LLM_API_KEY: 'di-secret-token',
      USD_INR_RATE: '88',
    });

    assert.equal(diConfig.llmProvider, 'deepinfra');
    assert.equal(diConfig.llmBaseUrl, 'https://api.deepinfra.com/v1/openai');
    assert.equal(diConfig.llmModel, DEFAULT_LLM_MODEL);
    assert.equal(diConfig.llmApiKey, 'di-secret-token');
    assert.equal(diConfig.llmPricing.inputUsdPer1M, 0.02);
    assert.equal(diConfig.llmPricing.outputUsdPer1M, 0.04);
    assert.equal(diConfig.llmPricing.isTestProvider, false);
  });

  it('Test (a), (d), (e): Full Cloudflare scripted booking over real HTTP SSE, object-typed tool args, double-booking refusal, and portal Neurons/cost totals', async () => {
    const store = createInMemoryClinicStore(makeSettings('Sunrise Health Hospital'));
    const spokenTexts: string[] = [];
    const expectedToken = 'cf-live-test-token-redacted';

    const cfServer = await startMockCloudflareServer((req, _idx, res) => {
      assert.equal(
        req.url,
        '/client/v4/accounts/cf-acc-test-9911/ai/v1/chat/completions'
      );
      assert.equal(req.authHeader, `Bearer ${expectedToken}`);
      assert.equal(req.body.model, '@cf/meta/llama-3.2-3b-instruct');
      assert.ok(Array.isArray(req.body.tools) && req.body.tools.length >= 6);

      const lastMsg = req.body.messages[req.body.messages.length - 1];
      const lastUser = [...req.body.messages]
        .reverse()
        .find((m) => m.role === 'user');
      const userText =
        lastUser && typeof lastUser.content === 'string'
          ? lastUser.content.toLowerCase()
          : '';

      if (lastMsg.role === 'tool' && lastMsg.name === 'get_doctors_for_problem') {
        writeSseTextReply(
          res,
          req.body.model,
          'दांत के दर्द के लिए डॉक्टर अनन्या शर्मा उपलब्ध हैं। आप किस तारीख और समय पर आना चाहेंगे?',
          { prompt_tokens: 2650, completion_tokens: 34 }
        );
        return;
      }

      if (lastMsg.role === 'tool' && lastMsg.name === 'save_booking') {
        const toolPayload = JSON.parse(lastMsg.content) as {
          ok?: boolean;
          booking?: { id?: string };
          booking_id?: string;
          error?: string;
          conflict?: boolean;
        };
        if (toolPayload.ok || toolPayload.booking?.id || toolPayload.booking_id) {
          const bid = toolPayload.booking?.id || toolPayload.booking_id || 'APT-1001';
          writeSseTextReply(
            res,
            req.body.model,
            `आपकी अपॉइंटमेंट डॉक्टर अनन्या शर्मा के साथ 2026-12-15 सुबह 11:00 बजे कन्फर्म हो गई है, बुकिंग आईडी ${bid} है। क्या मैं आपकी और कोई मदद कर सकती हूं?`,
            { prompt_tokens: 3450, completion_tokens: 36 }
          );
        } else {
          writeSseTextReply(
            res,
            req.body.model,
            'यह स्लॉट पहले से बुक है। कृपया कोई और समय बताइए।',
            { prompt_tokens: 3500, completion_tokens: 24 }
          );
        }
        return;
      }

      if (userText.includes('अपॉइंटमेंट बुक')) {
        writeSseTextReply(
          res,
          req.body.model,
          'जी बिल्कुल, कृपया अपना पूरा नाम बताइए।',
          { prompt_tokens: 1850, completion_tokens: 20 }
        );
        return;
      }

      if (userText.includes('राहुल वर्मा')) {
        writeSseTextReply(
          res,
          req.body.model,
          'धन्यवाद राहुल वर्मा जी। कृपया अपनी उम्र बताइए।',
          { prompt_tokens: 2050, completion_tokens: 20 }
        );
        return;
      }

      if (userText.includes('9876543210')) {
        writeSseTextReply(
          res,
          req.body.model,
          'आपका मोबाइल नंबर 9876543210 दर्ज हो गया है। कृपया बताइए आपको किस परेशानी के लिए डॉक्टर से मिलना है?',
          { prompt_tokens: 2450, completion_tokens: 30 }
        );
        return;
      }

      if (userText.includes('32')) {
        writeSseTextReply(
          res,
          req.body.model,
          'धन्यवाद। कृपया अपना 10 डिजिट का मोबाइल नंबर बताइए।',
          { prompt_tokens: 2250, completion_tokens: 22 }
        );
        return;
      }

      if (userText.includes('दांत')) {
        // Exercise Cloudflare Workers AI quirk: arguments returned as parsed object instead of JSON string
        writeSseToolCall(
          res,
          req.body.model,
          {
            id: 'call_cf_find_1',
            name: 'get_doctors_for_problem',
            arguments: { problem: 'दांत में दर्द' },
          },
          { prompt_tokens: 2550, completion_tokens: 24 }
        );
        return;
      }

      if (userText.includes('2026-12-15') || userText.includes('11:00')) {
        writeSseTextReply(
          res,
          req.body.model,
          'कृपया पुष्टि करें: नाम राहुल वर्मा, उम्र 32 साल, मोबाइल नंबर 9876543210, परेशानी दांत में दर्द, डॉक्टर अनन्या शर्मा, तारीख 2026-12-15, समय 11:00 AM। क्या यह सब सही है?',
          { prompt_tokens: 2950, completion_tokens: 40 }
        );
        return;
      }

      if (userText.includes('हां') || userText.includes('कन्फर्म')) {
        writeSseToolCall(
          res,
          req.body.model,
          {
            id: 'call_cf_book_1',
            name: 'save_booking',
            arguments: JSON.stringify({
              name: 'राहुल वर्मा',
              age: 32,
              phone: '9876543210',
              service: 'दांत में दर्द',
              doctor_name: 'Dr. Ananya Sharma',
              date: '2026-12-15',
              time: '11:00 AM',
            }),
          },
          { prompt_tokens: 3250, completion_tokens: 68 }
        );
        return;
      }

      writeSseTextReply(
        res,
        req.body.model,
        'धन्यवाद! Sunrise Health Hospital में कॉल करने के लिए शुक्रिया। नमस्ते!',
        { prompt_tokens: 3600, completion_tokens: 22 }
      );
    });

    try {
      const config: AppConfig = loadConfig({
        LLM_PROVIDER: 'cloudflare',
        CLOUDFLARE_ACCOUNT_ID: cfServer.accountId,
        CLOUDFLARE_API_TOKEN: expectedToken,
        LLM_BASE_URL: cfServer.baseUrl,
        USD_INR_RATE: '88',
      });

      const realBrainClient = new LlmBrainClient({
        provider: config.llmProvider,
        baseUrl: config.llmBaseUrl,
        apiKey: config.llmApiKey,
        model: config.llmModel,
      });

      const settings = await store.repo.getSettings();
      const fakeTransport = createFakeBrowserTransport();
      const session = new VoiceAgentSession({
        transport: fakeTransport.transport,
        repo: store.repo,
        syncHook: NOOP_SYNC_HOOK,
        syncHub: new RealtimeSyncHub(),
        config,
        settings,
        brainStreamTurnFn: (req) => realBrainClient.streamTurn(req),
        ttsSynthesizeFn: makeFakeTts(spokenTexts),
        sttTranscribeFn: dummyStt,
        vadEndpointSilenceMs: 25,
      });

      await session.start();
      fakeTransport.emitPlaybackDone();

      const callerTurns = [
        'मुझे अपॉइंटमेंट बुक करनी है।',
        'मेरा नाम राहुल वर्मा है।',
        'मेरी उम्र 32 साल है।',
        'मेरा मोबाइल नंबर 9876543210 है।',
        'दांत में दर्द है।',
        '2026-12-15 को सुबह 11:00 बजे।',
        'हां, सब सही है कन्फर्म कर दीजिए।',
      ];

      for (const line of callerTurns) {
        await session.ingestTranscribedUtterance(line, 10);
        fakeTransport.emitPlaybackDone();
      }

      await session.stop('Completed booking', 'closing_clear_goodbye');

      // 1. Verify exact system prompt verbatim & full growing history sent to Cloudflare
      const expectedSystemPrompt = buildSystemInstruction(
        settings,
        SAMPLE_DOCTORS
      );
      assert.ok(cfServer.captured.length >= 8);
      for (const req of cfServer.captured) {
        assert.equal(req.body.messages[0].role, 'system');
        assert.equal(req.body.messages[0].content, expectedSystemPrompt);
      }
      assert.ok(
        cfServer.captured[cfServer.captured.length - 1].body.messages.length >
          cfServer.captured[0].body.messages.length,
        'Full conversation history must grow across turns without compaction'
      );

      // 2. Verify booking saved with every field intact
      assert.equal(store.appointments.length, 1);
      const saved = store.appointments[0];
      assert.equal(saved.patient_name, 'राहुल वर्मा');
      assert.equal(saved.age, 32);
      assert.equal(saved.phone, '9876543210');
      assert.equal(saved.doctor_name, 'Dr. Ananya Sharma');
      assert.equal(saved.appointment_date, '2026-12-15');
      assert.equal(saved.appointment_time, '11:00 AM');

      // 3. Test (e): CallLog has Cloudflare input/output tokens, Neurons, ₹ cost, and per-turn latencies
      assert.equal(store.callLogs.length, 1);
      const log = store.callLogs[0];
      assert.equal(log.llm_provider, 'cloudflare');
      assert.equal(log.model_name, '@cf/meta/llama-3.2-3b-instruct');
      assert.equal(log.is_test_provider, false);
      assert.ok((log.input_tokens ?? 0) > 0);
      assert.ok((log.output_tokens ?? 0) > 0);
      const expectedNeurons = calculateCloudflareNeurons({
        input_tokens: log.input_tokens ?? 0,
        output_tokens: log.output_tokens ?? 0,
      });
      assert.equal(log.neurons_used, expectedNeurons);
      assert.ok((log.neurons_used ?? 0) > 0);
      assert.ok((log.brain_cost_inr ?? 0) > 0);
      assert.equal(log.stt_cost_inr, 0);
      assert.equal(log.tts_cost_inr, 0);

      const summary = computeCallCostSummary(store.callLogs);
      assert.equal(summary.today_calls, 1);
      assert.equal(summary.today_cost_inr, log.brain_cost_inr);
      assert.equal(summary.today_neurons, expectedNeurons);
      assert.equal(summary.month_neurons, expectedNeurons);

      const turnLatencies = (log.per_turn_usage ?? []).map((t) => ({
        turn: t.turn_index,
        latency_ms: t.latency_ms,
        prompt_tokens: t.prompt_tokens,
        completion_tokens: t.completion_tokens,
        neurons_used: t.neurons_used,
      }));
      console.info(
        `[CloudflareTestA] Booking saved=${saved.id}, total_in=${log.input_tokens}, total_out=${log.output_tokens}, neurons=${log.neurons_used}, cost_inr=₹${log.brain_cost_inr?.toFixed(4)}, turns=${JSON.stringify(turnLatencies)}`
      );

      // 4. Test (d): Second caller attempting identical doctor/date/time is refused (double booking blocked)
      const fakeTransport2 = createFakeBrowserTransport();
      const spokenTexts2: string[] = [];
      const session2 = new VoiceAgentSession({
        transport: fakeTransport2.transport,
        repo: store.repo,
        syncHook: NOOP_SYNC_HOOK,
        syncHub: new RealtimeSyncHub(),
        config,
        settings,
        brainStreamTurnFn: (req) => realBrainClient.streamTurn(req),
        ttsSynthesizeFn: makeFakeTts(spokenTexts2),
        sttTranscribeFn: dummyStt,
        vadEndpointSilenceMs: 25,
      });
      await session2.start();
      fakeTransport2.emitPlaybackDone();
      for (const line of callerTurns) {
        await session2.ingestTranscribedUtterance(line, 10);
        fakeTransport2.emitPlaybackDone();
      }
      await session2.stop('Double booking test finished', 'closing_clear_goodbye');

      assert.equal(
        store.appointments.length,
        1,
        'Duplicate slot booking for same doctor/date/time must be refused'
      );
      assert.ok(
        spokenTexts2.some(
          (t) => t.includes('पहले से बुक') || t.toLowerCase().includes('booked')
        ),
        'Agent must inform caller that the slot is already booked'
      );
    } finally {
      await cfServer.close();
    }
  });

  it('Test (c): Changing hospital name in admin settings is spoken in the very next call greeting via Cloudflare Brain', async () => {
    const store = createInMemoryClinicStore(makeSettings('Old City Clinic'));
    const updatedSettings = await store.repo.updateSettings({
      hospital_name: 'Narmada Dental & Spine Centre',
    });

    const cfServer = await startMockCloudflareServer((req, _idx, res) => {
      const sys = req.body.messages[0]?.content || '';
      assert.ok(
        sys.includes('Narmada Dental & Spine Centre'),
        'Fresh hospital name from MongoDB settings must be injected into system prompt'
      );
      writeSseTextReply(
        res,
        req.body.model,
        'जी बिल्कुल, कृपया अपना पूरा नाम बताइए।',
        { prompt_tokens: 1820, completion_tokens: 18 }
      );
    });

    try {
      const config = loadConfig({
        LLM_PROVIDER: 'cloudflare',
        CLOUDFLARE_ACCOUNT_ID: cfServer.accountId,
        CLOUDFLARE_API_TOKEN: 'cf-test-token',
        LLM_BASE_URL: cfServer.baseUrl,
      });
      const realBrainClient = new LlmBrainClient({
        provider: config.llmProvider,
        baseUrl: config.llmBaseUrl,
        apiKey: config.llmApiKey,
        model: config.llmModel,
      });
      const spokenTexts: string[] = [];
      const fakeTransport = createFakeBrowserTransport();
      const session = new VoiceAgentSession({
        transport: fakeTransport.transport,
        repo: store.repo,
        syncHook: NOOP_SYNC_HOOK,
        syncHub: new RealtimeSyncHub(),
        config,
        settings: updatedSettings,
        brainStreamTurnFn: (req) => realBrainClient.streamTurn(req),
        ttsSynthesizeFn: makeFakeTts(spokenTexts),
        sttTranscribeFn: dummyStt,
        vadEndpointSilenceMs: 25,
      });

      await session.start();
      fakeTransport.emitPlaybackDone();
      await session.ingestTranscribedUtterance('मुझे अपॉइंटमेंट बुक करनी है।', 10);
      await session.stop('Done', 'closing_clear_goodbye');

      assert.ok(
        spokenTexts[0]?.includes('Narmada Dental & Spine Centre'),
        `Expected new hospital name in greeting, got: ${spokenTexts[0]}`
      );
    } finally {
      await cfServer.close();
    }
  });

  it('Test (f-1): Simulated Cloudflare wrong API token (HTTP 401) never crashes, never logs token, speaks polite fallback, and ends call cleanly', async () => {
    const secretToken = 'SUPER_SECRET_CF_TOKEN_DO_NOT_LEAK_998877';
    const store = createInMemoryClinicStore();
    const loggedErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(' '));
    };

    const cfServer = await startMockCloudflareServer((_req, _idx, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error: Invalid API token' }],
        })
      );
    });

    try {
      const config = loadConfig({
        LLM_PROVIDER: 'cloudflare',
        CLOUDFLARE_ACCOUNT_ID: cfServer.accountId,
        CLOUDFLARE_API_TOKEN: secretToken,
        LLM_BASE_URL: cfServer.baseUrl,
      });
      const realBrainClient = new LlmBrainClient({
        provider: config.llmProvider,
        baseUrl: config.llmBaseUrl,
        apiKey: config.llmApiKey,
        model: config.llmModel,
      });

      const spokenTexts: string[] = [];
      const fakeTransport = createFakeBrowserTransport();
      const session = new VoiceAgentSession({
        transport: fakeTransport.transport,
        repo: store.repo,
        syncHook: NOOP_SYNC_HOOK,
        syncHub: new RealtimeSyncHub(),
        config,
        settings: await store.repo.getSettings(),
        brainStreamTurnFn: (req) => realBrainClient.streamTurn(req),
        ttsSynthesizeFn: makeFakeTts(spokenTexts),
        sttTranscribeFn: dummyStt,
        vadEndpointSilenceMs: 25,
      });

      await session.start();
      fakeTransport.emitPlaybackDone();
      // Caller speaks -> Brain HTTP 401 -> must NOT throw or hang
      await session.ingestTranscribedUtterance('मुझे अपॉइंटमेंट बुक करनी है।', 10);

      assert.equal(fakeTransport.isClosed(), true, 'Transport must be closed cleanly');
      assert.ok(
        spokenTexts.some((t) => t.includes('तकनीकी') || t.toLowerCase().includes('technical')),
        'Polite fallback message must be spoken before ending call'
      );
      assert.ok(
        fakeTransport.events.some((e) => e.type === 'error'),
        'Error event must be emitted to transport'
      );
      assert.equal(store.callLogs.length, 1);
      assert.equal(store.callLogs[0].end_reason, 'error');

      assert.ok(
        loggedErrors.some((line) => line.includes('401') && line.includes('10000')),
        'Exact HTTP 401 and Cloudflare code must be logged'
      );
      for (const line of loggedErrors) {
        assert.equal(
          line.includes(secretToken),
          false,
          'CLOUDFLARE_API_TOKEN must NEVER be logged'
        );
      }
    } finally {
      console.error = origConsoleError;
      await cfServer.close();
    }
  });

  it('Test (f-2): Simulated Cloudflare daily Neurons exhaustion (HTTP 429 / code 3036) ends call cleanly without hanging or crashing', async () => {
    const store = createInMemoryClinicStore();
    const loggedErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(' '));
    };

    const cfServer = await startMockCloudflareServer((_req, callIndex, res) => {
      if (callIndex === 0) {
        writeSseTextReply(
          res,
          '@cf/meta/llama-3.2-3b-instruct',
          'जी बिल्कुल, कृपया अपना पूरा नाम बताइए।',
          { prompt_tokens: 1800, completion_tokens: 18 }
        );
        return;
      }
      // Mid-call daily 10,000 free Neurons exhaustion (Cloudflare error 3036)
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          errors: [
            {
              code: 3036,
              message:
                'Daily free allocation of 10,000 Neurons exceeded for Workers AI',
            },
          ],
        })
      );
    });

    try {
      const config = loadConfig({
        LLM_PROVIDER: 'cloudflare',
        CLOUDFLARE_ACCOUNT_ID: cfServer.accountId,
        CLOUDFLARE_API_TOKEN: 'cf-quota-test-token',
        LLM_BASE_URL: cfServer.baseUrl,
      });
      const realBrainClient = new LlmBrainClient({
        provider: config.llmProvider,
        baseUrl: config.llmBaseUrl,
        apiKey: config.llmApiKey,
        model: config.llmModel,
      });

      const spokenTexts: string[] = [];
      const fakeTransport = createFakeBrowserTransport();
      const session = new VoiceAgentSession({
        transport: fakeTransport.transport,
        repo: store.repo,
        syncHook: NOOP_SYNC_HOOK,
        syncHub: new RealtimeSyncHub(),
        config,
        settings: await store.repo.getSettings(),
        brainStreamTurnFn: (req) => realBrainClient.streamTurn(req),
        ttsSynthesizeFn: makeFakeTts(spokenTexts),
        sttTranscribeFn: dummyStt,
        vadEndpointSilenceMs: 25,
      });

      await session.start();
      fakeTransport.emitPlaybackDone();
      await session.ingestTranscribedUtterance('मुझे अपॉइंटमेंट बुक करनी है।', 10);
      fakeTransport.emitPlaybackDone();
      // Second turn triggers HTTP 429 / 3036 mid-call
      await session.ingestTranscribedUtterance('मेरा नाम राहुल वर्मा है।', 10);

      assert.equal(fakeTransport.isClosed(), true, 'Call must end cleanly after 429/3036');
      assert.ok(
        spokenTexts.some((t) => t.includes('तकनीकी') || t.toLowerCase().includes('technical')),
        'Polite fallback line must be spoken on quota exhaustion'
      );
      assert.equal(store.callLogs.length, 1);
      assert.equal(store.callLogs[0].end_reason, 'error');
      assert.ok(
        loggedErrors.some(
          (line) =>
            line.includes('429') &&
            line.includes('3036') &&
            line.includes('quotaExhausted=true')
        ),
        'Quota exhaustion code 3036 must be logged explicitly'
      );
    } finally {
      console.error = origConsoleError;
      await cfServer.close();
    }
  });

  it('Cloudflare HTTP 400 optional-field retry omits ONLY rejected stream_options while preserving tools', async () => {
    const cfServer = await startMockCloudflareServer((req, callIndex, res) => {
      if (callIndex === 0) {
        assert.ok(req.body.stream_options?.include_usage === true);
        assert.ok(Array.isArray(req.body.tools) && req.body.tools.length > 0);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: false,
            errors: [{ code: 400, message: 'Unsupported parameter: stream_options' }],
          })
        );
        return;
      }
      // Second attempt omits stream_options ONLY and keeps tools intact
      assert.equal(req.body.stream_options, undefined);
      assert.ok(Array.isArray(req.body.tools) && req.body.tools.length > 0);
      writeSseTextReply(
        res,
        req.body.model,
        'नमस्ते! कृपया अपना पूरा नाम बताइए।',
        { prompt_tokens: 1500, completion_tokens: 14 }
      );
    });

    try {
      const client = new LlmBrainClient({
        provider: 'cloudflare',
        baseUrl: cfServer.baseUrl,
        apiKey: 'cf-test-token',
        model: '@cf/meta/llama-3.2-3b-instruct',
      });

      const result = await client.streamTurn({
        model: '@cf/meta/llama-3.2-3b-instruct',
        messages: [
          { role: 'system', content: 'Test prompt' },
          { role: 'user', content: 'Hello' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_hospital_info',
              description: 'Get hospital info',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      });

      assert.equal(cfServer.captured.length, 2);
      assert.equal(result.text, 'नमस्ते! कृपया अपना पूरा नाम बताइए।');
      assert.equal(result.usage?.prompt_tokens, 1500);
    } finally {
      await cfServer.close();
    }
  });

  it('BrainApiError classifies Cloudflare 3036 quota exhaustion accurately', async () => {
    const cfServer = await startMockCloudflareServer((_req, _idx, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          errors: [{ code: 3036, message: 'Daily Neurons limit exceeded' }],
        })
      );
    });

    try {
      const client = new LlmBrainClient({
        provider: 'cloudflare',
        baseUrl: cfServer.baseUrl,
        apiKey: 'cf-test-token',
        model: '@cf/meta/llama-3.2-3b-instruct',
      });

      await assert.rejects(
        () =>
          client.streamTurn({
            model: '@cf/meta/llama-3.2-3b-instruct',
            messages: [{ role: 'user', content: 'Hi' }],
            tools: [],
          }),
        (err: unknown) => {
          assert.ok(err instanceof BrainApiError);
          assert.equal(err.status, 429);
          assert.equal(err.errorCode, 3036);
          assert.equal(err.isQuotaExhausted, true);
          assert.equal(err.isAuthError, false);
          return true;
        }
      );
    } finally {
      await cfServer.close();
    }
  });
});
