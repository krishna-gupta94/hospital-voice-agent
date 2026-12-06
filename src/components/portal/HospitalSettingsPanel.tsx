import { useEffect, useState, type FormEvent } from 'react';
import { Save } from 'lucide-react';
import type { HospitalSettings } from '../../../shared/types';

interface HospitalSettingsPanelProps {
  token: string;
  settings: HospitalSettings;
  onSettingsUpdated: (settings: HospitalSettings) => void;
}

export function HospitalSettingsPanel({
  token,
  settings,
  onSettingsUpdated,
}: HospitalSettingsPanelProps) {
  const [hospitalName, setHospitalName] = useState(settings.hospital_name);
  const [hospitalType, setHospitalType] = useState(
    settings.hospital_type || 'hospital'
  );
  const [timings, setTimings] = useState(settings.clinic_timings);
  const [address, setAddress] = useState(settings.address);
  const [callbackNumber, setCallbackNumber] = useState(
    settings.human_callback_number
  );
  const [servicesText, setServicesText] = useState(
    settings.services.join(', ')
  );
  const [defaultLanguage, setDefaultLanguage] = useState(
    settings.default_language || 'English'
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setHospitalName(settings.hospital_name);
    setHospitalType(settings.hospital_type || 'hospital');
    setTimings(settings.clinic_timings);
    setAddress(settings.address);
    setCallbackNumber(settings.human_callback_number);
    setServicesText(settings.services.join(', '));
    setDefaultLanguage(settings.default_language || 'English');
  }, [settings]);

  async function handleSubmit(e: FormEvent) {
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
          clinic_timings: timings.trim(),
          address: address.trim(),
          human_callback_number: callbackNumber.trim(),
          services,
          default_language: defaultLanguage.trim() || 'English',
        }),
      });

      const data = (await res.json()) as {
        settings?: HospitalSettings;
        error?: string;
      };

      if (!res.ok || !data.settings) {
        setError(data.error || 'Could not save hospital settings.');
        return;
      }

      onSettingsUpdated(data.settings);
      setSavedNotice(
        'Hospital settings saved to MongoDB. The voice agent will use these details on the very next call.'
      );
    } catch {
      setError('Network error while saving hospital settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      aria-label="Hospital Profile Settings"
      className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6"
    >
      <div className="mb-5">
        <h2 className="text-base font-semibold text-slate-900">
          Hospital Profile &amp; Voice Receptionist Identity
        </h2>
        <p className="mt-1 text-xs text-slate-600 leading-relaxed">
          Configure your hospital or clinic name, timings, address, callback
          phone, and services directly in MongoDB. The AI voice receptionist
          generates its live greeting and answers from these exact fields.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="settings-hospital-name"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Hospital / Clinic Name
            </label>
            <input
              id="settings-hospital-name"
              type="text"
              value={hospitalName}
              onChange={(e) => setHospitalName(e.target.value)}
              placeholder="Enter your hospital or clinic name"
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div>
            <label
              htmlFor="settings-hospital-type"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Facility Type
            </label>
            <input
              id="settings-hospital-type"
              type="text"
              value={hospitalType}
              onChange={(e) => setHospitalType(e.target.value)}
              placeholder="e.g. multispecialty hospital, clinic, eye center"
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div>
            <label
              htmlFor="settings-timings"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Hospital Timings
            </label>
            <input
              id="settings-timings"
              type="text"
              value={timings}
              onChange={(e) => setTimings(e.target.value)}
              placeholder="Mon - Sat, 9:00 AM - 8:00 PM"
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div>
            <label
              htmlFor="settings-callback"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Reception Callback Phone Number
            </label>
            <input
              id="settings-callback"
              type="tel"
              value={callbackNumber}
              onChange={(e) => setCallbackNumber(e.target.value)}
              placeholder="+91 98765 43210"
              className="w-full text-sm font-mono bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div className="md:col-span-2">
            <label
              htmlFor="settings-address"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Address
            </label>
            <input
              id="settings-address"
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Full hospital address"
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div className="md:col-span-2">
            <label
              htmlFor="settings-services"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Services Offered (comma-separated)
            </label>
            <textarea
              id="settings-services"
              rows={2}
              value={servicesText}
              onChange={(e) => setServicesText(e.target.value)}
              placeholder="General Consultation, Pediatrics, Orthopedics, Diagnostics"
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>

          <div>
            <label
              htmlFor="settings-language"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Default Greeting Language
            </label>
            <select
              id="settings-language"
              value={defaultLanguage}
              onChange={(e) => setDefaultLanguage(e.target.value)}
              className="w-full text-sm bg-white border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            >
              <option value="English">English (mirrors caller language)</option>
              <option value="Hindi">Hindi</option>
              <option value="Hinglish">Hinglish</option>
            </select>
          </div>
        </div>

        {savedNotice && (
          <p
            role="status"
            className="text-xs font-medium text-emerald-700"
          >
            {savedNotice}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs font-medium text-red-700">
            {error}
          </p>
        )}

        <div className="pt-2 flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-400 rounded-lg transition-colors"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Saving...' : 'Save Hospital Settings'}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
