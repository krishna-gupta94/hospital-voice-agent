import { useEffect, useState, type FormEvent } from 'react';
import {
  Building2,
  CalendarX2,
  Cpu,
  Database,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Trash2,
  Volume2,
} from 'lucide-react';
import type {
  ClosedDayEntry,
  DoctorRecord,
  HospitalSettings,
} from '../../../shared/types';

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
  const [activeTab, setActiveTab] = useState<
    'hospital' | 'safety' | 'whatsapp' | 'system'
  >('hospital');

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

  // WhatsApp & Review & Coupon settings
  const [hospitalAddress, setHospitalAddress] = useState(
    settings.hospitalAddress || settings.address || ''
  );
  const [googleReviewLink, setGoogleReviewLink] = useState(
    settings.googleReviewLink || ''
  );
  const [waConfirmEnabled, setWaConfirmEnabled] = useState(
    settings.whatsappConfirmationEnabled ?? true
  );
  const [waReminderEnabled, setWaReminderEnabled] = useState(
    settings.whatsappReminderEnabled ?? true
  );
  const [waReviewEnabled, setWaReviewEnabled] = useState(
    settings.whatsappReviewEnabled ?? true
  );
  const [waDoctorNoticeEnabled, setWaDoctorNoticeEnabled] = useState(
    settings.whatsappDoctorNoticeEnabled ?? true
  );
  const [reminderHoursBefore, setReminderHoursBefore] = useState(
    String(settings.reminderHoursBefore ?? 2)
  );
  const [reviewDelayMinutes, setReviewDelayMinutes] = useState(
    String(settings.reviewDelayMinutes ?? 60)
  );
  const [returnCouponEnabled, setReturnCouponEnabled] = useState(
    settings.returnCouponEnabled ?? false
  );
  const [returnCouponPercent, setReturnCouponPercent] = useState(
    String(settings.returnCouponPercent ?? 5)
  );
  const [returnCouponValidityDays, setReturnCouponValidityDays] = useState(
    String(settings.returnCouponValidityDays ?? 90)
  );
  // Location help settings (Prompt 3)
  const [hospitalLandmark, setHospitalLandmark] = useState(
    settings.hospitalLandmark || ''
  );
  const [hospitalLatitude, setHospitalLatitude] = useState(
    settings.hospitalLatitude !== null && settings.hospitalLatitude !== undefined
      ? String(settings.hospitalLatitude)
      : ''
  );
  const [hospitalLongitude, setHospitalLongitude] = useState(
    settings.hospitalLongitude !== null && settings.hospitalLongitude !== undefined
      ? String(settings.hospitalLongitude)
      : ''
  );
  const [googleMapsLink, setGoogleMapsLink] = useState(
    settings.googleMapsLink || ''
  );
  const [waLocationEnabled, setWaLocationEnabled] = useState(
    settings.whatsappLocationEnabled ?? true
  );

  // Emergency & Closed-Day Guard settings (Prompt 2)
  const [emergencyNumber, setEmergencyNumber] = useState(
    settings.emergencyNumber || ''
  );
  const [closedDays, setClosedDays] = useState<ClosedDayEntry[]>(
    Array.isArray(settings.closedDays) ? settings.closedDays : []
  );
  const [newClosedDate, setNewClosedDate] = useState('');
  const [newClosedDoctorCode, setNewClosedDoctorCode] = useState('');
  const [newClosedReason, setNewClosedReason] = useState('');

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
    setHospitalAddress(settings.hospitalAddress || settings.address || '');
    setGoogleReviewLink(settings.googleReviewLink || '');
    setWaConfirmEnabled(settings.whatsappConfirmationEnabled ?? true);
    setWaReminderEnabled(settings.whatsappReminderEnabled ?? true);
    setWaReviewEnabled(settings.whatsappReviewEnabled ?? true);
    setWaDoctorNoticeEnabled(settings.whatsappDoctorNoticeEnabled ?? true);
    setReminderHoursBefore(String(settings.reminderHoursBefore ?? 2));
    setReviewDelayMinutes(String(settings.reviewDelayMinutes ?? 60));
    setReturnCouponEnabled(settings.returnCouponEnabled ?? false);
    setReturnCouponPercent(String(settings.returnCouponPercent ?? 5));
    setReturnCouponValidityDays(String(settings.returnCouponValidityDays ?? 90));
    setHospitalLandmark(settings.hospitalLandmark || '');
    setHospitalLatitude(
      settings.hospitalLatitude !== null && settings.hospitalLatitude !== undefined
        ? String(settings.hospitalLatitude)
        : ''
    );
    setHospitalLongitude(
      settings.hospitalLongitude !== null && settings.hospitalLongitude !== undefined
        ? String(settings.hospitalLongitude)
        : ''
    );
    setGoogleMapsLink(settings.googleMapsLink || '');
    setWaLocationEnabled(settings.whatsappLocationEnabled ?? true);
    setEmergencyNumber(settings.emergencyNumber || '');
    setClosedDays(Array.isArray(settings.closedDays) ? settings.closedDays : []);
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

  async function handleSaveWhatsApp(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSavedNotice(null);
    setSaving(true);
    try {
      const res = await fetch('/api/portal/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          hospitalAddress: hospitalAddress.trim(),
          googleReviewLink: googleReviewLink.trim(),
          whatsappConfirmationEnabled: waConfirmEnabled,
          whatsappReminderEnabled: waReminderEnabled,
          whatsappReviewEnabled: waReviewEnabled,
          whatsappDoctorNoticeEnabled: waDoctorNoticeEnabled,
          reminderHoursBefore: Number(reminderHoursBefore) || 2,
          reviewDelayMinutes: Number(reviewDelayMinutes) || 60,
          returnCouponEnabled,
          returnCouponPercent: Number(returnCouponPercent) || 5,
          returnCouponValidityDays: Number(returnCouponValidityDays) || 90,
          hospitalLandmark: hospitalLandmark.trim(),
          hospitalLatitude:
            hospitalLatitude.trim() === '' ? null : Number(hospitalLatitude.trim()),
          hospitalLongitude:
            hospitalLongitude.trim() === '' ? null : Number(hospitalLongitude.trim()),
          googleMapsLink: googleMapsLink.trim(),
          whatsappLocationEnabled: waLocationEnabled,
        }),
      });
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        error?: string;
      };
      if (!res.ok || !data.settings) {
        setError(data.error || 'Failed to save WhatsApp settings.');
        return;
      }
      onSettingsUpdated(data.settings);
      setSavedNotice('WhatsApp & Coupon settings saved and active immediately (no restart needed).');
      onNotify('WhatsApp & Coupon settings saved.');
    } catch {
      setError('Network error while saving WhatsApp settings.');
    } finally {
      setSaving(false);
    }
  }

  async function persistSafetySettings(
    nextEmergencyNumber: string,
    nextClosedDays: ClosedDayEntry[],
    successMsg: string
  ) {
    setError(null);
    setSavedNotice(null);
    setSaving(true);
    try {
      const res = await fetch('/api/portal/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          emergencyNumber: nextEmergencyNumber.trim(),
          closedDays: nextClosedDays,
        }),
      });
      const data = (await res.json()) as {
        settings?: HospitalSettings;
        error?: string;
      };
      if (!res.ok || !data.settings) {
        setError(data.error || 'Failed to save emergency / closed-day settings.');
        return;
      }
      onSettingsUpdated(data.settings);
      setClosedDays(Array.isArray(data.settings.closedDays) ? data.settings.closedDays : []);
      setEmergencyNumber(data.settings.emergencyNumber || '');
      setSavedNotice(successMsg);
      onNotify(successMsg);
    } catch {
      setError('Network error while saving settings.');
    } finally {
      setSaving(false);
    }
  }

  async function handleAddClosedDay(e: FormEvent) {
    e.preventDefault();
    const dateVal = newClosedDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) {
      setError('Please pick a valid closed date.');
      return;
    }
    const entry: ClosedDayEntry = {
      date: dateVal,
      ...(newClosedDoctorCode.trim() ? { doctorCode: newClosedDoctorCode.trim() } : {}),
      ...(newClosedReason.trim() ? { reason: newClosedReason.trim() } : {}),
    };
    const next = [...closedDays, entry];
    await persistSafetySettings(
      emergencyNumber,
      next,
      'Closed day saved — active immediately on the very next call.'
    );
    setNewClosedDate('');
    setNewClosedDoctorCode('');
    setNewClosedReason('');
  }

  async function handleRemoveClosedDay(target: ClosedDayEntry) {
    const next = closedDays.filter(
      (c) =>
        !(
          c.date === target.date &&
          (c.doctorCode || '') === (target.doctorCode || '')
        )
    );
    await persistSafetySettings(
      emergencyNumber,
      next,
      'Closed day removed — active immediately on the very next call.'
    );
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
          aria-selected={activeTab === 'safety'}
          onClick={() => setActiveTab('safety')}
          className={`px-4 py-2 rounded-2xl text-xs font-semibold transition-all whitespace-nowrap ${
            activeTab === 'safety'
              ? 'btn-primary-glass text-white'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
          }`}
        >
          Emergency &amp; Closed Days
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'whatsapp'}
          onClick={() => setActiveTab('whatsapp')}
          className={`px-4 py-2 rounded-2xl text-xs font-semibold transition-all whitespace-nowrap ${
            activeTab === 'whatsapp'
              ? 'btn-primary-glass text-white'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
          }`}
        >
          WhatsApp &amp; Coupons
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

      {activeTab === 'safety' ? (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          {/* Emergency Contact Card */}
          <section
            aria-label="Emergency Contact Settings"
            className="glass-panel rounded-[22px] p-5 sm:p-6 xl:col-span-5 space-y-4"
          >
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-red-500/15 border border-red-500/30 flex items-center justify-center text-red-600 dark:text-red-300">
                <ShieldAlert className="w-4 h-4" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                  Emergency Contact
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Spoken immediately when an emergency is detected on a call.
                </p>
              </div>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void persistSafetySettings(
                  emergencyNumber,
                  closedDays,
                  'Emergency number saved — active immediately on the next call.'
                );
              }}
              className="space-y-3.5"
            >
              <div>
                <label
                  htmlFor="settings-emergency-number"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Hospital Emergency / Ambulance Number
                </label>
                <input
                  id="settings-emergency-number"
                  type="tel"
                  value={emergencyNumber}
                  onChange={(e) => setEmergencyNumber(e.target.value)}
                  placeholder="9876543210"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>
              <button
                type="submit"
                disabled={saving}
                className="btn-primary-glass inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold"
              >
                <Save className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{saving ? 'Saving...' : 'Save Emergency Number'}</span>
              </button>
            </form>

            <div className="glass-subsurface rounded-xl p-3.5 text-[11px] text-slate-600 dark:text-slate-300 space-y-1">
              <div className="font-semibold text-slate-800 dark:text-slate-100">
                Emergency call rule
              </div>
              <p>
                When a caller describes a life-threatening situation, booking stops
                immediately, the agent advises calling <strong>108</strong> or coming
                without delay, and repeats this emergency number slowly digit by digit.
                No medical advice is ever given.
              </p>
            </div>
          </section>

          {/* Closed Days & Doctor Leave Card */}
          <section
            aria-label="Closed Days and Doctor Leave"
            className="glass-panel rounded-[22px] p-5 sm:p-6 xl:col-span-7 space-y-4"
          >
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-300">
                <CalendarX2 className="w-4 h-4" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                  Closed Days &amp; Doctor Leave
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Takes effect on the very next call without restarting. Existing
                  appointments are flagged, never auto-cancelled.
                </p>
              </div>
            </div>

            <form
              onSubmit={handleAddClosedDay}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end"
            >
              <div className="sm:col-span-3">
                <label
                  htmlFor="closed-day-date"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Date
                </label>
                <input
                  id="closed-day-date"
                  type="date"
                  required
                  value={newClosedDate}
                  onChange={(e) => setNewClosedDate(e.target.value)}
                  className="glass-input w-full rounded-xl px-3 py-2 text-xs font-mono"
                />
              </div>

              <div className="sm:col-span-4">
                <label
                  htmlFor="closed-day-doctor"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Scope (Doctor Optional)
                </label>
                <select
                  id="closed-day-doctor"
                  value={newClosedDoctorCode}
                  onChange={(e) => setNewClosedDoctorCode(e.target.value)}
                  className="glass-input w-full rounded-xl px-3 py-2 text-xs"
                >
                  <option value="">Whole Hospital Closed</option>
                  {doctors.map((d) => (
                    <option key={d.id} value={d.code || ''}>
                      {d.doctor_name} {d.code ? `(${d.code})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-3">
                <label
                  htmlFor="closed-day-reason"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1"
                >
                  Reason (Optional)
                </label>
                <input
                  id="closed-day-reason"
                  type="text"
                  value={newClosedReason}
                  onChange={(e) => setNewClosedReason(e.target.value)}
                  placeholder="Holiday / Leave"
                  className="glass-input w-full rounded-xl px-3 py-2 text-xs"
                />
              </div>

              <div className="sm:col-span-2">
                <button
                  type="submit"
                  disabled={saving}
                  className="btn-primary-glass w-full inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl text-xs font-semibold"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Add</span>
                </button>
              </div>
            </form>

            {closedDays.length === 0 ? (
              <div className="glass-subsurface rounded-xl p-4 text-xs text-slate-500 dark:text-slate-400 text-center">
                No closed days or doctor leave entries configured.
              </div>
            ) : (
              <div className="divide-y divide-slate-900/8 dark:divide-white/8 rounded-xl glass-subsurface overflow-hidden">
                {closedDays.map((entry) => {
                  const matchedDoc = entry.doctorCode
                    ? doctors.find((d) => d.code === entry.doctorCode)
                    : null;
                  return (
                    <div
                      key={`${entry.date}-${entry.doctorCode || 'hospital'}`}
                      className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-semibold text-slate-950 dark:text-white">
                            {entry.date}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                              entry.doctorCode
                                ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30'
                                : 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30'
                            }`}
                          >
                            {entry.doctorCode
                              ? `${matchedDoc?.doctor_name || `Doctor ${entry.doctorCode}`} On Leave`
                              : 'Whole Hospital Closed'}
                          </span>
                        </div>
                        {entry.reason && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                            {entry.reason}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleRemoveClosedDay(entry)}
                        aria-label={`Remove closed day ${entry.date}`}
                        className="p-1.5 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-500/15 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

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
          </section>
        </div>
      ) : activeTab === 'whatsapp' ? (
        <section
          aria-label="WhatsApp and Coupon Settings"
          className="glass-panel rounded-[22px] p-5 sm:p-6 max-w-3xl"
        >
          <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
            WhatsApp Notifications, Reviews &amp; Return Coupons
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Changes apply immediately without restarting the server. Sending
            requires Meta credentials in <span className="font-mono">.env</span>{' '}
            and approved WhatsApp templates.
          </p>

          <form onSubmit={handleSaveWhatsApp} className="mt-5 space-y-5">
            <div className="space-y-3.5">
              <div>
                <label
                  htmlFor="wa-hospital-address"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Hospital Address Line (used in confirmation messages)
                </label>
                <input
                  id="wa-hospital-address"
                  type="text"
                  value={hospitalAddress}
                  onChange={(e) => setHospitalAddress(e.target.value)}
                  placeholder="Civil Lines, Bareilly"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="wa-review-link"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Google Review Link (https:// only; leave blank to skip review requests)
                </label>
                <input
                  id="wa-review-link"
                  type="url"
                  value={googleReviewLink}
                  onChange={(e) => setGoogleReviewLink(e.target.value)}
                  placeholder="https://g.page/r/.../review"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>

              <div>
                <label
                  htmlFor="wa-hospital-landmark"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Hospital Landmark (spoken orally by the voice agent)
                </label>
                <input
                  id="wa-hospital-landmark"
                  type="text"
                  value={hospitalLandmark}
                  onChange={(e) => setHospitalLandmark(e.target.value)}
                  placeholder="Near Civil Hospital Gate / Metro Station"
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="wa-hospital-lat"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Hospital Latitude (for WhatsApp pin)
                  </label>
                  <input
                    id="wa-hospital-lat"
                    type="number"
                    step="any"
                    min={-90}
                    max={90}
                    value={hospitalLatitude}
                    onChange={(e) => setHospitalLatitude(e.target.value)}
                    placeholder="28.3670"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>
                <div>
                  <label
                    htmlFor="wa-hospital-lng"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Hospital Longitude (for WhatsApp pin)
                  </label>
                  <input
                    id="wa-hospital-lng"
                    type="number"
                    step="any"
                    min={-180}
                    max={180}
                    value={hospitalLongitude}
                    onChange={(e) => setHospitalLongitude(e.target.value)}
                    placeholder="79.4304"
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="wa-google-maps-link"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Google Maps Share Link (https:// only; sent as text in location message)
                </label>
                <input
                  id="wa-google-maps-link"
                  type="url"
                  value={googleMapsLink}
                  onChange={(e) => setGoogleMapsLink(e.target.value)}
                  placeholder="https://maps.app.goo.gl/..."
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                {
                  id: 'wa-toggle-confirm',
                  label: 'Booking Confirmation',
                  checked: waConfirmEnabled,
                  onChange: setWaConfirmEnabled,
                },
                {
                  id: 'wa-toggle-reminder',
                  label: 'Appointment Reminder + Buttons',
                  checked: waReminderEnabled,
                  onChange: setWaReminderEnabled,
                },
                {
                  id: 'wa-toggle-review',
                  label: 'Post-Visit Google Review Request',
                  checked: waReviewEnabled,
                  onChange: setWaReviewEnabled,
                },
                {
                  id: 'wa-toggle-doctor',
                  label: 'Doctor Late / Absent Notices',
                  checked: waDoctorNoticeEnabled,
                  onChange: setWaDoctorNoticeEnabled,
                },
                {
                  id: 'wa-toggle-location',
                  label: 'In-Call WhatsApp Location Help',
                  checked: waLocationEnabled,
                  onChange: setWaLocationEnabled,
                },
              ].map((t) => (
                <label
                  key={t.id}
                  htmlFor={t.id}
                  className="glass-subsurface rounded-xl px-3.5 py-3 flex items-center justify-between gap-3 cursor-pointer text-xs font-medium text-slate-800 dark:text-slate-200"
                >
                  <span>{t.label}</span>
                  <input
                    id={t.id}
                    type="checkbox"
                    checked={t.checked}
                    onChange={(e) => t.onChange(e.target.checked)}
                    className="h-4 w-4 accent-violet-600"
                  />
                </label>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="wa-reminder-hours"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Reminder Hours Before Appointment
                </label>
                <input
                  id="wa-reminder-hours"
                  type="number"
                  min={1}
                  max={48}
                  value={reminderHoursBefore}
                  onChange={(e) => setReminderHoursBefore(e.target.value)}
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>

              <div>
                <label
                  htmlFor="wa-review-delay"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                >
                  Post-Visit Review Delay (minutes)
                </label>
                <input
                  id="wa-review-delay"
                  type="number"
                  min={1}
                  max={1440}
                  value={reviewDelayMinutes}
                  onChange={(e) => setReviewDelayMinutes(e.target.value)}
                  className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                />
              </div>
            </div>

            <div className="pt-3 border-t border-slate-900/8 dark:border-white/8 space-y-3.5">
              <label
                htmlFor="wa-coupon-enabled"
                className="glass-subsurface rounded-xl px-3.5 py-3 flex items-center justify-between gap-3 cursor-pointer"
              >
                <div>
                  <div className="text-xs font-semibold text-slate-900 dark:text-white">
                    Return-Visit Discount Coupon (Separate Marketing Message)
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Off by default. Completely separate from Google review requests.
                  </div>
                </div>
                <input
                  id="wa-coupon-enabled"
                  type="checkbox"
                  checked={returnCouponEnabled}
                  onChange={(e) => setReturnCouponEnabled(e.target.checked)}
                  className="h-4 w-4 accent-violet-600 shrink-0"
                />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="wa-coupon-percent"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Return Coupon Discount (%)
                  </label>
                  <input
                    id="wa-coupon-percent"
                    type="number"
                    min={1}
                    max={50}
                    value={returnCouponPercent}
                    onChange={(e) => setReturnCouponPercent(e.target.value)}
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>
                <div>
                  <label
                    htmlFor="wa-coupon-days"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5"
                  >
                    Coupon Validity (days)
                  </label>
                  <input
                    id="wa-coupon-days"
                    type="number"
                    min={1}
                    max={365}
                    value={returnCouponValidityDays}
                    onChange={(e) => setReturnCouponValidityDays(e.target.value)}
                    className="glass-input w-full rounded-xl px-3.5 py-2.5 text-sm font-mono"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="btn-primary-glass inline-flex items-center gap-2 px-6 py-2.5 rounded-xl text-xs font-semibold"
              >
                <Save className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{saving ? 'Saving...' : 'Save WhatsApp Settings'}</span>
              </button>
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
      ) : activeTab === 'hospital' ? (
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
