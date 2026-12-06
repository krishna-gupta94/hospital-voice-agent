import { useEffect, useState, type FormEvent } from 'react';
import { PhoneForwarded, PhoneMissed, Save } from 'lucide-react';
import type {
  FollowupCallTask,
  HospitalSettings,
} from '../../../shared/types';

interface FollowupQueuePanelProps {
  token: string;
  settings: HospitalSettings;
  followups: FollowupCallTask[];
  onSettingsUpdated: (settings: HospitalSettings) => void;
  onRunFollowupTestCall: (followupId: string) => void;
  onRefreshDashboard: () => void;
}

const TASK_STATUS_LABEL: Record<
  FollowupCallTask['status'],
  { label: string; className: string }
> = {
  queued: { label: 'Queued', className: 'text-amber-700 font-semibold' },
  calling: { label: 'Calling', className: 'text-teal-700 font-semibold' },
  done: { label: 'Done', className: 'text-emerald-700 font-semibold' },
  not_answered: {
    label: 'Not Answered',
    className: 'text-red-700 font-semibold',
  },
};

export function FollowupQueuePanel({
  token,
  settings,
  followups,
  onSettingsUpdated,
  onRunFollowupTestCall,
  onRefreshDashboard,
}: FollowupQueuePanelProps) {
  const [autocallEnabled, setAutocallEnabled] = useState(
    settings.autocall_enabled
  );
  const [graceMinutes, setGraceMinutes] = useState(
    String(settings.autocall_grace_minutes ?? 0)
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMessage, setSettingsMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  useEffect(() => {
    setAutocallEnabled(settings.autocall_enabled);
    setGraceMinutes(String(settings.autocall_grace_minutes ?? 0));
  }, [settings.autocall_enabled, settings.autocall_grace_minutes]);

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSettingsMessage(null);

    const parsedGrace = Number(graceMinutes);
    if (!Number.isFinite(parsedGrace) || parsedGrace < 0 || parsedGrace > 180) {
      setError('Grace minutes must be between 0 and 180.');
      return;
    }

    setSavingSettings(true);
    try {
      const res = await fetch('/api/portal/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          autocall_enabled: autocallEnabled,
          autocall_grace_minutes: parsedGrace,
        }),
      });
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        error?: string;
      };
      if (!res.ok || !data.settings) {
        setError(data.error || 'Failed to update auto-call settings.');
        return;
      }
      onSettingsUpdated(data.settings);
      setSettingsMessage(
        `Saved: Auto-Call is ${data.settings.autocall_enabled ? 'ON' : 'OFF'} with ${data.settings.autocall_grace_minutes} min grace window.`
      );
    } catch {
      setError('Network error while saving settings.');
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleMarkNotAnswered(taskId: string) {
    setBusyTaskId(taskId);
    setError(null);
    try {
      const res = await fetch(
        `/api/portal/followups/${encodeURIComponent(taskId)}/not-answered`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        setError(data.error || 'Failed to mark follow-up as not answered.');
        return;
      }
      onRefreshDashboard();
    } catch {
      setError('Network error while updating follow-up.');
    } finally {
      setBusyTaskId(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Auto-Call Scheduler Settings */}
      <section
        aria-label="Automatic No-Show Follow-Up Settings"
        className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6"
      >
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
          <div className="max-w-xl">
            <h2 className="text-base font-semibold text-slate-900">
              Automatic No-Show Follow-Up Scheduler
            </h2>
            <p className="mt-1 text-xs text-slate-600 leading-relaxed">
              Checks today&apos;s appointments every 30 seconds. When a booked
              patient has not been ticked completed by{' '}
              <span className="font-medium text-slate-800">
                appointment time + grace minutes
              </span>
              , a follow-up call is triggered automatically once (never for
              completed, cancelled, or rescheduled appointments).
            </p>
          </div>

          <form
            onSubmit={handleSaveSettings}
            className="flex flex-wrap items-end gap-3 shrink-0"
          >
            <div>
              <span className="block text-xs font-medium text-slate-700 mb-1">
                Auto-Call Mode
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={autocallEnabled}
                onClick={() => setAutocallEnabled((v) => !v)}
                className={`px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap ${
                  autocallEnabled
                    ? 'bg-teal-700 border-teal-700 text-white hover:bg-teal-800'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {autocallEnabled ? 'Auto-Call: ON' : 'Auto-Call: OFF'}
              </button>
            </div>

            <div>
              <label
                htmlFor="grace-minutes-input"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Grace Minutes
              </label>
              <input
                id="grace-minutes-input"
                type="number"
                min={0}
                max={180}
                value={graceMinutes}
                onChange={(e) => setGraceMinutes(e.target.value)}
                className="w-24 font-mono text-sm tabular-nums bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 rounded-lg transition-colors whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{savingSettings ? 'Saving...' : 'Save Settings'}</span>
            </button>
          </form>
        </div>

        {settingsMessage && (
          <p className="mt-3 text-xs font-medium text-emerald-700">
            {settingsMessage}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 text-xs font-medium text-red-700">
            {error}
          </p>
        )}
      </section>

      {/* Follow-Up Call Queue */}
      <section
        aria-label="Follow-Up Call Queue"
        className="bg-white border border-slate-200 rounded-xl"
      >
        <div className="p-5 sm:p-6 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Follow-Up Call Queue
            </h2>
            <p className="mt-1 text-xs text-slate-600">
              Phase 1 runs outbound follow-ups in local browser test mode (no
              external phone calls dialed). Click Run Test Call to speak as the
              patient.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-600 tabular-nums shrink-0">
            {followups.length} {followups.length === 1 ? 'task' : 'tasks'}
          </span>
        </div>

        <div className="overflow-x-auto">
          {followups.length === 0 ? (
            <div className="p-10 text-center">
              <p className="text-sm font-medium text-slate-800">
                No follow-up calls triggered yet
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Click &quot;Call karo&quot; on any not-arrived appointment, or
                schedule a test appointment 2 minutes from now with Auto-Call ON
                to watch the scheduler queue it automatically.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                  <th className="py-3 pl-5 sm:pl-6 pr-3 whitespace-nowrap">
                    Patient
                  </th>
                  <th className="py-3 px-3 whitespace-nowrap">Appointment</th>
                  <th className="py-3 px-3 whitespace-nowrap">Trigger</th>
                  <th className="py-3 px-3 whitespace-nowrap">Status</th>
                  <th className="py-3 px-3">Recorded Reason</th>
                  <th className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {followups.map((task) => {
                  const statusMeta = TASK_STATUS_LABEL[task.status];
                  const isPending =
                    task.status === 'queued' || task.status === 'calling';
                  return (
                    <tr
                      key={task.id}
                      className="hover:bg-slate-50/80 transition-colors"
                    >
                      <td className="py-3 pl-5 sm:pl-6 pr-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">
                          {task.patient_name}
                        </div>
                        <div className="font-mono text-xs text-slate-500 tabular-nums">
                          {task.patient_phone}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="font-mono text-xs text-slate-800 tabular-nums">
                          {task.appointment_date} · {task.appointment_time}
                        </div>
                        <div className="text-xs text-slate-500">
                          {task.service_or_problem}
                          {task.doctor_name ? ` · ${task.doctor_name}` : ''}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-xs text-slate-700 whitespace-nowrap">
                        {task.trigger === 'automatic_scheduler'
                          ? 'Auto Scheduler'
                          : 'Manual Click'}
                      </td>
                      <td
                        className={`py-3 px-3 text-xs whitespace-nowrap ${statusMeta.className}`}
                      >
                        {statusMeta.label}
                      </td>
                      <td className="py-3 px-3 text-xs text-slate-700 min-w-[160px]">
                        {task.no_show_reason || '—'}
                      </td>
                      <td className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                        {isPending ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onRunFollowupTestCall(task.id)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-md transition-colors"
                            >
                              <PhoneForwarded
                                className="w-3.5 h-3.5"
                                aria-hidden="true"
                              />
                              <span>Run Test Call</span>
                            </button>
                            <button
                              type="button"
                              disabled={busyTaskId === task.id}
                              onClick={() => void handleMarkNotAnswered(task.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                            >
                              <PhoneMissed
                                className="w-3.5 h-3.5"
                                aria-hidden="true"
                              />
                              <span>Not Answered</span>
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">
                            {task.completed_at ? 'Closed' : '—'}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
