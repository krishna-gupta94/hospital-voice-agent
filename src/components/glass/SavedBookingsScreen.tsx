import { useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Search,
} from 'lucide-react';
import type { BookingRecord, BookingStatus } from '../../../shared/types';
import {
  formatShortDate,
  formatTimeOnly,
  getTodayIso,
  sourceDisplayLabel,
} from '../../utils/portalMetrics';
import { StatusBadge } from './GlassPrimitives';

interface SavedBookingsScreenProps {
  bookings: BookingRecord[];
  onSelectTranscript: (booking: BookingRecord) => void;
}

const PAGE_SIZE = 10;

export function SavedBookingsScreen({
  bookings,
  onSelectTranscript,
}: SavedBookingsScreenProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | BookingStatus>('all');
  const [dateScope, setDateScope] = useState<'all' | 'today' | 'upcoming' | 'past'>('all');
  const [page, setPage] = useState(1);

  const todayIso = getTodayIso();

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bookings.filter((b) => {
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      if (dateScope === 'today' && b.appointment_date !== todayIso) return false;
      if (dateScope === 'upcoming' && b.appointment_date < todayIso) return false;
      if (dateScope === 'past' && b.appointment_date >= todayIso) return false;
      if (!q) return true;
      return (
        b.patient_name.toLowerCase().includes(q) ||
        b.phone.toLowerCase().includes(q) ||
        (b.doctor_name || '').toLowerCase().includes(q) ||
        b.service_or_problem.toLowerCase().includes(q) ||
        b.id.toLowerCase().includes(q)
      );
    });
  }, [bookings, searchQuery, statusFilter, dateScope, todayIso]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + PAGE_SIZE);

  return (
    <section
      aria-label="Saved Bookings"
      className="glass-panel rounded-[22px] overflow-hidden"
    >
      {/* Top Toolbar */}
      <div className="p-4 sm:p-5 border-b border-slate-900/8 dark:border-white/8 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-display font-semibold text-slate-950 dark:text-white">
            Saved Bookings
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            All persisted MongoDB appointments from inbound calls and admin portal
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[190px]">
            <Search
              className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <label htmlFor="saved-bookings-search" className="sr-only">
              Search saved bookings
            </label>
            <input
              id="saved-bookings-search"
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search patient, phone, ID..."
              className="glass-input w-full rounded-xl pl-8 pr-3 py-2 text-xs"
            />
          </div>

          <label htmlFor="saved-status-filter" className="sr-only">
            Filter by status
          </label>
          <select
            id="saved-status-filter"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'all' | BookingStatus);
              setPage(1);
            }}
            className="glass-input rounded-xl px-3 py-2 text-xs font-medium"
          >
            <option value="all">All Status</option>
            <option value="booked">Pending</option>
            <option value="completed">Completed</option>
            <option value="rescheduled">Rescheduled</option>
            <option value="no_show">No Show</option>
            <option value="cancelled">Cancelled</option>
          </select>

          <label htmlFor="saved-date-filter" className="sr-only">
            Filter by date range
          </label>
          <select
            id="saved-date-filter"
            value={dateScope}
            onChange={(e) => {
              setDateScope(
                e.target.value as 'all' | 'today' | 'upcoming' | 'past'
              );
              setPage(1);
            }}
            className="glass-input rounded-xl px-3 py-2 text-xs font-medium"
          >
            <option value="all">All Dates</option>
            <option value="today">Today</option>
            <option value="upcoming">Upcoming</option>
            <option value="past">Past</option>
          </select>

          <a
            href="/api/bookings/export/json"
            download
            className="btn-secondary-glass inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Export JSON</span>
          </a>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        {pageItems.length === 0 ? (
          <div className="p-12 text-center">
            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
              No saved bookings found
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Adjust your filters or wait for new inbound voice bookings to arrive.
            </p>
          </div>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-900/8 dark:border-white/8 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                <th className="py-3.5 pl-5 pr-3 whitespace-nowrap">Patient</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Age</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Phone</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Doctor</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Date &amp; Time</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Status</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Appointment ID</th>
                <th className="py-3.5 px-3 whitespace-nowrap">Saved At</th>
                <th className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                  Transcript
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-900/6 dark:divide-white/6 text-xs">
              {pageItems.map((b) => (
                <tr
                  key={b.id}
                  className="hover:bg-slate-900/4 dark:hover:bg-white/5 transition-colors"
                >
                  <td className="py-3.5 pl-5 pr-3 whitespace-nowrap">
                    <div className="font-semibold text-slate-950 dark:text-white">
                      {b.patient_name}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                      {b.service_or_problem}
                    </div>
                  </td>
                  <td className="py-3.5 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                    {b.age ?? '—'}
                  </td>
                  <td className="py-3.5 px-3 font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {b.phone}
                  </td>
                  <td className="py-3.5 px-3 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                    {b.doctor_name || 'Any Available'}
                  </td>
                  <td className="py-3.5 px-3 font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {formatShortDate(b.appointment_date)}, {b.appointment_time}
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <StatusBadge status={b.status} />
                  </td>
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                      {b.id}
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      {sourceDisplayLabel(b.source)}
                    </div>
                  </td>
                  <td className="py-3.5 px-3 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                    {formatTimeOnly(b.created_at)}
                  </td>
                  <td className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onSelectTranscript(b)}
                      aria-label={`View transcript for ${b.patient_name}`}
                      className="p-1.5 rounded-lg btn-secondary-glass inline-flex items-center justify-center"
                      title={
                        b.full_transcript.length > 0
                          ? `View ${b.full_transcript.length} transcript turns`
                          : 'View booking details'
                      }
                    >
                      <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Footer Pagination */}
      <div className="px-5 py-3.5 border-t border-slate-900/8 dark:border-white/8 flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
        <span className="font-mono tabular-nums">
          {filtered.length === 0
            ? 'Showing 0 of 0'
            : `Showing ${startIdx + 1} to ${Math.min(startIdx + PAGE_SIZE, filtered.length)} of ${filtered.length}`}
        </span>

        {totalPages > 1 && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label="Previous page"
              className="btn-secondary-glass w-8 h-8 rounded-lg flex items-center justify-center"
            >
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <span className="font-mono tabular-nums px-2 text-slate-800 dark:text-slate-200">
              {safePage} / {totalPages}
            </span>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              aria-label="Next page"
              className="btn-secondary-glass w-8 h-8 rounded-lg flex items-center justify-center"
            >
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
