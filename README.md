# ClinicVoice — Pure Google Gemini Live Hospital Voice Receptionist

Real-time Hindi / Hinglish / English hospital voice receptionist built for a **single hospital** on MongoDB, supporting both browser microphone calls (`/ws/voice`) and **Exotel telephony** (`/ws/exotel`).

## Architecture

Everything — listening, thinking, tool calling, and speaking — runs end-to-end through **one model**: **`gemini-3.8-live`** via `@google/genai` with full uncompacted call history.

```
Caller Audio (Browser 16 kHz PCM or Exotel 8 kHz PCM -> resampled 16 kHz)
   ▼
Google Gemini Live (`gemini-3.8-live`, Voice: `Kore`)
   • Live audio input & transcription
   • Server-guarded booking, reschedule, cancel & doctor-matching tools (MongoDB)
   • Live 24 kHz PCM audio output & transcription
   ▼
AudioTransport (Browser `/ws/voice` or Exotel `/ws/exotel` 8 kHz PCM)
```

## Quick Start

```bash
cp .env.example .env
# Set GEMINI_API_KEY, MONGODB_URI, and ADMIN_PASSCODE in .env

npm install
npm run dev
```

Verify health (checks MongoDB connection and active Gemini Live model):

```bash
curl -s http://localhost:3000/api/health
```

## Scripts

```bash
npm run dev          # Start Express + Vite dev server on port 3000
npm run build        # Build production frontend bundle
npm run lint         # Run TypeScript type check (tsc --noEmit)
npm run test:run     # Run full node:test suite
```
