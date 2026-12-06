# ClinicVoice — Multi-Clinic AI Voice Receptionist, MongoDB & Admin Portal (Phase 1)

A self-hosted, real-time AI voice receptionist powered exclusively by the **Google Gemini Live API** (`gemini-4-live` via `@google/genai` `^3.7.0`), backed by **MongoDB (via Mongoose)** as the single source of truth for both the voice agent and the clinic-scoped **Admin Portal**. One bidirectional native-audio Gemini Live connection handles listening, reasoning, tool calling, and natural speech synthesis together — with zero separate STT/TTS services and zero third-party voice platforms.

The **exact same codebase** serves any clinic or hospital (dental, general hospital, eye, skin, or other specialty) purely through clinic profiles stored in MongoDB's `clinics` collection — with zero local JSON files anywhere in the project.

## Architecture Decisions

- **MongoDB via Mongoose (Single Source of Truth, Zero Fallback)**: All clinics, doctors, appointments, follow-up call tasks, and admin portal auth hashes are stored in MongoDB (`clinics`, `doctors`, `appointments`, `followup_calls`, `portal_auth`). There is no JSON-file or in-memory fallback — if MongoDB is unreachable, the server and UI report the error clearly with a Retry Connection action.
- **Multi-Clinic Isolation by `clinic_id`**: Onboard any clinic or hospital by adding a document in MongoDB's `clinics` collection without changing any code. All queries, portal auth tokens, and WebSocket broadcasts are strictly isolated by `clinic_id`.
- **Real-Time Portal Sync (`/ws/portal`)**: Live voice calls stream transcripts and collected details (`call_details_update`) to the clinic's Admin Portal in real time, and confirmed bookings (`booking_created`), reschedules, cancellations, doctor updates, and no-show follow-ups broadcast instantly.
- **No Double-Booking**: Both `save_booking`/`update_booking` (voice agent) and `POST /api/portal/appointments` / `PATCH /api/portal/appointments/:id/reschedule` (Admin Portal) check MongoDB for doctor+date+time conflicts before writing.
- **No-Show Follow-Up & Automatic Scheduler**:
  - **One-click "Call karo"** on any not-arrived appointment queues an outbound follow-up task with no form.
  - **Automatic Scheduler** checks today's appointments every 30 seconds and triggers a follow-up automatically once `appointment_time + grace_minutes` passes for uncompleted bookings (never triggers for completed, cancelled, or rescheduled appointments, and never triggers twice for the same appointment).
  - Phase 1 executes outbound follow-up calls strictly in **local browser test mode** (zero external phone calls dialed).

## Prerequisites & Local Setup

- **Node.js 20+** (Node 22 recommended)
- **MongoDB 6/7+** running locally (or MongoDB Atlas URI in `.env`):
  - Local Docker quick-start:
    ```bash
    docker run -d --name clinicvoice-mongo -p 27017:27017 mongo:7
    ```
  - Or start your local `mongod` service (`brew services start mongodb-community` on macOS / `sudo systemctl start mongod` on Linux).
- Working **microphone** and speakers/headphones (**headphones recommended** to avoid acoustic echo).
- Copy `.env.example` to `.env` and set:
  - `GEMINI_API_KEY` (required for Gemini Live voice calls)
  - `MONGODB_URI` (defaults to `mongodb://127.0.0.1:27017/clinicvoice`)
  - `ADMIN_PASSCODE` (optional — leave blank to create your passcode on first visit in the Admin Portal UI)

```bash
npm install
npm test
npm run dev
```

Open **`http://localhost:3000`** in Chrome or Edge.

## Folder Structure

