import { useEffect } from 'react';
import { X } from 'lucide-react';
import type {
  BookingRecord,
  CallLogRecord,
  TranscriptEntry,
} from '../../shared/types';
import { formatDurationClock, formatTimestampShort } from '../utils/portalMetrics';
import { StatusBadge } from './glass/GlassPrimitives';

export interface CallTranscriptViewItem {
  log: CallLogRecord;
  linkedBooking: BookingRecord | null;
}

interface TranscriptModalProps {
  booking: BookingRecord | null;
  callLogItem?: CallTranscriptViewItem | null;
  hospitalName: string;
  onClose: () => void;
}

export function TranscriptModal({
  booking,
  callLogItem = null,
  hospitalName,
  onClose,
}: TranscriptModalProps) {
  const isOpen = Boolean(booking || callLogItem);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const log = callLogItem?.log ?? null;
  const activeBooking = booking ?? callLogItem?.linkedBooking ?? null;
  const captured = log?.captured_details ?? null;

  const patientName =
    activeBooking?.patient_name?.trim() ||
    log?.patient_name?.trim() ||
    captured?.name?.trim() ||
    'Inbound Caller';
  const referenceId =
    activeBooking?.id?.trim() || log?.session_id?.trim() || '';
  const age =
    activeBooking?.age !== null && activeBooking?.age !== undefined
      ? String(activeBooking.age)
      : captured?.age || '';
  const phone = activeBooking?.phone || captured?.phone || '';
  const service = activeBooking?.service_or_problem || captured?.service || '';
  const doctorName = activeBooking?.doctor_name || captured?.doctor_name || '';
  const dateStr = activeBooking?.appointment_date || captured?.date || '';
  const timeStr = activeBooking?.appointment_time || captured?.time || '';

  const entries: TranscriptEntry[] =
    log?.full_transcript && log.full_transcript.length > 0
      ? log.full_transcript
      : activeBooking?.full_transcript ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="transcript-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="glass-panel-elevated rounded-[24px] w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
        <div className="p-5 sm:p-6 border-b border-slate-900/10 dark:border-white/10 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id="transcript-modal-title"
                className="text-lg font-display font-semibold text-slate-950 dark:text-white"
              >
                {patientName} — Call Transcript
              </h2>
              {activeBooking ? (
                activeBooking.status === 'booked' ? (
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-md text-xs font-medium border whitespace-nowrap bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30">
                    Appointment Booked
                  </span>
                ) : (
                  <StatusBadge status={activeBooking.status} />
                )
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30">
                  No Booking
                </span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
              <span className="font-sans font-medium text-cyan-700 dark:text-cyan-300">
                {hospitalName}
              </span>
              {referenceId && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{referenceId}</span>
                </>
              )}
              {log && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{formatTimestampShort(log.started_at)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatDurationClock(log.duration_seconds)}</span>
                </>
              )}
              {age && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Age {age}</span>
                </>
              )}
              {phone && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{phone}</span>
                </>
              )}
              {(dateStr || timeStr) && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {dateStr || '—'}
                    {timeStr ? ` at ${timeStr}` : ''}
                  </span>
                </>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close transcript dialog"
            className="p-1.5 rounded-xl text-slate-500 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white hover:bg-slate-900/6 dark:hover:bg-white/10 transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {(service || doctorName) && (
          <div className="px-5 sm:px-6 py-3 bg-slate-900/4 dark:bg-white/4 border-b border-slate-900/8 dark:border-white/8 text-xs text-slate-600 dark:text-slate-300 flex flex-wrap items-center justify-between gap-2">
            {service && (
              <div>
                Service / Problem:{' '}
                <span className="font-medium text-slate-950 dark:text-white">
                  {service}
                </span>
              </div>
            )}
            {doctorName && (
              <div>
                Doctor:{' '}
                <span className="font-medium text-slate-950 dark:text-white">
                  {doctorName}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4">
          {entries.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400 text-center py-8">
              No voice transcript entries recorded for this call.
            </p>
          ) : (
            entries.map((entry, idx) => (
              <div
                key={entry.id || `${entry.timestamp}-${idx}`}
                className="pb-3.5 border-b border-slate-900/6 dark:border-white/6 last:border-b-0 last:pb-0"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={`font-semibold ${
                      entry.speaker === 'agent'
                        ? 'text-cyan-700 dark:text-cyan-300'
                        : entry.speaker === 'caller'
                          ? 'text-violet-700 dark:text-violet-300'
                          : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {entry.speaker === 'agent'
                      ? 'Receptionist'
                      : entry.speaker === 'caller'
                        ? 'Caller'
                        : 'System'}
                  </span>
                  <span className="font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                    {new Date(entry.timestamp).toLocaleTimeString('en-IN', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-800 dark:text-slate-100 leading-relaxed">
                  {entry.text}
                </p>
              </div>
            ))
          )}
        </div>

        <div className="px-5 sm:px-6 py-3.5 border-t border-slate-900/10 dark:border-white/10 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="btn-secondary-glass px-4 py-2 rounded-xl text-xs font-medium"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
