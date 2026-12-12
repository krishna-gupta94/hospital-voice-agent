# DentLine / ClinicVoice — AI Voice Receptionist (Hybrid Self-Hosted + DeepInfra Cascade)

Real-time Hindi / Hinglish / English hospital voice receptionist built for a **single hospital** on MongoDB, supporting both browser microphone calls (`/ws/voice`) and **Exotel telephony** (`/ws/exotel`).

---

## Voice Pipeline Architecture

```
Caller Audio (16 kHz PCM16LE from Browser or Exotel)
   │
   ▼  [1] Self-Hosted faster-whisper STT (127.0.0.1:8001, CPU int8, base default)
Caller Text
   │
   ▼  Existing ConversationController + CallCollectedState + Guards
   ▼  [2] OpenAI-Compatible Text Brain: Cloudflare Workers AI (Llama 3.2 3B) / DeepInfra / nvidia-test
       (VERBATIM system prompt + FULL history + tools)
Controller-Approved Reply Text (validated BEFORE any audio is spoken)
   │
   ▼  [3] Self-Hosted Kokoro-82M ONNX TTS (127.0.0.1:8002, CPU, 24 kHz PCM16LE streaming)
Agent Voice Audio -> AudioTransport (Browser WebSocket / Exotel 8 kHz PCM)
```

- **STT**: Self-hosted `faster-whisper` (`CTranslate2` int8, CPU-only, `WHISPER_MODEL=base` default). Cost: **₹0**.
- **Brain** (`LLM_PROVIDER`):
  - `cloudflare` (Cloudflare Workers AI OpenAI-compatible endpoint `https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1`, model `@cf/meta/llama-3.2-3b-instruct`, `$0.051` in / `$0.335` out per 1M tokens, **10,000 free Neurons/day**, Neurons metered per call and in today's summary).
  - `deepinfra` (`meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo` default: `$0.02` in / `$0.04` out per 1M tokens; optional 70B fallback `meta-llama/Llama-3.3-70B-Instruct-Turbo` via `.env`).
  - `nvidia-test` (`https://integrate.api.nvidia.com/v1`, logs ₹0 and tagged `TEST`, testing only).
- **TTS**: Self-hosted `Kokoro-82M` ONNX CPU runtime (`KOKORO_VOICE=hf_alpha`, 24 kHz PCM16LE streamed sentence-by-sentence). Cost: **₹0**.
- **System prompt & flow**: `server/agent/systemPrompt.ts`, `ConversationController`, all safety guards, tools, and MongoDB single-hospital schemas remain intact.

---

## Deployment on 2 vCPU / 2 GB RAM (CPU-Only) AWS EC2

### 1. Memory-Budget Table (2 GB RAM Target)

| Process / Container | Config / Model | Expected RSS | Docker `mem_limit` | Notes |
|---|---|---:|---:|---|
| Linux OS + kernel + SSH | Ubuntu 22.04/24.04 | ~220 MB | — | Base OS footprint |
| `whisper-stt` (Python) | `faster-whisper` `base` (`int8`, CPU) | ~280 MB | `420m` | Pre-loaded at startup, `127.0.0.1:8001` only |
| `kokoro-tts` (Python) | `Kokoro-82M` `int8` ONNX (CPU) | ~340 MB | `450m` | Pre-loaded & warmed at startup, `127.0.0.1:8002` only |
| `app` (Node.js) | Express + WS + React bundle | ~160 MB | `350m` | `NODE_OPTIONS=--max-old-space-size=256` |
| `mongodb` (Local Mongo 7) | `--wiredTigerCacheSizeGB 0.25` | ~280 MB | `350m` | Omit local container if using MongoDB Atlas |
| **Total Steady-State** | **Full Stack** | **~1,280 MB** | **1,570 MB cap** | **~720 MB RAM headroom on 2 GB EC2** |

> **Tight-RAM Warning (`WHISPER_MODEL=small`)**: Switching `.env` from `WHISPER_MODEL=base` to `WHISPER_MODEL=small` (`int8`) increases `whisper-stt` RSS from ~280 MB to ~540 MB (+260 MB). If you enable `small` on a 2 GB RAM instance, ensure the 2 GB swapfile below is active and increase `whisper-stt` `mem_limit` to `680m` (or offload MongoDB to Atlas). **Never** use `medium` or `large` on a 2 GB CPU-only host.

### 2. Recommended 2 GB Swapfile Setup (Run Once on EC2)

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo sysctl vm.swappiness=10
echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf
```

### 3. Single-Command Docker Compose Startup

```bash
cp .env.example .env
# Edit .env and set LLM_API_KEY, ADMIN_PASSCODE, and optional LLM_MODEL / WHISPER_MODEL
docker compose up -d --build
```

Verify health (checks MongoDB, faster-whisper loaded, Kokoro loaded, LLM provider, and free RAM):

```bash
curl -s http://127.0.0.1:3000/api/health | jq
```

Expected fields in `/api/health`:
- `mongoConnected`: `true`
- `whisperLoaded`: `true`
- `kokoroLoaded`: `true`
- `llmProvider`: `"deepinfra"` (or `"nvidia-test"`)
- `llmModel`: `"meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo"`
- `freeMemoryMb`: available host RAM in MB

### 4. Alternative Bare-Metal `systemd` Setup (Without Docker)

If running directly on Ubuntu without Docker, bind both Python sidecars strictly to `127.0.0.1`:

```ini
# /etc/systemd/system/dentline-whisper.service
[Unit]
Description=DentLine faster-whisper STT Sidecar
After=network.target

[Service]
WorkingDirectory=/opt/dentline/sidecars/whisper-stt
Environment="WHISPER_MODEL=base" "WHISPER_HOST=127.0.0.1" "WHISPER_PORT=8001"
ExecStart=/opt/dentline/sidecars/whisper-stt/.venv/bin/python app.py
MemoryMax=420M
Restart=always

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/dentline-kokoro.service
[Unit]
Description=DentLine Kokoro-82M ONNX TTS Sidecar
After=network.target

[Service]
WorkingDirectory=/opt/dentline/sidecars/kokoro-tts
Environment="KOKORO_VOICE=hf_alpha" "KOKORO_HOST=127.0.0.1" "KOKORO_PORT=8002"
ExecStart=/opt/dentline/sidecars/kokoro-tts/.venv/bin/python app.py
MemoryMax=450M
Restart=always

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/dentline-app.service
[Unit]
Description=DentLine Node Voice Receptionist
After=network.target dentline-whisper.service dentline-kokoro.service

[Service]
WorkingDirectory=/opt/dentline
EnvironmentFile=/opt/dentline/.env
Environment="NODE_ENV=production" "NODE_OPTIONS=--max-old-space-size=256"
ExecStart=/usr/bin/npm start
MemoryMax=350M
Restart=always

[Install]
WantedBy=multi-user.target
```

---

## Local Development & Verification

```bash
npm install
npm run test:run     # Full node:test unit & hybrid-cascade parity suite
npm run lint         # TypeScript strict typecheck (tsc --noEmit)
npm run build        # Production Vite bundle
```
