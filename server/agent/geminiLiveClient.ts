import { GoogleGenAI } from '@google/genai';
import { loadConfig } from '../config/env.ts';

/**
 * Pure Google Gemini Live API client (v1beta required for BidiGenerateContent
 * on gemini-3.8-live). Cached by API key at module scope so concurrent calls
 * reuse the initialized client without leaking connections.
 */
let cachedLiveAi: GoogleGenAI | null = null;
let cachedApiKey = '';

export function getLiveAiClient(explicitApiKey?: string): GoogleGenAI {
  const apiKey = (explicitApiKey ?? loadConfig().geminiApiKey).trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is missing or still set to the placeholder value. Add a valid key to your .env file and restart the server.'
    );
  }

  if (!cachedLiveAi || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedLiveAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  return cachedLiveAi;
}
