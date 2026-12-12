import { useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, Moon, PhoneCall, ShieldCheck, Sun } from 'lucide-react';
import type { ThemeMode } from '../../hooks/useTheme';
import { BrandWaveformEmblem } from './GlassPrimitives';

export interface PortalAuthSession {
  token: string;
  rememberMe: boolean;
}

interface AdminLoginScreenProps {
  mongoConnected: boolean;
  hospitalName: string;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: (session: PortalAuthSession) => void;
  onOpenVoiceTest?: () => void;
}

interface AuthStatusResponse {
  mongoConnected: boolean;
  configured: boolean;
  source: 'env' | 'database' | 'none';
}

export function AdminLoginScreen({
  mongoConnected,
  hospitalName,
  theme,
  onToggleTheme,
  onAuthenticated,
  onOpenVoiceTest,
}: AdminLoginScreenProps) {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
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
        if (active && data) setStatus(data);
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
      setError('MongoDB must be connected before signing in to the admin portal.');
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
        body: JSON.stringify({ passcode: passcode.trim() }),
      });
      const data = (await res.json()) as { token?: string; error?: string };

      if (!res.ok || !data.token) {
        setError(data.error || 'Incorrect admin passcode. Please try again.');
        return;
      }

      onAuthenticated({ token: data.token, rememberMe });
    } catch {
      setError('Could not reach the server. Verify the app server is running.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen liquid-canvas flex flex-col justify-between p-4 sm:p-6">
      {/* Top utility bar (theme toggle + inbound test call shortcut) */}
      <header className="max-w-6xl w-full mx-auto flex items-center justify-between gap-4">
        <div className="text-sm font-display font-semibold tracking-tight text-slate-900 dark:text-white truncate">
          {hospitalName || 'Hospital Voice Admin'}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {onOpenVoiceTest && (
            <button
              type="button"
              onClick={onOpenVoiceTest}
              className="btn-secondary-glass inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium whitespace-nowrap"
            >
              <PhoneCall className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Voice Test Desk</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={
              theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
            }
            className="btn-secondary-glass inline-flex items-center justify-center w-9 h-9 rounded-xl"
          >
            {theme === 'dark' ? (
              <Sun className="w-4 h-4 text-amber-300" aria-hidden="true" />
            ) : (
              <Moon className="w-4 h-4 text-slate-700" aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      {/* Centered Liquid Glass Login Card */}
      <main className="flex-1 flex items-center justify-center py-8">
        <section
          aria-label="Admin Portal Sign In"
          className="glass-panel w-full max-w-[440px] rounded-3xl p-7 sm:p-9"
        >
          <div className="flex flex-col items-center text-center">
            <BrandWaveformEmblem size="lg" />
            <h1 className="mt-5 text-2xl sm:text-[28px] font-bold tracking-tight text-slate-950 dark:text-white text-balance">
              {isFirstRunSetup ? 'Set Up Admin Access' : 'Welcome Back!'}
            </h1>
            <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
              {isFirstRunSetup
                ? 'Create your admin passcode stored securely in MongoDB'
                : 'Sign in to your admin account'}
            </p>
          </div>

          {loadingStatus ? (
            <div className="mt-7 space-y-3" aria-busy="true">
              <div className="h-11 rounded-xl bg-slate-900/5 dark:bg-white/5 animate-pulse" />
              <div className="h-11 rounded-full bg-slate-900/5 dark:bg-white/5 animate-pulse" />
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="mt-7 space-y-5">
              <div>
                <label
                  htmlFor="admin-passcode-input"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-2"
                >
                  {isFirstRunSetup ? 'Create Admin Passcode' : 'Admin Passcode'}
                </label>
                <div className="relative">
                  <input
                    id="admin-passcode-input"
                    type={showPasscode ? 'text' : 'password'}
                    autoComplete={
                      isFirstRunSetup ? 'new-password' : 'current-password'
                    }
                    value={passcode}
                    onChange={(e) => setPasscode(e.target.value)}
                    disabled={!mongoConnected || submitting}
                    placeholder={
                      isFirstRunSetup
                        ? 'Choose at least 4 characters'
                        : 'Enter admin passcode'
                    }
                    className="glass-input w-full rounded-xl pl-4 pr-11 py-3 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPasscode((v) => !v)}
                    aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white transition-colors"
                  >
                    {showPasscode ? (
                      <EyeOff className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <Eye className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {isFirstRunSetup && (
                <div>
                  <label
                    htmlFor="admin-passcode-confirm"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-2"
                  >
                    Confirm Passcode
                  </label>
                  <input
                    id="admin-passcode-confirm"
                    type={showPasscode ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPasscode}
                    onChange={(e) => setConfirmPasscode(e.target.value)}
                    disabled={!mongoConnected || submitting}
                    placeholder="Re-enter admin passcode"
                    className="glass-input w-full rounded-xl px-4 py-3 text-sm"
                  />
                </div>
              )}

              <div className="flex items-center justify-between gap-2 text-xs">
                <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 dark:border-white/25 accent-violet-600"
                  />
                  <span>Remember me</span>
                </label>

                {status?.source === 'env' && (
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                    ADMIN_PASSCODE (.env)
                  </span>
                )}
              </div>

              {!mongoConnected && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-amber-500/12 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200"
                >
                  MongoDB is currently disconnected. Reconnect the database before signing in.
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

              <button
                type="submit"
                disabled={!mongoConnected || submitting}
                className="btn-primary-glass w-full py-3.5 px-6 rounded-full text-sm font-semibold tracking-wide"
              >
                {submitting
                  ? isFirstRunSetup
                    ? 'Saving Passcode...'
                    : 'Signing In...'
                  : isFirstRunSetup
                    ? 'Create Passcode & Sign In'
                    : 'Sign In'}
              </button>
            </form>
          )}

          <div className="mt-6 pt-4 border-t border-slate-900/8 dark:border-white/8 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            {isFirstRunSetup ? (
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <Lock className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" aria-hidden="true" />
            )}
            <span>Secure &amp; Protected</span>
          </div>
        </section>
      </main>

      <footer className="text-center text-xs text-slate-500 dark:text-slate-500">
        Inbound AI Voice Receptionist · Admin Console
      </footer>
    </div>
  );
}