```text
├── .env.example                                  # GEMINI_API_KEY, MONGODB_URI, ADMIN_PASSCODE, Phase 2 placeholders
├── server.ts                                     # Express + /ws/voice + /ws/portal + NoShowAutoCallScheduler + Vite
├── shared/
│   ├── types.ts                                  # Shared ClinicRecord, DoctorRecord, BookingRecord, FollowupCallTask, WS types
│   └── speechVad.ts                              # Speech-probability VAD (300-3400Hz band, horn/traffic rejection)
├── server/
│   ├── config/                                   # Typed env loader
│   ├── db/
│   │   ├── mongooseConnection.ts                 # Strict Mongoose connection + 503 guard (no silent fallback)
│   │   ├── models.ts                             # Mongoose schemas (clinics, doctors, appointments, followup_calls, portal_auth)
│   │   └── clinicRepository.ts                   # ClinicDataStore & MongoClinicRepository (conflict checks, CRUD, counts)
│   ├── realtime/syncHub.ts                       # Clinic-scoped /ws/portal hub + live call & doctor-sync broadcasts
│   ├── scheduler/
│   │   └── noShowScheduler.ts (+ .test.ts)       # 30s automatic no-show evaluator & scheduler
│   ├── storage/
│   │   ├── slotUtils.ts                          # 12h/24h time parsing & doctor+slot conflict detection
│   │   └── doctorMatcher.ts                      # English/Hindi/Hinglish symptom-to-active-doctor matching
│   ├── agent/
│   │   ├── systemPrompt.ts                       # Inbound & no-show follow-up prompts backed by live MongoDB doctors
│   │   ├── tools.ts (+ .test.ts)                 # All 8 Mongoose-backed tools (booking, doctor lookup, no-show reason)
│   │   ├── voiceSession.ts                       # Gemini Live session + live portal streaming + preserved voice guards
│   │   ├── conversationController.ts (+ .test.ts)# State machine, repetition guard, 10s silence timer, 5s auto-closing
│   │   └── bargeInEvaluator.ts (+ .test.ts)      # Post-playback buffered speech & clear goodbye evaluator
│   ├── integrations/
│   │   ├── telephony/                            # AudioTransport + BrowserTestOutboundBridge (Phase 2 Exotel/Plivo/Twilio slot)
│   │   └── sync/                                 # BookingSyncHook (Phase 2 Calendar/Sheets slot)
│   └── routes/
│       ├── bookingsRouter.ts                     # /api/health, /api/health/reconnect, /api/clinics, /api/doctors, /api/bookings
│       ├── portalAuth.ts                         # First-run scrypt passcode setup, login, HMAC-SHA256 Bearer auth
│       └── portalRouter.ts                       # Clinic-scoped Admin Portal REST endpoints
└── src/
    ├── audio/pcmAudioEngine.ts                   # 16kHz mic capture (AEC/NS), Speech VAD, uninterrupted playback
    ├── hooks/useVoiceCall.ts                     # Inbound & follow-up browser voice calls over /ws/voice
    └── components/
        ├── VoiceDeskPanel.tsx                    # Localhost call desk, clinic switcher, live doctors & follow-up launcher
        ├── CollectedDetailsPanel.tsx             # Live 6-field intake + matched doctor + no-show reason
        ├── BookingsTable.tsx                     # MongoDB bookings ledger with clinic & status filters
        ├── MongoStatusBanner.tsx                 # Explicit MongoDB offline alert + Retry Connection button
        └── portal/                               # PortalLoginCard, AdminPortalView, DoctorsManager, FollowupQueuePanel
```

## Verification Checklist

1. **Booking Flow End-to-End**: Start a call on **Live Desk**, confirm an appointment aloud (English/Hindi/Hinglish) — verify live details stream into **Admin Portal** and the confirmed appointment saves to MongoDB immediately.
2. **Admin Portal CRUD & Live Sync**: Create, reschedule, tick completed, and cancel appointments in **Admin Portal**; verify live counts across all 4 groups (`Completed`, `Not Arrived`, `Rescheduled`, `Follow-Up Pending`).
3. **No Double-Booking**: Attempt to book the same doctor, date, and time twice (via voice or portal) — verify the second attempt is rejected cleanly.
4. **Doctor Directory Live Sync**: Add or edit a doctor in **Doctors Directory** and immediately ask the voice agent about that specialization or timing — verify it answers from live MongoDB data without restarting.
5. **One-Click "Call karo"**: Click **Call karo** on a not-arrived appointment, then press **Run Browser Test Call** to run the follow-up call and record a reason or reschedule.
6. **Automatic No-Show Scheduler**: Create an appointment 2 minutes in the future with **Auto-Call: ON** and **0 grace minutes**; leave it un-ticked and verify the scheduler automatically queues a follow-up once the time passes (never for completed/cancelled/rescheduled rows, and never twice).
