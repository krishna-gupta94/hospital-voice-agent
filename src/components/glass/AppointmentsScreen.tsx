import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  BellRing,
  Calendar as CalendarIcon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  MessageSquare,
  Plus,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BookingRecord,
  BookingStatus,
  DoctorRecord,
  HospitalSettings,
  WhatsAppFlowType,
  WhatsAppMessageStatus,
} from '../../../shared/types';
import { resolveClosedDayForAppointment } from '../../../shared/closedDayGuard';
import {
  buildMonthCalendarGrid,
  formatReadableDate,
  formatShortDate,
  getTodayIso,
  sourceDisplayLabel,
} from '../../utils/portalMetrics';
import { AvatarBadge, StatusBadge } from './GlassPrimitives';
import { DoctorNoticeModal } from './DoctorNoticeModal';

interface AppointmentsScreenProps {
  token: string;
  appointments: BookingRecord[];
  doctors: DoctorRecord[];
  settings?: HospitalSettings;
  onRefresh: () => Promise<void>;
  onSelectTranscript: (booking: BookingRecord) => void;
  onNotify: (msg: string, tone?: 'info' | 'warning' | 'error') => void;
}

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const TIME_PRESETS = [
  '09:00 AM',
  '09:30 AM',
  '10:00 AM',
  '10:30 AM',
  '11:00 AM',
  '11:30 AM',
  '12:00 PM',
  '02:00 PM',
  '03:00 PM',
  '04:00 PM',
  '05:00 PM',
  '06:00 PM',
];

