import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Moon, Sun, X } from 'lucide-react';
import type {
  ActiveCallSnapshot,
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  PortalWsEvent,
} from '../shared/types';
import { useTheme } from './hooks/useTheme';
import { useVoiceCall } from './hooks/useVoiceCall';
import {
  TranscriptModal,
  type CallTranscriptViewItem,
} from './components/TranscriptModal';
import {
  AdminLoginScreen,
  type PortalAuthSession,
} from './components/glass/AdminLoginScreen';
import {
  AdminShell,
  type NotificationItem,
  type PortalSection,
} from './components/glass/AdminShell';
import { DashboardScreen } from './components/glass/DashboardScreen';
import { AppointmentsScreen } from './components/glass/AppointmentsScreen';
import { LiveCallsScreen } from './components/glass/LiveCallsScreen';
import { DoctorsScreen } from './components/glass/DoctorsScreen';
import { CallLogsScreen } from './components/glass/CallLogsScreen';
import { SavedBookingsScreen } from './components/glass/SavedBookingsScreen';
import { NoShowScreen } from './components/glass/NoShowScreen';
import { WhatsAppScreen } from './components/glass/WhatsAppScreen';
import {
  SettingsScreen,
  type SystemHealthInfo,
} from './components/glass/SettingsScreen';

const TOKEN_LOCAL_KEY = 'clinicvoice_portal_token';
const TOKEN_SESSION_KEY = 'clinicvoice_portal_session_token';

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return (
      window.localStorage.getItem(TOKEN_LOCAL_KEY) ||
      window.sessionStorage.getItem(TOKEN_SESSION_KEY)
    );
  } catch {
    return null;
  }
}

