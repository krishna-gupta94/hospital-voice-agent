import 'dotenv/config';

export interface GeminiPricingRates {
  audioInputUsdPer1M: number;
  audioOutputUsdPer1M: number;
  textInputUsdPer1M: number;
  textOutputUsdPer1M: number;
  usdInrRate: number;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  geminiApiKey: string;
  voiceModel: string;
  geminiLiveModel: string;
  geminiLiveVoice: string;
  geminiThinkingLevel?: string;
  geminiPricing: GeminiPricingRates;
  inactivityTimeoutSeconds: number;
  maxCallDurationSeconds: number;
  mongodbUri: string;
  adminPasscode: string;
  portalSessionSecret: string;
  telephony: {
    exotel: {
      accountSid: string;
      apiKey: string;
      apiToken: string;
      subdomain: string;
      callerId: string;
    };
    plivo: {
      authId: string;
      authToken: string;
      phoneNumber: string;
    };
    twilio: {
      accountSid: string;
      authToken: string;
      phoneNumber: string;
    };
  };
  externalSync: {
    googleCalendarId: string;
    googleSheetsSpreadsheetId: string;
    googleSheetsRange: string;
  };
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

function parseNonNegativeFloat(
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function loadConfig(): AppConfig {
  const resolvedVoiceModel = (
    process.env.VOICE_MODEL ||
    process.env.GEMINI_LIVE_MODEL ||
    'gemini-3.8-live'
  ).trim();
  const resolvedVoiceName = (
    process.env.VOICE_NAME ||
    process.env.GEMINI_LIVE_VOICE ||
    'Kore'
  ).trim();

  return {
    port: Number(process.env.PORT || 3000),
    nodeEnv: process.env.NODE_ENV || 'development',

    // Phase 1 — Required Gemini Live API configuration (gemini-3.8-live, no thinkingConfig)
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    voiceModel: resolvedVoiceModel,
    geminiLiveModel: resolvedVoiceModel,
    geminiLiveVoice: resolvedVoiceName,

    // Phase 1 — Per-call Gemini token pricing rates (configurable via .env, never hardcoded in calculations)
    geminiPricing: {
      audioInputUsdPer1M: parseNonNegativeFloat(
        process.env.GEMINI_AUDIO_INPUT_USD_PER_1M,
        3.0
      ),
      audioOutputUsdPer1M: parseNonNegativeFloat(
        process.env.GEMINI_AUDIO_OUTPUT_USD_PER_1M,
        12.0
      ),
      textInputUsdPer1M: parseNonNegativeFloat(
        process.env.GEMINI_TEXT_INPUT_USD_PER_1M,
        0.5
      ),
      textOutputUsdPer1M: parseNonNegativeFloat(
        process.env.GEMINI_TEXT_OUTPUT_USD_PER_1M,
        2.0
      ),
      usdInrRate: parseNonNegativeFloat(process.env.USD_INR_RATE, 88),
    },

    // Phase 1 — Server-side Inactivity Watchdog & Max Call Duration
    inactivityTimeoutSeconds: parsePositiveInt(
      process.env.INACTIVITY_TIMEOUT_SECONDS,
      30,
      5
    ),
    maxCallDurationSeconds: parsePositiveInt(
      process.env.MAX_CALL_DURATION_SECONDS,
      600,
      30
    ),

    // Phase 1 — Mandatory MongoDB connection (single source of truth)
    mongodbUri: (
      process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/clinicvoice'
    ).trim(),

    // Admin portal authentication
    adminPasscode: (process.env.ADMIN_PASSCODE || '').trim(),
    portalSessionSecret: (process.env.PORTAL_SESSION_SECRET || '').trim(),

    // Phase 2 — Isolated provider configs (unused in Phase 1)
    telephony: {
      exotel: {
        accountSid: process.env.EXOTEL_ACCOUNT_SID || '',
        apiKey: process.env.EXOTEL_API_KEY || '',
        apiToken: process.env.EXOTEL_API_TOKEN || '',
        subdomain: process.env.EXOTEL_SUBDOMAIN || '',
        callerId: process.env.EXOTEL_CALLER_ID || '',
      },
      plivo: {
        authId: process.env.PLIVO_AUTH_ID || '',
        authToken: process.env.PLIVO_AUTH_TOKEN || '',
        phoneNumber: process.env.PLIVO_PHONE_NUMBER || '',
      },
      twilio: {
        accountSid: process.env.TWILIO_ACCOUNT_SID || '',
        authToken: process.env.TWILIO_AUTH_TOKEN || '',
        phoneNumber: process.env.TWILIO_PHONE_NUMBER || '',
      },
    },

    // Phase 2 — Optional external sync configs (unused in Phase 1)
    externalSync: {
      googleCalendarId: process.env.GOOGLE_CALENDAR_ID || '',
      googleSheetsSpreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '',
      googleSheetsRange: process.env.GOOGLE_SHEETS_RANGE || 'Bookings!A:J',
    },
  };
}

export const envConfig = loadConfig();
