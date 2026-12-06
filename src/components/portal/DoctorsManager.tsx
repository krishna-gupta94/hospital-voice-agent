import { useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import type { DoctorRecord } from '../../../shared/types';

interface DoctorsManagerProps {
  token: string;
  doctors: DoctorRecord[];
  lastDoctorSyncAt: string | null;
  onDoctorsMutated: (doctors: DoctorRecord[], syncedAt?: string) => void;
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
  consultation_timings: '10:00 AM - 2:00 PM',
  consultation_fee: '',
  active: true,
};

function formatSyncTime(iso: string | null): string {
  if (!iso) return 'Live';
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function DoctorsManager({
  token,
  doctors,
  lastDoctorSyncAt,
  onDoctorsMutated,
}: DoctorsManagerProps) {
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<DoctorFormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function openAddForm() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setError(null);
    setShowForm(true);
  }

  function openEditForm(doc: DoctorRecord) {
    setEditingId(doc.id);
    setForm({
      doctor_name: doc.doctor_name,
      specializations_text: doc.specializations_text,
      consultation_days: doc.consultation_days,
      consultation_timings: doc.consultation_timings,
      consultation_fee: doc.consultation_fee ?? '',
      active: doc.active,
    });
    setError(null);
    setShowForm(true);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (
      !form.doctor_name.trim() ||
      !form.consultation_days.trim() ||
      !form.consultation_timings.trim()
    ) {
      setError('Doctor name, consultation days, and timings are required.');
      return;
    }

    setSubmitting(true);
    try {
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
      setShowForm(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
    } catch {
      setError('Network error while saving doctor.');
    } finally {
      setSubmitting(false);
    }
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
        setError(data.error || 'Failed to update doctor status.');
        return;
      }
      if (data.doctors) {
        onDoctorsMutated(data.doctors, data.syncedAt);
      }
    } catch {
      setError('Network error while updating doctor.');
    } finally {
      setBusyId(null);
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
      }
    } catch {
      setError('Network error while deleting doctor.');
    } finally {
      setBusyId(null);
    }
  }

  const activeCount = doctors.filter((d) => d.active).length;

  return (
    <section
      aria-label="Doctors Directory Management"
      className="bg-white border border-slate-200 rounded-xl"
    >
      <div className="p-5 sm:p-6 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Doctors Directory
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            <span className="font-mono tabular-nums">
              {activeCount} active / {doctors.length} total
            </span>{' '}
            · Changes sync immediately to the live voice agent (last sync:{' '}
            <span className="font-mono tabular-nums">
              {formatSyncTime(lastDoctorSyncAt)}
            </span>
            )
          </p>
        </div>

        <button
          type="button"
          onClick={openAddForm}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Add Doctor</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="mx-5 sm:mx-6 mt-4 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900"
        >
          {error}
        </div>
      )}

      {showForm && (
        <form
          onSubmit={handleSubmit}
          className="p-5 sm:p-6 border-b border-slate-200 bg-slate-50/70 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              {editingId ? 'Edit Doctor Profile' : 'Add New Doctor'}
            </h3>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              aria-label="Close doctor form"
              className="p-1 text-slate-500 hover:text-slate-900 rounded"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="doc-name"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Doctor Name *
              </label>
              <input
                id="doc-name"
                type="text"
                required
                value={form.doctor_name}
                onChange={(e) =>
                  setForm((f) => ({ ...f, doctor_name: e.target.value }))
                }
                placeholder="Dr. Suresh Verma"
                className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <div>
              <label
                htmlFor="doc-specs"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Specializations / Problems Treated (comma-separated)
              </label>
              <input
                id="doc-specs"
                type="text"
                value={form.specializations_text}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    specializations_text: e.target.value,
                  }))
                }
                placeholder="Dermatology, Skin Rash, Acne, Hair Fall"
                className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <div>
              <label
                htmlFor="doc-days"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Consultation Days *
              </label>
              <input
                id="doc-days"
                type="text"
                required
                value={form.consultation_days}
                onChange={(e) =>
                  setForm((f) => ({ ...f, consultation_days: e.target.value }))
                }
                placeholder="Mon, Wed, Fri"
                className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <div>
              <label
                htmlFor="doc-timings"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Consultation Timings *
              </label>
              <input
                id="doc-timings"
                type="text"
                required
                value={form.consultation_timings}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    consultation_timings: e.target.value,
                  }))
                }
                placeholder="10:00 AM - 2:00 PM"
                className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <div>
              <label
                htmlFor="doc-fee"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Consultation Fee (optional)
              </label>
              <input
                id="doc-fee"
                type="text"
                value={form.consultation_fee}
                onChange={(e) =>
                  setForm((f) => ({ ...f, consultation_fee: e.target.value }))
                }
                placeholder="₹500"
                className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
              />
            </div>

            <div className="flex items-end pb-2">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, active: e.target.checked }))
                  }
                  className="w-4 h-4 rounded border-slate-300 text-teal-700 focus:ring-teal-700"
                />
                <span>Active (voice agent can recommend &amp; book this doctor)</span>
              </label>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 rounded-lg"
            >
              {submitting
                ? 'Saving...'
                : editingId
                  ? 'Save Changes'
                  : 'Save Doctor'}
            </button>
          </div>
        </form>
      )}

      <div className="overflow-x-auto">
        {doctors.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-800">
              No doctors listed yet for this clinic
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Add doctors above so the voice agent can accurately match caller
              symptoms and answer schedule or fee questions.
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                <th className="py-3 pl-5 sm:pl-6 pr-3 whitespace-nowrap">
                  Doctor
                </th>
                <th className="py-3 px-3">Specializations</th>
                <th className="py-3 px-3 whitespace-nowrap">Days</th>
                <th className="py-3 px-3 whitespace-nowrap">Timings</th>
                <th className="py-3 px-3 whitespace-nowrap">Fee</th>
                <th className="py-3 px-3 whitespace-nowrap">Status</th>
                <th className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {doctors.map((doc) => (
                <tr key={doc.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="py-3 pl-5 sm:pl-6 pr-3 font-medium text-slate-900 whitespace-nowrap">
                    {doc.doctor_name}
                  </td>
                  <td className="py-3 px-3 text-xs text-slate-700 min-w-[200px]">
                    {doc.specializations_text || 'General'}
                  </td>
                  <td className="py-3 px-3 text-xs text-slate-700 whitespace-nowrap">
                    {doc.consultation_days}
                  </td>
                  <td className="py-3 px-3 font-mono text-xs text-slate-700 whitespace-nowrap tabular-nums">
                    {doc.consultation_timings}
                  </td>
                  <td className="py-3 px-3 font-mono text-xs text-slate-700 whitespace-nowrap tabular-nums">
                    {doc.consultation_fee || '—'}
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <button
                      type="button"
                      disabled={busyId === doc.id}
                      onClick={() => void handleToggleActive(doc)}
                      aria-pressed={doc.active}
                      className={`text-xs font-semibold underline-offset-2 hover:underline ${
                        doc.active ? 'text-emerald-700' : 'text-slate-500'
                      }`}
                    >
                      {doc.active ? 'Active' : 'Inactive'}
                    </button>
                  </td>
                  <td className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openEditForm(doc)}
                        aria-label={`Edit ${doc.doctor_name}`}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md"
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyId === doc.id}
                        onClick={() => void handleDelete(doc)}
                        aria-label={`Delete ${doc.doctor_name}`}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 rounded-md"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
