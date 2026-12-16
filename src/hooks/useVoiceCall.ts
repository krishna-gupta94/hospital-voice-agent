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
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [endedSessionIds, setEndedSessionIds] = useState<string[]>([]);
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
  const sessionMetaRef = useRef<{ sessionId: string } | null>(null);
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

  const markCurrentSessionEnded = useCallback(() => {
    const sid = sessionMetaRef.current?.sessionId;
    if (!sid) return;
    setEndedSessionIds((prev) =>
      prev.includes(sid) ? prev : [...prev.slice(-19), sid]
    );
  }, []);

  const stopAudioAndTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (audioRef.current) {
      audioRef.current.stop();
      audioRef.current = null;
    }

    setInputLevel(0);
    setIsMuted(false);
  }, []);

  const cleanupResources = useCallback(
    (preserveCloseHandler = false) => {
      setIsFinalizing(true);
      markCurrentSessionEnded();
      stopAudioAndTimer();

      if (wsRef.current) {
        const ws = wsRef.current;
        if (!preserveCloseHandler) {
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
        } else {
          ws.onopen = null;
          ws.onmessage = null;
        }
      }

      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => setIsFinalizing(false));
      } else {
        window.setTimeout(() => setIsFinalizing(false), 0);
      }
    },
    [markCurrentSessionEnded, stopAudioAndTimer]
  );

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
      sessionMetaRef.current = null;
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
            sessionMetaRef.current = { sessionId: msg.sessionId };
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
            if (!entry.text || !entry.text.trim()) {
              break;
            }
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

          case 'transcript_remove': {
            setTranscript((prev) => prev.filter((item) => item.id !== msg.id));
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
        const wasConnecting = phaseRef.current === 'connecting';
        // Preserve ws.onclose so abnormal close codes (e.g. 1006) are captured immediately after onerror
        cleanupResources(true);
        setErrorMessage((prev) =>
          prev ||
          (wasConnecting
            ? 'Voice WebSocket connection failed. Verify the local Node.js server is running on port 3000.'
            : 'Connection closed unexpectedly (code 1006). Please try starting the call again.')
        );
        updatePhase('error');
      };

      ws.onclose = (ev) => {
        const abnormal = ev.code !== 1000;
        const wasIdle = phaseRef.current === 'idle';
        cleanupResources(false);
        if (abnormal && !wasIdle) {
          setErrorMessage(
            `Connection closed unexpectedly (code ${ev.code || 1006}). Please try starting the call again.`
          );
          updatePhase('error');
        } else if (!wasIdle && phaseRef.current !== 'error') {
          updatePhase('idle');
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
    isFinalizing,
    errorMessage,
    isMuted,
    callSeconds,
    inputLevel,
    transcript,
    details,
    sessionMeta,
    endedSessionIds,
    startCall,
    endCall,
    toggleMute,
    clearError,
  };
}
