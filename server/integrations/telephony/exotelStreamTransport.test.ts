import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import WebSocket from 'ws';
import {
  DEFAULT_OUTBOUND_CHUNK_BYTES,
  ExotelMediaStreamTransport,
  type ExotelTimerAdapter,
} from './exotelStreamTransport.ts';
import { resamplePcm16 } from './resample.ts';

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sentMessages: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error('Socket is not open');
    }
    this.sentMessages.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = WebSocket.CLOSED;
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }

  emitText(payload: string): void {
    this.emit('message', Buffer.from(payload, 'utf8'));
  }

  emitJson(obj: unknown): void {
    this.emitText(JSON.stringify(obj));
  }
}

function createFakeIntervalTimers() {
  let nextId = 1;
  let intervalCreates = 0;
  const active = new Map<number, { fn: () => void; ms: number }>();

  const timers: ExotelTimerAdapter = {
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervalCreates += 1;
      active.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (handle) => {
      active.delete(handle as unknown as number);
    },
  };

  const tickAll = () => {
    const callbacks = [...active.values()].map((t) => t.fn);
    for (const fn of callbacks) {
      fn();
    }
  };

  return {
    timers,
    tickAll,
    getActiveCount: () => active.size,
    getIntervalCreates: () => intervalCreates,
  };
}

function makeSinePcm16(
  sampleRate: number,
  freqHz: number,
  sampleCount: number,
  amplitude = 0.5
): Buffer {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return buf;
}

function countZeroCrossings(pcm16: Buffer): number {
  const n = Math.floor(pcm16.byteLength / 2);
  let crossings = 0;
  for (let i = 1; i < n; i++) {
    const prev = pcm16.readInt16LE((i - 1) * 2);
    const curr = pcm16.readInt16LE(i * 2);
    if ((prev >= 0 && curr < 0) || (prev < 0 && curr >= 0)) {
      crossings += 1;
    }
  }
  return crossings;
}

/** Synthesizes speech-like modulated multi-formant audio (8 kHz) that passes AdaptiveSpeechVad. */
function makeSpeechLikePcm8k(sampleCount: number, phaseOffset = 0): Buffer {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const t = (i + phaseOffset) / 8000;
    // Syllabic amplitude modulation (~5 Hz) + rich vocal formants (450 Hz, 920 Hz, 1650 Hz)
    const env = 0.45 + 0.55 * Math.abs(Math.sin(2 * Math.PI * 5.2 * t));
    const wave =
      0.5 * Math.sin(2 * Math.PI * 450 * t) +
      0.32 * Math.sin(2 * Math.PI * 920 * t + 0.7) +
      0.18 * Math.sin(2 * Math.PI * 1650 * t + 1.3);
    const sample = Math.max(-1, Math.min(1, wave * env * 0.45));
    buf.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return buf;
}

describe('resamplePcm16', () => {
  it('downsamples 24 kHz -> 8 kHz to ~1/3 samples and upsamples 8 kHz -> 16 kHz to ~2x samples', () => {
    const in24k = makeSinePcm16(24000, 1000, 2400); // 100 ms @ 24 kHz
    const out8k = resamplePcm16(in24k, 24000, 8000);
    assert.equal(out8k.byteLength / 2, 800);

    const in8k = makeSinePcm16(8000, 1000, 800); // 100 ms @ 8 kHz
    const out16k = resamplePcm16(in8k, 8000, 16000);
    assert.equal(out16k.byteLength / 2, 1600);
  });

  it('produces pure silence out for silence in and handles empty/odd buffers safely', () => {
    const silence = Buffer.alloc(1600, 0);
    const up = resamplePcm16(silence, 8000, 16000);
    assert.equal(up.byteLength, 3200);
    assert.equal(up.every((b) => b === 0), true);

    const down = resamplePcm16(Buffer.alloc(4800, 0), 24000, 8000);
    assert.equal(down.byteLength, 1600);
    assert.equal(down.every((b) => b === 0), true);

    assert.equal(resamplePcm16(Buffer.alloc(0), 8000, 16000).byteLength, 0);
    assert.equal(resamplePcm16(Buffer.from([0x12]), 8000, 16000).byteLength, 0);
    // Odd trailing byte (7 bytes = 3 samples @ 8 kHz -> 6 samples = 12 bytes @ 16 kHz)
    assert.equal(resamplePcm16(Buffer.alloc(7, 0), 8000, 16000).byteLength, 12);
  });

  it('preserves approximate zero-crossing rate for a 1 kHz sine wave in both directions', () => {
    // 100 ms of 1 kHz sine = 100 full cycles = ~200 zero crossings
    const sine24k = makeSinePcm16(24000, 1000, 2400, 0.6);
    const zc24k = countZeroCrossings(sine24k);
    const resampled8k = resamplePcm16(sine24k, 24000, 8000);
    const zc8k = countZeroCrossings(resampled8k);
    assert.ok(
      Math.abs(zc8k - zc24k) <= 4,
      `Expected 24k->8k zero crossings (~${zc24k}) to stay close, got ${zc8k}`
    );

    const resampled16k = resamplePcm16(resampled8k, 8000, 16000);
    const zc16k = countZeroCrossings(resampled16k);
    assert.ok(
      Math.abs(zc16k - zc8k) <= 4,
      `Expected 8k->16k zero crossings (~${zc8k}) to stay close, got ${zc16k}`
    );
  });
});

