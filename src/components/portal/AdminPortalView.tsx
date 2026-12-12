import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  CalendarClock,
  CheckCircle2,
  FileText,
  LogOut,
  PhoneCall,
  PhoneForwarded,
  Plus,
  RefreshCw,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ActiveCallSnapshot,
  BookingRecord,
  BookingStatus,
  CallCostSummary,
  CallLogRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  PortalWsEvent,
} from '../../../shared/types';
import { PortalLoginCard, type PortalAuthSession } from './PortalLoginCard';
import { DoctorsManager } from './DoctorsManager';
import { FollowupQueuePanel } from './FollowupQueuePanel';
import { HospitalSettingsPanel } from './HospitalSettingsPanel';
import { CallCostSummaryBar } from './CallCostSummaryBar';
import { CallLogsPanel } from './CallLogsPanel';

interface AdminPortalViewProps {
  mongoConnected: boolean;
  onSelectTranscript: (booking: BookingRecord) => void;
  onRunFollowupTestCall: (followupId: string) => void;
  onSettingsChanged?: (settings: HospitalSettings) => void;
}

type PortalSubTab =
  | 'appointments'
  | 'followups'
  | 'call_logs'
  | 'doctors'
  | 'settings';

const EMPTY_COST_SUMMARY: CallCostSummary = {
  today_calls: 0,
  today_metered_calls: 0,
  today_cost_inr: 0,
  today_neurons: 0,
  month_calls: 0,
  month_metered_calls: 0,
  month_cost_inr: 0,
  month_neurons: 0,
  avg_cost_per_call_inr: null,
  total_calls: 0,
  total_metered_calls: 0,
  total_cost_inr: 0,
};
type PortalGroupFilter =
  | 'all'
  | 'completed'
  | 'not_arrived'
  | 'rescheduled'
  | 'followup_pending'
  | 'cancelled';

function getTodayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isFollowupPending(b: BookingRecord): boolean {
  if (b.status === 'completed' || b.status === 'cancelled') return false;
  return (
    b.followup_status === 'queued' ||
    b.followup_status === 'calling' ||
    b.followup_status === 'auto_triggered' ||
    b.followup_status === 'not_answered'
  );
}

const STATUS_META: Record<BookingStatus, { label: string; className: string }> =
  {
    booked: { label: 'Not Arrived', className: 'text-amber-700 font-semibold' },
    completed: {
      label: 'Completed',
      className: 'text-emerald-700 font-semibold',
    },
    rescheduled: {
      label: 'Rescheduled',
      className: 'text-teal-700 font-semibold',
    },
    no_show: { label: 'No Show', className: 'text-orange-700 font-semibold' },
    cancelled: { label: 'Cancelled', className: 'text-red-700 font-semibold' },
  };

