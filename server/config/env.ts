import dotenv from 'dotenv';

dotenv.config({ override: false });

export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-3.8-live';
export const DEFAULT_GEMINI_LIVE_VOICE = 'Kore';

export const DEFAULT_GEMINI_AUDIO_INPUT_USD_PER_1M = 3.0;
export const DEFAULT_GEMINI_AUDIO_OUTPUT_USD_PER_1M = 12.0;
export const DEFAULT_GEMINI_TEXT_INPUT_USD_PER_1M = 0.5;
export const DEFAULT_GEMINI_TEXT_OUTPUT_USD_PER_1M = 2.0;
export const DEFAULT_USD_INR_RATE = 88;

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
  geminiPricing: GeminiPricingRates;
  inactivityTimeoutSeconds: number;
  maxCallDurationSeconds: number;
  mongodbUri: string;
  demoDbName?: string;
  adminPasscode: string;
  adminPortalPassword: string;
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
    sip?: SipConfig;
  };
  externalSync: {
    googleCalendarId: string;
    googleSheetsSpreadsheetId: string;
    googleSheetsRange: string;
  };
  timezone: string;
}

export interface SipConfig {
  enabled: boolean;
  username: string;
  password: string;
  domain: string;
  proxy: string;
  proxyHost: string;
  proxyPort: number;
  port: number;
  transport: 'udp' | 'tcp';
  publicIp: string;
  localPort: number;
}

export function parseSipProxyTarget(
  rawProxy: string | undefined,
  fallbackHost: string,
  defaultPort: number
): { host: string; port: number } {
  const cleaned = String(rawProxy || '')
    .trim()
    .replace(/^sips?:/i, '')
    .split(';')[0]
    .trim();
  if (!cleaned) {
    return { host: fallbackHost, port: defaultPort };
  }
  const bracketMatch = cleaned.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketMatch) {
    const portNum = Number(bracketMatch[2]);
    return {
      host: bracketMatch[1],
      port:
        Number.isFinite(portNum) && portNum >= 1 && portNum <= 65535
          ? Math.round(portNum)
          : defaultPort,
    };
  }
  const colonIdx = cleaned.lastIndexOf(':');
  if (colonIdx > 0 && cleaned.indexOf(':') === colonIdx) {
    const host = cleaned.slice(0, colonIdx).trim();
    const portNum = Number(cleaned.slice(colonIdx + 1).trim());
    return {
      host: host || fallbackHost,
      port:
        Number.isFinite(portNum) && portNum >= 1 && portNum <= 65535
          ? Math.round(portNum)
          : defaultPort,
    };
  }
  return { host: cleaned, port: defaultPort };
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

