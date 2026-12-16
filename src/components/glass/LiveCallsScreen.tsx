import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  Volume2,
  X,
} from 'lucide-react';
import type {
  ActiveCallSnapshot,
  CallPhase,
  CollectedDetails,
  DoctorRecord,
  HospitalSettings,
  TranscriptEntry,
} from '../../../shared/types';
import { formatDurationClock } from '../../utils/portalMetrics';
import { BrandWaveformEmblem, WaveformVisualizer } from './GlassPrimitives';

interface LiveCallsScreenProps {
  activeCalls: ActiveCallSnapshot[];
  settings: HospitalSettings | null;
  activeDoctors: DoctorRecord[];
  modelName: string;
  voiceName: string;
  mongoConnected: boolean;
  geminiConfigured: boolean;
  // Local browser inbound test call (strictly inbound, never outbound)
  localPhase: CallPhase;
  localFinalizing?: boolean;
  localError: string | null;
  localMuted: boolean;
  localSeconds: number;
  localInputLevel: number;
  localTranscript: TranscriptEntry[];
  localDetails: CollectedDetails;
  onStartInboundTestCall: () => void;
  onEndInboundTestCall: () => void;
  onToggleMute: () => void;
  onClearError: () => void;
}

export function LiveCallsScreen({
  activeCalls,
  settings,
  activeDoctors,
  modelName,
  voiceName,
  mongoConnected,
  geminiConfigured,
  localPhase,
  localFinalizing = false,
  localError,
  localMuted,
  localSeconds,
  localInputLevel,
  localTranscript,
  localDetails,
  onStartInboundTestCall,
  onEndInboundTestCall,
  onToggleMute,
  onClearError,
}: LiveCallsScreenProps) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null
  );
  const [remoteElapsed, setRemoteElapsed] = useState(0);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const localActive =
    localPhase === 'connecting' ||
    localPhase === 'listening' ||
    localPhase === 'speaking';

  const selectedRemote =
    activeCalls.find((c) => c.sessionId === selectedSessionId) ??
    activeCalls[0] ??
    null;

  // Prefer local call if actively running in this browser, otherwise show remote active call
  const isLive = localActive || Boolean(selectedRemote);
  const connectionLost =
    !isLive && localPhase === 'error' && Boolean(localError);
  const details: CollectedDetails | null = localActive
    ? localDetails
    : selectedRemote?.details ?? (connectionLost ? localDetails : null);
  const transcript: TranscriptEntry[] = localActive
    ? localTranscript
    : selectedRemote?.transcript ?? (connectionLost ? localTranscript : []);

  // Tick elapsed timer for remote call
  useEffect(() => {
    if (localActive || !selectedRemote) {
      setRemoteElapsed(0);
      return;
    }
    const update = () => {
      const started = new Date(selectedRemote.startedAt).getTime();
      if (Number.isFinite(started)) {
        setRemoteElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)));
      }
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [localActive, selectedRemote]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcript.length]);

  const elapsedSeconds = localActive ? localSeconds : remoteElapsed;

  return (
    <section
      aria-label="Live Calls Monitoring"
      className="glass-panel rounded-[24px] overflow-hidden flex flex-col"
    >
      {/* Top Header Strip */}
      <div className="px-5 sm:px-6 py-4 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <BrandWaveformEmblem size="sm" active={isLive} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-base sm:text-lg font-display font-semibold text-slate-950 dark:text-white">
                {isLive ? 'Live Call in Progress' : 'Live Calls Monitoring'}
              </h2>
              {isLive ? (
                <div className="inline-flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-500/15 border border-red-500/35 text-[11px] font-mono font-semibold text-red-600 dark:text-red-300">
                    <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                    LIVE
                  </span>
                  <span
                    aria-label="Call duration"
                    className="font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-white"
                  >
                    {formatDurationClock(elapsedSeconds)}
                  </span>
                </div>
              ) : connectionLost ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/35 text-[11px] font-mono font-semibold text-amber-700 dark:text-amber-300">
                  Connection Lost — Call Ended
                </span>
              ) : (
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Idle · {modelName} · Voice: {voiceName}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Inbound Browser Voice Test Controls */}
        <div className="flex items-center gap-2 shrink-0">
          {activeCalls.length > 1 && !localActive && (
            <select
              aria-label="Select active call"
              value={selectedRemote?.sessionId ?? ''}
              onChange={(e) => setSelectedSessionId(e.target.value)}
              className="glass-input rounded-xl px-3 py-2 text-xs font-mono"
            >
              {activeCalls.map((c) => (
                <option key={c.sessionId} value={c.sessionId}>
                  {c.sessionId}
                </option>
              ))}
            </select>
          )}

          {localActive ? (
            <>
              <button
                type="button"
                onClick={onToggleMute}
                aria-pressed={localMuted}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-medium border transition-colors ${
                  localMuted
                    ? 'bg-amber-500/15 border-amber-500/35 text-amber-800 dark:text-amber-300'
                    : 'btn-secondary-glass'
                }`}
              >
                {localMuted ? (
                  <MicOff className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{localMuted ? 'Muted' : 'Mute'}</span>
              </button>
              <button
                type="button"
                onClick={onEndInboundTestCall}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold text-white bg-red-600 hover:bg-red-700 transition-colors"
              >
                <PhoneOff className="w-3.5 h-3.5" aria-hidden="true" />
                <span>End Call</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onStartInboundTestCall}
              disabled={!mongoConnected || !geminiConfigured || localFinalizing}
              title={
                !mongoConnected
                  ? 'MongoDB must be connected'
                  : !geminiConfigured
                    ? 'GEMINI_API_KEY not configured'
                    : localFinalizing
                      ? 'Finalizing previous call...'
                      : 'Start a live inbound test call in your browser'
              }
              className="btn-primary-glass inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap disabled:opacity-50"
            >
              <PhoneCall className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{localFinalizing ? 'Ending...' : 'Start Inbound Test Call'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Explicit Error Notice */}
      {localError && (
        <div
          role="alert"
          className="mx-5 mt-4 p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{localError}</span>
          </div>
          <button
            type="button"
            onClick={onClearError}
            aria-label="Dismiss call error"
            className="p-1"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* 3-Column Liquid Glass Body */}
      <div className="p-5 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Left Column: Caller Stack */}
        <div className="lg:col-span-3 space-y-3.5">
          {[
            {
              label: 'Caller',
              value: details?.phone || (isLive ? 'Inbound Call' : '—'),
              mono: true,
              large: true,
            },
            { label: 'Name', value: details?.name || '—' },
            { label: 'Age', value: details?.age || '—', mono: true },
            { label: 'Problem', value: details?.service || '—' },
            { label: 'Doctor Preference', value: details?.doctor_name || '—' },
            { label: 'Preferred Date', value: details?.date || '—', mono: true },
            { label: 'Preferred Time', value: details?.time || '—', mono: true },
            {
              label: 'Source',
              value: isLive ? 'Inbound Call' : '—',
            },
          ].map((field) => (
            <div key={field.label}>
              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                {field.label}
              </div>
              <div
                className={`mt-0.5 truncate ${
                  field.large
                    ? 'text-base font-semibold text-slate-950 dark:text-white'
                    : 'text-sm font-medium text-slate-900 dark:text-slate-100'
                } ${field.mono ? 'font-mono tabular-nums' : ''}`}
              >
                {field.value}
              </div>
            </div>
          ))}
        </div>

        {/* Center Column: Live Transcript & Waveform */}
        <div className="lg:col-span-5 glass-subsurface rounded-2xl p-4 sm:p-5 flex flex-col justify-between min-h-[420px]">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-900/8 dark:border-white/8">
            <h3 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
              Live Transcript
            </h3>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              {transcript.length} {transcript.length === 1 ? 'turn' : 'turns'}
            </span>
          </div>

          <div
            data-testid="live-monitor-transcript"
            className="flex-1 overflow-y-auto py-4 space-y-3 max-h-[320px]"
          >
            {transcript.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center py-10 px-4">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  {isLive
                    ? 'Connected — listening for greeting & caller speech...'
                    : 'No active call right now'}
                </p>
                <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-xs leading-relaxed">
                  {isLive
                    ? 'Real-time Hindi, Hinglish, and English turns will appear here as spoken.'
                    : 'Click "Start Inbound Test Call" above to speak with the Gemini Live receptionist, or monitor incoming Exotel calls in real time.'}
                </p>
              </div>
            ) : (
              transcript.map((entry) => (
                <div key={entry.id} className="text-xs sm:text-sm leading-relaxed">
                  <span
                    className={`font-semibold mr-2 ${
                      entry.speaker === 'agent'
                        ? 'text-cyan-700 dark:text-cyan-300'
                        : entry.speaker === 'caller'
                          ? 'text-violet-700 dark:text-violet-300'
                          : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {entry.speaker === 'agent'
                      ? 'Agent:'
                      : entry.speaker === 'caller'
                        ? 'Caller:'
                        : 'System:'}
                  </span>
                  <span
                    className={
                      entry.speaker === 'system'
                        ? 'font-mono text-xs text-slate-500 dark:text-slate-400'
                        : 'text-slate-800 dark:text-slate-100'
                    }
                  >
                    {entry.text}
                  </span>
                </div>
              ))
            )}
            <div ref={transcriptEndRef} />
          </div>

          {/* Bottom Waveform Bar (animates ONLY when isLive is true) */}
          <div className="pt-3 border-t border-slate-900/8 dark:border-white/8 flex items-center justify-between gap-3">
            <div className="flex-1 flex justify-center">
              <WaveformVisualizer
                isLive={isLive}
                inputLevel={localActive ? localInputLevel : 0.45}
                barCount={22}
                height={34}
              />
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span
                className={`w-9 h-9 rounded-full flex items-center justify-center border ${
                  isLive
                    ? 'bg-violet-500/15 border-violet-500/35 text-violet-600 dark:text-violet-300'
                    : 'bg-slate-900/5 dark:bg-white/5 border-slate-900/10 dark:border-white/10 text-slate-400'
                }`}
                title={localMuted ? 'Microphone muted' : 'Microphone channel'}
              >
                {localMuted ? (
                  <MicOff className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Mic className="w-4 h-4" aria-hidden="true" />
                )}
              </span>
              <span
                className={`w-9 h-9 rounded-full flex items-center justify-center border ${
                  localPhase === 'speaking'
                    ? 'bg-cyan-500/15 border-cyan-500/35 text-cyan-600 dark:text-cyan-300'
                    : 'bg-slate-900/5 dark:bg-white/5 border-slate-900/10 dark:border-white/10 text-slate-400'
                }`}
                title="Voice output channel"
              >
                <Volume2 className="w-4 h-4" aria-hidden="true" />
              </span>
            </div>
          </div>
        </div>

        {/* Right Column: Captured Information Card */}
        <div className="lg:col-span-4 glass-subsurface rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-900/8 dark:border-white/8">
              <h3 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
                Captured Information
              </h3>
              <span
                className={`px-2.5 py-0.5 rounded-md text-xs font-medium border ${
                  details?.confirmed
                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                    : isLive
                      ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-700 dark:text-cyan-300'
                      : 'bg-slate-900/6 dark:bg-white/8 border-slate-900/10 dark:border-white/10 text-slate-500 dark:text-slate-400'
                }`}
              >
                {details?.confirmed
                  ? 'Confirmed'
                  : isLive
                    ? 'In Progress'
                    : 'Standby'}
              </span>
            </div>

            <dl className="mt-4 space-y-3 text-xs sm:text-sm">
              {[
                { label: 'Name', value: details?.name || '—' },
                { label: 'Phone', value: details?.phone || '—', mono: true },
                { label: 'Age', value: details?.age || '—', mono: true },
                { label: 'Problem', value: details?.service || '—' },
                { label: 'Doctor', value: details?.doctor_name || '—' },
                { label: 'Date', value: details?.date || '—', mono: true },
                { label: 'Time', value: details?.time || '—', mono: true },
              ].map((row) => (
                <div
                  key={row.label}
                  className="flex items-center justify-between gap-3"
                >
                  <dt className="text-slate-500 dark:text-slate-400 shrink-0">
                    {row.label}
                  </dt>
                  <dd
                    className={`font-medium text-right truncate text-slate-950 dark:text-white ${
                      row.mono ? 'font-mono tabular-nums' : ''
                    }`}
                  >
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          {/* Live Receptionist Context Summary */}
          <div className="pt-3 border-t border-slate-900/8 dark:border-white/8 text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            <div className="font-medium text-slate-700 dark:text-slate-300">
              Active Receptionist Profile
            </div>
            <div>
              {settings?.hospital_name || 'Hospital'} · {activeDoctors.length}{' '}
              active doctor{activeDoctors.length === 1 ? '' : 's'}
            </div>
            {settings?.clinic_timings && (
              <div className="truncate">Hours: {settings.clinic_timings}</div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
