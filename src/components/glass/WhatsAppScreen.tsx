import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Ban,
  CheckCircle2,
  MessageSquare,
  RefreshCw,
  Search,
  Ticket,
} from 'lucide-react';
import type {
  CouponStatus,
  WhatsAppFlowType,
  WhatsAppMessageStatus,
} from '../../../shared/types';

interface MaskedWhatsAppMessage {
  id: string;
  appointmentId: string | null;
  phoneMasked: string;
  flowType: WhatsAppFlowType;
  templateName: string;
  status: WhatsAppMessageStatus;
  scheduledFor: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  error: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

interface MaskedOptOut {
  phoneMasked: string;
  source: 'whatsapp_stop' | 'voice_objection' | 'admin';
  reason: string | null;
  optedOutAt: string;
}

interface MaskedCoupon {
  code: string;
  phoneMasked: string;
  patientName?: string | null;
  appointmentId: string;
  percent: number;
  issuedAt: string;
  expiresAt: string;
  redeemedAt?: string | null;
  redeemedBy?: string | null;
  status?: CouponStatus;
}

interface WhatsAppScreenProps {
  token: string;
  onNotify: (msg: string, tone?: 'info' | 'warning' | 'error') => void;
}

const FLOW_LABELS: Record<WhatsAppFlowType, string> = {
  confirmation: 'Confirmation',
  reminder: 'Reminder',
  review: 'Review Request',
  coupon: 'Return Coupon',
  doctor_notice: 'Doctor Notice',
  location: 'Location Help',
};

const MSG_STATUS_STYLE: Record<WhatsAppMessageStatus, string> = {
  sent: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
  delivered:
    'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  read: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
  failed: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
  pending:
    'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  skipped:
    'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30',
  cancelled:
    'bg-slate-500/15 text-slate-600 dark:text-slate-400 border-slate-500/25',
};

const COUPON_STATUS_STYLE: Record<CouponStatus, string> = {
  active:
    'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  redeemed:
    'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
  expired: 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30',
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDateOnly(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function WhatsAppScreen({ token, onNotify }: WhatsAppScreenProps) {
  const [activeTab, setActiveTab] = useState<'logs' | 'coupons' | 'optouts'>(
    'logs'
  );
  const [configured, setConfigured] = useState<boolean>(true);
  const [messages, setMessages] = useState<MaskedWhatsAppMessage[]>([]);
  const [summary, setSummary] = useState({
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
  });
  const [optOuts, setOptOuts] = useState<MaskedOptOut[]>([]);
  const [coupons, setCoupons] = useState<MaskedCoupon[]>([]);
  const [flowFilter, setFlowFilter] = useState<'all' | WhatsAppFlowType>('all');
  const [loading, setLoading] = useState(false);

  // Coupon lookup & redeem state
  const [couponInput, setCouponInput] = useState('');
  const [lookedUpCoupon, setLookedUpCoupon] = useState<MaskedCoupon | null>(
    null
  );
  const [couponError, setCouponError] = useState<string | null>(null);
  const [redeeming, setRedeeming] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const flowParam =
        flowFilter === 'all' ? '' : `?flowType=${encodeURIComponent(flowFilter)}`;
      const [msgRes, optRes, cpnRes] = await Promise.all([
        fetch(`/api/portal/whatsapp/messages${flowParam}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch('/api/portal/whatsapp/opt-outs', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch('/api/portal/coupons', {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);

      if (msgRes.ok) {
        const data = (await msgRes.json()) as {
          configured?: boolean;
          messages?: MaskedWhatsAppMessage[];
          summary?: typeof summary;
        };
        setConfigured(Boolean(data.configured));
        setMessages(data.messages ?? []);
        if (data.summary) setSummary(data.summary);
      }
      if (optRes.ok) {
        const data = (await optRes.json()) as { optOuts?: MaskedOptOut[] };
        setOptOuts(data.optOuts ?? []);
      }
      if (cpnRes.ok) {
        const data = (await cpnRes.json()) as { coupons?: MaskedCoupon[] };
        setCoupons(data.coupons ?? []);
      }
    } catch {
      onNotify('Failed to refresh WhatsApp logs.', 'error');
    } finally {
      setLoading(false);
    }
  }, [token, flowFilter, onNotify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleLookupCoupon(e: FormEvent) {
    e.preventDefault();
    setCouponError(null);
    setLookedUpCoupon(null);
    const code = couponInput.trim().toUpperCase();
    if (!code) {
      setCouponError('Please enter a coupon code.');
      return;
    }
    try {
      const res = await fetch('/api/portal/coupons/lookup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ code }),
      });
      const data = (await res.json()) as {
        coupon?: MaskedCoupon;
        error?: string;
      };
      if (!res.ok || !data.coupon) {
        setCouponError(data.error || 'Coupon not found.');
        return;
      }
      setLookedUpCoupon(data.coupon);
    } catch {
      setCouponError('Network error while checking coupon.');
    }
  }

  async function handleRedeemCoupon(code: string) {
    setRedeeming(true);
    setCouponError(null);
    try {
      const res = await fetch('/api/portal/coupons/redeem', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ code, redeemedBy: 'admin' }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        coupon?: MaskedCoupon;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setCouponError(data.error || 'Could not redeem coupon.');
        if (data.coupon) setLookedUpCoupon(data.coupon);
        return;
      }
      if (data.coupon) setLookedUpCoupon(data.coupon);
      onNotify(`Coupon ${code} redeemed successfully.`);
      await loadAll();
    } catch {
      setCouponError('Network error while redeeming coupon.');
    } finally {
      setRedeeming(false);
    }
  }

  return (
    <div className="space-y-4">
      {!configured && (
        <div
          role="status"
          className="glass-panel rounded-[20px] px-4 py-3.5 border border-amber-500/35 bg-amber-500/10 text-xs text-amber-900 dark:text-amber-200 leading-relaxed"
        >
          WhatsApp Cloud API is currently disabled because{' '}
          <span className="font-mono">WHATSAPP_PHONE_NUMBER_ID</span>,{' '}
          <span className="font-mono">WHATSAPP_ACCESS_TOKEN</span>, or{' '}
          <span className="font-mono">WHATSAPP_VERIFY_TOKEN</span> is not set in{' '}
          <span className="font-mono">.env</span>. Templates also need Meta
          approval and a real WhatsApp Business number before live sending.
        </div>
      )}

      {/* Header tabs + refresh */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="WhatsApp Sections"
          className="glass-panel rounded-[20px] p-1.5 inline-flex items-center gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'logs'}
            onClick={() => setActiveTab('logs')}
            className={`px-4 py-2 rounded-2xl text-xs font-semibold inline-flex items-center gap-1.5 transition-all whitespace-nowrap ${
              activeTab === 'logs'
                ? 'btn-primary-glass text-white'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Message Log ({messages.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'coupons'}
            onClick={() => setActiveTab('coupons')}
            className={`px-4 py-2 rounded-2xl text-xs font-semibold inline-flex items-center gap-1.5 transition-all whitespace-nowrap ${
              activeTab === 'coupons'
                ? 'btn-primary-glass text-white'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
            }`}
          >
            <Ticket className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Return Coupons ({coupons.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'optouts'}
            onClick={() => setActiveTab('optouts')}
            className={`px-4 py-2 rounded-2xl text-xs font-semibold inline-flex items-center gap-1.5 transition-all whitespace-nowrap ${
              activeTab === 'optouts'
                ? 'btn-primary-glass text-white'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white'
            }`}
          >
            <Ban className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Opt-Outs ({optOuts.length})</span>
          </button>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => void loadAll()}
          className="btn-secondary-glass inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </button>
      </div>

      {activeTab === 'logs' && (
        <div className="space-y-4">
          {/* Status counts only — strictly NO costs */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Sent', value: summary.sent, cls: 'text-sky-600 dark:text-sky-300' },
              { label: 'Delivered', value: summary.delivered, cls: 'text-emerald-600 dark:text-emerald-300' },
              { label: 'Read', value: summary.read, cls: 'text-violet-600 dark:text-violet-300' },
              { label: 'Pending', value: summary.pending, cls: 'text-amber-600 dark:text-amber-300' },
              { label: 'Skipped', value: summary.skipped, cls: 'text-slate-600 dark:text-slate-300' },
              { label: 'Failed', value: summary.failed, cls: 'text-red-600 dark:text-red-300' },
            ].map((s) => (
              <div
                key={s.label}
                className="glass-panel rounded-[20px] px-4 py-3.5"
              >
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  {s.label}
                </div>
                <div className={`mt-1 text-2xl font-mono font-bold tabular-nums ${s.cls}`}>
                  {s.value}
                </div>
              </div>
            ))}
          </div>

          <section
            aria-label="WhatsApp Message Log"
            className="glass-panel rounded-[22px] overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                  WhatsApp Message Log
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Phone numbers are masked. Delivery status only.
                </p>
              </div>
              <select
                aria-label="Filter by WhatsApp flow type"
                value={flowFilter}
                onChange={(e) =>
                  setFlowFilter(e.target.value as 'all' | WhatsAppFlowType)
                }
                className="glass-input rounded-xl px-3 py-2 text-xs font-medium"
              >
                <option value="all">All Flows</option>
                <option value="confirmation">Confirmation</option>
                <option value="reminder">Reminder</option>
                <option value="review">Review Request</option>
                <option value="coupon">Return Coupon</option>
                <option value="doctor_notice">Doctor Notice</option>
                <option value="location">Location Help</option>
              </select>
            </div>

            <div className="overflow-x-auto">
              {messages.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                  No WhatsApp messages recorded yet.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-900/8 dark:border-white/8 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-3 font-medium">Flow</th>
                      <th className="px-4 py-3 font-medium">Phone</th>
                      <th className="px-4 py-3 font-medium">Appointment</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">Time</th>
                      <th className="px-4 py-3 font-medium">Note</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-900/6 dark:divide-white/6">
                    {messages.map((m) => (
                      <tr
                        key={m.id}
                        className="hover:bg-slate-900/3 dark:hover:bg-white/4"
                      >
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="font-semibold text-slate-900 dark:text-white">
                            {FLOW_LABELS[m.flowType] || m.flowType}
                          </div>
                          <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            {m.templateName}
                            {m.metadata?.followUp ? ' · follow-up' : ''}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-700 dark:text-slate-200 whitespace-nowrap">
                          {m.phoneMasked}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {m.appointmentId || '—'}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border capitalize ${MSG_STATUS_STYLE[m.status]}`}
                          >
                            {m.status}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {formatDateTime(
                            m.readAt ||
                              m.deliveredAt ||
                              m.sentAt ||
                              m.failedAt ||
                              m.scheduledFor ||
                              m.createdAt
                          )}
                        </td>
                        <td className="px-4 py-3 text-[11px] text-slate-500 dark:text-slate-400 max-w-[240px] truncate">
                          {m.error
                            ? m.error
                            : typeof m.metadata?.buttonReply === 'string'
                              ? `Reply: ${m.metadata.buttonReply}`
                              : m.status === 'pending' && m.scheduledFor
                                ? `Scheduled ${formatDateTime(m.scheduledFor)}`
                                : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'coupons' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
          {/* Redeem Box */}
          <section
            aria-label="Redeem Return Coupon"
            className="glass-panel rounded-[22px] p-5 xl:col-span-4 space-y-4"
          >
            <div>
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Redeem Coupon
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Look up a patient&apos;s return-visit discount code and redeem it
                once.
              </p>
            </div>

            <form onSubmit={handleLookupCoupon} className="flex gap-2">
              <div className="relative flex-1">
                <Search
                  className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  aria-label="Coupon code"
                  value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                  placeholder="DOC-7K4P9X"
                  className="glass-input w-full rounded-xl pl-8 pr-3 py-2 text-xs font-mono uppercase"
                />
              </div>
              <button
                type="submit"
                className="btn-primary-glass px-4 py-2 rounded-xl text-xs font-semibold whitespace-nowrap"
              >
                Lookup
              </button>
            </form>

            {couponError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-xs text-red-700 dark:text-red-300"
              >
                {couponError}
              </div>
            )}

            {lookedUpCoupon && (
              <div className="glass-subsurface rounded-2xl p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-sm font-bold text-slate-950 dark:text-white">
                    {lookedUpCoupon.code}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-medium border capitalize ${
                      COUPON_STATUS_STYLE[lookedUpCoupon.status || 'active']
                    }`}
                  >
                    {lookedUpCoupon.status || 'active'}
                  </span>
                </div>
                <div className="space-y-1 text-slate-600 dark:text-slate-300">
                  <div>
                    Patient:{' '}
                    <span className="font-medium text-slate-900 dark:text-white">
                      {lookedUpCoupon.patientName || 'Patient'}
                    </span>
                  </div>
                  <div>Phone: {lookedUpCoupon.phoneMasked}</div>
                  <div>
                    Discount:{' '}
                    <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                      {lookedUpCoupon.percent}%
                    </span>
                  </div>
                  <div>Valid Until: {formatDateOnly(lookedUpCoupon.expiresAt)}</div>
                  {lookedUpCoupon.redeemedAt && (
                    <div>
                      Redeemed: {formatDateTime(lookedUpCoupon.redeemedAt)}
                    </div>
                  )}
                </div>

                {lookedUpCoupon.status === 'active' && (
                  <button
                    type="button"
                    disabled={redeeming}
                    onClick={() => void handleRedeemCoupon(lookedUpCoupon.code)}
                    className="btn-primary-glass w-full mt-2 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{redeeming ? 'Redeeming...' : 'Redeem Now'}</span>
                  </button>
                )}
              </div>
            )}
          </section>

          {/* Coupon List */}
          <section
            aria-label="Issued Return Coupons"
            className="glass-panel rounded-[22px] overflow-hidden xl:col-span-8"
          >
            <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8">
              <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
                Issued Coupons
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Completely separate from Google review requests.
              </p>
            </div>
            <div className="overflow-x-auto">
              {coupons.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
                  No return-visit coupons issued yet.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-900/8 dark:border-white/8 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-3 font-medium">Code</th>
                      <th className="px-4 py-3 font-medium">Patient</th>
                      <th className="px-4 py-3 font-medium">Discount</th>
                      <th className="px-4 py-3 font-medium">Valid Until</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-900/6 dark:divide-white/6">
                    {coupons.map((c) => {
                      const st = c.status || 'active';
                      return (
                        <tr
                          key={c.code}
                          className="hover:bg-slate-900/3 dark:hover:bg-white/4"
                        >
                          <td className="px-4 py-3 font-mono font-semibold text-slate-950 dark:text-white whitespace-nowrap">
                            {c.code}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <div className="font-medium text-slate-900 dark:text-white">
                              {c.patientName || 'Patient'}
                            </div>
                            <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                              {c.phoneMasked}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono font-semibold text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                            {c.percent}%
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                            {formatDateOnly(c.expiresAt)}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium border capitalize ${COUPON_STATUS_STYLE[st]}`}
                            >
                              {st}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'optouts' && (
        <section
          aria-label="WhatsApp Opt-Outs"
          className="glass-panel rounded-[22px] overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-slate-900/8 dark:border-white/8">
            <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
              Opted-Out Numbers
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Numbers that replied STOP / बंद करो / band karo or objected during a
              call will never receive WhatsApp messages again.
            </p>
          </div>
          {optOuts.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              No opt-outs recorded.
            </div>
          ) : (
            <div className="divide-y divide-slate-900/6 dark:divide-white/6">
              {optOuts.map((o) => (
                <div
                  key={`${o.phoneMasked}-${o.optedOutAt}`}
                  className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <div className="font-mono font-semibold text-slate-950 dark:text-white">
                      {o.phoneMasked}
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      Source: {o.source.replace('_', ' ')}
                      {o.reason ? ` · "${o.reason}"` : ''}
                    </div>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {formatDateTime(o.optedOutAt)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
