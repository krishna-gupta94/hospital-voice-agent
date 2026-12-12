import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookingRecord, CallLogRecord } from '../../shared/types';
import {
  buildMonthCalendarGrid,
  computeCallLogAggregates,
  computeDashboardStats,
  computeTotalTokens,
  formatDurationCompact,
  formatInr,
  getInitials,
  getNoShowStaffList,
} from './portalMetrics';

const sampleBooking = (
  overrides: Partial<BookingRecord> = {}
): BookingRecord => ({
  id: 'BK-1',
  patient_name: 'Priya Sharma',
  age: 28,
  phone: '+91 9876543210',
  service_or_problem: 'Consultation',
  doctor_name: 'Dr. Neha Kapoor',
  appointment_date: '2026-12-12',
  appointment_time: '10:00 AM',
  status: 'booked',
  source: 'agent_call',
  no_show_reason: null,
  followup_status: 'none',
  created_at: '2026-12-12T04:00:00.000Z',
  updated_at: '2026-12-12T04:00:00.000Z',
  full_transcript: [],
  ...overrides,
});

test('computeDashboardStats computes exact today counts and percentages', () => {
  const records: BookingRecord[] = [
    sampleBooking({ id: '1', status: 'completed', appointment_date: '2026-12-12' }),
    sampleBooking({ id: '2', status: 'booked', appointment_date: '2026-12-12' }),
    sampleBooking({ id: '3', status: 'rescheduled', appointment_date: '2026-12-12' }),
    sampleBooking({ id: '4', status: 'no_show', appointment_date: '2026-12-12' }),
    sampleBooking({ id: '5', status: 'booked', appointment_date: '2026-12-13' }),
  ];

  const stats = computeDashboardStats(records, '2026-12-12');
  assert.equal(stats.total, 4);
  assert.equal(stats.completed, 1);
  assert.equal(stats.pending, 2); // booked + no_show
  assert.equal(stats.rescheduled, 1);
  assert.equal(stats.completedPct, 25);
  assert.equal(stats.pendingPct, 50);
  assert.equal(stats.rescheduledPct, 25);
});

test('computeCallLogAggregates and computeTotalTokens handle metered and unmetered logs', () => {
  const logs: CallLogRecord[] = [
    {
      session_id: 'CALL-1',
      mode: 'inbound',
      model_name: 'gemini-3.8-live',
      patient_name: 'Aarav',
      started_at: '2026-12-12T05:00:00.000Z',
      ended_at: '2026-12-12T05:02:00.000Z',
      duration_seconds: 120,
      end_reason: 'closing_clear_goodbye',
      end_message: 'Done',
      transcript_count: 6,
      matched_booking_id: 'BK-1',
      audio_input_tokens: 1000,
      audio_output_tokens: 2000,
      text_input_tokens: 300,
      text_output_tokens: 200,
      gemini_cost_inr: 12.5,
    },
    {
      session_id: 'CALL-2',
      mode: 'inbound',
      model_name: 'gemini-3.8-live',
      patient_name: null,
      started_at: '2026-12-12T06:00:00.000Z',
      ended_at: '2026-12-12T06:01:00.000Z',
      duration_seconds: 60,
      end_reason: 'caller_ended',
      end_message: 'Hung up',
      transcript_count: 1,
      matched_booking_id: null,
      audio_input_tokens: null,
      audio_output_tokens: null,
      text_input_tokens: null,
      text_output_tokens: null,
      gemini_cost_inr: null,
    },
  ];

  const agg = computeCallLogAggregates(logs);
  assert.equal(agg.totalCalls, 2);
  assert.equal(agg.totalDurationSeconds, 180);
  assert.equal(agg.meteredCalls, 1);
  assert.equal(agg.totalCostInr, 12.5);
  assert.equal(agg.avgCostInr, 12.5);

  assert.equal(computeTotalTokens(logs[0]), 3500);
  assert.equal(computeTotalTokens(logs[1]), null);
});

test('buildMonthCalendarGrid always generates 42 contiguous date cells', () => {
  const cells = buildMonthCalendarGrid(2026, 11); // December 2026
  assert.equal(cells.length, 42);
  const inMonth = cells.filter((c) => c.inCurrentMonth);
  assert.equal(inMonth.length, 31);
  assert.equal(inMonth[0].iso, '2026-12-01');
  assert.equal(inMonth[30].iso, '2026-12-31');
});

test('getNoShowStaffList returns only no_show and due/past booked appointments', () => {
  const list = getNoShowStaffList(
    [
      sampleBooking({ id: '1', status: 'no_show', appointment_date: '2026-12-15' }),
      sampleBooking({ id: '2', status: 'booked', appointment_date: '2026-12-12' }),
      sampleBooking({ id: '3', status: 'booked', appointment_date: '2026-12-20' }),
      sampleBooking({ id: '4', status: 'completed', appointment_date: '2026-12-12' }),
      sampleBooking({ id: '5', status: 'cancelled', appointment_date: '2026-12-12' }),
    ],
    '2026-12-12'
  );
  assert.deepEqual(
    list.map((b) => b.id),
    ['1', '2']
  );
});

test('formatting helpers return clean strings', () => {
  assert.equal(formatInr(18.12), '₹18.12');
  assert.equal(formatInr(null), '—');
  assert.equal(formatDurationCompact(3665), '1h 1m');
  assert.equal(formatDurationCompact(138), '2m 18s');
  assert.equal(getInitials('Dr. Rajesh Verma'), 'RV');
});
