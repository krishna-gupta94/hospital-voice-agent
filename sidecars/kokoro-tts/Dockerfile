FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=2 \
    ORT_INTRA_OP_NUM_THREADS=2 \
    ORT_INTER_OP_NUM_THREADS=1 \
    KOKORO_VOICE=hf_alpha \
    KOKORO_HOST=0.0.0.0 \
    KOKORO_PORT=8002 \
    KOKORO_MODEL_DIR=/models/kokoro

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    espeak-ng \
    libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py .

RUN mkdir -p /models/kokoro

EXPOSE 8002

CMD ["python", "app.py"]
