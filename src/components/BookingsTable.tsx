import { useMemo, useState } from 'react';
import { FileText, RefreshCw, Search } from 'lucide-react';
import type { BookingRecord, BookingStatus } from '../../shared/types';

interface BookingsTableProps {
  bookings: BookingRecord[];
  loading: boolean;
  mongoConnected: boolean;
  onRefresh: () => void;
  onSelectTranscript: (booking: BookingRecord) => void;
}

type StatusFilter = 'all' | BookingStatus;

const STATUS_STYLE: Record<BookingStatus, { label: string; className: string }> =
  {
    booked: { label: 'Booked', className: 'text-teal-700 font-semibold' },
    completed: {
      label: 'Completed',
      className: 'text-emerald-700 font-semibold',
    },
    rescheduled: {
      label: 'Rescheduled',
      className: 'text-amber-700 font-semibold',
    },
    no_show: { label: 'No Show', className: 'text-orange-700 font-semibold' },
    cancelled: { label: 'Cancelled', className: 'text-red-700 font-semibold' },
  };

function formatCreatedAt(iso: string): string {
  try {
    return new Date(iso).toLocaleString([], {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function BookingsTable({
  bookings,
  loading,
  mongoConnected,
  onRefresh,
  onSelectTranscript,
}: BookingsTableProps) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const counts = useMemo(() => {
    return {
      all: bookings.length,
      booked: bookings.filter((b) => b.status === 'booked').length,
      completed: bookings.filter((b) => b.status === 'completed').length,
      rescheduled: bookings.filter((b) => b.status === 'rescheduled').length,
      no_show: bookings.filter((b) => b.status === 'no_show').length,
      cancelled: bookings.filter((b) => b.status === 'cancelled').length,
    };
  }, [bookings]);

  const filteredBookings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bookings.filter((b) => {
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      if (!q) return true;
      return (
        b.patient_name.toLowerCase().includes(q) ||
        b.phone.toLowerCase().includes(q) ||
        b.service_or_problem.toLowerCase().includes(q) ||
        (b.doctor_name || '').toLowerCase().includes(q) ||
        b.id.toLowerCase().includes(q)
      );
    });
  }, [bookings, statusFilter, searchQuery]);

  const filterTabs: { id: StatusFilter; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'booked', label: 'Booked', count: counts.booked },
    { id: 'completed', label: 'Completed', count: counts.completed },
    { id: 'rescheduled', label: 'Rescheduled', count: counts.rescheduled },
    { id: 'no_show', label: 'No Show', count: counts.no_show },
    { id: 'cancelled', label: 'Cancelled', count: counts.cancelled },
  ];

  return (
    <section
      aria-label="MongoDB Saved Appointments"
      className="bg-white border border-slate-200 rounded-xl"
    >
      <div className="p-5 sm:p-6 border-b border-slate-200 flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900">
              Saved Appointments (MongoDB)
            </h2>
            <p className="mt-1 text-xs text-slate-600">
              Stored in MongoDB{' '}
              <code className="font-mono text-slate-700">appointments</code>{' '}
              collection · Cancelled records stay preserved.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh saved bookings"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-teal-700"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 min-w-0">
          <div
            role="group"
            aria-label="Filter bookings by status"
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg max-w-full overflow-x-auto"
          >
            {filterTabs.map((tab) => {
              const active = statusFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  aria-pressed={active}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums focus-visible:outline-2 focus-visible:outline-teal-700 ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              );
            })}
          </div>

          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search
              className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <label htmlFor="booking-search" className="sr-only">
              Search bookings by patient name, phone, doctor, or ID
            </label>
            <input
              id="booking-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, phone, doctor..."
              className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 w-full sm:w-56 focus:outline-none focus:border-teal-700 focus:ring-1 focus:ring-teal-700"
            />
          </div>
        </div>
      </div>

      <div className="overflow-x-auto">
        {loading ? (
          <div className="p-6 space-y-3" aria-busy="true">
            {[1, 2, 3].map((row) => (
              <div
                key={row}
                className="h-10 bg-slate-100 rounded animate-pulse"
              />
            ))}
          </div>
        ) : !mongoConnected ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-800">
              MongoDB is disconnected
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Start your MongoDB server and click Retry Connection above to view
              and save appointments.
            </p>
          </div>
        ) : filteredBookings.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-800">
              {bookings.length === 0
                ? 'No appointments saved in MongoDB yet'
                : 'No appointments match your current filter'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {bookings.length === 0
                ? 'Start a test voice call above or add a manual booking in Admin Portal to see it recorded here instantly.'
                : 'Clear your search query or switch back to All to inspect every saved appointment.'}
            </p>
          </div>
        ) : (
          <table
            data-testid="bookings-table"
            className="w-full text-left border-collapse"
          >
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-600">
                <th className="py-3 pl-5 sm:pl-6 pr-3 whitespace-nowrap">
                  Booking ID
                </th>
                <th className="py-3 px-3 whitespace-nowrap">Patient</th>
                <th className="py-3 px-3 whitespace-nowrap">Phone</th>
                <th className="py-3 px-3">Service &amp; Doctor</th>
                <th className="py-3 px-3 whitespace-nowrap">Date &amp; Time</th>
                <th className="py-3 px-3 whitespace-nowrap">Status</th>
                <th className="py-3 px-3 whitespace-nowrap">Saved</th>
                <th className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                  Transcript
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filteredBookings.map((booking) => {
                const statusInfo = STATUS_STYLE[booking.status] ?? {
                  label: booking.status,
                  className: 'text-slate-700 font-semibold',
                };
                return (
                  <tr
                    key={booking.id}
                    className="hover:bg-slate-50/80 transition-colors"
                  >
                    <td className="py-3 pl-5 sm:pl-6 pr-3 font-mono text-xs font-medium text-slate-700 whitespace-nowrap tabular-nums">
                      {booking.id}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className="font-medium text-slate-900">
                        {booking.patient_name}
                      </div>
                      {booking.age !== null && (
                        <div className="font-mono text-xs text-slate-500 tabular-nums">
                          {booking.age} yrs
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-slate-700 whitespace-nowrap tabular-nums">
                      {booking.phone}
                    </td>
                    <td className="py-3 px-3 text-slate-700 min-w-[180px]">
                      <div>{booking.service_or_problem}</div>
                      {booking.doctor_name && (
                        <div className="text-xs text-slate-500 mt-0.5">
                          {booking.doctor_name}
                        </div>
                      )}
                      {booking.no_show_reason && (
                        <div className="text-xs text-amber-800 mt-0.5">
                          Reason: {booking.no_show_reason}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-slate-800 whitespace-nowrap tabular-nums">
                      {booking.appointment_date} · {booking.appointment_time}
                    </td>
                    <td className="py-3 px-3 text-xs whitespace-nowrap">
                      <div className={statusInfo.className}>
                        {statusInfo.label}
                      </div>
                      {booking.followup_status &&
                        booking.followup_status !== 'none' && (
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            Follow-up: {booking.followup_status.replace('_', ' ')}
                          </div>
                        )}
                    </td>
                    <td className="py-3 px-3 font-mono text-xs text-slate-500 whitespace-nowrap tabular-nums">
                      {formatCreatedAt(booking.created_at)}
                    </td>
                    <td className="py-3 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onSelectTranscript(booking)}
                        aria-label={`View transcript for ${booking.patient_name}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-teal-800 hover:text-teal-950 hover:bg-teal-50 rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-teal-700"
                      >
                        <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>View ({booking.full_transcript.length})</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
