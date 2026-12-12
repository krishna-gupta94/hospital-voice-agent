import { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Phone,
  Search,
  ShieldAlert,
  UserX,
  XCircle,
} from 'lucide-react';
import type {
  BookingRecord,
  BookingStatus,
  FollowupCallTask,
} from '../../../shared/types';
import {
  formatShortDate,
  formatTimestampShort,
  getNoShowStaffList,
  getTodayIso,
  normalizeTelHref,
} from '../../utils/portalMetrics';
import { AvatarBadge, StatusBadge } from './GlassPrimitives';

interface NoShowScreenProps {
  token: string;
  appointments: BookingRecord[];
  followups: FollowupCallTask[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, tone?: 'info' | 'warning' | 'error') => void;
}

/**
 * INBOUND-ONLY MANUAL STAFF CALL LIST
 * Strictly zero automatic outbound calling controls, zero auto-follow-up toggle,
 * and zero queue dispatch / "Call karo" triggers. Hospital staff call manually.
 */
export function NoShowScreen({
  token,
  appointments,
  followups,
  onRefresh,
  onNotify,
}: NoShowScreenProps) {
  const todayIso = getTodayIso();
  const [filterMode, setFilterMode] = useState<'all_due' | 'no_show_only'>(
    'all_due'
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const staffList = useMemo(() => {
    const base =
      filterMode === 'no_show_only'
        ? appointments.filter((a) => a.status === 'no_show')
        : getNoShowStaffList(appointments, todayIso);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (a) =>
        a.patient_name.toLowerCase().includes(q) ||
        a.phone.toLowerCase().includes(q) ||
        (a.doctor_name || '').toLowerCase().includes(q) ||
        a.service_or_problem.toLowerCase().includes(q)
    );
  }, [appointments, filterMode, searchQuery, todayIso]);

  const historicalNotes = useMemo(
    () => followups.filter((f) => f.no_show_reason || f.completed_at),
    [followups]
  );

  async function handleCopyPhone(id: string, phone: string) {
    try {
      await navigator.clipboard.writeText(phone);
      setCopiedId(id);
      onNotify(`Copied ${phone} to clipboard.`);
      window.setTimeout(
        () => setCopiedId((prev) => (prev === id ? null : prev)),
        1800
      );
    } catch {
      onNotify('Unable to copy automatically — select the number manually.', 'warning');
    }
  }

  async function handleUpdateStatus(appt: BookingRecord, status: BookingStatus) {
    setBusyId(appt.id);
    try {
      const res = await fetch(
        `/api/portal/appointments/${encodeURIComponent(appt.id)}/status`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ status }),
        }
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        onNotify(data.error || 'Could not update status.', 'error');
        return;
      }
      onNotify(`Updated ${appt.patient_name} to ${status.replace('_', ' ')}.`);
      await onRefresh();
    } catch {
      onNotify('Network error while updating status.', 'error');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* Inbound-Only Mode Banner */}
      <section
        aria-label="Inbound-Only Staff Call Notice"
        className="glass-panel rounded-[22px] p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4"
      >
        <div className="flex items-start gap-3 max-w-2xl">
          <div
            className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-300 shrink-0 mt-0.5"
            aria-hidden="true"
          >
            <ShieldAlert className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
              No-Show Manual Staff Follow-Up List
            </h2>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Inbound-only mode is active: the AI voice receptionist only
              answers incoming calls and never places automatic outbound calls.
              Use the phone numbers below for clinic staff to follow up manually.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex p-1 rounded-xl bg-slate-900/6 dark:bg-white/6 border border-slate-900/8 dark:border-white/8 text-xs">
            <button
              type="button"
              onClick={() => setFilterMode('all_due')}
              className={`px-3 py-1.5 rounded-lg font-medium transition-colors whitespace-nowrap ${
                filterMode === 'all_due'
                  ? 'btn-primary-glass text-white'
                  : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              Not Arrived &amp; No-Show
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('no_show_only')}
              className={`px-3 py-1.5 rounded-lg font-medium transition-colors whitespace-nowrap ${
                filterMode === 'no_show_only'
                  ? 'btn-primary-glass text-white'
                  : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              No-Show Only
            </button>
          </div>
        </div>
      </section>

      {/* Staff Manual Call List */}
      <section
        aria-label="Patients Requiring Manual Staff Follow-Up"
        className="glass-panel rounded-[22px] overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <UserX
              className="w-4 h-4 text-amber-600 dark:text-amber-300"
              aria-hidden="true"
            />
            <h3 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
              Staff Call List ({staffList.length})
            </h3>
          </div>

          <div className="relative min-w-[210px]">
            <Search
              className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <label htmlFor="noshow-search" className="sr-only">
              Search no-show list
            </label>
            <input
              id="noshow-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search patient, phone, doctor..."
              className="glass-input w-full rounded-xl pl-8 pr-3 py-2 text-xs"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          {staffList.length === 0 ? (
            <div className="p-12 text-center">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                No missed or no-show patients right now
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Any appointment marked No-Show or left pending past its slot
                date will appear here for staff outreach.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-3.5 pl-5 pr-3 whitespace-nowrap">Patient</th>
                  <th className="py-3.5 px-3 whitespace-nowrap">Phone Number</th>
                  <th className="py-3.5 px-3 whitespace-nowrap">Doctor</th>
                  <th className="py-3.5 px-3 whitespace-nowrap">
                    Appointment Time
                  </th>
                  <th className="py-3.5 px-3 whitespace-nowrap">Status</th>
                  <th className="py-3.5 px-3">Recorded Reason</th>
                  <th className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                    Staff Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-900/6 dark:divide-white/6 text-xs">
                {staffList.map((appt) => {
                  const telHref = normalizeTelHref(appt.phone);
                  const isBusy = busyId === appt.id;
                  return (
                    <tr
                      key={appt.id}
                      className="hover:bg-slate-900/4 dark:hover:bg-white/5 transition-colors"
                    >
                      <td className="py-3.5 pl-5 pr-3 whitespace-nowrap">
                        <div className="flex items-center gap-2.5">
                          <AvatarBadge name={appt.patient_name} size="sm" />
                          <div>
                            <div className="font-semibold text-slate-950 dark:text-white">
                              {appt.patient_name}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {appt.service_or_problem}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <div className="inline-flex items-center gap-2 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          <span>{appt.phone}</span>
                          {telHref && (
                            <a
                              href={telHref}
                              title="Open phone dialer"
                              aria-label={`Dial ${appt.patient_name} from clinic phone`}
                              className="p-1 rounded-md btn-secondary-glass"
                            >
                              <Phone className="w-3 h-3" aria-hidden="true" />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopyPhone(appt.id, appt.phone)
                            }
                            title="Copy phone number"
                            aria-label={`Copy ${appt.patient_name} phone`}
                            className="p-1 rounded-md btn-secondary-glass"
                          >
                            {copiedId === appt.id ? (
                              <Check
                                className="w-3 h-3 text-emerald-500"
                                aria-hidden="true"
                              />
                            ) : (
                              <Copy className="w-3 h-3" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="py-3.5 px-3 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {appt.doctor_name || 'Any Available'}
                      </td>
                      <td className="py-3.5 px-3 font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {formatShortDate(appt.appointment_date)},{' '}
                        {appt.appointment_time}
                      </td>
                      <td className="py-3.5 px-3 whitespace-nowrap">
                        <StatusBadge status={appt.status} />
                      </td>
                      <td className="py-3.5 px-3 text-slate-600 dark:text-slate-300 min-w-[160px]">
                        {appt.no_show_reason || '—'}
                      </td>
                      <td className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleUpdateStatus(appt, 'completed')
                            }
                            title="Mark patient arrived / completed"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-emerald-500/12 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 transition-colors disabled:opacity-40"
                          >
                            <CheckCircle2
                              className="w-3.5 h-3.5"
                              aria-hidden="true"
                            />
                            <span>Completed</span>
                          </button>
                          {appt.status !== 'no_show' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                void handleUpdateStatus(appt, 'no_show')
                              }
                              title="Mark as No-Show"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-orange-500/12 border border-orange-500/30 text-orange-800 dark:text-orange-300 hover:bg-orange-500/20 transition-colors disabled:opacity-40"
                            >
                              <span>No-Show</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleUpdateStatus(appt, 'cancelled')
                            }
                            title="Cancel appointment"
                            aria-label={`Cancel appointment for ${appt.patient_name}`}
                            className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-500/12 transition-colors disabled:opacity-40"
                          >
                            <XCircle
                              className="w-3.5 h-3.5"
                              aria-hidden="true"
                            />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Historical No-Show Notes (Read-only archive if records exist) */}
      {historicalNotes.length > 0 && (
        <section
          aria-label="Past No-Show History"
          className="glass-panel rounded-[22px] overflow-hidden"
        >
          <div className="px-5 py-3.5 border-b border-slate-900/8 dark:border-white/8">
            <h3 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
              Recorded No-Show Notes History
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-3 pl-5 pr-3 whitespace-nowrap">Patient</th>
                  <th className="py-3 px-3 whitespace-nowrap">
                    Appointment Slot
                  </th>
                  <th className="py-3 px-3 whitespace-nowrap">Logged At</th>
                  <th className="py-3 px-3">Reason (No-Show)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-900/6 dark:divide-white/6 text-xs">
                {historicalNotes.map((item) => (
                  <tr key={item.id}>
                    <td className="py-3 pl-5 pr-3 font-medium text-slate-950 dark:text-white whitespace-nowrap">
                      {item.patient_name}
                    </td>
                    <td className="py-3 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      {formatShortDate(item.appointment_date)},{' '}
                      {item.appointment_time}
                    </td>
                    <td className="py-3 px-3 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestampShort(item.completed_at || item.created_at)}
                    </td>
                    <td className="py-3 px-3 text-slate-700 dark:text-slate-300">
                      {item.no_show_reason || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
