import { useEffect, useRef } from 'react';
import {
  AlertCircle,
  Building2,
  Mic,
  MicOff,
  PhoneCall,
  PhoneForwarded,
  PhoneOff,
  Settings,
  X,
} from 'lucide-react';
import type {
  CallMode,
  CallPhase,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types';

interface VoiceDeskPanelProps {
  phase: CallPhase;
  errorMessage: string | null;
  isMuted: boolean;
  callSeconds: number;
  inputLevel: number;
  transcript: TranscriptEntry[];
  modelName: string;
  voiceName: string;
  llmConfigured: boolean;
  mongoConnected: boolean;
  activeCallMode: CallMode;
  settings: HospitalSettings | null;
  activeDoctors: DoctorRecord[];
  pendingFollowups: FollowupCallTask[];
  onStartCall: () => void;
  onStartFollowupCall: (followupId: string) => void;
  onEndCall: () => void;
  onToggleMute: () => void;
  onClearError: () => void;
  onOpenPortalSettings: () => void;
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

const PHASE_LABELS: Record<CallPhase, string> = {
  idle: 'Ready for local call',
  connecting: 'Connecting voice receptionist...',
  listening: 'Call active — Listening',
  speaking: 'Call active — Receptionist speaking',
  error: 'Call disconnected',
};

export function VoiceDeskPanel({
  phase,
  errorMessage,
  isMuted,
  callSeconds,
  inputLevel,
  transcript,
  modelName,
  voiceName,
  llmConfigured,
  mongoConnected,
  activeCallMode,
  settings,
  activeDoctors,
  pendingFollowups,
  onStartCall,
  onStartFollowupCall,
  onEndCall,
  onToggleMute,
  onClearError,
  onOpenPortalSettings,
}: VoiceDeskPanelProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isCallActive =
    phase === 'connecting' || phase === 'listening' || phase === 'speaking';

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [transcript]);

  const meterBars = [0.25, 0.45, 0.7, 0.95, 1, 0.85, 0.65, 0.45, 0.3];

  const doctorDisplayNames = activeDoctors.map((d) =>
    d.specializations_text
      ? `${d.doctor_name} (${d.specializations_text})`
      : d.doctor_name
  );

  const hospitalName = settings?.hospital_name?.trim() || '';

  return (
    <section
      aria-label="Voice Receptionist Call Desk"
      className="bg-white border border-slate-200 rounded-xl flex flex-col h-full"
    >
      {/* Call Control Header */}
      <div className="p-5 sm:p-6 border-b border-slate-200">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 text-balance">
              {hospitalName || 'AI Voice Receptionist'}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
              <span>
                {isCallActive && activeCallMode === 'followup'
                  ? 'No-Show Follow-Up Test Call'
                  : PHASE_LABELS[phase]}
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="font-mono tabular-nums">{modelName}</span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span>Voice: {voiceName}</span>
              <span
                aria-hidden="true"
                className="hidden sm:inline text-slate-300"
              >
                ·
              </span>
              <span className="w-full sm:w-auto text-slate-500">
                English, Hindi &amp; Hinglish
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {isCallActive && (
              <div
                aria-label="Call duration"
                className="font-mono text-sm font-medium text-slate-700 tabular-nums px-2.5 py-1.5 bg-slate-100 rounded-md"
              >
                {formatDuration(callSeconds)}
              </div>
            )}

            {isCallActive && (
              <button
                type="button"
                onClick={onToggleMute}
                aria-pressed={isMuted}
                aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-sm font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${
                  isMuted
                    ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {isMuted ? (
                  <MicOff className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Mic className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{isMuted ? 'Muted' : 'Mute'}</span>
              </button>
            )}

            {isCallActive ? (
              <button
                type="button"
                onClick={onEndCall}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              >
                <PhoneOff className="w-4 h-4" aria-hidden="true" />
                <span>End Call</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onStartCall}
                disabled={!mongoConnected}
                title={
                  !mongoConnected
                    ? 'Connect MongoDB before starting a call'
                    : undefined
                }
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
              >
                <PhoneCall className="w-4 h-4" aria-hidden="true" />
                <span>Start Call</span>
              </button>
            )}
          </div>
        </div>

        {/* Single-Hospital Profile Summary (Configured in Admin Portal -> MongoDB) */}
        <div className="mt-4 pt-4 border-t border-slate-100 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700">
              <Building2
                className="w-3.5 h-3.5 text-teal-700"
                aria-hidden="true"
              />
              <span>Hospital Profile (MongoDB)</span>
            </div>
            <button
              type="button"
              onClick={onOpenPortalSettings}
              className="inline-flex items-center gap-1 text-xs font-medium text-teal-800 hover:text-teal-950 hover:underline"
            >
              <Settings className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Edit in Admin Portal</span>
            </button>
          </div>

          <div
            data-testid="active-hospital-summary"
            className="text-xs text-slate-600 bg-slate-50 border border-slate-100 rounded-lg px-3.5 py-2.5 space-y-1 leading-relaxed"
          >
            <div>
              <span className="font-medium text-slate-800">
                Active Doctors (Live MongoDB):
              </span>{' '}
              {doctorDisplayNames.length > 0
                ? doctorDisplayNames.join(', ')
                : 'No active doctors added yet (add them in Admin Portal -> Doctors Directory)'}
            </div>
            <div>
              <span className="font-medium text-slate-800">Services:</span>{' '}
              {settings && settings.services.length > 0
                ? settings.services.join(', ')
                : 'Not configured yet (set in Admin Portal -> Hospital Settings)'}
            </div>
            <div>
              <span className="font-medium text-slate-800">Timings:</span>{' '}
              {settings?.clinic_timings?.trim() ||
                'Not configured yet (set in Admin Portal -> Hospital Settings)'}
            </div>
          </div>

          {/* Queued No-Show Follow-Up Calls ready to test in browser */}
          {!isCallActive && mongoConnected && pendingFollowups.length > 0 && (
            <div className="bg-amber-50/80 border border-amber-200 rounded-lg px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-amber-900">
                  Pending No-Show Follow-Up Calls ({pendingFollowups.length})
                </span>
                <span className="text-amber-800">Phase 1 browser test mode</span>
              </div>
              <div className="divide-y divide-amber-200/70">
                {pendingFollowups.slice(0, 3).map((task) => (
                  <div
                    key={task.id}
                    className="py-1.5 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0 truncate text-amber-950">
                      <span className="font-medium">{task.patient_name}</span>
                      <span className="text-amber-800">
                        {' '}
                        · {task.appointment_time} ·{' '}
                        {task.trigger === 'automatic_scheduler'
                          ? 'Auto-triggered'
                          : 'Manual click'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onStartFollowupCall(task.id)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 rounded-md transition-colors whitespace-nowrap shrink-0"
                    >
                      <PhoneForwarded
                        className="w-3.5 h-3.5"
                        aria-hidden="true"
                      />
                      <span>Run Follow-Up</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Live Microphone / Playback Level Strip when active */}
        {isCallActive && (
          <div className="mt-4 pt-4 border-t border-slate-100 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 text-xs text-slate-600">
              <span className="font-medium text-slate-800">
                {phase === 'speaking'
                  ? 'Audio output active (24 kHz PCM)'
                  : isMuted
                    ? 'Microphone muted'
                    : 'Microphone streaming (16 kHz PCM)'}
              </span>
            </div>
            <div
              className="flex items-end gap-1 h-5"
              aria-hidden="true"
              data-testid="audio-meter"
            >
              {meterBars.map((weight, idx) => {
                const activeLevel =
                  phase === 'speaking'
                    ? 0.55 + (idx % 3) * 0.15
                    : Math.max(0.12, inputLevel * weight);
                const scaleY = Math.min(1, Math.max(0.15, activeLevel));
                return (
                  <span
                    key={idx}
                    className={`w-1 h-full rounded-full origin-bottom transition-transform duration-100 ${
                      phase === 'speaking' ? 'bg-teal-600' : 'bg-slate-700'
                    }`}
                    style={{ transform: `scaleY(${scaleY})` }}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* Missing Key Notice */}
        {!llmConfigured && !errorMessage && (
          <div
            role="status"
            className="mt-4 p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5"
          >
            <AlertCircle
              className="w-4 h-4 shrink-0 mt-0.5 text-amber-700"
              aria-hidden="true"
            />
            <p>
              Server did not detect configured Brain credentials in{' '}
              <code className="font-mono">.env</code>. For Cloudflare Workers
              AI set{' '}
              <code className="font-mono font-medium">
                CLOUDFLARE_ACCOUNT_ID
              </code>{' '}
              and{' '}
              <code className="font-mono font-medium">
                CLOUDFLARE_API_TOKEN
              </code>{' '}
              (or <code className="font-mono font-medium">LLM_API_KEY</code> for{' '}
              <code className="font-mono">deepinfra</code> /{' '}
              <code className="font-mono">nvidia-test</code>) and restart the
              server before pressing Start Call.
            </p>
          </div>
        )}

        {/* Explicit Error Banner */}
        {errorMessage && (
          <div
            role="alert"
            className="mt-4 p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-900 flex items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5 text-red-700"
                aria-hidden="true"
              />
              <p className="leading-relaxed">{errorMessage}</p>
            </div>
            <button
              type="button"
              onClick={onClearError}
              aria-label="Dismiss error message"
              className="p-1 text-red-700 hover:text-red-900 rounded focus-visible:outline-2 focus-visible:outline-red-600"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {/* Live Conversation Transcript */}
      <div className="flex-1 flex flex-col min-h-[340px] max-h-[500px]">
        <div className="px-5 sm:px-6 py-3 border-b border-slate-100 flex items-center justify-between text-xs text-slate-600 bg-slate-50/70">
          <h2 className="font-semibold text-slate-800">
            Live Conversation Transcript
          </h2>
          <span className="font-mono tabular-nums">
            {transcript.length} {transcript.length === 1 ? 'turn' : 'turns'}
          </span>
        </div>

        <div
          ref={scrollRef}
          data-testid="live-transcript"
          className="flex-1 overflow-y-auto px-5 sm:px-6 py-4 space-y-4"
        >
          {transcript.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center py-10 px-4">
              <p className="text-sm font-medium text-slate-800">
                Press Start Call to speak with the voice receptionist
              </p>
              <p className="mt-1.5 text-xs text-slate-600 max-w-md leading-relaxed">
                The receptionist greets callers using your hospital&apos;s
                MongoDB profile, answers doctor questions from live records, and
                streams bookings directly to the Admin Portal.
              </p>
            </div>
          ) : (
            transcript.map((entry) => (
              <div
                key={entry.id}
                className="pb-3.5 border-b border-slate-100 last:border-b-0 last:pb-0"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={`font-semibold ${
                      entry.speaker === 'agent'
                        ? 'text-teal-800'
                        : entry.speaker === 'caller'
                          ? 'text-slate-900'
                          : 'text-slate-500'
                    }`}
                  >
                    {entry.speaker === 'agent'
                      ? 'Receptionist'
                      : entry.speaker === 'caller'
                        ? 'Caller (You)'
                        : 'System Action'}
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums">
                    {formatTime(entry.timestamp)}
                  </span>
                </div>
                <p
                  className={`mt-1 text-sm leading-relaxed ${
                    entry.speaker === 'system'
                      ? 'font-mono text-xs text-slate-600'
                      : 'text-slate-800'
                  }`}
                >
                  {entry.text}
                </p>
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
