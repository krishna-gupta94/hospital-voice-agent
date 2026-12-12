import dotenv from 'dotenv';

dotenv.config({ override: false });

export type LlmProvider = 'deepinfra' | 'nvidia-test' | 'cloudflare';

export interface BrainPricingRates {
  inputUsdPer1M: number;
  outputUsdPer1M: number;
  usdInrRate: number;
  provider: LlmProvider;
  model: string;
  isTestProvider: boolean;
  /** Cloudflare Workers AI Neurons per 1M input/output tokens (0 for non-Cloudflare providers). */
  inputNeuronsPer1M?: number;
  outputNeuronsPer1M?: number;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  llmProvider: LlmProvider;
  llmApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  llmPricing: BrainPricingRates;
  cloudflareAccountId?: string;
  cloudflareApiToken?: string;
  whisperModel: string;
  whisperUrl: string;
  kokoroUrl: string;
  kokoroVoice: string;
  mongodbUri: string;
  adminPasscode: string;
  adminPortalPassword: string;
  portalSessionSecret: string;
  inactivityTimeoutSeconds: number;
  maxCallDurationSeconds: number;
  bookingWebhookUrl: string;
  googleSheetsWebhookUrl: string;
  timezone: string;
}

export const DEFAULT_LLM_PROVIDER: LlmProvider = 'deepinfra';
export const DEFAULT_DEEPINFRA_BASE_URL = 'https://api.deepinfra.com/v1/openai';
export const DEFAULT_NVIDIA_TEST_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_LLM_MODEL = 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo';
export const FALLBACK_LLM_70B_MODEL = 'meta-llama/Llama-3.3-70B-Instruct-Turbo';
export const DEFAULT_CLOUDFLARE_MODEL = '@cf/meta/llama-3.2-3b-instruct';
export const DEFAULT_WHISPER_MODEL = 'base';
export const DEFAULT_WHISPER_URL = 'http://127.0.0.1:8001';
export const DEFAULT_KOKORO_URL = 'http://127.0.0.1:8002';
export const DEFAULT_KOKORO_VOICE = 'hf_alpha';

export const DEFAULT_8B_INPUT_USD_PER_1M = 0.02;
export const DEFAULT_8B_OUTPUT_USD_PER_1M = 0.04;
export const DEFAULT_70B_INPUT_USD_PER_1M = 0.1;
export const DEFAULT_70B_OUTPUT_USD_PER_1M = 0.32;
export const DEFAULT_CF_3B_INPUT_USD_PER_1M = 0.051;
export const DEFAULT_CF_3B_OUTPUT_USD_PER_1M = 0.335;
export const CF_3B_INPUT_NEURONS_PER_1M = 4625;
export const CF_3B_OUTPUT_NEURONS_PER_1M = 30475;
export const CF_DAILY_FREE_NEURONS = 10_000;
export const DEFAULT_USD_INR_RATE = 88;