describe('ExotelMediaStreamTransport', () => {
  it('parses start, inbound media (8 kHz -> 16 kHz), stop, unknown events, and malformed JSON safely', () => {
    const ws = new FakeWebSocket();
    const transport = new ExotelMediaStreamTransport(ws as unknown as WebSocket);
    assert.equal(transport.transportType, 'exotel');

    const received16k: string[] = [];
    const closeReasons: string[] = [];
    transport.onAudioPcm16k((b64) => received16k.push(b64));
    transport.onClose((reason) => closeReasons.push(reason));

    // 1. Start frame stores callSid, streamSid, accountSid, from, to, customParameters
    ws.emitJson({
      event: 'start',
      sequenceNumber: '1',
      streamSid: 'STR-12345',
      start: {
        callSid: 'CALL-999',
        streamSid: 'STR-12345',
        accountSid: 'ACC-777',
        from: '+919876543210',
        to: '+918012345678',
        customParameters: { clinic: 'rohilkand' },
      },
    });
    assert.equal(transport.callSid, 'CALL-999');
    assert.equal(transport.streamSid, 'STR-12345');
    assert.equal(transport.from, '+919876543210');
    assert.equal(transport.to, '+918012345678');
    assert.deepEqual(transport.customParameters, { clinic: 'rohilkand' });

    // 2. Inbound 8 kHz media frame (160 samples = 20 ms = 320 bytes) -> 320 samples (640 bytes) @ 16 kHz
    const pcm8k = makeSinePcm16(8000, 500, 160);
    ws.emitJson({
      event: 'media',
      sequenceNumber: '2',
      streamSid: 'STR-12345',
      media: {
        track: 'inbound',
        chunk: '1',
        payload: pcm8k.toString('base64'),
      },
    });
    assert.equal(received16k.length, 1);
    const decoded16k = Buffer.from(received16k[0], 'base64');
    assert.equal(decoded16k.byteLength / 2, 320);

    // 3. Outbound-track media frame is ignored
    ws.emitJson({
      event: 'media',
      sequenceNumber: '3',
      streamSid: 'STR-12345',
      media: {
        track: 'outbound',
        chunk: '2',
        payload: pcm8k.toString('base64'),
      },
    });
    assert.equal(received16k.length, 1);

    // 4. Unknown events & malformed JSON never crash
    ws.emitJson({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    ws.emitJson({ event: 'dtmf', dtmf: { digit: '1' } });
    ws.emitText('{not valid json!!!');
    ws.emitText('null');
    ws.emitText('[]');

    // 5. sendEvent is a safe no-op (never throws, never sends on wire)
    transport.sendEvent({
      type: 'transcript',
      entry: {
        id: 't1',
        speaker: 'agent',
        text: 'Namaste',
        timestamp: new Date().toISOString(),
      },
    });
    assert.equal(ws.sentMessages.length, 0);

    // 6. Stop frame triggers close handler
    ws.emitJson({
      event: 'stop',
      sequenceNumber: '4',
      streamSid: 'STR-12345',
      stop: { callSid: 'CALL-999' },
    });
    assert.equal(closeReasons.length, 1);
  });

  it('paces outbound 24 kHz -> 8 kHz media frames in 100 ms (1600 B) chunks, appends bursts seamlessly, and fires onAgentPlaybackDone on drain', () => {
    const ws = new FakeWebSocket();
    const fakeTimers = createFakeIntervalTimers();
    const transport = new ExotelMediaStreamTransport(ws as unknown as WebSocket, {
      outboundChunkBytes: DEFAULT_OUTBOUND_CHUNK_BYTES,
      outboundIntervalMs: 100,
      timers: fakeTimers.timers,
    });

    ws.emitJson({
      event: 'start',
      sequenceNumber: '1',
      streamSid: 'STR-OUT-1',
      start: { callSid: 'CALL-OUT-1', streamSid: 'STR-OUT-1' },
    });

    let playbackDoneCount = 0;
    transport.onAgentPlaybackDone(() => {
      playbackDoneCount += 1;
    });

    // Enqueue 200 ms of 24 kHz audio (4,800 samples = 9,600 bytes -> 1,600 samples = 3,200 bytes @ 8 kHz = 2 chunks)
    const burst1 = makeSinePcm16(24000, 600, 4800);
    transport.sendAudioPcm24k(burst1.toString('base64'));

    // First 100 ms chunk (1,600 bytes) sent immediately; 1 chunk still queued
    assert.equal(ws.sentMessages.length, 1);
    assert.equal(fakeTimers.getIntervalCreates(), 1);
    assert.equal(playbackDoneCount, 0);

    // Append another 100 ms burst (2,400 samples @ 24 kHz -> 1,600 bytes @ 8 kHz) WHILE still draining!
    // Must append to queue without restarting the drain timer.
    const burst2 = makeSinePcm16(24000, 600, 2400);
    transport.sendAudioPcm24k(burst2.toString('base64'));
    assert.equal(
      fakeTimers.getIntervalCreates(),
      1,
      'Appending while draining must NOT restart the drain timer'
    );
    assert.equal(ws.sentMessages.length, 1);

    // Tick 1 (100 ms): sends 2nd 1,600-byte chunk
    fakeTimers.tickAll();
    assert.equal(ws.sentMessages.length, 2);
    assert.equal(playbackDoneCount, 0);

    // Tick 2 (200 ms): sends 3rd 1,600-byte chunk
    fakeTimers.tickAll();
    assert.equal(ws.sentMessages.length, 3);
    assert.equal(playbackDoneCount, 0);

    // Tick 3 (300 ms): queue empty after final chunk finished playing -> timer cleared & playbackDone fires ONCE!
    fakeTimers.tickAll();
    assert.equal(playbackDoneCount, 1);
    assert.equal(fakeTimers.getActiveCount(), 0);

    // Verify wire frame schema, streamSid, and exact 8 kHz payload byte sizes
    for (const raw of ws.sentMessages) {
      const parsed = JSON.parse(raw) as {
        event: string;
        streamSid: string;
        media: { payload: string };
      };
      assert.equal(parsed.event, 'media');
      assert.equal(parsed.streamSid, 'STR-OUT-1');
      const payloadBuf = Buffer.from(parsed.media.payload, 'base64');
      assert.equal(payloadBuf.byteLength, 1600);
    }
  });

  it('drives onCallerSpeechStart and onCallerSpeechEnd from inbound 8 kHz audio using AdaptiveSpeechVad', () => {
    const ws = new FakeWebSocket();
    const transport = new ExotelMediaStreamTransport(ws as unknown as WebSocket, {
      vadSilenceEndMs: 200,
    });

    let speechStarts = 0;
    let speechEnds = 0;
    transport.onCallerSpeechStart(() => {
      speechStarts += 1;
    });
    transport.onCallerSpeechEnd(() => {
      speechEnds += 1;
    });

    // Send 4 × 100 ms (800 samples each) of speech-like 8 kHz audio
    for (let i = 0; i < 4; i++) {
      const frame = makeSpeechLikePcm8k(800, i * 800);
      ws.emitJson({
        event: 'media',
        streamSid: 'STR-VAD-1',
        media: { track: 'inbound', payload: frame.toString('base64') },
      });
    }
    assert.equal(speechStarts, 1, 'onCallerSpeechStart should fire once when speech starts');
    assert.equal(speechEnds, 0);

    // Send 3 × 100 ms of silence (300 ms > 200 ms hangover) -> onCallerSpeechEnd fires once
    const silence100ms = Buffer.alloc(1600, 0).toString('base64');
    for (let i = 0; i < 3; i++) {
      ws.emitJson({
        event: 'media',
        streamSid: 'STR-VAD-1',
        media: { track: 'inbound', payload: silence100ms },
      });
    }
    assert.equal(speechEnds, 1, 'onCallerSpeechEnd should fire once after silence hangover');
  });

  it('closes WebSocket with code 1000 on close() and propagates ws error to onClose', () => {
    const ws1 = new FakeWebSocket();
    const t1 = new ExotelMediaStreamTransport(ws1 as unknown as WebSocket);
    let closedCount = 0;
    t1.onClose(() => {
      closedCount += 1;
    });
    t1.close();
    assert.equal(ws1.closedWith?.code, 1000);
    assert.equal(closedCount, 1);

    const ws2 = new FakeWebSocket();
    const t2 = new ExotelMediaStreamTransport(ws2 as unknown as WebSocket);
    const reasons: string[] = [];
    t2.onClose((r) => reasons.push(r));
    ws2.emit('error', new Error('ECONNRESET'));
    assert.equal(reasons.length, 1);
    assert.equal(reasons[0], 'ECONNRESET');
  });
});
