import { useEffect, useState, type FormEvent } from 'react';
import {
  Building2,
  Cpu,
  Database,
  RefreshCw,
  Save,
  Volume2,
} from 'lucide-react';
import type { DoctorRecord, HospitalSettings } from '../../../shared/types';

export interface SystemHealthInfo {
  model: string;
  voice: string;
  geminiConfigured: boolean;
  mongoConnected: boolean;
  mongoError: string | null;
  inactivityTimeoutSeconds?: number;
  maxCallDurationSeconds?: number;
}

interface SettingsScreenProps {
  token: string;
  settings: HospitalSettings;
  doctors: DoctorRecord[];
  health: SystemHealthInfo;
  retryingMongo: boolean;
  onRetryMongo: () => Promise<void>;
  onSettingsUpdated: (settings: HospitalSettings) => void;
  onNotify: (msg: string, tone?: 'info' | 'warning' | 'error') => void;
}

export function SettingsScreen({
  token,
  settings,
  doctors,
  health,
  retryingMongo,
  onRetryMongo,
  onSettingsUpdated,
  onNotify,
}: SettingsScreenProps) {
  const [activeTab, setActiveTab] = useState<'hospital' | 'system'>('hospital');

  const [hospitalName, setHospitalName] = useState(settings.hospital_name);
  const [hospitalType, setHospitalType] = useState(
    settings.hospital_type || 'hospital'
  );
  const [address, setAddress] = useState(settings.address);
  const [callbackNumber, setCallbackNumber] = useState(
    settings.human_callback_number
  );
  const [clinicTimings, setClinicTimings] = useState(settings.clinic_timings);
  const [servicesText, setServicesText] = useState(
    settings.services.join(', ')
  );
  const [defaultLanguage, setDefaultLanguage] = useState(
    settings.default_language || 'Hindi'
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setHospitalName(settings.hospital_name);
    setHospitalType(settings.hospital_type || 'hospital');
    setAddress(settings.address);
    setCallbackNumber(settings.human_callback_number);
    setClinicTimings(settings.clinic_timings);
    setServicesText(settings.services.join(', '));
    setDefaultLanguage(settings.default_language || 'Hindi');
  }, [settings]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSavedNotice(null);
    setSaving(true);

    try {
      const services = servicesText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await fetch('/api/portal/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          hospital_name: hospitalName.trim(),
          hospital_type: hospitalType.trim() || 'hospital',
          address: address.trim(),
          human_callback_number: callbackNumber.trim(),
          clinic_timings: clinicTimings.trim(),
          services,
          default_language: defaultLanguage.trim() || 'Hindi',
        }),
      });
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        error?: string;
      };
      if (!res.ok || !data.settings) {
        setError(data.error || 'Failed to save hospital settings.');
        return;
      }
      onSettingsUpdated(data.settings);
      setSavedNotice(
        'Saved to MongoDB. The voice agent will speak these updated details on the next call.'
      );
      onNotify('Hospital settings saved.');
    } catch {
      setError('Network error while saving settings.');
    } finally {
      setSaving(false);
    }
  }

  const previewHospital = hospitalName.trim() || 'our hospital';
  const activeDoctorsCount = doctors.filter((d) => d.active).length;

  return (
    <div className="space-y-4">
      {/* Real Working Sub-Tabs Strip */}
      <div
        role="tablist"
        aria-label="Settings Sections"
        className="glass-panel rounded-[20px] p-1.5 inline-flex items-center gap-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'hospital'}
          onClick={() => setActiveTab('hospital')}
          className={`px-4 py-2 rounded-2xl text-xs font-semibold transition-all whitespace-nowrap ${
            activeTab === 'hospital'
              ? 'btn-primary-glass text-white'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
          }`}
        >
          Hospital Settings
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'system'}
          onClick={() => setActiveTab('system')}
          className={`px-4 py-2 rounded-2xl text-xs font-semibold transition-all whitespace-nowrap ${
            activeTab === 'system'
              ? 'btn-primary-glass text-white'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
          }`}
        >
          Voice Model &amp; System
        </button>
      </div>

      {activeTab === 'hospital' ? (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          {/* Left Card: Hospital Information Form */}
          <section
            aria-label="Hospital Information"
            className="glass-panel rounded-[22px] p-5 sm:p-6 xl:col-span-7"
          >
            <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
              Hospital Information
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Stored in MongoDB and read live by the voice receptionist for
              every incoming call.
            </p>

            <form onSubmit={handleSave} className="mt-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="settings-name"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Hospital Name
                  </label>
                  <input
                    id="settings-name"
                    type="text"
                    required
                    value={hospitalName}
                    onChange={(e) => setHospitalName(e.target.value)}
                    placeholder="Neeldev hospital"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="settings-type"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Facility Type
                  </label>
                  <input
                    id="settings-type"
                    type="text"
                    value={hospitalType}
                    onChange={(e) => setHospitalType(e.target.value)}
                    placeholder="Multispecialty Hospital"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="settings-address"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Address
                </label>
                <input
                  id="settings-address"
                  type="text"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Full clinic or hospital address"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="settings-phone"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Callback Phone Number
                  </label>
                  <input
                    id="settings-phone"
                    type="tel"
                    value={callbackNumber}
                    onChange={(e) => setCallbackNumber(e.target.value)}
                    placeholder="+91 98765 43210"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>

                <div>
                  <label
                    htmlFor="settings-timings"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Clinic Timings
                  </label>
                  <input
                    id="settings-timings"
                    type="text"
                    value={clinicTimings}
                    onChange={(e) => setClinicTimings(e.target.value)}
                    placeholder="Mon - Sat, 9:00 AM - 8:00 PM"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="settings-services"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Services Offered (comma-separated)
                </label>
                <textarea
                  id="settings-services"
                  rows={2}
                  value={servicesText}
                  onChange={(e) => setServicesText(e.target.value)}
                  placeholder="General Consultation, Orthopedics, Pediatrics"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
                <div>
                  <label
                    htmlFor="settings-lang"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Default Language
                  </label>
                  <select
                    id="settings-lang"
                    value={defaultLanguage}
                    onChange={(e) => setDefaultLanguage(e.target.value)}
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                  >
                    <option value="Hindi">Hindi (switches to English if caller speaks English)</option>
                    <option value="Hinglish">Hinglish</option>
                    <option value="English">English</option>
                  </select>
                </div>

                <div className="flex sm:justify-end">
                  <button
                    type="submit"
                    disabled={saving}
                    className="btn-primary-glass w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl text-xs font-semibold"
                  >
                    <Save className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{saving ? 'Saving...' : 'Save Changes'}</span>
                  </button>
                </div>
              </div>

              {savedNotice && (
                <div
                  role="status"
                  className="p-3 rounded-xl bg-emerald-500/12 border border-emerald-500/30 text-xs text-emerald-700 dark:text-emerald-300"
                >
                  {savedNotice}
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300"
                >
                  {error}
                </div>
              )}
            </form>
          </section>

          {/* Right Card: Hospital Identity & Opening Greeting Preview */}
          <aside
            aria-label="Hospital Voice Identity Preview"
            className="glass-panel rounded-[22px] p-5 sm:p-6 xl:col-span-5 space-y-5"
          >
            <div className="flex items-center gap-3">
              <div
                className="w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-700 dark:text-cyan-300 shrink-0"
                aria-hidden="true"
              >
                <Building2 className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <h3 className="text-base font-display font-semibold text-slate-950 dark:text-white truncate">
                  {previewHospital}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {activeDoctorsCount} active doctor
                  {activeDoctorsCount === 1 ? '' : 's'} synced live
                </p>
              </div>
            </div>

            <div className="glass-subsurface rounded-2xl p-4 space-y-2">
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-700 dark:text-cyan-300">
                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Opening Call Greeting (Live)</span>
              </div>
              <p className="text-sm leading-relaxed text-slate-900 dark:text-slate-100">
                &ldquo;नमस्ते, {previewHospital} में आपका स्वागत है। मैं अस्पताल
                की AI सहायक हूँ, और यह कॉल रिकॉर्ड हो सकती है। मैं आपकी क्या मदद
                कर सकती हूँ?&rdquo;
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Spoken once at call start. Never repeated later in the call.
              </p>
            </div>

            <div className="glass-subsurface rounded-2xl p-4 text-xs text-slate-600 dark:text-slate-400 space-y-1.5">
              <div className="font-medium text-slate-800 dark:text-slate-200">
                Hospital Logo Storage
              </div>
              <p className="leading-relaxed">
                Logo file uploads are not enabled in the current backend API
                schema. The portal displays your verified hospital emblem and
                live name from MongoDB.
              </p>
            </div>
          </aside>
        </div>
      ) : (
        /* Voice Model & System Diagnostics Tab (100% real values from /api/health) */
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <section className="glass-panel rounded-[22px] p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Cpu
                className="w-4 h-4 text-violet-600 dark:text-violet-300"
                aria-hidden="true"
              />
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Gemini Live Voice Engine
              </h2>
            </div>

            <dl className="space-y-3 text-xs sm:text-sm">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">Model</dt>
                <dd className="font-mono font-semibold text-slate-950 dark:text-white">
                  {health.model}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">Voice</dt>
                <dd className="font-mono font-semibold text-slate-950 dark:text-white">
                  {health.voice}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  Gemini API Key
                </dt>
                <dd
                  className={`font-medium ${
                    health.geminiConfigured
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-300'
                  }`}
                >
                  {health.geminiConfigured ? 'Configured' : 'Missing in .env'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  Call Mode
                </dt>
                <dd className="font-medium text-slate-950 dark:text-white">
                  Inbound Only
                </dd>
              </div>
              {typeof health.inactivityTimeoutSeconds === 'number' && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">
                    Inactivity Timeout
                  </dt>
                  <dd className="font-mono tabular-nums text-slate-950 dark:text-white">
                    {health.inactivityTimeoutSeconds}s
                  </dd>
                </div>
              )}
              {typeof health.maxCallDurationSeconds === 'number' && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 dark:text-slate-400">
                    Max Call Duration
                  </dt>
                  <dd className="font-mono tabular-nums text-slate-950 dark:text-white">
                    {Math.round(health.maxCallDurationSeconds / 60)} min
                  </dd>
                </div>
              )}
            </dl>
          </section>

          <section className="glass-panel rounded-[22px] p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Database
                className="w-4 h-4 text-cyan-600 dark:text-cyan-300"
                aria-hidden="true"
              />
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Database &amp; Telephony Endpoints
              </h2>
            </div>

            <dl className="space-y-3 text-xs sm:text-sm">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  MongoDB Status
                </dt>
                <dd
                  className={`font-semibold ${
                    health.mongoConnected
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {health.mongoConnected ? 'Connected' : 'Disconnected'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  Browser Voice WS
                </dt>
                <dd className="font-mono text-xs text-slate-900 dark:text-slate-200">
                  /ws/voice
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  Exotel Inbound WS
                </dt>
                <dd className="font-mono text-xs text-slate-900 dark:text-slate-200">
                  /ws/exotel
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500 dark:text-slate-400">
                  Admin Realtime Sync
                </dt>
                <dd className="font-mono text-xs text-slate-900 dark:text-slate-200">
                  /ws/portal
                </dd>
              </div>
            </dl>

            {health.mongoError && (
              <div className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300 font-mono break-all">
                {health.mongoError}
              </div>
            )}

            {!health.mongoConnected && (
              <button
                type="button"
                disabled={retryingMongo}
                onClick={() => void onRetryMongo()}
                className="btn-primary-glass inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${retryingMongo ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{retryingMongo ? 'Reconnecting...' : 'Reconnect MongoDB'}</span>
              </button>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