export function buildCloudflareBaseUrl(accountId: string): string {
  const trimmed = (accountId || '').trim();
  if (!trimmed) return '';
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(trimmed)}/ai/v1`;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parseOptionalRate(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export function parseLlmProvider(raw: string | undefined): LlmProvider {
  const normalized = (raw || '').trim().toLowerCase();
  if (
    normalized === 'cloudflare' ||
    normalized === 'cf' ||
    normalized === 'cloudflare-workers-ai'
  ) {
    return 'cloudflare';
  }
  if (normalized === 'nvidia-test' || normalized === 'nvidia') {
    return 'nvidia-test';
  }
  return 'deepinfra';
}

export function resolveBrainPricing(options: {
  provider: LlmProvider;
  model: string;
  inputRateOverride?: number | null;
  outputRateOverride?: number | null;
  usdInrRate?: number | null;
}): BrainPricingRates {
  const usdInrRate =
    options.usdInrRate !== null &&
    options.usdInrRate !== undefined &&
    options.usdInrRate > 0
      ? options.usdInrRate
      : DEFAULT_USD_INR_RATE;

  if (options.provider === 'nvidia-test') {
    return {
      inputUsdPer1M: 0,
      outputUsdPer1M: 0,
      usdInrRate,
      provider: options.provider,
      model: options.model,
      isTestProvider: true,
      inputNeuronsPer1M: 0,
      outputNeuronsPer1M: 0,
    };
  }

  if (options.provider === 'cloudflare') {
    return {
      inputUsdPer1M:
        options.inputRateOverride !== null &&
        options.inputRateOverride !== undefined
          ? options.inputRateOverride
          : DEFAULT_CF_3B_INPUT_USD_PER_1M,
      outputUsdPer1M:
        options.outputRateOverride !== null &&
        options.outputRateOverride !== undefined
          ? options.outputRateOverride
          : DEFAULT_CF_3B_OUTPUT_USD_PER_1M,
      usdInrRate,
      provider: options.provider,
      model: options.model,
      isTestProvider: false,
      inputNeuronsPer1M: CF_3B_INPUT_NEURONS_PER_1M,
      outputNeuronsPer1M: CF_3B_OUTPUT_NEURONS_PER_1M,
    };
  }

  const is70B = /\b70b\b|70b[-_]/i.test(options.model);
  const defaultInput = is70B
    ? DEFAULT_70B_INPUT_USD_PER_1M
    : DEFAULT_8B_INPUT_USD_PER_1M;
  const defaultOutput = is70B
    ? DEFAULT_70B_OUTPUT_USD_PER_1M
    : DEFAULT_8B_OUTPUT_USD_PER_1M;

  return {
    inputUsdPer1M:
      options.inputRateOverride !== null &&
      options.inputRateOverride !== undefined
        ? options.inputRateOverride
        : defaultInput,
    outputUsdPer1M:
      options.outputRateOverride !== null &&
      options.outputRateOverride !== undefined
        ? options.outputRateOverride
        : defaultOutput,
    usdInrRate,
    provider: options.provider,
    model: options.model,
    isTestProvider: false,
    inputNeuronsPer1M: 0,
    outputNeuronsPer1M: 0,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const llmProvider = parseLlmProvider(env.LLM_PROVIDER);
  const cloudflareAccountId = (env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const cloudflareApiToken = (env.CLOUDFLARE_API_TOKEN || '').trim();

  const defaultModelForProvider =
    llmProvider === 'cloudflare'
      ? DEFAULT_CLOUDFLARE_MODEL
      : DEFAULT_LLM_MODEL;
  const llmModel =
    (env.LLM_MODEL || '').trim() || defaultModelForProvider;

  const defaultBaseUrl =
    llmProvider === 'cloudflare'
      ? buildCloudflareBaseUrl(cloudflareAccountId)
      : llmProvider === 'nvidia-test'
        ? DEFAULT_NVIDIA_TEST_BASE_URL
        : DEFAULT_DEEPINFRA_BASE_URL;
  const llmBaseUrl = (env.LLM_BASE_URL || '').trim() || defaultBaseUrl;

  const llmApiKey =
    llmProvider === 'cloudflare'
      ? cloudflareApiToken || (env.LLM_API_KEY || '').trim()
      : (env.LLM_API_KEY || '').trim();

  const llmPricing = resolveBrainPricing({
    provider: llmProvider,
    model: llmModel,
    inputRateOverride: parseOptionalRate(env.LLM_INPUT_RATE_PER_1M),
    outputRateOverride: parseOptionalRate(env.LLM_OUTPUT_RATE_PER_1M),
    usdInrRate: parseOptionalRate(env.USD_INR_RATE),
  });

  const whisperModel =
    (env.WHISPER_MODEL || DEFAULT_WHISPER_MODEL).trim() ||
    DEFAULT_WHISPER_MODEL;
  const whisperUrl =
    (env.WHISPER_URL || DEFAULT_WHISPER_URL).trim() ||
    DEFAULT_WHISPER_URL;
  const kokoroUrl =
    (env.KOKORO_URL || DEFAULT_KOKORO_URL).trim() || DEFAULT_KOKORO_URL;
  const kokoroVoice =
    (env.KOKORO_VOICE || DEFAULT_KOKORO_VOICE).trim() ||
    DEFAULT_KOKORO_VOICE;

  const adminPasscode = (
    env.ADMIN_PASSCODE ||
    env.ADMIN_PORTAL_PASSWORD ||
    'admin123'
  ).trim();

  return {
    port: parsePositiveInt(env.PORT, 3000, 1, 65535),
    nodeEnv: (env.NODE_ENV || 'development').trim(),
    llmProvider,
    llmApiKey,
    llmBaseUrl,
    llmModel,
    llmPricing,
    cloudflareAccountId,
    cloudflareApiToken,
    whisperModel,
    whisperUrl,
    kokoroUrl,
    kokoroVoice,
    mongodbUri: (
      env.MONGODB_URI ||
      'mongodb://127.0.0.1:27017/clinic_voice_receptionist'
    ).trim(),
    adminPasscode,
    adminPortalPassword: adminPasscode,
    portalSessionSecret: (env.PORTAL_SESSION_SECRET || '').trim(),
    inactivityTimeoutSeconds: parsePositiveInt(
      env.INACTIVITY_TIMEOUT_SECONDS,
      30,
      10,
      600
    ),
    maxCallDurationSeconds: parsePositiveInt(
      env.MAX_CALL_DURATION_SECONDS,
      600,
      60,
      3600
    ),
    bookingWebhookUrl: (env.BOOKING_WEBHOOK_URL || '').trim(),
    googleSheetsWebhookUrl: (env.GOOGLE_SHEETS_WEBHOOK_URL || '').trim(),
    timezone: (env.CLINIC_TIMEZONE || 'Asia/Kolkata').trim(),
  };
}
