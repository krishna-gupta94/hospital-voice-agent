import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  AudioWaveform,
  Bell,
  Building2,
  CalendarDays,
  Check,
  ClipboardList,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Pencil,
  PhoneCall,
  Settings,
  Stethoscope,
  Sun,
  UserX,
  X,
} from 'lucide-react';
import type { ThemeMode } from '../../hooks/useTheme';
import { BrandWaveformEmblem } from './GlassPrimitives';

export type PortalSection =
  | 'dashboard'
  | 'appointments'
  | 'live_calls'
  | 'doctors'
  | 'call_logs'
  | 'saved_bookings'
  | 'no_show'
  | 'whatsapp'
  | 'settings';

export interface NotificationItem {
  id: string;
  title: string;
  detail: string;
  time: string;
  tone: 'info' | 'warning' | 'error';
}

interface AdminShellProps {
  activeSection: PortalSection;
  onSelectSection: (section: PortalSection) => void;
  hospitalName: string;
  onRenameHospital: (newName: string) => Promise<boolean>;
  operational: boolean;
  operationalLabel: string;
  activeCallCount: number;
  notifications: NotificationItem[];
  onClearNotifications: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSignOut: () => void;
  children: ReactNode;
}

const NAV_ITEMS: {
  id: PortalSection;
  label: string;
  icon: typeof LayoutDashboard;
}[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'appointments', label: 'Appointments', icon: CalendarDays },
  { id: 'live_calls', label: 'Live Calls', icon: AudioWaveform },
  { id: 'doctors', label: 'Doctors', icon: Stethoscope },
  { id: 'call_logs', label: 'Call Logs', icon: PhoneCall },
  { id: 'saved_bookings', label: 'Saved Bookings', icon: ClipboardList },
  { id: 'no_show', label: 'No-Show List', icon: UserX },
  { id: 'whatsapp', label: 'WhatsApp & Coupons', icon: MessageSquare },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function AdminShell({
  activeSection,
  onSelectSection,
  hospitalName,
  onRenameHospital,
  operational,
  operationalLabel,
  activeCallCount,
  notifications,
  onClearNotifications,
  theme,
  onToggleTheme,
  onSignOut,
  children,
}: AdminShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(hospitalName);
  const [savingName, setSavingName] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [now, setNow] = useState(() => new Date());

  const notifRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraftName(hospitalName);
  }, [hospitalName]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!notifOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [notifOpen]);

  async function handleSaveHospitalName(e: FormEvent) {
    e.preventDefault();
    const trimmed = draftName.trim();
    if (!trimmed || trimmed === hospitalName) {
      setEditingName(false);
      setDraftName(hospitalName);
      return;
    }
    setSavingName(true);
    try {
      const ok = await onRenameHospital(trimmed);
      if (ok) setEditingName(false);
    } finally {
      setSavingName(false);
    }
  }

  const timeString = now.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  const dateString = now.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const handleNavClick = (section: PortalSection) => {
    onSelectSection(section);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen liquid-canvas flex">
      {/* Desktop Narrow Frosted Glass Sidebar */}
      <aside
        aria-label="Primary Navigation"
        className="hidden lg:flex flex-col items-center justify-between w-[76px] shrink-0 sticky top-0 h-screen py-4 px-2.5 z-30"
      >
        <div className="glass-panel w-full h-full rounded-[24px] py-4 flex flex-col items-center justify-between">
          <div className="flex flex-col items-center gap-5 w-full">
            <button
              type="button"
              onClick={() => handleNavClick('dashboard')}
              aria-label="Go to Dashboard Overview"
              className="rounded-full focus-visible:outline-2 focus-visible:outline-violet-500"
            >
              <BrandWaveformEmblem size="md" active={activeCallCount > 0} />
            </button>

            <nav className="flex flex-col items-center gap-2 w-full px-2">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeSection === item.id;
                const showLiveBadge =
                  item.id === 'live_calls' && activeCallCount > 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavClick(item.id)}
                    title={item.label}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={`relative w-11 h-11 rounded-2xl flex items-center justify-center transition-all duration-150 focus-visible:outline-2 focus-visible:outline-violet-500 ${
                      active
                        ? 'btn-primary-glass text-white'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white hover:bg-slate-900/6 dark:hover:bg-white/8'
                    }`}
                  >
                    <Icon className="w-[19px] h-[19px]" aria-hidden="true" />
                    {showLiveBadge && (
                      <span
                        className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-mono font-bold flex items-center justify-center"
                        aria-label={`${activeCallCount} live call`}
                      >
                        {activeCallCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          <button
            type="button"
            onClick={onSignOut}
            title="Sign Out"
            aria-label="Sign Out"
            className="w-11 h-11 rounded-2xl flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10 transition-colors focus-visible:outline-2 focus-visible:outline-red-500"
          >
            <LogOut className="w-[19px] h-[19px]" aria-hidden="true" />
          </button>
        </div>
      </aside>

      {/* Mobile Slide-Out Glass Drawer */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile Navigation"
        >
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-10 w-72 max-w-[82vw] h-full p-3">
            <div className="glass-panel-elevated h-full rounded-3xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-3 pb-4 border-b border-slate-900/10 dark:border-white/10">
                  <div className="flex items-center gap-3 min-w-0">
                    <BrandWaveformEmblem size="sm" active={activeCallCount > 0} />
                    <span className="font-display font-semibold text-sm text-slate-950 dark:text-white truncate">
                      {hospitalName || 'Hospital Admin'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileMenuOpen(false)}
                    aria-label="Close navigation menu"
                    className="p-2 rounded-xl text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
                  >
                    <X className="w-5 h-5" aria-hidden="true" />
                  </button>
                </div>

                <nav className="mt-4 space-y-1.5">
                  {NAV_ITEMS.map((item) => {
                    const Icon = item.icon;
                    const active = activeSection === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleNavClick(item.id)}
                        aria-current={active ? 'page' : undefined}
                        className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                          active
                            ? 'btn-primary-glass text-white'
                            : 'text-slate-700 dark:text-slate-300 hover:bg-slate-900/5 dark:hover:bg-white/8'
                        }`}
                      >
                        <span className="inline-flex items-center gap-3">
                          <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>{item.label}</span>
                        </span>
                        {item.id === 'live_calls' && activeCallCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded-md bg-red-500 text-white text-[10px] font-mono font-semibold">
                            {activeCallCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </nav>
              </div>

              <button
                type="button"
                onClick={onSignOut}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors"
              >
                <LogOut className="w-4 h-4" aria-hidden="true" />
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col px-3 sm:px-5 lg:pr-6 lg:pl-2 py-4 gap-4 max-w-[1540px] mx-auto w-full">
        {/* Top Frosted Glass Bar */}
        <header className="glass-panel rounded-[22px] px-4 sm:px-5 py-3 flex items-center justify-between gap-3 relative z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 rounded-xl text-slate-700 dark:text-slate-200 hover:bg-slate-900/5 dark:hover:bg-white/10"
            >
              <Menu className="w-5 h-5" aria-hidden="true" />
            </button>

            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-cyan-500/15 dark:bg-cyan-400/15 border border-cyan-500/30 text-cyan-700 dark:text-cyan-300"
              aria-hidden="true"
            >
              <Building2 className="w-4 h-4" />
            </div>

            {/* Inline Editable Hospital Name */}
            {editingName ? (
              <form
                onSubmit={handleSaveHospitalName}
                className="flex items-center gap-1.5 min-w-0"
              >
                <label htmlFor="topbar-hospital-name" className="sr-only">
                  Hospital Name
                </label>
                <input
                  id="topbar-hospital-name"
                  type="text"
                  autoFocus
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  disabled={savingName}
                  className="glass-input rounded-lg px-2.5 py-1 text-sm font-display font-semibold w-44 sm:w-64"
                />
                <button
                  type="submit"
                  disabled={savingName}
                  aria-label="Save hospital name"
                  className="p-1.5 rounded-lg bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/30 transition-colors"
                >
                  <Check className="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingName(false);
                    setDraftName(hospitalName);
                  }}
                  aria-label="Cancel hospital name edit"
                  className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </form>
            ) : (
              <div className="flex items-center gap-1.5 min-w-0 group">
                <h1 className="text-base sm:text-lg font-display font-semibold tracking-tight text-slate-950 dark:text-white truncate">
                  {hospitalName || 'Hospital Admin'}
                </h1>
                <button
                  type="button"
                  onClick={() => setEditingName(true)}
                  aria-label="Edit hospital name"
                  title="Edit hospital name"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-900/5 dark:hover:bg-white/10 transition-colors shrink-0"
                >
                  <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {/* Live Health Status Pill */}
            <div
              className={`hidden md:inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium border whitespace-nowrap ${
                operational
                  ? 'bg-emerald-500/12 border-emerald-500/28 text-emerald-700 dark:text-emerald-300'
                  : 'bg-amber-500/12 border-amber-500/30 text-amber-800 dark:text-amber-300'
              }`}
              data-testid="system-health-pill"
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  operational ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
              <span>{operationalLabel}</span>
            </div>

            {/* Real Notifications Bell */}
            <div className="relative" ref={notifRef}>
              <button
                type="button"
                onClick={() => setNotifOpen((v) => !v)}
                aria-label="Notifications"
                aria-expanded={notifOpen}
                className="relative w-9 h-9 rounded-xl btn-secondary-glass flex items-center justify-center"
              >
                <Bell className="w-4 h-4" aria-hidden="true" />
                {notifications.length > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-mono font-bold flex items-center justify-center">
                    {notifications.length > 9 ? '9+' : notifications.length}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div
                  role="region"
                  aria-label="Recent Notifications"
                  className="glass-panel-elevated absolute right-0 mt-2 w-80 max-w-[90vw] rounded-2xl p-3.5 z-50"
                >
                  <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-900/10 dark:border-white/10">
                    <span className="text-xs font-display font-semibold text-slate-900 dark:text-white">
                      Activity &amp; Alerts
                    </span>
                    {notifications.length > 0 && (
                      <button
                        type="button"
                        onClick={onClearNotifications}
                        className="text-[11px] font-medium text-violet-600 dark:text-violet-300 hover:underline"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                  <div className="mt-2 max-h-64 overflow-y-auto space-y-2">
                    {notifications.length === 0 ? (
                      <p className="py-5 text-center text-xs text-slate-500 dark:text-slate-400">
                        No alerts or new activity yet.
                      </p>
                    ) : (
                      notifications.map((n) => (
                        <div
                          key={n.id}
                          className="glass-subsurface rounded-xl p-2.5 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`font-semibold ${
                                n.tone === 'error'
                                  ? 'text-red-600 dark:text-red-300'
                                  : n.tone === 'warning'
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-slate-900 dark:text-white'
                              }`}
                            >
                              {n.title}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                              {n.time}
                            </span>
                          </div>
                          <p className="mt-0.5 text-slate-600 dark:text-slate-300 leading-relaxed">
                            {n.detail}
                          </p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Dark / Light Mode Toggle */}
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={
                theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
              }
              title={
                theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
              }
              className="w-9 h-9 rounded-xl btn-secondary-glass flex items-center justify-center"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4 text-amber-300" aria-hidden="true" />
              ) : (
                <Moon className="w-4 h-4 text-slate-700" aria-hidden="true" />
              )}
            </button>

            {/* Live Clock & Date */}
            <div className="hidden sm:flex flex-col items-end pl-2 border-l border-slate-900/10 dark:border-white/10 leading-tight">
              <span className="font-mono text-sm font-semibold text-slate-950 dark:text-white tabular-nums whitespace-nowrap">
                {timeString}
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                {dateString}
              </span>
            </div>
          </div>
        </header>

        {/* Main Active Screen */}
        <main className="flex-1 min-w-0">{children}</main>
      </div>
    </div>
  );
}
