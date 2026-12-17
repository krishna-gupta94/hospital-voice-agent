import type { ServerWsEvent } from '../../../shared/types.ts';

/**
 * Transport-agnostic audio & event bridge consumed by VoiceAgentSession.
 *
 * Phase 1 implements `BrowserWebSocketTransport` for local browser microphone testing.
 * Phase 2 can add `ExotelMediaStreamTransport`, `PlivoStreamTransport`, or
 * `TwilioMediaStreamTransport` implementing this same contract (with PCM/mulaw
 * resampling inside the bridge) without modifying a single line of core agent logic.
 */
export interface AudioTransport {
  readonly transportType: 'browser-ws' | 'exotel' | 'plivo' | 'twilio' | 'sip';
  sendAudioPcm24k(base64Pcm24k: string): void;
  sendEvent(event: ServerWsEvent): void;
  onAudioPcm16k(handler: (base64Pcm16k: string) => void): void;
  onCallerSpeechStart(handler: () => void): void;
  onCallerSpeechEnd(handler: () => void): void;
  onAgentPlaybackDone(handler: () => void): void;
  onEndCall(handler: () => void): void;
  onClose(
    handler: (
      reason: string,
      info?: { code?: number; abnormal?: boolean }
    ) => void
  ): void;
  close(): void;
}
