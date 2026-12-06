import { useEffect } from 'react';
import { X } from 'lucide-react';
import type { BookingRecord } from '../../shared/types';

interface TranscriptModalProps {
  booking: BookingRecord | null;
  hospitalName: string;
  onClose: () => void;
}

export function TranscriptModal({
  booking,
  hospitalName,
  onClose,
}: TranscriptModalProps) {
  useEffect(() => {
    if (!booking) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [booking, onClose]);

  if (!booking) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="transcript-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/45"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl max-h-[85vh] flex flex-col shadow-lg">
        <div className="p-5 sm:p-6 border-b border-slate-200 flex items-start justify-between gap-4">
          <div>
            <h2
              id="transcript-modal-title"
              className="text-lg font-semibold text-slate-900"
            >
              {booking.patient_name} — Call Transcript
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600 font-mono tabular-nums">
              <span className="font-sans font-medium text-teal-800">
                {hospitalName}
              </span>
              <span aria-hidden="true">·</span>
              <span>{booking.id}</span>
              {booking.age !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Age {booking.age}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{booking.phone}</span>
              <span aria-hidden="true">·</span>
              <span>
                {booking.appointment_date} at {booking.appointment_time}
              </span>
              <span aria-hidden="true">·</span>
              <span className="capitalize font-sans font-semibold text-slate-800">
                {booking.status}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close transcript dialog"
            className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-teal-700"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 sm:px-6 py-3 bg-slate-50 border-b border-slate-100 text-xs text-slate-700">
          Service / Problem:{' '}
          <span className="font-medium text-slate-900">
            {booking.service_or_problem}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4">
          {booking.full_transcript.length === 0 ? (
            <p className="text-sm text-slate-500">
              No transcript entries recorded for this appointment.
            </p>
          ) : (
            booking.full_transcript.map((entry) => (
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
                        ? 'Caller'
                        : 'Local Action'}
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums">
                    {new Date(entry.timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-800 leading-relaxed">
                  {entry.text}
                </p>
              </div>
            ))
          )}
        </div>

        <div className="px-5 sm:px-6 py-3.5 border-t border-slate-200 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-teal-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
