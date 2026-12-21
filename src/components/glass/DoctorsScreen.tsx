import { useEffect, useState, type FormEvent } from 'react';
import { BellRing, Plus, Stethoscope, Trash2, X } from 'lucide-react';
import type { DoctorRecord } from '../../../shared/types';
import { AvatarBadge } from './GlassPrimitives';
import { DoctorNoticeModal } from './DoctorNoticeModal';

interface DoctorsScreenProps {
  token: string;
  doctors: DoctorRecord[];
  lastDoctorSyncAt: string | null;
  onDoctorsMutated: (doctors: DoctorRecord[], syncedAt?: string) => void;
  onNotify: (msg: string, tone?: 'info' | 'warning' | 'error') => void;
}

interface DoctorFormState {
  doctor_name: string;
  specializations_text: string;
  consultation_days: string;
  consultation_timings: string;
  consultation_fee: string;
  active: boolean;
}

const EMPTY_FORM: DoctorFormState = {
  doctor_name: '',
  specializations_text: '',
  consultation_days: 'Mon - Sat',
  consultation_timings: '09:00 AM - 01:00 PM',
  consultation_fee: '',
  active: true,
};

function formatSyncTime(iso: string | null): string {
  if (!iso) return 'Live';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function DoctorsScreen({
  token,
  doctors,
  lastDoctorSyncAt,
  onDoctorsMutated,
  onNotify,
}: DoctorsScreenProps) {
  const [selectedId, setSelectedId] = useState<string | null>(
    doctors[0]?.id ?? null
  );
  const [isCreating, setIsCreating] = useState(false);
  const [form, setForm] = useState<DoctorFormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [noticeDoctor, setNoticeDoctor] = useState<DoctorRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  const selectedDoctor = isCreating
    ? null
    : doctors.find((d) => d.id === selectedId) ?? doctors[0] ?? null;

  useEffect(() => {
    if (isCreating) return;
    if (selectedDoctor) {
      setSelectedId(selectedDoctor.id);
      setForm({
        doctor_name: selectedDoctor.doctor_name,
        specializations_text: selectedDoctor.specializations_text,
        consultation_days: selectedDoctor.consultation_days,
        consultation_timings: selectedDoctor.consultation_timings,
        consultation_fee: selectedDoctor.consultation_fee ?? '',
        active: selectedDoctor.active,
      });
    }
  }, [selectedDoctor, isCreating]);

  function openAddDoctor() {
    setIsCreating(true);
    setConfirmDeleteId(null);
    setError(null);
    setForm(EMPTY_FORM);
  }

  function selectDoctor(doc: DoctorRecord) {
    setIsCreating(false);
    setConfirmDeleteId(null);
    setError(null);
    setSelectedId(doc.id);
  }

  async function handleToggleActive(doc: DoctorRecord) {
    setBusyId(doc.id);
    setError(null);
    try {
      const res = await fetch(
        `/api/portal/doctors/${encodeURIComponent(doc.id)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ active: !doc.active }),
        }
      );
      const data = (await res.json()) as {
        doctors?: DoctorRecord[];
        syncedAt?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(data.error || 'Failed to toggle doctor status.');
        return;
      }
      if (data.doctors) {
        onDoctorsMutated(data.doctors, data.syncedAt);
      }
      onNotify(
        `${doc.doctor_name} marked ${!doc.active ? 'Active' : 'Inactive'}.`
      );
    } catch {
      setError('Network error while updating doctor status.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (
      !form.doctor_name.trim() ||
      !form.consultation_days.trim() ||
      !form.consultation_timings.trim()
    ) {
      setError('Doctor name, working days, and timings are required.');
      return;
    }

    setSubmitting(true);
    try {
      const editingId = !isCreating && selectedDoctor ? selectedDoctor.id : null;
      const url = editingId
        ? `/api/portal/doctors/${encodeURIComponent(editingId)}`
        : '/api/portal/doctors';
      const method = editingId ? 'PATCH' : 'POST';

      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          doctor_name: form.doctor_name.trim(),
          specializations_text: form.specializations_text.trim(),
          consultation_days: form.consultation_days.trim(),
          consultation_timings: form.consultation_timings.trim(),
          consultation_fee: form.consultation_fee.trim() || null,
          active: form.active,
        }),
      });
      const data = (await res.json()) as {
        doctor?: DoctorRecord;
        doctors?: DoctorRecord[];
        syncedAt?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(data.error || 'Failed to save doctor.');
        return;
      }
      if (data.doctors) {
        onDoctorsMutated(data.doctors, data.syncedAt);
      }
      if (data.doctor) {
        setSelectedId(data.doctor.id);
      }
      setIsCreating(false);
      onNotify(
        editingId
          ? `Saved changes for ${form.doctor_name.trim()}.`
          : `Added ${form.doctor_name.trim()} to directory.`
      );
    } catch {
      setError('Network error while saving doctor.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(doc: DoctorRecord) {
    setBusyId(doc.id);
    setError(null);
    try {
      const res = await fetch(
        `/api/portal/doctors/${encodeURIComponent(doc.id)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      const data = (await res.json()) as {
        doctors?: DoctorRecord[];
        syncedAt?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(data.error || 'Failed to delete doctor.');
        return;
      }
      if (data.doctors) {
        onDoctorsMutated(data.doctors, data.syncedAt);
        setSelectedId(data.doctors[0]?.id ?? null);
      }
      setConfirmDeleteId(null);
      onNotify(`Removed ${doc.doctor_name} from directory.`, 'warning');
    } catch {
      setError('Network error while deleting doctor.');
    } finally {
      setBusyId(null);
    }
  }

  const activeCount = doctors.filter((d) => d.active).length;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      {/* Left Column: Doctors Directory List */}
      <section
        aria-label="Doctors Directory"
        className="glass-panel rounded-[22px] xl:col-span-7 overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-500/30 flex items-center justify-center text-violet-600 dark:text-violet-300 shrink-0"
              aria-hidden="true"
            >
              <Stethoscope className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Doctors Directory
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {activeCount} active / {doctors.length} total · Synced{' '}
                {formatSyncTime(lastDoctorSyncAt)}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={openAddDoctor}
            className="btn-primary-glass inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Add Doctor</span>
          </button>
        </div>

        <div className="p-4 space-y-3">
          {doctors.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                No doctors added yet
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Add doctors so the voice receptionist answers doctor, timing,
                and fee questions accurately.
              </p>
            </div>
          ) : (
            doctors.map((doc) => {
              const isSelected = !isCreating && selectedDoctor?.id === doc.id;
              return (
                <div
                  key={doc.id}
                  className={`rounded-2xl p-4 border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    isSelected
                      ? 'bg-violet-500/12 dark:bg-violet-500/14 border-violet-500/40'
                      : 'glass-subsurface hover:border-slate-900/18 dark:hover:border-white/20'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => selectDoctor(doc)}
                    className="flex items-center gap-3.5 min-w-[200px] flex-1 text-left"
                  >
                    <AvatarBadge name={doc.doctor_name} size="lg" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        {doc.code && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-slate-900/8 dark:bg-white/10 border border-slate-900/12 dark:border-white/15 font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                            #{doc.code}
                          </span>
                        )}
                        <span className="text-sm font-display font-semibold text-slate-950 dark:text-white truncate">
                          {doc.doctor_name}
                        </span>
                      </div>
                      <div
                        title={doc.specializations_text || 'General Consultation'}
                        className="text-xs text-slate-600 dark:text-slate-300 truncate mt-0.5"
                      >
                        {doc.specializations_text || 'General Consultation'}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center justify-between sm:justify-end gap-3.5 min-w-0 sm:max-w-[46%]">
                    <div className="text-xs space-y-0.5 text-left sm:text-right font-mono tabular-nums min-w-0">
                      <div
                        title={doc.consultation_days}
                        className="text-slate-700 dark:text-slate-200 truncate"
                      >
                        {doc.consultation_days}
                      </div>
                      <div
                        title={doc.consultation_timings}
                        className="text-slate-500 dark:text-slate-400 truncate"
                      >
                        {doc.consultation_timings}
                      </div>
                      <div className="text-slate-800 dark:text-slate-200 font-medium truncate">
                        Fee: {doc.consultation_fee || '—'}
                      </div>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={doc.active}
                      aria-label={`Toggle ${doc.doctor_name} active status`}
                      disabled={busyId === doc.id}
                      onClick={() => void handleToggleActive(doc)}
                      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-violet-500 ${
                        doc.active
                          ? 'bg-emerald-500'
                          : 'bg-slate-300 dark:bg-white/20'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                          doc.active ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right Column: Doctor Details Form */}
      <aside
        aria-label="Doctor Details"
        className="glass-panel-elevated rounded-[22px] p-5 sm:p-6 xl:col-span-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-900/8 dark:border-white/8">
          <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white">
            {isCreating ? 'Add New Doctor' : 'Doctor Details'}
          </h3>
          {isCreating && (
            <button
              type="button"
              onClick={() => setIsCreating(false)}
              aria-label="Close add doctor form"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300"
          >
            {error}
          </div>
        )}

        {!isCreating && !selectedDoctor ? (
          <div className="py-10 text-center space-y-3">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Select a doctor from the list or add a new doctor.
            </p>
            <button
              type="button"
              onClick={openAddDoctor}
              className="btn-primary-glass px-4 py-2 rounded-full text-xs font-semibold"
            >
              + Add Doctor
            </button>
          </div>
        ) : (
          <form onSubmit={handleSave} className="space-y-4">
            {!isCreating && selectedDoctor && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <AvatarBadge name={selectedDoctor.doctor_name} size="md" />
                  <div className="min-w-0">
                    <div className="text-sm font-display font-semibold text-slate-950 dark:text-white truncate">
                      {selectedDoctor.doctor_name}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                      {selectedDoctor.code ? `#${selectedDoctor.code} · ` : ''}
                      {selectedDoctor.id}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setNoticeDoctor(selectedDoctor)}
                  className="btn-secondary-glass inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-semibold text-amber-800 dark:text-amber-300 whitespace-nowrap"
                >
                  <BellRing className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Patients ko suchna bhejein</span>
                </button>
              </div>
            )}

            <div>
              <label
                htmlFor="doctor-name-input"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                Doctor Name *
              </label>
              <input
                id="doctor-name-input"
                type="text"
                required
                value={form.doctor_name}
                onChange={(e) =>
                  setForm((f) => ({ ...f, doctor_name: e.target.value }))
                }
                placeholder="Dr. Rajesh Verma"
                className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="doctor-specs-input"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                Specialization / What They Treat (comma-separated)
              </label>
              <input
                id="doctor-specs-input"
                type="text"
                value={form.specializations_text}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    specializations_text: e.target.value,
                  }))
                }
                placeholder="General Physician, Fever, Cold, BP, Diabetes"
                className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="doctor-days-input"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                Working Days *
              </label>
              <input
                id="doctor-days-input"
                type="text"
                required
                value={form.consultation_days}
                onChange={(e) =>
                  setForm((f) => ({ ...f, consultation_days: e.target.value }))
                }
                placeholder="Mon, Tue, Wed, Thu, Fri, Sat"
                className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="doctor-timings-input"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                Timings *
              </label>
              <input
                id="doctor-timings-input"
                type="text"
                required
                value={form.consultation_timings}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    consultation_timings: e.target.value,
                  }))
                }
                placeholder="09:00 AM - 01:00 PM"
                className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
              />
            </div>

            <div className="grid grid-cols-2 gap-3 items-end">
              <div>
                <label
                  htmlFor="doctor-fee-input"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Consultation Fee
                </label>
                <input
                  id="doctor-fee-input"
                  type="text"
                  value={form.consultation_fee}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      consultation_fee: e.target.value,
                    }))
                  }
                  placeholder="₹500"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>

              <div>
                <label
                  htmlFor="doctor-status-select"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Status
                </label>
                <select
                  id="doctor-status-select"
                  value={form.active ? 'active' : 'inactive'}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      active: e.target.value === 'active',
                    }))
                  }
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                >
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-2">
              {!isCreating && selectedDoctor ? (
                confirmDeleteId === selectedDoctor.id ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyId === selectedDoctor.id}
                      onClick={() => void handleDelete(selectedDoctor)}
                      className="px-3 py-2 rounded-xl text-xs font-semibold text-white bg-red-600 hover:bg-red-700"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="btn-secondary-glass px-2.5 py-2 rounded-xl text-xs"
                    >
                      Keep
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(selectedDoctor.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-500/12 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                {isCreating && (
                  <button
                    type="button"
                    onClick={() => setIsCreating(false)}
                    className="btn-secondary-glass px-4 py-2.5 rounded-xl text-xs font-medium"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className="btn-primary-glass px-5 py-2.5 rounded-xl text-xs font-semibold"
                >
                  {submitting
                    ? 'Saving...'
                    : isCreating
                      ? 'Add Doctor'
                      : 'Save Changes'}
                </button>
              </div>
            </div>
          </form>
        )}
      </aside>

      {noticeDoctor && (
        <DoctorNoticeModal
          token={token}
          doctor={noticeDoctor}
          onClose={() => setNoticeDoctor(null)}
          onSent={(summary) => onNotify(summary)}
        />
      )}
    </div>
  );
}