function parseNonNegativeFloat(
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const geminiLiveModel =
    (env.VOICE_MODEL || env.GEMINI_LIVE_MODEL || DEFAULT_GEMINI_LIVE_MODEL).trim() ||
    DEFAULT_GEMINI_LIVE_MODEL;
  const geminiLiveVoice =
    (env.GEMINI_LIVE_VOICE || DEFAULT_GEMINI_LIVE_VOICE).trim() ||
    DEFAULT_GEMINI_LIVE_VOICE;

  const adminPasscode = (
    env.ADMIN_PASSCODE ||
    env.ADMIN_PORTAL_PASSWORD ||
    'admin123'
  ).trim();

  const sipUsername = (env.SIP_USERNAME || '').trim();
  const sipPassword = (env.SIP_PASSWORD || '').trim();
  const sipDomain = (env.SIP_DOMAIN || '').trim();
  const sipPort = parsePositiveInt(env.SIP_PORT, 5060, 1, 65535);
  const sipProxyRaw = (env.SIP_PROXY || '').trim();
  const sipProxyTarget = parseSipProxyTarget(sipProxyRaw, sipDomain, sipPort);
  const sipTransportRaw = (env.SIP_TRANSPORT || 'udp').trim().toLowerCase();
  const sipTransport: 'udp' | 'tcp' = sipTransportRaw === 'tcp' ? 'tcp' : 'udp';
  const sipLocalPortRaw = Number((env.SIP_LOCAL_PORT || '0').trim());
  const sipLocalPort =
    Number.isFinite(sipLocalPortRaw) &&
    sipLocalPortRaw >= 1 &&
    sipLocalPortRaw <= 65535
      ? Math.round(sipLocalPortRaw)
      : 0;

  return {
    port: parsePositiveInt(env.PORT, 3000, 1, 65535),
    nodeEnv: (env.NODE_ENV || 'development').trim(),
    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    voiceModel: geminiLiveModel,
    geminiLiveModel,
    geminiLiveVoice,
    geminiPricing: {
      audioInputUsdPer1M: parseNonNegativeFloat(
        env.GEMINI_AUDIO_INPUT_USD_PER_1M,
        DEFAULT_GEMINI_AUDIO_INPUT_USD_PER_1M
      ),
      audioOutputUsdPer1M: parseNonNegativeFloat(
        env.GEMINI_AUDIO_OUTPUT_USD_PER_1M,
        DEFAULT_GEMINI_AUDIO_OUTPUT_USD_PER_1M
      ),
      textInputUsdPer1M: parseNonNegativeFloat(
        env.GEMINI_TEXT_INPUT_USD_PER_1M,
        DEFAULT_GEMINI_TEXT_INPUT_USD_PER_1M
      ),
      textOutputUsdPer1M: parseNonNegativeFloat(
        env.GEMINI_TEXT_OUTPUT_USD_PER_1M,
        DEFAULT_GEMINI_TEXT_OUTPUT_USD_PER_1M
      ),
      usdInrRate: parseNonNegativeFloat(env.USD_INR_RATE, DEFAULT_USD_INR_RATE),
    },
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
    mongodbUri: (
      env.MONGODB_URI ||
      'mongodb://127.0.0.1:27017/clinic_voice_receptionist'
    ).trim(),
    demoDbName: (env.DEMO_DB_NAME || 'dociscan_demo').trim() || 'dociscan_demo',
    adminPasscode,
    adminPortalPassword: adminPasscode,
    portalSessionSecret: (env.PORTAL_SESSION_SECRET || '').trim(),
    telephony: {
      exotel: {
        accountSid: (env.EXOTEL_ACCOUNT_SID || '').trim(),
        apiKey: (env.EXOTEL_API_KEY || '').trim(),
        apiToken: (env.EXOTEL_API_TOKEN || '').trim(),
        subdomain: (env.EXOTEL_SUBDOMAIN || '').trim(),
        callerId: (env.EXOTEL_CALLER_ID || '').trim(),
      },
      plivo: {
        authId: (env.PLIVO_AUTH_ID || '').trim(),
        authToken: (env.PLIVO_AUTH_TOKEN || '').trim(),
        phoneNumber: (env.PLIVO_PHONE_NUMBER || '').trim(),
      },
      twilio: {
        accountSid: (env.TWILIO_ACCOUNT_SID || '').trim(),
        authToken: (env.TWILIO_AUTH_TOKEN || '').trim(),
        phoneNumber: (env.TWILIO_PHONE_NUMBER || '').trim(),
      },
      sip: {
        enabled: Boolean(sipUsername && sipPassword && sipDomain),
        username: sipUsername,
        password: sipPassword,
        domain: sipDomain,
        proxy: sipProxyRaw,
        proxyHost: sipProxyTarget.host,
        proxyPort: sipProxyTarget.port,
        port: sipPort,
        transport: sipTransport,
        publicIp: (env.SIP_PUBLIC_IP || '').trim(),
        localPort: sipLocalPort,
      },
    },
    externalSync: {
      googleCalendarId: (env.GOOGLE_CALENDAR_ID || '').trim(),
      googleSheetsSpreadsheetId: (env.GOOGLE_SHEETS_SPREADSHEET_ID || '').trim(),
      googleSheetsRange: (env.GOOGLE_SHEETS_RANGE || '').trim(),
    },
    timezone: (env.CLINIC_TIMEZONE || 'Asia/Kolkata').trim(),
  };
}
