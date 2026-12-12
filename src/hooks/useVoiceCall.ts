import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INITIAL_COLLECTED_DETAILS,
  type CallMode,
  type CallPhase,
  type ClientWsEvent,
  type CollectedDetails,
  type ServerWsEvent,
  type TranscriptEntry,
} from '../../shared/types';
import { PcmAudioEngine } from '../audio/pcmAudioEngine';

export interface UseVoiceCallOptions {
  onBookingUpdated: () => void;
}

export interface StartCallOptions {
  mode?: CallMode;
  followupId?: string;
}

export function useVoiceCall({ onBookingUpdated }: UseVoiceCallOptions) {
  const [phase, setPhase] = useState<CallPhase>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [callSeconds, setCallSeconds] = useState(0);
  const [inputLevel, setInputLevel] = useState(0);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [details, setDetails] = useState<CollectedDetails>({
    ...INITIAL_COLLECTED_DETAILS,
  });
  const [sessionMeta, setSessionMeta] = useState<{
    sessionId: string;
    model: string;
    voice: string;
    hospitalName: string;
    mode: CallMode;
    followupId: string | null;
  } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<PcmAudioEngine | null>(null);
  const timerRef = useRef<number | null>(null);
  const phaseRef = useRef<CallPhase>('idle');
  const onBookingUpdatedRef = useRef(onBookingUpdated);

  useEffect(() => {
    onBookingUpdatedRef.current = onBookingUpdated;
  }, [onBookingUpdated]);

  const sendWs = useCallback((payload: ClientWsEvent) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const updatePhase = useCallback((next: CallPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const cleanupResources = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (audioRef.current) {
      audioRef.current.stop();
      audioRef.current = null;
    }

    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000, 'Client ended call');
      }
    }

    setInputLevel(0);
    setIsMuted(false);
  }, []);

  const endCall = useCallback(() => {
    sendWs({ type: 'end_call' });
    cleanupResources();
    updatePhase('idle');
  }, [cleanupResources, sendWs, updatePhase]);

  const startCall = useCallback(
    async (options?: StartCallOptions) => {
      cleanupResources();
      setErrorMessage(null);
      setTranscript([]);
      setDetails({ ...INITIAL_COLLECTED_DETAILS });
      setCallSeconds(0);
      setSessionMeta(null);
      updatePhase('connecting');

      const engine = new PcmAudioEngine({
        onMicPcm16k: (base64Pcm) => {
          sendWs({ type: 'audio', data: base64Pcm });
        },
        onInputLevel: (rms) => {
          setInputLevel(rms);
        },
        onPlaybackChange: (isPlaying) => {
          if (
            phaseRef.current === 'listening' ||
            phaseRef.current === 'speaking'
          ) {
            updatePhase(isPlaying ? 'speaking' : 'listening');
          }
        },
        onCallerSpeechStart: () => {
          sendWs({ type: 'user_speech', active: true });
        },
        onCallerSpeechEnd: () => {
          sendWs({ type: 'user_speech', active: false });
        },
        onPlaybackComplete: () => {
          sendWs({ type: 'playback_state', playing: false });
        },
      });

      try {
        await engine.start();
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Could not access your microphone. Please allow microphone permission and try again.';
        engine.stop();
        setErrorMessage(msg);
        updatePhase('error');
        return;
      }

      audioRef.current = engine;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams();
      if (options?.mode === 'followup') params.set('mode', 'followup');
      if (options?.followupId) params.set('followup_id', options.followupId);
      const query = params.toString() ? `?${params.toString()}` : '';
      const wsUrl = `${protocol}//${window.location.host}/ws/voice${query}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onmessage = (event: MessageEvent) => {
        let msg: ServerWsEvent;
        try {
          msg = JSON.parse(String(event.data)) as ServerWsEvent;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'ready': {
            setSessionMeta({
              sessionId: msg.sessionId,
              model: msg.model,
              voice: msg.voice,
              hospitalName: msg.hospitalName,
              mode: msg.mode ?? 'inbound',
              followupId: msg.followupId ?? null,
            });
            updatePhase('listening');
            timerRef.current = window.setInterval(() => {
              setCallSeconds((prev) => prev + 1);
            }, 1000);
            break;
          }

          case 'audio': {
            audioRef.current?.enqueueOutputPcm24k(msg.data);
            break;
          }

          case 'interrupted': {
            audioRef.current?.interruptPlayback();
            if (phaseRef.current === 'speaking') {
              updatePhase('listening');
            }
            break;
          }

          case 'agent_turn_complete': {
            audioRef.current?.markTurnComplete();
            break;
          }

          case 'transcript': {
            const entry = msg.entry;
            setTranscript((prev) => {
              const idx = prev.findIndex((item) => item.id === entry.id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = entry;
                return next;
              }
              return [...prev, entry];
            });
            break;
          }

          case 'details': {
            setDetails(msg.details);
            break;
          }

          case 'booking_updated': {
            onBookingUpdatedRef.current();
            break;
          }

          case 'auto_hangup': {
            const closingText = msg.message || 'Call completed automatically.';
            setTranscript((prev) => [
              ...prev,
              {
                id: `auto-end-${Date.now()}`,
                speaker: 'system',
                text: closingText,
                timestamp: new Date().toISOString(),
              },
            ]);
            if (
              (msg.reason === 'gemini_closed' || msg.reason === 'error') &&
              typeof window !== 'undefined' &&
              'speechSynthesis' in window &&
              closingText
            ) {
              try {
                window.speechSynthesis.cancel();
                const utterance = new SpeechSynthesisUtterance(closingText);
                utterance.lang = 'hi-IN';
                utterance.rate = 1.0;
                window.speechSynthesis.speak(utterance);
              } catch {
                // Ignore speech synthesis errors in restricted environments
              }
            }
            cleanupResources();
            updatePhase('idle');
            break;
          }

          case 'error': {
            setErrorMessage(msg.message);
            cleanupResources();
            updatePhase('error');
            break;
          }

          case 'closed': {
            if (phaseRef.current !== 'error' && phaseRef.current !== 'idle') {
              cleanupResources();
              updatePhase('idle');
            }
            break;
          }
        }
      };

      ws.onerror = () => {
        setErrorMessage(
          'Voice WebSocket connection failed. Verify the local Node.js server is running on port 3000.'
        );
        cleanupResources();
        updatePhase('error');
      };

      ws.onclose = (ev) => {
        if (
          phaseRef.current !== 'idle' &&
          phaseRef.current !== 'error' &&
          ev.code !== 1000
        ) {
          setErrorMessage(
            `Connection closed unexpectedly (code ${ev.code}). Please try starting the call again.`
          );
          cleanupResources();
          updatePhase('error');
        }
      };
    },
    [cleanupResources, sendWs, updatePhase]
  );

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      audioRef.current?.setMuted(next);
      return next;
    });
  }, []);

  const clearError = useCallback(() => {
    setErrorMessage(null);
    if (phaseRef.current === 'error') {
      updatePhase('idle');
    }
  }, [updatePhase]);

  useEffect(() => {
    return () => {
      cleanupResources();
    };
  }, [cleanupResources]);

  return {
    phase,
    errorMessage,
    isMuted,
    callSeconds,
    inputLevel,
    transcript,
    details,
    sessionMeta,
    startCall,
    endCall,
    toggleMute,
    clearError,
  };
}
