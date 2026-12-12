import { useCallback, useEffect, useState } from 'react';
import type {
  BookingRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
} from '../shared/types';
import { useVoiceCall } from './hooks/useVoiceCall';
import { TopBar, type NavTab } from './components/TopBar';
import { MongoStatusBanner } from './components/MongoStatusBanner';
import { VoiceDeskPanel } from './components/VoiceDeskPanel';
import { CollectedDetailsPanel } from './components/CollectedDetailsPanel';
import { BookingsTable } from './components/BookingsTable';
import { TranscriptModal } from './components/TranscriptModal';
import { ArchitectureGuide } from './components/ArchitectureGuide';
import { AdminPortalView } from './components/portal/AdminPortalView';

interface HealthStatus {
  model: string;
  voice: string;
  llmConfigured: boolean;
  mongoConnected: boolean;
  mongoError: string | null;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('desk');
  const [settings, setSettings] = useState<HospitalSettings | null>(null);
  const [bookings, setBookings] = useState<BookingRecord[]>([]);
  const [activeDoctors, setActiveDoctors] = useState<DoctorRecord[]>([]);
  const [pendingFollowups, setPendingFollowups] = useState<FollowupCallTask[]>(
    []
  );
  const [loadingBookings, setLoadingBookings] = useState(true);
  const [retryingMongo, setRetryingMongo] = useState(false);
  const [selectedBooking, setSelectedBooking] = useState<BookingRecord | null>(
    null
  );
  const [health, setHealth] = useState<HealthStatus>({
    model: 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
    voice: 'hf_alpha',
    llmConfigured: true,
    mongoConnected: true,
    mongoError: null,
  });

  const fetchHealth = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return false;
      const data = (await res.json()) as {
        model?: string;
        voice?: string;
        llmConfigured?: boolean;
        mongoConnected?: boolean;
        mongoError?: string | null;
      };
      const connected = Boolean(data.mongoConnected);
      setHealth({
        model: data.model || 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
        voice: data.voice || 'hf_alpha',
        llmConfigured: Boolean(data.llmConfigured),
        mongoConnected: connected,
        mongoError: data.mongoError ?? null,
      });
      return connected;
    } catch {
      return false;
    }
  }, []);

  const fetchDeskData = useCallback(async () => {
    setLoadingBookings(true);
    try {
      const [settingsRes, bookingsRes, doctorsRes, followupsRes] =
        await Promise.all([
          fetch('/api/settings'),
          fetch('/api/bookings'),
          fetch('/api/doctors'),
          fetch('/api/followups/pending'),
        ]);

      if (settingsRes.ok) {
        const sData = (await settingsRes.json()) as {
          settings?: HospitalSettings;
        };
        if (sData.settings) setSettings(sData.settings);
      }

      if (bookingsRes.ok) {
        const bData = (await bookingsRes.json()) as {
          bookings?: BookingRecord[];
        };
        setBookings(bData.bookings ?? []);
      } else {
        setBookings([]);
      }

      if (doctorsRes.ok) {
        const dData = (await doctorsRes.json()) as { doctors?: DoctorRecord[] };
        setActiveDoctors(dData.doctors ?? []);
      }

      if (followupsRes.ok) {
        const fData = (await followupsRes.json()) as {
          followups?: FollowupCallTask[];
        };
        setPendingFollowups(fData.followups ?? []);
      }
    } catch (err) {
      console.error('Failed to load hospital desk data:', err);
    } finally {
      setLoadingBookings(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const connected = await fetchHealth();
      if (connected) {
        await fetchDeskData();
      } else {
        setLoadingBookings(false);
      }
    })();
  }, [fetchHealth, fetchDeskData]);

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
        await fetchDeskData();
      }
    } catch {
      await fetchHealth();
    } finally {
      setRetryingMongo(false);
    }
  }, [fetchDeskData, fetchHealth]);

  const handleBookingUpdated = useCallback(() => {
    void fetchDeskData();
  }, [fetchDeskData]);

  const voice = useVoiceCall({ onBookingUpdated: handleBookingUpdated });

  const handleStartCall = useCallback(() => {
    void voice.startCall({ mode: 'inbound' });
  }, [voice]);

  const handleRunFollowupTestCall = useCallback(
    (followupId: string) => {
      setActiveTab('desk');
      void voice.startCall({ mode: 'followup', followupId });
    },
    [voice]
  );

  const hospitalDisplayName =
    settings?.hospital_name?.trim() || 'Hospital Voice Receptionist';

  return (
    <div id="top" className="min-h-screen flex flex-col bg-slate-50">
      <TopBar activeTab={activeTab} onSelectTab={setActiveTab} />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6">
        <MongoStatusBanner
          mongoConnected={health.mongoConnected}
          mongoError={health.mongoError}
          retrying={retryingMongo}
          onRetry={() => void handleRetryMongo()}
        />

        {activeTab === 'desk' && (
          <>
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
              <div className="lg:col-span-7">
                <VoiceDeskPanel
                  phase={voice.phase}
                  errorMessage={voice.errorMessage}
                  isMuted={voice.isMuted}
                  callSeconds={voice.callSeconds}
                  inputLevel={voice.inputLevel}
                  transcript={voice.transcript}
                  modelName={health.model}
                  voiceName={health.voice}
                  llmConfigured={health.llmConfigured}
                  mongoConnected={health.mongoConnected}
                  activeCallMode={voice.sessionMeta?.mode ?? 'inbound'}
                  settings={settings}
                  activeDoctors={activeDoctors}
                  pendingFollowups={pendingFollowups}
                  onStartCall={handleStartCall}
                  onStartFollowupCall={(followupId) => {
                    void voice.startCall({ mode: 'followup', followupId });
                  }}
                  onEndCall={voice.endCall}
                  onToggleMute={voice.toggleMute}
                  onClearError={voice.clearError}
                  onOpenPortalSettings={() => setActiveTab('portal')}
                />
              </div>
              <div className="lg:col-span-5">
                <CollectedDetailsPanel
                  details={voice.details}
                  settings={settings}
                />
              </div>
            </div>

            <BookingsTable
              bookings={bookings}
              loading={loadingBookings}
              mongoConnected={health.mongoConnected}
              onRefresh={() => void fetchDeskData()}
              onSelectTranscript={setSelectedBooking}
            />
          </>
        )}

        {activeTab === 'portal' && (
          <AdminPortalView
            mongoConnected={health.mongoConnected}
            onSelectTranscript={setSelectedBooking}
            onRunFollowupTestCall={handleRunFollowupTestCall}
            onSettingsChanged={(updated) => {
              setSettings(updated);
              void fetchDeskData();
            }}
          />
        )}

        {activeTab === 'bookings' && (
          <BookingsTable
            bookings={bookings}
            loading={loadingBookings}
            mongoConnected={health.mongoConnected}
            onRefresh={() => void fetchDeskData()}
            onSelectTranscript={setSelectedBooking}
          />
        )}

        {activeTab === 'architecture' && <ArchitectureGuide />}
      </main>

      <TranscriptModal
        booking={selectedBooking}
        hospitalName={hospitalDisplayName}
        onClose={() => setSelectedBooking(null)}
      />
    </div>
  );
}
