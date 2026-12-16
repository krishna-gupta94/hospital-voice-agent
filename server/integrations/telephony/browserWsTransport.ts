import WebSocket from 'ws';
import type { ClientWsEvent, ServerWsEvent } from '../../../shared/types.ts';
import type { AudioTransport } from './transport.ts';

export class BrowserWebSocketTransport implements AudioTransport {
  readonly transportType = 'browser-ws' as const;

  private readonly ws: WebSocket;
  private audioHandler: ((base64Pcm16k: string) => void) | null = null;
  private callerSpeechStartHandler: (() => void) | null = null;
  private callerSpeechEndHandler: (() => void) | null = null;
  private playbackDoneHandler: (() => void) | null = null;
  private endCallHandler: (() => void) | null = null;
  private closeHandler:
    | ((reason: string, info?: { code?: number; abnormal?: boolean }) => void)
    | null = null;
  private closeNotified = false;

  constructor(ws: WebSocket) {
    this.ws = ws;

    this.ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as ClientWsEvent;
        switch (parsed.type) {
          case 'audio':
            if (typeof parsed.data === 'string') {
              this.audioHandler?.(parsed.data);
            }
            break;
          case 'user_speech':
            if (parsed.active) {
              this.callerSpeechStartHandler?.();
            } else {
              this.callerSpeechEndHandler?.();
            }
            break;
          case 'playback_state':
            if (!parsed.playing) {
              this.playbackDoneHandler?.();
            }
            break;
          case 'end_call':
            this.endCallHandler?.();
            break;
        }
      } catch (err) {
        console.error('[BrowserWsTransport] Invalid client message:', err);
      }
    });

    this.ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf?.toString() || `code ${code}`;
      const abnormal = code !== 1000 && code !== 1001;
      this.notifyCloseOnce(reason, { code, abnormal });
    });

    this.ws.on('error', (err) => {
      console.error('[BrowserWsTransport] WebSocket error:', err);
      this.notifyCloseOnce(err.message || 'WebSocket connection error', {
        abnormal: true,
      });
    });
  }

  private notifyCloseOnce(
    reason: string,
    info?: { code?: number; abnormal?: boolean }
  ): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closeHandler?.(reason, info);
  }

  sendAudioPcm24k(base64Pcm24k: string): void {
    this.sendEvent({
      type: 'audio',
      data: base64Pcm24k,
      mimeType: 'audio/pcm;rate=24000',
    });
  }

  sendEvent(event: ServerWsEvent): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(event));
    } catch (err) {
      console.error('[BrowserWsTransport] Failed to send event:', err);
    }
  }

  onAudioPcm16k(handler: (base64Pcm16k: string) => void): void {
    this.audioHandler = handler;
  }

  onCallerSpeechStart(handler: () => void): void {
    this.callerSpeechStartHandler = handler;
  }

  onCallerSpeechEnd(handler: () => void): void {
    this.callerSpeechEndHandler = handler;
  }

  onAgentPlaybackDone(handler: () => void): void {
    this.playbackDoneHandler = handler;
  }

  onEndCall(handler: () => void): void {
    this.endCallHandler = handler;
  }

  onClose(
    handler: (
      reason: string,
      info?: { code?: number; abnormal?: boolean }
    ) => void
  ): void {
    this.closeHandler = handler;
  }

  close(): void {
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      this.ws.close(1000, 'Session ended');
    }
  }
}
