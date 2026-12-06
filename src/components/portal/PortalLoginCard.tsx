import { useEffect, useState, type FormEvent } from 'react';
import { Lock, ShieldCheck } from 'lucide-react';

export interface PortalAuthSession {
  token: string;
}

interface PortalLoginCardProps {
  mongoConnected: boolean;
  onAuthenticated: (session: PortalAuthSession) => void;
}

interface AuthStatusResponse {
  mongoConnected: boolean;
  configured: boolean;
  source: 'env' | 'database' | 'none';
}

export function PortalLoginCard({
  mongoConnected,
  onAuthenticated,
}: PortalLoginCardProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [status, setStatus] = useState<AuthStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingStatus(true);
    fetch('/api/portal/auth/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: AuthStatusResponse | null) => {
        if (active && data) {
          setStatus(data);
        }
      })
      .catch(() => {
        if (active) {
          setStatus({
            mongoConnected: false,
            configured: false,
            source: 'none',
          });
        }
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });

    return () => {
      active = false;
    };
  }, [mongoConnected]);

  const isFirstRunSetup =
    status !== null && !status.configured && status.mongoConnected;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!mongoConnected) {
      setError('MongoDB must be connected before signing in to Admin Portal.');
      return;
    }

    if (passcode.trim().length < 4) {
      setError('Passcode must be at least 4 characters.');
      return;
    }

    if (isFirstRunSetup && passcode.trim() !== confirmPasscode.trim()) {
      setError('Passcodes do not match. Please enter the same passcode twice.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = isFirstRunSetup
        ? '/api/portal/auth/setup'
        : '/api/portal/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          passcode: passcode.trim(),
        }),
      });
      const data = (await res.json()) as {
        token?: string;
        error?: string;
      };

      if (!res.ok || !data.token) {
        setError(data.error || 'Authentication failed. Please try again.');
        return;
      }

      onAuthenticated({ token: data.token });
    } catch {
      setError('Could not reach the server. Verify localhost:3000 is running.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section
      aria-label="Admin Portal Sign In"
      className="max-w-lg mx-auto bg-white border border-slate-200 rounded-xl p-6 sm:p-8"
    >
      <div className="flex items-start gap-3">
        <div className="p-2 rounded-lg bg-slate-100 text-teal-800 shrink-0">
          {isFirstRunSetup ? (
            <ShieldCheck className="w-5 h-5" aria-hidden="true" />
          ) : (
            <Lock className="w-5 h-5" aria-hidden="true" />
          )}
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">
            {isFirstRunSetup
              ? 'Set Up Hospital Admin Portal'
              : 'Hospital Admin Portal Sign In'}
          </h1>
          <p className="mt-1 text-xs text-slate-600 leading-relaxed">
            {isFirstRunSetup
              ? 'Create your local admin passcode once. It is hashed with scrypt and stored in MongoDB.'
              : 'Sign in to manage hospital settings, today’s appointments, doctors directory, one-click no-show calls, and auto-call rules.'}
          </p>
        </div>
      </div>

      {loadingStatus ? (
        <div className="mt-6 space-y-3" aria-busy="true">
          <div className="h-10 bg-slate-100 rounded-lg animate-pulse" />
          <div className="h-10 bg-slate-100 rounded-lg animate-pulse" />
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="portal-passcode-input"
              className="block text-xs font-semibold text-slate-700 mb-1.5"
            >
              {isFirstRunSetup ? 'Create Admin Passcode' : 'Admin Passcode'}
            </label>
            <input
              id="portal-passcode-input"
              type="password"
              autoComplete={isFirstRunSetup ? 'new-password' : 'current-password'}
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              disabled={!mongoConnected || submitting}
              placeholder={
                isFirstRunSetup
                  ? 'Choose at least 4 characters'
                  : 'Enter your admin passcode'
              }
              className="w-full text-sm text-slate-900 bg-white border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700 disabled:bg-slate-100"
            />
          </div>

          {isFirstRunSetup && (
            <div>
              <label
                htmlFor="portal-passcode-confirm"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Confirm Passcode
              </label>
              <input
                id="portal-passcode-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                disabled={!mongoConnected || submitting}
                placeholder="Re-enter admin passcode"
                className="w-full text-sm text-slate-900 bg-white border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700 disabled:bg-slate-100"
              />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900"
            >
              {error}
            </div>
          )}

          {status?.source === 'env' && (
            <p className="text-xs text-slate-500">
              Using <code className="font-mono">ADMIN_PASSCODE</code> configured
              in server <code className="font-mono">.env</code>.
            </p>
          )}

          <button
            type="submit"
            disabled={!mongoConnected || submitting}
            className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700"
          >
            {submitting
              ? isFirstRunSetup
                ? 'Saving Passcode...'
                : 'Signing In...'
              : isFirstRunSetup
                ? 'Save Passcode & Open Portal'
                : 'Sign In to Admin Portal'}
          </button>
        </form>
      )}
    </section>
  );
}
