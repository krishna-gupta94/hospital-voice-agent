"""
Self-hosted faster-whisper STT sidecar (CPU int8, localhost-only).

Runs CTranslate2 int8 faster-whisper (`base` default; `small` optional via WHISPER_MODEL)
pre-loaded at startup and kept warm in RAM for low-latency Hindi/Hinglish/English telephony
and browser 16 kHz mono PCM16LE audio transcription.
"""

from __future__ import annotations

import base64
import logging
import os
import time
from typing import Optional

import numpy as np
from fastapi import FastAPI, HTTPException, Request
from faster_whisper import WhisperModel
from pydantic import BaseModel

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [whisper-stt] %(levelname)s %(message)s",
)
logger = logging.getLogger("whisper-stt")

ALLOWED_MODELS = {"tiny", "base", "small"}
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base").strip().lower() or "base"
if WHISPER_MODEL not in ALLOWED_MODELS:
    logger.warning(
        "WHISPER_MODEL=%s exceeds 2 GB RAM budget (medium/large disallowed); falling back to 'base'",
        WHISPER_MODEL,
    )
    WHISPER_MODEL = "base"

CPU_THREADS = max(1, min(4, int(os.environ.get("WHISPER_CPU_THREADS", "2"))))
COMPUTE_TYPE = "int8"
DOWNLOAD_ROOT = os.environ.get("WHISPER_CACHE_DIR", "/models/whisper")
INITIAL_PROMPT = os.environ.get(
    "WHISPER_INITIAL_PROMPT",
    "Namaste, hospital appointment booking, reschedule, cancel, doctor, mobile number, Hindi and Hinglish.",
)

app = FastAPI(title="DentLine faster-whisper STT Sidecar", version="1.0.0")

_model: Optional[WhisperModel] = None
_model_load_ms: Optional[int] = None


class TranscribeJsonRequest(BaseModel):
    audio_base64: str
    sample_rate: int = 16000
    language: Optional[str] = None
    initial_prompt: Optional[str] = None


@app.on_event("startup")
def load_whisper_model() -> None:
    global _model, _model_load_ms
    t0 = time.perf_counter()
    logger.info(
        "Loading faster-whisper model=%s compute_type=%s device=cpu threads=%d",
        WHISPER_MODEL,
        COMPUTE_TYPE,
        CPU_THREADS,
    )
    _model = WhisperModel(
        WHISPER_MODEL,
        device="cpu",
        compute_type=COMPUTE_TYPE,
        cpu_threads=CPU_THREADS,
        num_workers=1,
        download_root=DOWNLOAD_ROOT,
    )
    _model_load_ms = int((time.perf_counter() - t0) * 1000)
    logger.info("faster-whisper model=%s loaded in %dms", WHISPER_MODEL, _model_load_ms)


@app.get("/health")
def health() -> dict:
    return {
        "ok": _model is not None,
        "loaded": _model is not None,
        "engine": "faster-whisper",
        "model": WHISPER_MODEL,
        "compute_type": COMPUTE_TYPE,
        "device": "cpu",
        "load_ms": _model_load_ms,
    }


def _pcm16_to_float32(pcm_bytes: bytes) -> np.ndarray:
    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)
    usable = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable <= 0:
        return np.zeros(0, dtype=np.float32)
    samples = np.frombuffer(pcm_bytes[:usable], dtype=np.int16)
    return samples.astype(np.float32) / 32768.0


def _run_transcribe(
    pcm_bytes: bytes,
    language: Optional[str] = None,
    initial_prompt: Optional[str] = None,
) -> dict:
    if _model is None:
        raise HTTPException(status_code=503, detail="faster-whisper model is still loading")

    audio = _pcm16_to_float32(pcm_bytes)
    if audio.size < 1600:  # < 100ms at 16 kHz
        return {"text": "", "language": language or "hi", "language_probability": 0.0, "duration_ms": 0}

    t0 = time.perf_counter()
    segments, info = _model.transcribe(
        audio,
        language=language or None,
        beam_size=1,
        best_of=1,
        temperature=0.0,
        condition_on_previous_text=False,
        vad_filter=True,
        vad_parameters={
            "min_silence_duration_ms": 650,
            "speech_pad_ms": 200,
        },
        initial_prompt=initial_prompt or INITIAL_PROMPT,
    )
    parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
    text = " ".join(parts).strip()
    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "text": text,
        "language": getattr(info, "language", language or "hi"),
        "language_probability": round(float(getattr(info, "language_probability", 0.0)), 3),
        "duration_ms": elapsed_ms,
    }


@app.post("/transcribe")
async def transcribe(request: Request) -> dict:
    content_type = (request.headers.get("content-type") or "").lower()
    if "application/json" in content_type:
        body = await request.json()
        req = TranscribeJsonRequest(**body)
        try:
            pcm_bytes = base64.b64decode(req.audio_base64)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 audio: {exc}") from exc
        return _run_transcribe(pcm_bytes, language=req.language, initial_prompt=req.initial_prompt)

    pcm_bytes = await request.body()
    lang = request.query_params.get("language") or None
    return _run_transcribe(pcm_bytes, language=lang)


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("WHISPER_HOST", "127.0.0.1")
    port = int(os.environ.get("WHISPER_PORT", "8001"))
    uvicorn.run(app, host=host, port=port, workers=1, log_level="info")