export function AdminPortalView({
  mongoConnected,
  onSelectTranscript,
  onRunFollowupTestCall,
  onSettingsChanged,
}: AdminPortalViewProps) {
  // Keep Bearer auth token strictly in React memory (never localStorage/sessionStorage)
  const [auth, setAuth] = useState<PortalAuthSession | null>(null);
  const [subTab, setSubTab] = useState<PortalSubTab>('appointments');

  const [settings, setSettings] = useState<HospitalSettings | null>(null);
  const [appointments, setAppointments] = useState<BookingRecord[]>([]);
  const [doctors, setDoctors] = useState<DoctorRecord[]>([]);
  const [followups, setFollowups] = useState<FollowupCallTask[]>([]);
  const [callLogs, setCallLogs] = useState<CallLogRecord[]>([]);
  const [costSummary, setCostSummary] =
    useState<CallCostSummary>(EMPTY_COST_SUMMARY);
  const [activeCalls, setActiveCalls] = useState<ActiveCallSnapshot[]>([]);
  const [lastDoctorSyncAt, setLastDoctorSyncAt] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{
    message: string;
    followupId?: string;
    jumpToDate?: string;
  } | null>(null);

  // Filters
  const [dateFilter, setDateFilter] = useState<string>(getTodayIso());
  const [groupFilter, setGroupFilter] = useState<PortalGroupFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create Appointment form state
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createForm, setCreateForm] = useState({
    patient_name: '',
    age: '',
    phone: '',
    service_or_problem: '',
    doctor_name: '',
    appointment_date: getTodayIso(),
    appointment_time: '11:00 AM',
  });
  const [creating, setCreating] = useState(false);

  // Reschedule modal/inline state
  const [rescheduling, setRescheduling] = useState<BookingRecord | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [rescheduleDoctor, setRescheduleDoctor] = useState('');
  const [busyBookingId, setBusyBookingId] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const onSettingsChangedRef = useRef(onSettingsChanged);

  useEffect(() => {
    onSettingsChangedRef.current = onSettingsChanged;
  }, [onSettingsChanged]);

  const applySettings = useCallback((next: HospitalSettings) => {
    setSettings(next);
    onSettingsChangedRef.current?.(next);
  }, []);

  const fetchDashboard = useCallback(async () => {
    if (!auth) return;
    setLoading(true);
    setActionError(null);
    try {
      const res = await fetch('/api/portal/dashboard?date=all', {
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      if (res.status === 401) {
        setAuth(null);
        return;
      }
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        allAppointments?: BookingRecord[];
        doctors?: DoctorRecord[];
        followups?: FollowupCallTask[];
        callLogs?: CallLogRecord[];
        costSummary?: CallCostSummary;
        activeCalls?: ActiveCallSnapshot[];
        lastDoctorSyncAt?: string;
        error?: string;
      };
      if (!res.ok) {
        setActionError(data.error || 'Failed to load portal dashboard.');
        return;
      }
      if (data.settings) setSettings(data.settings);
      setAppointments(data.allAppointments ?? []);
      setDoctors(data.doctors ?? []);
      setFollowups(data.followups ?? []);
      setCallLogs(data.callLogs ?? []);
      if (data.costSummary) setCostSummary(data.costSummary);
      setActiveCalls(data.activeCalls ?? []);
      setLastDoctorSyncAt(data.lastDoctorSyncAt ?? null);
    } catch {
      setActionError('Could not load dashboard from server.');
    } finally {
      setLoading(false);
    }
  }, [auth]);

  // Connect real-time WebSocket (/ws/portal)
  useEffect(() => {
    if (!auth || !mongoConnected) {
      setWsConnected(false);
      return;
    }

    void fetchDashboard();

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws/portal`);
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: auth.token }));
      setWsConnected(true);
    };

    ws.onmessage = (event) => {
      let msg: PortalWsEvent;
      try {
        msg = JSON.parse(String(event.data)) as PortalWsEvent;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'portal_init':
          setSettings(msg.settings);
          setAppointments(msg.appointments);
          setDoctors(msg.doctors);
          setFollowups(msg.followups);
          setCallLogs(msg.callLogs ?? []);
          if (msg.costSummary) setCostSummary(msg.costSummary);
          setActiveCalls(msg.activeCalls);
          setLastDoctorSyncAt(msg.lastDoctorSyncAt);
          break;
        case 'booking_created': {
          const created = msg.booking;
          setAppointments((prev) => {
            const exists = prev.some((b) => b.id === created.id);
            if (exists) {
              return prev.map((b) => (b.id === created.id ? created : b));
            }
            return [created, ...prev];
          });
          setActionNotice({
            message: `New booking saved (${created.source === 'agent_call' ? 'Voice Agent' : created.source === 'followup_call' ? 'Follow-Up Call' : 'Portal'}): ${created.patient_name} on ${created.appointment_date} at ${created.appointment_time}${created.doctor_name ? ` (${created.doctor_name})` : ''}.`,
            jumpToDate: created.appointment_date,
          });
          break;
        }
        case 'appointments_changed':
          setAppointments(msg.appointments);
          break;
        case 'doctors_changed':
          setDoctors(msg.doctors);
          setLastDoctorSyncAt(msg.syncedAt);
          break;
        case 'followups_changed':
          setFollowups(msg.followups);
          break;
        case 'call_logs_changed':
          setCallLogs(msg.callLogs);
          setCostSummary(msg.costSummary);
          break;
        case 'settings_changed':
          applySettings(msg.settings);
          break;
        case 'call_started':
          setActiveCalls((prev) => [
            msg.call,
            ...prev.filter((c) => c.sessionId !== msg.call.sessionId),
          ]);
          break;
        case 'call_details_update':
        case 'call_updated':
          setActiveCalls((prev) => {
            const exists = prev.some((c) => c.sessionId === msg.call.sessionId);
            if (!exists) return [msg.call, ...prev];
            return prev.map((c) =>
              c.sessionId === msg.call.sessionId ? msg.call : c
            );
          });
          break;
        case 'call_ended':
          setActiveCalls((prev) =>
            prev.filter((c) => c.sessionId !== msg.sessionId)
          );
          break;
        case 'sync_error':
          setActionError(msg.message);
          break;
      }
    };

    ws.onclose = () => {
      setWsConnected(false);
    };

    return () => {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000, 'Portal view unmounted');
      }
      wsRef.current = null;
    };
  }, [auth, mongoConnected, fetchDashboard, applySettings]);

  const dateScopedAppointments = useMemo(() => {
    if (dateFilter === 'all') return appointments;
    return appointments.filter((a) => a.appointment_date === dateFilter);
  }, [appointments, dateFilter]);

  const groupCounts = useMemo(() => {
    const completed = dateScopedAppointments.filter(
      (a) => a.status === 'completed'
    ).length;
    const not_arrived = dateScopedAppointments.filter(
      (a) => a.status === 'booked' || a.status === 'no_show'
    ).length;
    const rescheduled = dateScopedAppointments.filter(
      (a) => a.status === 'rescheduled'
    ).length;
    const followup_pending =
      dateScopedAppointments.filter(isFollowupPending).length;
    const cancelled = dateScopedAppointments.filter(
      (a) => a.status === 'cancelled'
    ).length;
    return {
      all: dateScopedAppointments.length,
      completed,
      not_arrived,
      rescheduled,
      followup_pending,
      cancelled,
    };
  }, [dateScopedAppointments]);

  const filteredAppointments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return dateScopedAppointments.filter((a) => {
      if (groupFilter === 'completed' && a.status !== 'completed') return false;
      if (
        groupFilter === 'not_arrived' &&
        a.status !== 'booked' &&
        a.status !== 'no_show'
      )
        return false;
      if (groupFilter === 'rescheduled' && a.status !== 'rescheduled')
        return false;
      if (groupFilter === 'followup_pending' && !isFollowupPending(a))
        return false;
      if (groupFilter === 'cancelled' && a.status !== 'cancelled') return false;

      if (!q) return true;
      return (
        a.patient_name.toLowerCase().includes(q) ||
        a.phone.toLowerCase().includes(q) ||
        a.service_or_problem.toLowerCase().includes(q) ||
        (a.doctor_name || '').toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q)
      );
    });
  }, [dateScopedAppointments, groupFilter, searchQuery]);

  async function handleCreateAppointment(e: FormEvent) {
    e.preventDefault();
    if (!auth) return;
    setActionError(null);
    setActionNotice(null);
    setCreating(true);
    try {
      const res = await fetch('/api/portal/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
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
        setActionError(data.error || 'Could not create appointment.');
        return;
      }
      setShowCreateForm(false);
      setCreateForm({
        patient_name: '',
        age: '',
        phone: '',
        service_or_problem: '',
        doctor_name: '',
        appointment_date: dateFilter === 'all' ? getTodayIso() : dateFilter,
        appointment_time: '11:00 AM',
      });
      setActionNotice({
        message: `Created appointment ${data.booking?.id ?? ''} for ${data.booking?.patient_name ?? 'patient'}.`,
      });
      await fetchDashboard();
    } catch {
      setActionError('Network error while creating appointment.');
    } finally {
      setCreating(false);
    }
  }

  async function handleStatusChange(bookingId: string, status: BookingStatus) {
    if (!auth) return;
    setBusyBookingId(bookingId);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await fetch(
        `/api/portal/appointments/${encodeURIComponent(bookingId)}/status`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${auth.token}`,
          },
          body: JSON.stringify({ status }),
        }
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error || 'Could not update appointment status.');
        return;
      }
      await fetchDashboard();
    } catch {
      setActionError('Network error while updating status.');
    } finally {
      setBusyBookingId(null);
    }
  }

  async function handleOneClickCallKaro(booking: BookingRecord) {
    if (!auth) return;
    setBusyBookingId(booking.id);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await fetch(
        `/api/portal/appointments/${encodeURIComponent(booking.id)}/followup`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${auth.token}` },
        }
      );
      const data = (await res.json()) as {
        task?: FollowupCallTask;
        dispatch?: { message?: string };
        error?: string;
      };
      if (!res.ok || !data.task) {
        setActionError(data.error || 'Could not queue follow-up call.');
        return;
      }
      setActionNotice({
        message:
          data.dispatch?.message ||
          `Follow-up call queued for ${booking.patient_name}.`,
        followupId: data.task.id,
      });
      await fetchDashboard();
    } catch {
      setActionError('Network error while queueing follow-up call.');
    } finally {
      setBusyBookingId(null);
    }
  }

  async function handleRescheduleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!auth || !rescheduling) return;
    setBusyBookingId(rescheduling.id);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await fetch(
        `/api/portal/appointments/${encodeURIComponent(rescheduling.id)}/reschedule`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${auth.token}`,
          },
          body: JSON.stringify({
            appointment_date: rescheduleDate.trim(),
            appointment_time: rescheduleTime.trim(),
            doctor_name: rescheduleDoctor.trim(),
          }),
        }
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setActionError(data.error || 'Could not reschedule appointment.');
        return;
      }
      setActionNotice({
        message: `Rescheduled ${rescheduling.patient_name} to ${rescheduleDate} at ${rescheduleTime}.`,
      });
      setRescheduling(null);
      await fetchDashboard();
    } catch {
      setActionError('Network error while rescheduling appointment.');
    } finally {
      setBusyBookingId(null);
    }
  }

  if (!auth) {
    return (
      <PortalLoginCard
        mongoConnected={mongoConnected}
        onAuthenticated={setAuth}
      />
    );
  }

  const pendingFollowupCount = followups.filter(
    (f) => f.status === 'queued' || f.status === 'calling'
  ).length;

  const activeDoctors = doctors.filter((d) => d.active);
  const hospitalTitle = settings?.hospital_name?.trim() || 'Hospital';

  return (
    <div className="space-y-6">
      {/* Portal Workspace Header */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900">
              {hospitalTitle} — Admin Portal
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
              <span>
                Live Sync: {wsConnected ? 'Connected' : 'Connecting...'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Auto-Call:{' '}
                <span className="font-medium text-slate-800">
                  {settings?.autocall_enabled
                    ? `ON (${settings.autocall_grace_minutes}m grace)`
                    : 'OFF'}
                </span>
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void fetchDashboard()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => setAuth(null)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>

        {/* Portal Sub-Tabs */}
        <div
          role="tablist"
          aria-label="Admin Portal Sections"
          className="mt-5 pt-4 border-t border-slate-100 flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit max-w-full overflow-x-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'appointments'}
            onClick={() => setSubTab('appointments')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums ${
              subTab === 'appointments'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Today&apos;s Appointments ({groupCounts.all})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'followups'}
            onClick={() => setSubTab('followups')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums ${
              subTab === 'followups'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Follow-Up &amp; Auto-Call ({pendingFollowupCount} pending)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'call_logs'}
            onClick={() => setSubTab('call_logs')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums ${
              subTab === 'call_logs'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Call Logs &amp; Cost ({callLogs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'doctors'}
            onClick={() => setSubTab('doctors')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums ${
              subTab === 'doctors'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Doctors Directory ({activeDoctors.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'settings'}
            onClick={() => setSubTab('settings')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'settings'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Hospital Settings
          </button>
        </div>
      </section>

      {/* Live Active Calls Stream (Real-Time over /ws/portal) */}
      {activeCalls.length > 0 && (
        <section
          aria-label="Live Active Calls"
          className="bg-white border border-teal-300 rounded-xl p-5 sm:p-6 space-y-4"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-teal-900">
              Live Voice Calls in Progress ({activeCalls.length})
            </h2>
            <span className="text-xs text-teal-800">
              Streaming live transcript &amp; collected details
            </span>
          </div>

          <div className="divide-y divide-slate-100">
            {activeCalls.map((call) => {
              const latestLine =
                call.transcript[call.transcript.length - 1]?.text ||
                'Connecting...';
              return (
                <div
                  key={call.sessionId}
                  className="py-3 first:pt-0 last:pb-0 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-semibold text-teal-800">
                        {call.sessionId}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-slate-800">
                        {call.mode === 'followup'
                          ? 'No-Show Follow-Up Call'
                          : 'Inbound Reception Call'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-700 truncate">
                      {latestLine}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 shrink-0">
                    <span>Name: {call.details.name || '—'}</span>
                    <span>Phone: {call.details.phone || '—'}</span>
                    <span>Service: {call.details.service || '—'}</span>
                    <span>
                      Slot:{' '}
                      {call.details.date
                        ? `${call.details.date} ${call.details.time || ''}`
                        : '—'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Action Error / Confirmation Banners */}
      {actionError && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900 flex items-center justify-between gap-3"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss error"
            className="p-1 text-red-700 hover:text-red-900"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {actionNotice && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 flex flex-wrap items-center justify-between gap-3"
        >
          <span>{actionNotice.message}</span>
          <div className="flex items-center gap-2">
            {actionNotice.jumpToDate &&
              dateFilter !== 'all' &&
              dateFilter !== actionNotice.jumpToDate && (
                <button
                  type="button"
                  onClick={() => {
                    setSubTab('appointments');
                    setDateFilter(actionNotice.jumpToDate!);
                    setGroupFilter('all');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-md whitespace-nowrap"
                >
                  <span>View {actionNotice.jumpToDate}</span>
                </button>
              )}
            {actionNotice.followupId && (
              <button
                type="button"
                onClick={() => onRunFollowupTestCall(actionNotice.followupId!)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-md"
              >
                <PhoneForwarded className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Run Browser Test Call</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setActionNotice(null)}
              aria-label="Dismiss notice"
              className="p-1 text-emerald-800 hover:text-emerald-950"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* TAB 1: Today's Appointments Dashboard */}
      {subTab === 'appointments' && (
        <>
          <CallCostSummaryBar
            summary={costSummary}
            onOpenCallLogs={() => setSubTab('call_logs')}
          />

          <div
            role="group"
            aria-label="Appointment Status Groups"
            className="grid grid-cols-2 lg:grid-cols-4 gap-4"
          >
            {(
              [
                {
                  id: 'completed',
                  label: 'Completed',
                  count: groupCounts.completed,
                  accent: 'text-emerald-700',
                  sub: 'Ticked arrived & seen',
                },
                {
                  id: 'not_arrived',
                  label: 'Not Arrived',
                  count: groupCounts.not_arrived,
                  accent: 'text-amber-700',
                  sub: 'Booked / No-show pending',
                },
                {
                  id: 'rescheduled',
                  label: 'Rescheduled',
                  count: groupCounts.rescheduled,
                  accent: 'text-teal-700',
                  sub: 'Moved to new slot',
                },
                {
                  id: 'followup_pending',
                  label: 'Follow-Up Pending',
                  count: groupCounts.followup_pending,
                  accent: 'text-red-700',
                  sub: 'Queued / Auto-triggered / Retry',
                },
              ] as const
            ).map((card) => {
              const active = groupFilter === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() =>
                    setGroupFilter((prev) =>
                      prev === card.id ? 'all' : card.id
                    )
                  }
                  aria-pressed={active}
                  className={`text-left bg-white rounded-xl p-4 sm:p-5 border transition-colors focus-visible:outline-2 focus-visible:outline-teal-700 ${
                    active
                      ? 'border-teal-700 ring-1 ring-teal-700'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="text-xs font-medium text-slate-600">
                    {card.label}
                  </div>
                  <div
                    className={`mt-2 text-2xl sm:text-3xl font-semibold font-mono tabular-nums ${card.accent}`}
                  >
                    {card.count}
                  </div>
                  <div className="mt-1 text-xs text-slate-500">{card.sub}</div>
                </button>
              );
            })}
          </div>

          <section
            aria-label="Hospital Appointments Management"
            className="bg-white border border-slate-200 rounded-xl"
          >
            <div className="p-5 sm:p-6 border-b border-slate-200 flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    {dateFilter === 'all'
                      ? 'All Appointments'
                      : `Appointments for ${dateFilter}`}
                  </h2>
                  <p className="mt-1 text-xs text-slate-600">
                    Tick completed when patients arrive, click &quot;Call
                    karo&quot; for instant one-click follow-up, or reschedule
                    with automatic slot-conflict checking.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setCreateForm((prev) => ({
                      ...prev,
                      appointment_date:
                        dateFilter === 'all' ? getTodayIso() : dateFilter,
                    }));
                    setShowCreateForm((v) => !v);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>New Appointment</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="portal-date-filter" className="sr-only">
                    Filter by appointment date
                  </label>
                  <input
                    id="portal-date-filter"
                    type="date"
                    value={dateFilter === 'all' ? '' : dateFilter}
                    onChange={(e) =>
                      setDateFilter(e.target.value || getTodayIso())
                    }
                    className="font-mono text-xs bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-teal-700"
                  />
                  <button
                    type="button"
                    onClick={() => setDateFilter(getTodayIso())}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      dateFilter === getTodayIso()
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => setDateFilter('all')}
                    className={`px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      dateFilter === 'all'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    All Dates ({appointments.length})
                  </button>

                  {groupFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setGroupFilter('all')}
                      className="px-2.5 py-1.5 text-xs font-medium text-teal-800 hover:underline"
                    >
                      Show All ({groupCounts.all})
                    </button>
                  )}
                </div>

                <div className="relative flex-1 sm:flex-initial min-w-[200px]">
                  <Search
                    className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <label htmlFor="portal-search" className="sr-only">
                    Search appointments
                  </label>
                  <input
                    id="portal-search"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search patient, phone, doctor..."
                    className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 w-full sm:w-60 focus:outline-none focus:border-teal-700"
                  />
                </div>
              </div>
            </div>

            {showCreateForm && (
              <form
                onSubmit={handleCreateAppointment}
                className="p-5 sm:p-6 border-b border-slate-200 bg-slate-50/70 space-y-4"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Create Manual Appointment
                  </h3>
                  <button
                    type="button"
                    onClick={() => setShowCreateForm(false)}
                    aria-label="Close new appointment form"
                    className="p-1 text-slate-500 hover:text-slate-900"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label
                      htmlFor="new-appt-name"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Patient Full Name *
                    </label>
                    <input
                      id="new-appt-name"
                      type="text"
                      required
                      value={createForm.patient_name}
                      onChange={(e) =>
                        setCreateForm((f) => ({
                          ...f,
                          patient_name: e.target.value,
                        }))
                      }
                      placeholder="Rohan Sharma"
                      className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-age"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Age *
                    </label>
                    <input
                      id="new-appt-age"
                      type="number"
                      min={1}
                      max={120}
                      required
                      value={createForm.age}
                      onChange={(e) =>
                        setCreateForm((f) => ({ ...f, age: e.target.value }))
                      }
                      placeholder="32"
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-phone"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Phone Number *
                    </label>
                    <input
                      id="new-appt-phone"
                      type="tel"
                      required
                      value={createForm.phone}
                      onChange={(e) =>
                        setCreateForm((f) => ({ ...f, phone: e.target.value }))
                      }
                      placeholder="9876543210"
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-service"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Service / Problem *
                    </label>
                    <input
                      id="new-appt-service"
                      type="text"
                      required
                      value={createForm.service_or_problem}
                      onChange={(e) =>
                        setCreateForm((f) => ({
                          ...f,
                          service_or_problem: e.target.value,
                        }))
                      }
                      placeholder="Consultation"
                      className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-doctor"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Doctor
                    </label>
                    <select
                      id="new-appt-doctor"
                      value={createForm.doctor_name}
                      onChange={(e) =>
                        setCreateForm((f) => ({
                          ...f,
                          doctor_name: e.target.value,
                        }))
                      }
                      className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    >
                      <option value="">Any Available</option>
                      {activeDoctors.map((d) => (
                        <option key={d.id} value={d.doctor_name}>
                          {d.doctor_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-date"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Date *
                    </label>
                    <input
                      id="new-appt-date"
                      type="date"
                      required
                      value={createForm.appointment_date}
                      onChange={(e) =>
                        setCreateForm((f) => ({
                          ...f,
                          appointment_date: e.target.value,
                        }))
                      }
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="new-appt-time"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Time * (e.g. 11:30 AM)
                    </label>
                    <input
                      id="new-appt-time"
                      type="text"
                      required
                      value={createForm.appointment_time}
                      onChange={(e) =>
                        setCreateForm((f) => ({
                          ...f,
                          appointment_time: e.target.value,
                        }))
                      }
                      placeholder="11:30 AM"
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div className="flex items-end gap-2">
                    <button
                      type="submit"
                      disabled={creating}
                      className="w-full py-2 px-4 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 rounded-lg"
                    >
                      {creating ? 'Saving...' : 'Save Appointment'}
                    </button>
                  </div>
                </div>
              </form>
            )}

            {rescheduling && (
              <form
                onSubmit={handleRescheduleSubmit}
                className="p-5 sm:p-6 border-b border-slate-200 bg-amber-50/60 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Reschedule: {rescheduling.patient_name} ({rescheduling.id})
                  </h3>
                  <button
                    type="button"
                    onClick={() => setRescheduling(null)}
                    aria-label="Close reschedule form"
                    className="p-1 text-slate-500 hover:text-slate-900"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label
                      htmlFor="resched-date"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      New Date
                    </label>
                    <input
                      id="resched-date"
                      type="date"
                      required
                      value={rescheduleDate}
                      onChange={(e) => setRescheduleDate(e.target.value)}
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="resched-time"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      New Time
                    </label>
                    <input
                      id="resched-time"
                      type="text"
                      required
                      value={rescheduleTime}
                      onChange={(e) => setRescheduleTime(e.target.value)}
                      placeholder="4:00 PM"
                      className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="resched-doctor"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Doctor
                    </label>
                    <select
                      id="resched-doctor"
                      value={rescheduleDoctor}
                      onChange={(e) => setRescheduleDoctor(e.target.value)}
                      className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-1.5"
                    >
                      <option value="">Any Available</option>
                      {activeDoctors.map((d) => (
                        <option key={d.id} value={d.doctor_name}>
                          {d.doctor_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-end gap-2">
                    <button
                      type="submit"
                      disabled={busyBookingId === rescheduling.id}
                      className="w-full py-2 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg"
                    >
                      Confirm Reschedule
                    </button>
                  </div>
                </div>
              </form>
            )}

            <div className="overflow-x-auto">
              {filteredAppointments.length === 0 ? (
                <div className="p-10 text-center">
                  <p className="text-sm font-medium text-slate-800">
                    No appointments in this view
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Switch to All Dates, click New Appointment above, or book
                    through the Live Voice Desk.
                  </p>
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                      <th className="py-3 pl-5 sm:pl-6 pr-3 whitespace-nowrap">
                        Time &amp; Date
                      </th>
                      <th className="py-3 px-3 whitespace-nowrap">Patient</th>
                      <th className="py-3 px-3">Service &amp; Doctor</th>
                      <th className="py-3 px-3 whitespace-nowrap">Status</th>
                      <th className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {filteredAppointments.map((b) => {
                      const statusMeta = STATUS_META[b.status];
                      const canTickComplete =
                        b.status !== 'completed' && b.status !== 'cancelled';
                      const canCallKaro =
                        b.status === 'booked' || b.status === 'no_show';
                      const isBusy = busyBookingId === b.id;

                      return (
                        <tr
                          key={b.id}
                          className="hover:bg-slate-50/80 transition-colors"
                        >
                          <td className="py-3 pl-5 sm:pl-6 pr-3 font-mono text-xs whitespace-nowrap tabular-nums">
                            <div className="font-semibold text-slate-900">
                              {b.appointment_time}
                            </div>
                            <div className="text-slate-500">
                              {b.appointment_date}
                            </div>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <div className="font-medium text-slate-900">
                              {b.patient_name}{' '}
                              {b.age !== null && (
                                <span className="font-mono text-xs text-slate-500 tabular-nums">
                                  ({b.age}y)
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-xs text-slate-500 tabular-nums">
                              {b.phone} · {b.id}
                            </div>
                          </td>
                          <td className="py-3 px-3 min-w-[180px]">
                            <div className="text-slate-800">
                              {b.service_or_problem}
                            </div>
                            <div className="text-xs text-slate-500 mt-0.5">
                              {b.doctor_name || 'Any Available'} ·{' '}
                              {b.source === 'portal_manual'
                                ? 'Portal'
                                : b.source === 'followup_call'
                                  ? 'Follow-up'
                                  : 'Voice Agent'}
                            </div>
                            {b.no_show_reason && (
                              <div className="text-xs text-amber-800 mt-0.5">
                                Reason: {b.no_show_reason}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-xs whitespace-nowrap">
                            <div className={statusMeta.className}>
                              {statusMeta.label}
                            </div>
                            {b.followup_status !== 'none' && (
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                Follow-up: {b.followup_status.replace('_', ' ')}
                              </div>
                            )}
                          </td>
                          <td className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {canTickComplete && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleStatusChange(b.id, 'completed')
                                  }
                                  aria-label={`Mark ${b.patient_name} completed`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-800 bg-emerald-50 hover:bg-emerald-100 rounded-md transition-colors"
                                >
                                  <CheckCircle2
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>Completed</span>
                                </button>
                              )}

                              {canCallKaro && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleOneClickCallKaro(b)}
                                  aria-label={`Call ${b.patient_name} for no-show follow-up`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 rounded-md transition-colors"
                                >
                                  <PhoneCall
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>Call karo</span>
                                </button>
                              )}

                              {b.status !== 'cancelled' && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setRescheduling(b);
                                    setRescheduleDate(b.appointment_date);
                                    setRescheduleTime(b.appointment_time);
                                    setRescheduleDoctor(b.doctor_name || '');
                                  }}
                                  aria-label={`Reschedule ${b.patient_name}`}
                                  className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md transition-colors"
                                >
                                  <CalendarClock
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>Reschedule</span>
                                </button>
                              )}

                              {b.status !== 'cancelled' &&
                                b.status !== 'completed' && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleStatusChange(b.id, 'cancelled')
                                    }
                                    aria-label={`Cancel ${b.patient_name}`}
                                    className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 rounded-md transition-colors"
                                  >
                                    <XCircle
                                      className="w-3.5 h-3.5"
                                      aria-hidden="true"
                                    />
                                    <span>Cancel</span>
                                  </button>
                                )}

                              {b.full_transcript.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => onSelectTranscript(b)}
                                  aria-label={`Transcript for ${b.patient_name}`}
                                  className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-teal-800 hover:bg-teal-50 rounded-md"
                                >
                                  <FileText
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                </button>
                              )}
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
        </>
      )}

      {/* TAB 2: Follow-Up Queue & Auto-Call Settings */}
      {subTab === 'followups' && settings && (
        <FollowupQueuePanel
          token={auth.token}
          settings={settings}
          followups={followups}
          onSettingsUpdated={applySettings}
          onRunFollowupTestCall={onRunFollowupTestCall}
          onRefreshDashboard={() => void fetchDashboard()}
        />
      )}

      {/* TAB 3: Call Logs & Per-Call Gemini Cost */}
      {subTab === 'call_logs' && (
        <CallLogsPanel callLogs={callLogs} costSummary={costSummary} />
      )}

      {/* TAB 4: Doctors Directory */}
      {subTab === 'doctors' && (
        <DoctorsManager
          token={auth.token}
          doctors={doctors}
          lastDoctorSyncAt={lastDoctorSyncAt}
          onDoctorsMutated={(updatedDoctors, syncedAt) => {
            setDoctors(updatedDoctors);
            if (syncedAt) setLastDoctorSyncAt(syncedAt);
          }}
        />
      )}

      {/* TAB 4: Hospital Profile Settings */}
      {subTab === 'settings' && settings && (
        <HospitalSettingsPanel
          token={auth.token}
          settings={settings}
          onSettingsUpdated={applySettings}
        />
      )}
    </div>
  );
}
