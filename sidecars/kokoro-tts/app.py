"""
Self-hosted Kokoro-82M ONNX TTS sidecar (CPU-only, localhost-only).

Pre-loads Kokoro-82M ONNX weights once at startup and keeps the ONNX Runtime
session warm in RAM. Synthesizes controller-approved Hindi/Hinglish/English
sentences into 24,000 Hz mono signed 16-bit little-endian PCM (PCM16LE)
and streams audio chunks directly back to Node.js -> AudioTransport.
"""

from __future__ import annotations

import logging
import os
import re
import time
import urllib.request
from pathlib import Path
from typing import Iterator, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from kokoro_onnx import Kokoro
from pydantic import BaseModel

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [kokoro-tts] %(levelname)s %(message)s",
)
logger = logging.getLogger("kokoro-tts")

MODEL_DIR = Path(os.environ.get("KOKORO_MODEL_DIR", "/models/kokoro"))
MODEL_URL = os.environ.get(
    "KOKORO_MODEL_URL",
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx",
)
VOICES_URL = os.environ.get(
    "KOKORO_VOICES_URL",
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
)
DEFAULT_VOICE = os.environ.get("KOKORO_VOICE", "hf_alpha").strip() or "hf_alpha"
DEFAULT_SPEED = float(os.environ.get("KOKORO_SPEED", "1.0"))
SAMPLE_RATE = 24000
STREAM_CHUNK_BYTES = 4800  # 100ms of 24kHz PCM16LE (2400 samples * 2 bytes)

# Cap ONNX Runtime CPU threads so 2-vCPU EC2 stays responsive across Node + Whisper + Kokoro
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("ORT_INTRA_OP_NUM_THREADS", "2")
os.environ.setdefault("ORT_INTER_OP_NUM_THREADS", "1")

app = FastAPI(title="DentLine Kokoro-82M ONNX TTS Sidecar", version="1.0.0")

_kokoro: Optional[Kokoro] = None
_active_voice: str = DEFAULT_VOICE
_model_load_ms: Optional[int] = None

DEVANAGARI_RE = re.compile(r"[\u0900-\u097F]")


class SynthesizeRequest(BaseModel):
    text: str
    voice: Optional[str] = None
    speed: Optional[float] = None
    lang: Optional[str] = None


def _ensure_model_files() -> tuple[Path, Path]:
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    model_path = MODEL_DIR / "kokoro-v1.0.int8.onnx"
    voices_path = MODEL_DIR / "voices-v1.0.bin"

    if not model_path.exists():
        logger.info("Downloading Kokoro-82M int8 ONNX model to %s ...", model_path)
        urllib.request.urlretrieve(MODEL_URL, model_path)
    if not voices_path.exists():
        logger.info("Downloading Kokoro voices pack to %s ...", voices_path)
        urllib.request.urlretrieve(VOICES_URL, voices_path)

    return model_path, voices_path


@app.on_event("startup")
def load_kokoro_model() -> None:
    global _kokoro, _active_voice, _model_load_ms
    t0 = time.perf_counter()
    model_path, voices_path = _ensure_model_files()
    logger.info("Loading Kokoro-82M ONNX model from %s (CPU-only)", model_path)
    _kokoro = Kokoro(str(model_path), str(voices_path))

    available = set(_kokoro.get_voices()) if hasattr(_kokoro, "get_voices") else set()
    if available and DEFAULT_VOICE not in available:
        fallback = "hf_alpha" if "hf_alpha" in available else (
            "af_heart" if "af_heart" in available else next(iter(available))
        )
        logger.warning(
            "Requested KOKORO_VOICE=%s not in voices pack; using %s",
            DEFAULT_VOICE,
            fallback,
        )
        _active_voice = fallback
    else:
        _active_voice = DEFAULT_VOICE

    # Warm-up inference once at startup so first real caller greeting has zero cold-start penalty
    try:
        _kokoro.create("Namaste.", voice=_active_voice, speed=DEFAULT_SPEED, lang="hi")
    except Exception:
        try:
            _kokoro.create("Hello.", voice=_active_voice, speed=DEFAULT_SPEED, lang="en-us")
        except Exception as exc:
            logger.warning("Kokoro warm-up skipped: %s", exc)

    _model_load_ms = int((time.perf_counter() - t0) * 1000)
    logger.info(
        "Kokoro-82M ONNX loaded & warm in %dms (voice=%s, sample_rate=%d)",
        _model_load_ms,
        _active_voice,
        SAMPLE_RATE,
    )


@app.get("/health")
def health() -> dict:
    return {
        "ok": _kokoro is not None,
        "loaded": _kokoro is not None,
        "engine": "kokoro-82m-onnx",
        "voice": _active_voice,
        "sample_rate": SAMPLE_RATE,
        "load_ms": _model_load_ms,
    }


def _detect_lang(text: str, explicit_lang: Optional[str]) -> str:
    if explicit_lang:
        return explicit_lang
    if DEVANAGARI_RE.search(text):
        return "hi"
    # Default Hindi phonemizer for hf_* voices, en-us for af_*/bf_* voices
    return "hi" if _active_voice.startswith("h") else "en-us"


def _float32_to_pcm16le(samples: np.ndarray) -> bytes:
    if samples.size == 0:
        return b""
    clipped = np.clip(samples, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    return pcm16.tobytes()


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest) -> StreamingResponse:
    if _kokoro is None:
        raise HTTPException(status_code=503, detail="Kokoro-82M ONNX model is still loading")

    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text must be non-empty")

    voice = (req.voice or _active_voice).strip() or _active_voice
    speed = float(req.speed if req.speed is not None else DEFAULT_SPEED)
    lang = _detect_lang(text, req.lang)

    t0 = time.perf_counter()
    try:
        samples, sr = _kokoro.create(text, voice=voice, speed=speed, lang=lang)
    except Exception as exc:
        # Fallback to en-us phonemizer if Hindi espeak voice encounters Latin-only input
        if lang != "en-us":
            samples, sr = _kokoro.create(text, voice=voice, speed=speed, lang="en-us")
        else:
            raise HTTPException(status_code=500, detail=f"Kokoro synthesis failed: {exc}") from exc

    pcm_bytes = _float32_to_pcm16le(np.asarray(samples, dtype=np.float32))
    synth_ms = int((time.perf_counter() - t0) * 1000)

    def chunk_iter() -> Iterator[bytes]:
        for offset in range(0, len(pcm_bytes), STREAM_CHUNK_BYTES):
            yield pcm_bytes[offset : offset + STREAM_CHUNK_BYTES]

    return StreamingResponse(
        chunk_iter(),
        media_type="audio/pcm;rate=24000",
        headers={
            "X-Sample-Rate": str(sr or SAMPLE_RATE),
            "X-Synthesis-Ms": str(synth_ms),
            "X-Voice": voice,
        },
    )


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("KOKORO_HOST", "127.0.0.1")
    port = int(os.environ.get("KOKORO_PORT", "8002"))
    uvicorn.run(app, host=host, port=port, workers=1, log_level="info")
