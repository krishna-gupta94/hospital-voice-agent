FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    WHISPER_MODEL=base \
    WHISPER_HOST=0.0.0.0 \
    WHISPER_PORT=8001 \
    WHISPER_CACHE_DIR=/models/whisper

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py .

RUN mkdir -p /models/whisper

EXPOSE 8001

CMD ["python", "app.py"]