function persistToken(session: PortalAuthSession | null) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(TOKEN_LOCAL_KEY);
    window.sessionStorage.removeItem(TOKEN_SESSION_KEY);
    if (session?.token) {
      if (session.rememberMe) {
        window.localStorage.setItem(TOKEN_LOCAL_KEY, session.token);
      } else {
        window.sessionStorage.setItem(TOKEN_SESSION_KEY, session.token);
      }
    }
  } catch {
    // Ignore storage restriction errors
  }
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function App() {
  const { theme, toggleTheme } = useTheme();

  const [token, setToken] = useState<string | null>(() => readStoredToken());
  const [guestVoiceMode, setGuestVoiceMode] = useState(false);
  const [activeSection, setActiveSection] = useState<PortalSection>('dashboard');

  const [health, setHealth] = useState<SystemHealthInfo>({
    model: 'gemini-3.8-live',
    voice: 'Kore',
    geminiConfigured: true,
    mongoConnected: true,
    mongoError: null,
  });
  const [retryingMongo, setRetryingMongo] = useState(false);

  const [settings, setSettings] = useState<HospitalSettings | null>(null);
  const [appointments, setAppointments] = useState<BookingRecord[]>([]);
  const [doctors, setDoctors] = useState<DoctorRecord[]>([]);
  const [followups, setFollowups] = useState<FollowupCallTask[]>([]);
  const [callLogs, setCallLogs] = useState<CallLogRecord[]>([]);
  const [activeCalls, setActiveCalls] = useState<ActiveCallSnapshot[]>([]);
  const [portalConnected, setPortalConnected] = useState(false);
  const [lastDoctorSyncAt, setLastDoctorSyncAt] = useState<string | null>(null);
  const [loadingDashboard, setLoadingDashboard] = useState(false);

  const [selectedTranscript, setSelectedTranscript] =
    useState<BookingRecord | null>(null);
  const [selectedCallTranscript, setSelectedCallTranscript] =
    useState<CallTranscriptViewItem | null>(null);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [toast, setToast] = useState<{
    message: string;
    tone: 'info' | 'warning' | 'error';
  } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);

  const pushNotification = useCallback(
    (title: string, detail: string, tone: 'info' | 'warning' | 'error' = 'info') => {
      setNotifications((prev) => [
        {
          id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          detail,
          time: nowTimeLabel(),
          tone,
        },
        ...prev.slice(0, 19),
      ]);
    },
    []
  );

  const showToast = useCallback(
    (message: string, tone: 'info' | 'warning' | 'error' = 'info') => {
      setToast({ message, tone });
    },
    []
  );

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(id);
  }, [toast]);

  const fetchHealthAndPublicInfo = useCallback(async () => {
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return;
      const data = (await res.json()) as {
        model?: string;
        voice?: string;
        geminiConfigured?: boolean;
        mongoConnected?: boolean;
        mongoError?: string | null;
        inactivityTimeoutSeconds?: number;
        maxCallDurationSeconds?: number;
        hospitalName?: string;
      };
      const connected = Boolean(data.mongoConnected);
      setHealth({
        model: data.model || 'gemini-3.8-live',
        voice: data.voice || 'Kore',
        geminiConfigured: Boolean(data.geminiConfigured),
        mongoConnected: connected,
        mongoError: data.mongoError ?? null,
        inactivityTimeoutSeconds: data.inactivityTimeoutSeconds,
        maxCallDurationSeconds: data.maxCallDurationSeconds,
      });

      if (connected) {
        const [sRes, dRes] = await Promise.all([
          fetch('/api/settings'),
          fetch('/api/doctors'),
        ]);
        if (sRes.ok) {
          const sData = (await sRes.json()) as { settings?: HospitalSettings };
          if (sData.settings) setSettings(sData.settings);
        }
        if (dRes.ok) {
          const dData = (await dRes.json()) as { doctors?: DoctorRecord[] };
          if (dData.doctors && !token) setDoctors(dData.doctors);
        }
      }
    } catch {
      // Keep last known health state
    }
  }, [token]);

  useEffect(() => {
    void fetchHealthAndPublicInfo();
  }, [fetchHealthAndPublicInfo]);

  const handleRetryMongo = useCallback(async () => {
    setRetryingMongo(true);
    try {
      const res = await fetch('/api/health/reconnect', { method: 'POST' });
      const data = (await res.json()) as {
        mongoConnected?: boolean;
        mongoError?: string | null;
      };
      setHealth((prev) => ({
        ...prev,
        mongoConnected: Boolean(data.mongoConnected),
        mongoError: data.mongoError ?? null,
      }));
      if (data.mongoConnected) {
        await fetchHealthAndPublicInfo();
      }
    } finally {
      setRetryingMongo(false);
    }
  }, [fetchHealthAndPublicInfo]);

  const handleSignOut = useCallback(() => {
    persistToken(null);
    setToken(null);
    setActiveSection('dashboard');
  }, []);

  const handleAuthenticated = useCallback((session: PortalAuthSession) => {
    persistToken(session);
    setToken(session.token);
    setGuestVoiceMode(false);
  }, []);

  const fetchDashboard = useCallback(async () => {
    if (!token) return;
    setLoadingDashboard(true);
    try {
      const res = await fetch('/api/portal/dashboard?date=all', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        handleSignOut();
        return;
      }
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        allAppointments?: BookingRecord[];
        doctors?: DoctorRecord[];
        followups?: FollowupCallTask[];
        callLogs?: CallLogRecord[];
        activeCalls?: ActiveCallSnapshot[];
        lastDoctorSyncAt?: string;
        error?: string;
      };
      if (!res.ok) {
        showToast(data.error || 'Failed to load portal data.', 'error');
        return;
      }
      if (data.settings) setSettings(data.settings);
      setAppointments(data.allAppointments ?? []);
      setDoctors(data.doctors ?? []);
      setFollowups(data.followups ?? []);
      setCallLogs(data.callLogs ?? []);
      setActiveCalls(data.activeCalls ?? []);
      setLastDoctorSyncAt(data.lastDoctorSyncAt ?? null);
    } catch {
      showToast('Could not reach server to refresh dashboard.', 'error');
    } finally {
      setLoadingDashboard(false);
    }
  }, [token, handleSignOut, showToast]);

  // Connect real-time Admin Portal WebSocket (/ws/portal) with automatic reconnect after server restarts
  useEffect(() => {
    if (!token || !health.mongoConnected) return;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

    const connectPortal = () => {
      if (cancelled) return;
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws/portal`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) return;
        setPortalConnected(true);
        ws.send(JSON.stringify({ type: 'auth', token }));
      };

      ws.onerror = () => {
        setPortalConnected(false);
        setActiveCalls([]);
      };

      ws.onclose = () => {
        setPortalConnected(false);
        setActiveCalls([]);
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (!cancelled && reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectPortal();
          }, 2500);
        }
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
            setActiveCalls(msg.activeCalls);
            setLastDoctorSyncAt(msg.lastDoctorSyncAt);
            break;
          case 'booking_created': {
            const created = msg.booking;
            setAppointments((prev) => {
              const exists = prev.some((b) => b.id === created.id);
              return exists
                ? prev.map((b) => (b.id === created.id ? created : b))
                : [created, ...prev];
            });
            pushNotification(
              'New Booking Saved',
              `${created.patient_name} · ${created.appointment_date} at ${created.appointment_time}`,
              'info'
            );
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
            if (msg.callLogs[0]?.recording_objection) {
              pushNotification(
                'Recording Objection Noted',
                `Call ${msg.callLogs[0].session_id} noted a recording objection.`,
                'warning'
              );
            }
            break;
          case 'settings_changed':
            setSettings(msg.settings);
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
            pushNotification('Sync Error', msg.message, 'error');
            showToast(msg.message, 'error');
            break;
        }
      };
    };

    void fetchDashboard();
    connectPortal();

    return () => {
      cancelled = true;
      setPortalConnected(false);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (
          ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING
        ) {
          ws.close(1000, 'Portal unmounted');
        }
      }
    };
  }, [token, health.mongoConnected, fetchDashboard, pushNotification, showToast]);

  // Inline hospital name edit in Top Bar
  const handleRenameHospital = useCallback(
    async (newName: string): Promise<boolean> => {
      if (!token) return false;
      try {
        const res = await fetch('/api/portal/settings', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ hospital_name: newName }),
        });
        const data = (await res.json()) as {
          settings?: HospitalSettings;
          error?: string;
        };
        if (!res.ok || !data.settings) {
          showToast(data.error || 'Could not update hospital name.', 'error');
          return false;
        }
        setSettings(data.settings);
        showToast(`Hospital name updated to "${data.settings.hospital_name}".`);
        return true;
      } catch {
        showToast('Network error while saving hospital name.', 'error');
        return false;
      }
    },
    [token, showToast]
  );

  // Inbound browser voice test call hook (strictly inbound mode)
  const voice = useVoiceCall({
    onBookingUpdated: () => {
      void fetchDashboard();
    },
  });

  const handleStartInboundTestCall = useCallback(() => {
    void voice.startCall({ mode: 'inbound' });
  }, [voice]);

  const localCallActive =
    voice.phase === 'connecting' ||
    voice.phase === 'listening' ||
    voice.phase === 'speaking';

  const hospitalDisplayName =
    settings?.hospital_name?.trim() || 'Hospital Voice Admin';

  // Unauthenticated Guest Voice Test Desk view (optional quick inbound test before sign-in)
  if (!token && guestVoiceMode) {
    return (
      <div className="min-h-screen liquid-canvas p-4 sm:p-6">
        <div className="max-w-6xl mx-auto space-y-4">
          <header className="glass-panel rounded-[20px] px-4 sm:px-5 py-3 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setGuestVoiceMode(false)}
              className="btn-secondary-glass inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Back to Admin Login</span>
            </button>
            <div className="text-sm font-display font-semibold text-slate-950 dark:text-white truncate">
              {hospitalDisplayName} · Inbound Voice Test Desk
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={
                theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
              }
              className="btn-secondary-glass w-9 h-9 rounded-xl flex items-center justify-center"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4 text-amber-300" aria-hidden="true" />
              ) : (
                <Moon className="w-4 h-4 text-slate-700" aria-hidden="true" />
              )}
            </button>
          </header>

          <LiveCallsScreen
            activeCalls={[]}
            settings={settings}
            activeDoctors={doctors.filter((d) => d.active)}
            modelName={health.model}
            voiceName={health.voice}
            mongoConnected={health.mongoConnected}
            geminiConfigured={health.geminiConfigured}
            localPhase={voice.phase}
            localFinalizing={voice.isFinalizing}
            localError={voice.errorMessage}
            localMuted={voice.isMuted}
            localSeconds={voice.callSeconds}
            localInputLevel={voice.inputLevel}
            localTranscript={voice.transcript}
            localDetails={voice.details}
            onStartInboundTestCall={handleStartInboundTestCall}
            onEndInboundTestCall={voice.endCall}
            onToggleMute={voice.toggleMute}
            onClearError={voice.clearError}
          />
        </div>
      </div>
    );
  }

  // Screen 9: Authentication — Admin Login
  if (!token) {
    return (
      <AdminLoginScreen
        mongoConnected={health.mongoConnected}
        hospitalName={hospitalDisplayName}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={handleAuthenticated}
        onOpenVoiceTest={() => setGuestVoiceMode(true)}
      />
    );
  }

  const operational = health.mongoConnected && health.geminiConfigured;
  const operationalLabel = !health.mongoConnected
    ? 'Database Offline'
    : !health.geminiConfigured
      ? 'Gemini Key Missing'
      : 'All Systems Operational';

  const endedSet = new Set(voice.endedSessionIds);
  const visibleActiveCalls = portalConnected
    ? activeCalls.filter(
        (c) =>
          !endedSet.has(c.sessionId) &&
          !(
            !localCallActive &&
            voice.sessionMeta?.sessionId &&
            c.sessionId === voice.sessionMeta.sessionId
          )
      )
    : [];

  const validCallLogs = callLogs.filter(
    (log) => typeof log?.session_id === 'string' && log.session_id.trim().length > 0
  );

  const totalLiveCount =
    visibleActiveCalls.length +
    (localCallActive && visibleActiveCalls.length === 0 ? 1 : 0);

  return (
    <>
      <AdminShell
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        hospitalName={hospitalDisplayName}
        onRenameHospital={handleRenameHospital}
        operational={operational}
        operationalLabel={operationalLabel}
        activeCallCount={totalLiveCount}
        notifications={notifications}
        onClearNotifications={() => setNotifications([])}
        theme={theme}
        onToggleTheme={toggleTheme}
        onSignOut={handleSignOut}
      >
        {/* Toast feedback banner */}
        {toast && (
          <div
            role="status"
            className={`mb-4 px-4 py-3 rounded-2xl text-xs font-medium flex items-center justify-between gap-3 border backdrop-blur-md ${
              toast.tone === 'error'
                ? 'bg-red-500/15 border-red-500/35 text-red-700 dark:text-red-200'
                : toast.tone === 'warning'
                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-800 dark:text-amber-200'
                  : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-800 dark:text-emerald-200'
            }`}
          >
            <span>{toast.message}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
              className="p-0.5"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Screen 1: Dashboard Overview */}
        {activeSection === 'dashboard' && (
          <DashboardScreen
            appointments={appointments}
            callLogs={validCallLogs}
            activeCalls={visibleActiveCalls}
            localCallActive={localCallActive}
            localCallPhase={voice.phase}
            localCallDetails={voice.details}
            localCallTranscript={voice.transcript}
            localInputLevel={voice.inputLevel}
            onNavigate={setActiveSection}
            onSelectTranscript={setSelectedTranscript}
          />
        )}

        {/* Screen 2: Appointments Management */}
        {activeSection === 'appointments' && (
          <AppointmentsScreen
            token={token}
            appointments={appointments}
            doctors={doctors}
            settings={settings ?? undefined}
            onRefresh={fetchDashboard}
            onSelectTranscript={setSelectedTranscript}
            onNotify={showToast}
          />
        )}

        {/* Screen 3: Live Calls Monitoring & Inbound Browser Test Call */}
        {activeSection === 'live_calls' && (
          <LiveCallsScreen
            activeCalls={visibleActiveCalls}
            settings={settings}
            activeDoctors={doctors.filter((d) => d.active)}
            modelName={health.model}
            voiceName={health.voice}
            mongoConnected={health.mongoConnected}
            geminiConfigured={health.geminiConfigured}
            localPhase={voice.phase}
            localFinalizing={voice.isFinalizing}
            localError={voice.errorMessage}
            localMuted={voice.isMuted}
            localSeconds={voice.callSeconds}
            localInputLevel={voice.inputLevel}
            localTranscript={voice.transcript}
            localDetails={voice.details}
            onStartInboundTestCall={handleStartInboundTestCall}
            onEndInboundTestCall={voice.endCall}
            onToggleMute={voice.toggleMute}
            onClearError={voice.clearError}
          />
        )}

        {/* Screen 4: Doctors Directory */}
        {activeSection === 'doctors' && (
          <DoctorsScreen
            token={token}
            doctors={doctors}
            lastDoctorSyncAt={lastDoctorSyncAt}
            onDoctorsMutated={(updatedDoctors, syncedAt) => {
              setDoctors(updatedDoctors);
              if (syncedAt) setLastDoctorSyncAt(syncedAt);
            }}
            onNotify={showToast}
          />
        )}

        {/* Screen 5: Call Logs */}
        {activeSection === 'call_logs' && (
          <CallLogsScreen
            callLogs={validCallLogs}
            appointments={appointments}
            loading={loadingDashboard}
            onRefresh={fetchDashboard}
            onSelectCallTranscript={(log, linkedBooking) => {
              setSelectedTranscript(null);
              setSelectedCallTranscript({ log, linkedBooking });
            }}
          />
        )}

        {/* Screen 6: Saved Bookings */}
        {activeSection === 'saved_bookings' && (
          <SavedBookingsScreen
            bookings={appointments}
            onSelectTranscript={setSelectedTranscript}
          />
        )}

        {/* Screen 7: No-Show Manual Staff Follow-Up List (INBOUND ONLY) */}
        {activeSection === 'no_show' && (
          <NoShowScreen
            token={token}
            appointments={appointments}
            followups={followups}
            onRefresh={fetchDashboard}
            onNotify={showToast}
          />
        )}

        {/* Screen 7b: WhatsApp Logs, Opt-Outs & Return Coupons (NO COSTS) */}
        {activeSection === 'whatsapp' && (
          <WhatsAppScreen token={token} onNotify={showToast} />
        )}

        {/* Screen 8: Settings — Hospital & System */}
        {activeSection === 'settings' && settings && (
          <SettingsScreen
            token={token}
            settings={settings}
            doctors={doctors}
            health={health}
            retryingMongo={retryingMongo}
            onRetryMongo={handleRetryMongo}
            onSettingsUpdated={setSettings}
            onNotify={showToast}
          />
        )}

        {activeSection === 'settings' && !settings && (
          <div className="glass-panel rounded-[22px] p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            Loading hospital settings...
          </div>
        )}
      </AdminShell>

      <TranscriptModal
        booking={selectedTranscript}
        callLogItem={selectedCallTranscript}
        hospitalName={hospitalDisplayName}
        onClose={() => {
          setSelectedTranscript(null);
          setSelectedCallTranscript(null);
        }}
      />
    </>
  );
}
