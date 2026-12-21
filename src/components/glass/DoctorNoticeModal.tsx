import { useState } from 'react';
import { AlertTriangle, BellRing, Clock, UserX, X } from 'lucide-react';
import type {
  DoctorNoticePreview,
  DoctorNoticeType,
  DoctorRecord,
} from '../../../shared/types';

interface DoctorNoticeModalProps {
  token: string;
  doctor: DoctorRecord;
  onClose: () => void;
  onSent: (summary: string) => void;
}

export function DoctorNoticeModal({
  token,
  doctor,
  onClose,
  onSent,
}: DoctorNoticeModalProps) {
  const [noticeType, setNoticeType] = useState<DoctorNoticeType>('late');
  const [delayMinutes, setDelayMinutes] = useState('30');
  const [newStartTime, setNewStartTime] = useState('');
  const [preview, setPreview] = useState<DoctorNoticePreview | null>(null);
  const [configured, setConfigured] = useState(true);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [sending, setSending] = useState(false);
  const [followUpConfirmed, setFollowUpConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleLoadPreview() {
    setError(null);
    setLoadingPreview(true);
    setFollowUpConfirmed(false);
    try {
      const res = await fetch(
        `/api/portal/doctors/${encodeURIComponent(doctor.id)}/notice/preview`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ noticeType }),
        }
      );
      const data = (await res.json()) as {
        configured?: boolean;
        preview?: DoctorNoticePreview;
        error?: string;
      };
      if (!res.ok || !data.preview) {
        setError(data.error || 'Could not load patient preview.');
        return;
      }
      setConfigured(Boolean(data.configured));
      setPreview(data.preview);
    } catch {
      setError('Network error while loading preview.');
    } finally {
      setLoadingPreview(false);
    }
  }

  async function handleSendNotice() {
    if (!preview) return;
    if (preview.alreadySentToday && !followUpConfirmed) {
      setError(
        'Please confirm that you want to send this as a follow-up update.'
      );
      return;
    }
    setError(null);
    setSending(true);
    try {
      const res = await fetch(
        `/api/portal/doctors/${encodeURIComponent(doctor.id)}/notice/send`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            noticeType,
            delayMinutes: Number(delayMinutes) || 30,
            newStartTime: newStartTime.trim() || undefined,
            confirmFollowUp: preview.alreadySentToday ? followUpConfirmed : false,
          }),
        }
      );
      const data = (await res.json()) as {
        ok?: boolean;
        sentCount?: number;
        skippedCount?: number;
        failedCount?: number;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error || 'Failed to send WhatsApp notice.');
        return;
      }
      onSent(
        `Notice processed for ${doctor.doctor_name}: ${data.sentCount ?? 0} sent, ${data.skippedCount ?? 0} skipped, ${data.failedCount ?? 0} failed.`
      );
      onClose();
    } catch {
      setError('Network error while sending notice.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Notify patients for ${doctor.doctor_name}`}
    >
      <div
        className="fixed inset-0 bg-black/55 backdrop-blur-xs"
        onClick={onClose}
      />
      <div className="relative z-10 glass-panel-elevated rounded-[24px] w-full max-w-lg p-5 sm:p-6 space-y-4">
        <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-900/10 dark:border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-300">
              <BellRing className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Patients ko suchna bhejein
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {doctor.doctor_name} · Today&apos;s upcoming confirmed appointments
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300"
          >
            {error}
          </div>
        )}

        {!preview ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setNoticeType('late')}
                className={`p-3.5 rounded-2xl border text-left transition-all ${
                  noticeType === 'late'
                    ? 'bg-amber-500/15 border-amber-500/45 text-slate-950 dark:text-white'
                    : 'glass-subsurface text-slate-600 dark:text-slate-300'
                }`}
              >
                <div className="flex items-center gap-2 font-semibold text-xs">
                  <Clock className="w-4 h-4 text-amber-600 dark:text-amber-300" />
                  <span>Doctor late hain</span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Send delay notice with new estimated time.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setNoticeType('absent')}
                className={`p-3.5 rounded-2xl border text-left transition-all ${
                  noticeType === 'absent'
                    ? 'bg-red-500/15 border-red-500/45 text-slate-950 dark:text-white'
                    : 'glass-subsurface text-slate-600 dark:text-slate-300'
                }`}
              >
                <div className="flex items-center gap-2 font-semibold text-xs">
                  <UserX className="w-4 h-4 text-red-600 dark:text-red-300" />
                  <span>Doctor aaj nahi aayenge</span>
                </div>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Marks appointments as needs reschedule (does NOT cancel).
                </p>
              </button>
            </div>

            {noticeType === 'late' && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="notice-delay-mins"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Expected Delay (min)
                  </label>
                  <select
                    id="notice-delay-mins"
                    value={delayMinutes}
                    onChange={(e) => setDelayMinutes(e.target.value)}
                    className="glass-input w-full rounded-xl px-3 py-2 text-xs font-mono"
                  >
                    <option value="15">15 min</option>
                    <option value="30">30 min</option>
                    <option value="45">45 min</option>
                    <option value="60">60 min</option>
                    <option value="90">90 min</option>
                    <option value="120">120 min</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="notice-new-start"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Or New Start Time (optional)
                  </label>
                  <input
                    id="notice-new-start"
                    type="text"
                    value={newStartTime}
                    onChange={(e) => setNewStartTime(e.target.value)}
                    placeholder="e.g. 11:30 AM"
                    className="glass-input w-full rounded-xl px-3 py-2 text-xs font-mono"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="btn-secondary-glass px-4 py-2 rounded-xl text-xs font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={loadingPreview}
                onClick={() => void handleLoadPreview()}
                className="btn-primary-glass px-5 py-2 rounded-xl text-xs font-semibold"
              >
                {loadingPreview ? 'Checking...' : 'Preview Recipients'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="glass-subsurface rounded-2xl p-4 space-y-2 text-xs">
              <div className="text-sm font-display font-semibold text-slate-950 dark:text-white">
                {preview.eligibleRecipientCount} patients ko message jayega —
                bhejein?
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                Matching upcoming today: {preview.totalMatchingAppointments} ·
                Opted-out skipped: {preview.optedOutSkippedCount}
              </div>
              {noticeType === 'absent' && (
                <div className="text-amber-800 dark:text-amber-300 font-medium">
                  These appointments will be marked &ldquo;Needs reschedule&rdquo;
                  and will NOT be cancelled automatically.
                </div>
              )}
              {!configured && (
                <div className="text-red-600 dark:text-red-300 font-medium">
                  WhatsApp API is not configured yet in .env — sending is
                  disabled until Meta credentials are added.
                </div>
              )}
            </div>

            {preview.alreadySentToday && (
              <div className="p-3.5 rounded-xl bg-amber-500/12 border border-amber-500/35 space-y-2 text-xs text-amber-900 dark:text-amber-200">
                <div className="flex items-center gap-2 font-semibold">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>
                    Notice already sent {preview.previousNoticeCount} time(s)
                    today for this doctor.
                  </span>
                </div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={followUpConfirmed}
                    onChange={(e) => setFollowUpConfirmed(e.target.checked)}
                    className="rounded"
                  />
                  <span>Send again as a follow-up update</span>
                </label>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="btn-secondary-glass px-4 py-2 rounded-xl text-xs font-medium"
              >
                Back
              </button>
              <button
                type="button"
                disabled={
                  sending ||
                  !configured ||
                  preview.eligibleRecipientCount === 0 ||
                  (preview.alreadySentToday && !followUpConfirmed)
                }
                onClick={() => void handleSendNotice()}
                className="btn-primary-glass px-5 py-2 rounded-xl text-xs font-semibold disabled:opacity-45"
              >
                {sending
                  ? 'Sending...'
                  : `${preview.eligibleRecipientCount} patients ko bhejein`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