export function AppointmentsScreen({
  token,
  appointments,
  doctors,
  settings,
  onRefresh,
  onSelectTranscript,
  onNotify,
}: AppointmentsScreenProps) {
  const todayIso = getTodayIso();
  const initialDate = new Date();
  const [calYear, setCalYear] = useState(initialDate.getFullYear());
  const [calMonth, setCalMonth] = useState(initialDate.getMonth());
  const [selectedDate, setSelectedDate] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | BookingStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Right panel mode: create or edit existing appointment
  const [panelMode, setPanelMode] = useState<'closed' | 'create' | 'edit'>(
    'closed'
  );
  const [editingAppt, setEditingAppt] = useState<BookingRecord | null>(null);

  const [createForm, setCreateForm] = useState({
    patient_name: '',
    age: '',
    phone: '',
    service_or_problem: '',
    doctor_name: '',
    appointment_date: todayIso,
    appointment_time: '10:30 AM',
  });

  const [editForm, setEditForm] = useState({
    doctor_name: '',
    appointment_date: todayIso,
    appointment_time: '10:30 AM',
    status: 'booked' as BookingStatus,
  });

  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [noticeDoctor, setNoticeDoctor] = useState<DoctorRecord | null>(null);
  const [waStatusMap, setWaStatusMap] = useState<
    Map<string, { flows: Set<string>; failed: boolean }>
  >(() => new Map());

  useEffect(() => {
    let active = true;
    const loadWa = async () => {
      try {
        const res = await fetch('/api/portal/whatsapp/messages?limit=300', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          messages?: Array<{
            appointmentId: string | null;
            flowType: WhatsAppFlowType;
            status: WhatsAppMessageStatus;
          }>;
        };
        const next = new Map<string, { flows: Set<string>; failed: boolean }>();
        for (const m of data.messages ?? []) {
          if (!m.appointmentId) continue;
          const entry = next.get(m.appointmentId) ?? {
            flows: new Set<string>(),
            failed: false,
          };
          if (
            m.status === 'sent' ||
            m.status === 'delivered' ||
            m.status === 'read'
          ) {
            entry.flows.add(m.flowType);
          } else if (m.status === 'failed') {
            entry.failed = true;
          }
          next.set(m.appointmentId, entry);
        }
        if (active) setWaStatusMap(next);
      } catch {
        // Non-blocking badge fetch
      }
    };
    void loadWa();
    return () => {
      active = false;
    };
  }, [token, appointments]);

  const activeDoctors = useMemo(
    () => doctors.filter((d) => d.active),
    [doctors]
  );

  // Count bookings per ISO date for calendar dot markers
  const dateCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of appointments) {
      map.set(a.appointment_date, (map.get(a.appointment_date) ?? 0) + 1);
    }
    return map;
  }, [appointments]);

  const calendarCells = useMemo(
    () => buildMonthCalendarGrid(calYear, calMonth),
    [calYear, calMonth]
  );

  const monthLabel = useMemo(() => {
    return new Date(calYear, calMonth, 1).toLocaleDateString('en-IN', {
      month: 'long',
      year: 'numeric',
    });
  }, [calYear, calMonth]);

  const filteredAppointments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return appointments.filter((a) => {
      if (selectedDate !== 'all' && a.appointment_date !== selectedDate) {
        return false;
      }
      if (statusFilter !== 'all' && a.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        a.patient_name.toLowerCase().includes(q) ||
        a.phone.toLowerCase().includes(q) ||
        a.service_or_problem.toLowerCase().includes(q) ||
        (a.doctor_name || '').toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q)
      );
    });
  }, [appointments, selectedDate, statusFilter, searchQuery]);

  // Keep editingAppt synced if live list refreshes
  useEffect(() => {
    if (!editingAppt) return;
    const latest = appointments.find((a) => a.id === editingAppt.id);
    if (latest) {
      setEditingAppt(latest);
    }
  }, [appointments, editingAppt]);

  function openCreatePanel() {
    setPanelError(null);
    setEditingAppt(null);
    setCreateForm({
      patient_name: '',
      age: '',
      phone: '',
      service_or_problem: '',
      doctor_name: '',
      appointment_date: selectedDate === 'all' ? todayIso : selectedDate,
      appointment_time: '10:30 AM',
    });
    setPanelMode('create');
  }

  function openEditPanel(appt: BookingRecord) {
    setPanelError(null);
    setEditingAppt(appt);
    setEditForm({
      doctor_name: appt.doctor_name || '',
      appointment_date: appt.appointment_date,
      appointment_time: appt.appointment_time,
      status: appt.status,
    });
    setPanelMode('edit');
  }

  function handlePrevMonth() {
    if (calMonth === 0) {
      setCalYear((y) => y - 1);
      setCalMonth(11);
    } else {
      setCalMonth((m) => m - 1);
    }
  }

  function handleNextMonth() {
    if (calMonth === 11) {
      setCalYear((y) => y + 1);
      setCalMonth(0);
    } else {
      setCalMonth((m) => m + 1);
    }
  }

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    setPanelError(null);
    setSubmitting(true);

    try {
      const res = await fetch('/api/portal/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          patient_name: createForm.patient_name.trim(),
          age: Number(createForm.age),
          phone: createForm.phone.trim(),
          service_or_problem: createForm.service_or_problem.trim(),
          doctor_name: createForm.doctor_name.trim(),
          appointment_date: createForm.appointment_date.trim(),
          appointment_time: createForm.appointment_time.trim(),
        }),
      });
      const data = (await res.json()) as {
        booking?: BookingRecord;
        error?: string;
      };
      if (!res.ok) {
        setPanelError(data.error || 'Could not create appointment.');
        return;
      }
      onNotify(
        `Created appointment for ${data.booking?.patient_name ?? createForm.patient_name}.`
      );
      setPanelMode('closed');
      await onRefresh();
    } catch {
      setPanelError('Network error while creating appointment.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleEditSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editingAppt) return;
    setPanelError(null);
    setSubmitting(true);

    try {
      const slotChanged =
        editForm.appointment_date.trim() !== editingAppt.appointment_date ||
        editForm.appointment_time.trim() !== editingAppt.appointment_time ||
        editForm.doctor_name.trim() !== (editingAppt.doctor_name || '');

      const statusChanged = editForm.status !== editingAppt.status;

      if (slotChanged) {
        const res = await fetch(
          `/api/portal/appointments/${encodeURIComponent(editingAppt.id)}/reschedule`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              appointment_date: editForm.appointment_date.trim(),
              appointment_time: editForm.appointment_time.trim(),
              doctor_name: editForm.doctor_name.trim(),
            }),
          }
        );
        const data = (await res.json()) as { error?: string };
        if (!res.ok) {
          setPanelError(data.error || 'Could not reschedule appointment.');
          return;
        }
      }

      // If user explicitly chose a status different from what reschedule sets (or only changed status)
      if (
        statusChanged &&
        (!slotChanged || editForm.status !== 'rescheduled')
      ) {
        const res = await fetch(
          `/api/portal/appointments/${encodeURIComponent(editingAppt.id)}/status`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ status: editForm.status }),
          }
        );
        const data = (await res.json()) as { error?: string };
        if (!res.ok) {
          setPanelError(data.error || 'Could not update appointment status.');
          return;
        }
      }

      onNotify(`Updated appointment for ${editingAppt.patient_name}.`);
      setPanelMode('closed');
      setEditingAppt(null);
      await onRefresh();
    } catch {
      setPanelError('Network error while updating appointment.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleQuickStatus(appt: BookingRecord, status: BookingStatus) {
    setBusyId(appt.id);
    setPanelError(null);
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
        onNotify(data.error || 'Failed to update status.', 'error');
        return;
      }
      onNotify(`Marked ${appt.patient_name} as ${status.replace('_', ' ')}.`);
      await onRefresh();
    } catch {
      onNotify('Network error while updating status.', 'error');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      {/* Left Column: Interactive Calendar Glass Card */}
      <aside
        aria-label="Appointment Calendar"
        className="glass-panel rounded-[22px] p-4 sm:p-5 xl:col-span-3 space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={handlePrevMonth}
            aria-label="Previous month"
            className="w-8 h-8 rounded-xl btn-secondary-glass flex items-center justify-center"
          >
            <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          </button>
          <h2 className="text-sm font-display font-semibold text-slate-950 dark:text-white">
            {monthLabel}
          </h2>
          <button
            type="button"
            onClick={handleNextMonth}
            aria-label="Next month"
            className="w-8 h-8 rounded-xl btn-secondary-glass flex items-center justify-center"
          >
            <ChevronRight className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
          {WEEKDAYS.map((day) => (
            <div key={day} className="py-1">
              {day}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-7 gap-1">
          {calendarCells.map((cell) => {
            const count = dateCounts.get(cell.iso) ?? 0;
            const isSelected = selectedDate === cell.iso;
            const isToday = cell.iso === todayIso;
            return (
              <button
                key={cell.iso}
                type="button"
                onClick={() => setSelectedDate(cell.iso)}
                aria-label={`${cell.iso}${count > 0 ? `, ${count} appointments` : ''}`}
                aria-pressed={isSelected}
                className={`relative h-9 rounded-xl text-xs font-mono tabular-nums flex flex-col items-center justify-center transition-colors ${
                  isSelected
                    ? 'btn-primary-glass text-white font-semibold'
                    : isToday
                      ? 'bg-cyan-500/15 border border-cyan-500/35 text-cyan-700 dark:text-cyan-300 font-semibold'
                      : cell.inCurrentMonth
                        ? 'text-slate-800 dark:text-slate-200 hover:bg-slate-900/6 dark:hover:bg-white/8'
                        : 'text-slate-400 dark:text-slate-600 hover:bg-slate-900/4 dark:hover:bg-white/5'
                }`}
              >
                <span>{cell.day}</span>
                {count > 0 && (
                  <span
                    className={`w-1 h-1 rounded-full mt-0.5 ${
                      isSelected ? 'bg-white' : 'bg-violet-500 dark:bg-violet-400'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="pt-3 border-t border-slate-900/8 dark:border-white/8 flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const d = new Date();
              setCalYear(d.getFullYear());
              setCalMonth(d.getMonth());
              setSelectedDate(todayIso);
            }}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-medium transition-colors ${
              selectedDate === todayIso
                ? 'btn-primary-glass text-white'
                : 'btn-secondary-glass'
            }`}
          >
            Today
          </button>
          <button
            type="button"
            onClick={() => setSelectedDate('all')}
            className={`flex-1 py-2 px-3 rounded-xl text-xs font-medium transition-colors ${
              selectedDate === 'all'
                ? 'btn-primary-glass text-white'
                : 'btn-secondary-glass'
            }`}
          >
            All ({appointments.length})
          </button>
        </div>
      </aside>

      {/* Center Column: Appointments List */}
      <section
        aria-label="Appointments List"
        className={`glass-panel rounded-[22px] overflow-hidden ${
          panelMode === 'closed' ? 'xl:col-span-9' : 'xl:col-span-5'
        }`}
      >
        {/* Filter & Action Toolbar */}
        <div className="p-4 sm:p-5 border-b border-slate-900/8 dark:border-white/8 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                {selectedDate === 'all'
                  ? 'All Appointments'
                  : formatReadableDate(selectedDate)}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                {filteredAppointments.length} shown · {appointments.length} total
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedDate === todayIso && activeDoctors.length > 0 && (
                <button
                  type="button"
                  onClick={() => setNoticeDoctor(activeDoctors[0])}
                  className="btn-secondary-glass inline-flex items-center gap-1.5 px-3 py-2 rounded-full text-xs font-semibold text-amber-800 dark:text-amber-300 whitespace-nowrap shrink-0"
                >
                  <BellRing className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Patients ko suchna bhejein</span>
                </button>
              )}
              <button
                type="button"
                onClick={openCreatePanel}
                className="btn-primary-glass inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>New Appointment</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[180px]">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <label htmlFor="appts-search" className="sr-only">
                Search appointments
              </label>
              <input
                id="appts-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search patient, phone, doctor..."
                className="glass-input w-full rounded-xl pl-8 pr-3 py-2 text-xs"
              />
            </div>

            <label htmlFor="appts-status-filter" className="sr-only">
              Filter by status
            </label>
            <select
              id="appts-status-filter"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'all' | BookingStatus)
              }
              className="glass-input rounded-xl px-3 py-2 text-xs font-medium"
            >
              <option value="all">All Status</option>
              <option value="booked">Pending</option>
              <option value="completed">Completed</option>
              <option value="rescheduled">Rescheduled</option>
              <option value="no_show">No Show</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
        </div>

        {/* Appointment Rows */}
        <div className="divide-y divide-slate-900/6 dark:divide-white/6 max-h-[640px] overflow-y-auto">
          {filteredAppointments.length === 0 ? (
            <div className="p-10 text-center">
              <CalendarIcon
                className="w-8 h-8 mx-auto text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
              <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-200">
                No matching appointments
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Pick another date on the calendar, clear filters, or create a
                new appointment.
              </p>
            </div>
          ) : (
            filteredAppointments.map((appt) => {
              const isSelected = editingAppt?.id === appt.id && panelMode === 'edit';
              const isBusy = busyId === appt.id;
              return (
                <div
                  key={appt.id}
                  className={`px-4 sm:px-5 py-3.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 transition-colors ${
                    isSelected
                      ? 'bg-violet-500/10 dark:bg-violet-500/15'
                      : 'hover:bg-slate-900/4 dark:hover:bg-white/5'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => openEditPanel(appt)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left"
                  >
                    <div className="w-20 shrink-0 font-mono tabular-nums">
                      <div className="text-xs font-semibold text-slate-950 dark:text-white whitespace-nowrap">
                        {appt.appointment_time}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatShortDate(appt.appointment_date)}
                      </div>
                    </div>

                    <AvatarBadge name={appt.patient_name} size="sm" />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-slate-950 dark:text-white truncate">
                          {appt.patient_name}
                        </span>
                        {appt.age !== null && (
                          <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                            {appt.age}y
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 mr-1.5">
                          {appt.id}
                        </span>
                        · {appt.doctor_name || 'Any Available'} ·{' '}
                        {appt.service_or_problem}
                      </div>
                      {/* Compact closed-day, WhatsApp & response indicators (no costs, never auto-cancelled) */}
                      {(() => {
                        const closedFlag = resolveClosedDayForAppointment(
                          appt,
                          settings,
                          doctors
                        );
                        const hasWa = waStatusMap.has(appt.id);
                        if (
                          !closedFlag.closed &&
                          !appt.patientConfirmed &&
                          !appt.needsReschedule &&
                          appt.cancelledVia !== 'whatsapp' &&
                          !hasWa
                        ) {
                          return null;
                        }
                        return (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] font-medium">
                          {closedFlag.closed && (
                            <span
                              data-testid={`closed-day-flag-${appt.id}`}
                              title={
                                closedFlag.entry?.reason
                                  ? `${closedFlag.scope === 'hospital' ? 'Hospital closed' : 'Doctor on leave'}: ${closedFlag.entry.reason}`
                                  : closedFlag.scope === 'hospital'
                                    ? 'Hospital closed on this date (not auto-cancelled)'
                                    : 'Doctor on leave on this date (not auto-cancelled)'
                              }
                              className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/35 font-semibold"
                            >
                              {closedFlag.scope === 'hospital'
                                ? 'Hospital Closed'
                                : 'Doctor On Leave'}
                              {closedFlag.entry?.reason ? ` · ${closedFlag.entry.reason}` : ''}
                            </span>
                          )}
                          {appt.patientConfirmed && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                              Patient confirmed
                            </span>
                          )}
                          {appt.needsReschedule && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                              Needs reschedule
                            </span>
                          )}
                          {appt.cancelledVia === 'whatsapp' && (
                            <span className="px-1.5 py-0.5 rounded bg-red-500/12 text-red-700 dark:text-red-300 border border-red-500/25">
                              Cancelled via WhatsApp
                            </span>
                          )}
                          {(() => {
                            const wa = waStatusMap.get(appt.id);
                            if (!wa) return null;
                            return (
                              <>
                                {wa.flows.has('confirmation') && (
                                  <span
                                    title="WhatsApp confirmation sent"
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-700 dark:text-sky-300 border border-sky-500/25"
                                  >
                                    <MessageSquare className="w-2.5 h-2.5" aria-hidden="true" />
                                    Conf
                                  </span>
                                )}
                                {wa.flows.has('reminder') && (
                                  <span
                                    title="WhatsApp reminder sent"
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-500/12 text-violet-700 dark:text-violet-300 border border-violet-500/25"
                                  >
                                    Rem
                                  </span>
                                )}
                                {wa.flows.has('review') && (
                                  <span
                                    title="WhatsApp review request sent"
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25"
                                  >
                                    Rev
                                  </span>
                                )}
                                {wa.failed && (
                                  <span
                                    title="WhatsApp send failed"
                                    className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30"
                                  >
                                    WA Failed
                                  </span>
                                )}
                              </>
                            );
                          })()}
                        </div>
                        );
                      })()}
                    </div>
                  </button>

                  <div className="flex items-center gap-2 shrink-0">
                    <StatusBadge status={appt.status} />

                    {appt.status !== 'completed' && appt.status !== 'cancelled' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleQuickStatus(appt, 'completed')}
                        title="Mark Completed"
                        aria-label={`Mark ${appt.patient_name} completed`}
                        className="p-1.5 rounded-lg text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/15 transition-colors disabled:opacity-40"
                      >
                        <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                      </button>
                    )}

                    {appt.status !== 'cancelled' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleQuickStatus(appt, 'cancelled')}
                        title="Cancel Appointment"
                        aria-label={`Cancel ${appt.patient_name}`}
                        className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-500/15 transition-colors disabled:opacity-40"
                      >
                        <XCircle className="w-4 h-4" aria-hidden="true" />
                      </button>
                    )}

                    {appt.full_transcript.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onSelectTranscript(appt)}
                        title="View Transcript"
                        aria-label={`View transcript for ${appt.patient_name}`}
                        className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white hover:bg-slate-900/6 dark:hover:bg-white/10 transition-colors"
                      >
                        <FileText className="w-4 h-4" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right Column: Docked Create / Edit Appointment Glass Drawer */}
      {panelMode !== 'closed' && (
        <aside
          aria-label={
            panelMode === 'create' ? 'New Appointment Form' : 'Edit Appointment'
          }
          className="glass-panel-elevated rounded-[22px] p-5 xl:col-span-4 space-y-4"
        >
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-900/8 dark:border-white/8">
            <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white">
              {panelMode === 'create' ? 'New Appointment' : 'Edit Appointment'}
            </h3>
            <button
              type="button"
              onClick={() => {
                setPanelMode('closed');
                setEditingAppt(null);
              }}
              aria-label="Close appointment panel"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {panelError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300"
            >
              {panelError}
            </div>
          )}

          {panelMode === 'create' ? (
            <form onSubmit={handleCreateSubmit} className="space-y-3.5">
              <div>
                <label
                  htmlFor="create-patient-name"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Patient Name *
                </label>
                <input
                  id="create-patient-name"
                  type="text"
                  required
                  value={createForm.patient_name}
                  onChange={(e) =>
                    setCreateForm((f) => ({
                      ...f,
                      patient_name: e.target.value,
                    }))
                  }
                  placeholder="Arjun Sharma"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="create-phone"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Phone Number *
                </label>
                <input
                  id="create-phone"
                  type="tel"
                  required
                  value={createForm.phone}
                  onChange={(e) =>
                    setCreateForm((f) => ({ ...f, phone: e.target.value }))
                  }
                  placeholder="+91 98765 43210"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="create-age"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Age *
                  </label>
                  <input
                    id="create-age"
                    type="number"
                    min={1}
                    max={120}
                    required
                    value={createForm.age}
                    onChange={(e) =>
                      setCreateForm((f) => ({ ...f, age: e.target.value }))
                    }
                    placeholder="34"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>

                <div>
                  <label
                    htmlFor="create-doctor"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Doctor
                  </label>
                  <select
                    id="create-doctor"
                    value={createForm.doctor_name}
                    onChange={(e) =>
                      setCreateForm((f) => ({
                        ...f,
                        doctor_name: e.target.value,
                      }))
                    }
                    className="glass-input w-full rounded-xl px-3 py-2.5 text-sm"
                  >
                    <option value="">Any Available</option>
                    {activeDoctors.map((d) => (
                      <option key={d.id} value={d.doctor_name}>
                        {d.doctor_name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="create-date"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Date *
                  </label>
                  <input
                    id="create-date"
                    type="date"
                    required
                    value={createForm.appointment_date}
                    onChange={(e) =>
                      setCreateForm((f) => ({
                        ...f,
                        appointment_date: e.target.value,
                      }))
                    }
                    className="glass-input w-full rounded-xl px-3 py-2.5 text-sm font-mono"
                  />
                </div>

                <div>
                  <label
                    htmlFor="create-time"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Time *
                  </label>
                  <input
                    id="create-time"
                    type="text"
                    list="appt-time-presets"
                    required
                    value={createForm.appointment_time}
                    onChange={(e) =>
                      setCreateForm((f) => ({
                        ...f,
                        appointment_time: e.target.value,
                      }))
                    }
                    placeholder="10:30 AM"
                    className="glass-input w-full rounded-xl px-3 py-2.5 text-sm font-mono"
                  />
                  <datalist id="appt-time-presets">
                    {TIME_PRESETS.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </div>
              </div>

              <div>
                <label
                  htmlFor="create-problem"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Problem / Service *
                </label>
                <input
                  id="create-problem"
                  type="text"
                  required
                  value={createForm.service_or_problem}
                  onChange={(e) =>
                    setCreateForm((f) => ({
                      ...f,
                      service_or_problem: e.target.value,
                    }))
                  }
                  placeholder="Fever & Consultation"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setPanelMode('closed')}
                  className="btn-secondary-glass px-4 py-2.5 rounded-xl text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="btn-primary-glass px-5 py-2.5 rounded-xl text-xs font-semibold"
                >
                  {submitting ? 'Creating...' : 'Create Appointment'}
                </button>
              </div>
            </form>
          ) : editingAppt ? (
            <form onSubmit={handleEditSubmit} className="space-y-3.5">
              {/* Patient Read-Only Context (Backend updates slot/doctor/status) */}
              <div className="glass-subsurface rounded-2xl p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm text-slate-950 dark:text-white">
                    {editingAppt.patient_name}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {editingAppt.id}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-slate-600 dark:text-slate-300">
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">
                      Phone:{' '}
                    </span>
                    <span className="font-mono">{editingAppt.phone}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">
                      Age:{' '}
                    </span>
                    <span className="font-mono">{editingAppt.age ?? '—'}</span>
                  </div>
                  <div className="col-span-2">
                    <span className="text-slate-500 dark:text-slate-400">
                      Problem:{' '}
                    </span>
                    <span>{editingAppt.service_or_problem}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 dark:text-slate-400">
                      Source:{' '}
                    </span>
                    <span>{sourceDisplayLabel(editingAppt.source)}</span>
                  </div>
                </div>
              </div>

              <div>
                <label
                  htmlFor="edit-doctor"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Doctor
                </label>
                <select
                  id="edit-doctor"
                  value={editForm.doctor_name}
                  onChange={(e) =>
                    setEditForm((f) => ({ ...f, doctor_name: e.target.value }))
                  }
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                >
                  <option value="">Any Available</option>
                  {doctors.map((d) => (
                    <option key={d.id} value={d.doctor_name}>
                      {d.doctor_name}
                      {!d.active ? ' (Inactive)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="edit-date"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Date
                  </label>
                  <input
                    id="edit-date"
                    type="date"
                    required
                    value={editForm.appointment_date}
                    onChange={(e) =>
                      setEditForm((f) => ({
                        ...f,
                        appointment_date: e.target.value,
                      }))
                    }
                    className="glass-input w-full rounded-xl px-3 py-2.5 text-sm font-mono"
                  />
                </div>

                <div>
                  <label
                    htmlFor="edit-time"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Time
                  </label>
                  <input
                    id="edit-time"
                    type="text"
                    required
                    value={editForm.appointment_time}
                    onChange={(e) =>
                      setEditForm((f) => ({
                        ...f,
                        appointment_time: e.target.value,
                      }))
                    }
                    className="glass-input w-full rounded-xl px-3 py-2.5 text-sm font-mono"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="edit-status"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Status
                </label>
                <select
                  id="edit-status"
                  value={editForm.status}
                  onChange={(e) =>
                    setEditForm((f) => ({
                      ...f,
                      status: e.target.value as BookingStatus,
                    }))
                  }
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                >
                  <option value="booked">Pending</option>
                  <option value="completed">Completed</option>
                  <option value="rescheduled">Rescheduled</option>
                  <option value="no_show">No Show</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              </div>

              <div className="pt-2 flex items-center justify-between gap-2">
                {editingAppt.status !== 'cancelled' ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      void handleQuickStatus(editingAppt, 'cancelled').then(
                        () => {
                          setPanelMode('closed');
                          setEditingAppt(null);
                        }
                      );
                    }}
                    className="px-3 py-2 rounded-xl text-xs font-medium text-red-600 dark:text-red-400 bg-red-500/10 border border-red-500/25 hover:bg-red-500/20 transition-colors"
                  >
                    Cancel Appt
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setPanelMode('closed');
                      setEditingAppt(null);
                    }}
                    className="btn-secondary-glass px-3.5 py-2 rounded-xl text-xs font-medium"
                  >
                    Close
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="btn-primary-glass px-4 py-2 rounded-xl text-xs font-semibold"
                  >
                    {submitting ? 'Updating...' : 'Update Appointment'}
                  </button>
                </div>
              </div>
            </form>
          ) : null}
        </aside>
      )}

      {noticeDoctor && (
        <DoctorNoticeModal
          token={token}
          doctor={noticeDoctor}
          onClose={() => setNoticeDoctor(null)}
          onSent={(summary) => {
            onNotify(summary);
            void onRefresh();
          }}
        />
      )}
    </div>
  );
}
