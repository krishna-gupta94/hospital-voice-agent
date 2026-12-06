import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  BookingRecord,
  FollowupCallTask,
  HospitalSettings,
} from '../../shared/types';
import {
  findDueNoShowAppointments,
  NoShowAutoCallScheduler,
} from './noShowScheduler';
import { BrowserTestOutboundBridge } from '../integrations/telephony/outboundBridge';
import { RealtimeSyncHub } from '../realtime/syncHub';
import {
  doctorsConflictForSlot,
  formatLocalDateIso,
  formatMinutesToDisplayTime,
  parseTimeToMinutes,
} from '../storage/slotUtils';
import type { ClinicDataStore } from '../db/clinicRepository';

function makeAppointment(
  overrides: Partial<BookingRecord>
): BookingRecord {
  const now = new Date().toISOString();
  return {
    id: 'APT-1001',
    patient_name: 'Aarav Patel',
    age: 31,
    phone: '9876543210',
    service_or_problem: 'Consultation',
    doctor_name: 'Dr. Kavita Rao',
    appointment_date: formatLocalDateIso(new Date()),
    appointment_time: '10:00 AM',
    status: 'booked',
    source: 'agent_call',
    no_show_reason: null,
    followup_status: 'none',
    created_at: now,
    updated_at: now,
    full_transcript: [],
    ...overrides,
  };
}

test('findDueNoShowAppointments respects appointment_time + grace_minutes and skips completed/cancelled/rescheduled/already-called', () => {
  const baseNow = new Date(2026, 11, 5, 10, 0, 0); // 2026-12-05 10:00:00 local
  const todayIso = formatLocalDateIso(baseNow);
  const settings: Pick<
    HospitalSettings,
    'autocall_enabled' | 'autocall_grace_minutes'
  > = {
    autocall_enabled: true,
    autocall_grace_minutes: 0,
  };

  // Appointment 2 minutes in the future (10:02 AM)
  const twoMinFuture = makeAppointment({
    id: 'APT-FUTURE',
    appointment_date: todayIso,
    appointment_time: '10:02 AM',
  });
  const completedAppt = makeAppointment({
    id: 'APT-DONE',
    appointment_date: todayIso,
    appointment_time: '09:30 AM',
    status: 'completed',
  });
  const cancelledAppt = makeAppointment({
    id: 'APT-CANCELLED',
    appointment_date: todayIso,
    appointment_time: '09:30 AM',
    status: 'cancelled',
  });
  const rescheduledAppt = makeAppointment({
    id: 'APT-RESCHED',
    appointment_date: todayIso,
    appointment_time: '09:30 AM',
    status: 'rescheduled',
  });
  const alreadyTriggered = makeAppointment({
    id: 'APT-CALLED',
    appointment_date: todayIso,
    appointment_time: '09:30 AM',
    followup_status: 'auto_triggered',
  });

  const all = [
    twoMinFuture,
    completedAppt,
    cancelledAppt,
    rescheduledAppt,
    alreadyTriggered,
  ];

  // At 10:00 AM -> 10:02 AM appointment is NOT due yet
  assert.deepEqual(findDueNoShowAppointments(all, settings, baseNow), []);

  // At 10:02 AM -> ONLY APT-FUTURE becomes due
  const at1002 = new Date(2026, 11, 5, 10, 2, 0);
  const dueAt1002 = findDueNoShowAppointments(all, settings, at1002);
  assert.deepEqual(
    dueAt1002.map((a) => a.id),
    ['APT-FUTURE']
  );

  // With 5-minute grace window -> NOT due at 10:02 AM, due at 10:07 AM
  const withGrace = { ...settings, autocall_grace_minutes: 5 };
  assert.deepEqual(findDueNoShowAppointments(all, withGrace, at1002), []);
  const at1007 = new Date(2026, 11, 5, 10, 7, 0);
  assert.deepEqual(
    findDueNoShowAppointments(all, withGrace, at1007).map((a) => a.id),
    ['APT-FUTURE']
  );

  // With Auto-Call OFF -> never triggers
  const disabledSettings = { ...settings, autocall_enabled: false };
  assert.deepEqual(findDueNoShowAppointments(all, disabledSettings, at1007), []);
});

test('NoShowAutoCallScheduler triggers an appointment set 2 minutes ahead once time passes, and never triggers twice', async () => {
  const startNow = new Date(2026, 11, 5, 14, 10, 0);
  const todayIso = formatLocalDateIso(startNow);
  const targetMins = 14 * 60 + 12; // 02:12 PM (2 minutes ahead)

  const settings: HospitalSettings = {
    hospital_name: 'General Care Hospital',
    hospital_type: 'multi-specialty hospital',
    services: ['General Checkup'],
    clinic_timings: '8 AM - 9 PM',
    address: 'Pune',
    human_callback_number: '+91-20-2614-5500',
    default_language: 'English',
    autocall_enabled: true,
    autocall_grace_minutes: 0,
    updated_at: startNow.toISOString(),
  };

  const appt = makeAppointment({
    id: 'APT-AUTO-1',
    appointment_date: todayIso,
    appointment_time: formatMinutesToDisplayTime(targetMins),
    status: 'booked',
    followup_status: 'none',
  });

  const tasks: FollowupCallTask[] = [];

  const mockRepo = {
    async getSettings() {
      return settings;
    },
    async listAppointments() {
      return [appt];
    },
    async listFollowups() {
      return tasks;
    },
    async enqueueFollowup(
      appointmentId: string,
      trigger: 'automatic_scheduler'
    ) {
      if (appt.followup_status !== 'none') {
        return { alreadyActive: true, task: tasks[0] };
      }
      const task: FollowupCallTask = {
        id: 'FUP-AUTO-1',
        appointment_id: appointmentId,
        patient_name: appt.patient_name,
        patient_phone: appt.phone,
        appointment_date: appt.appointment_date,
        appointment_time: appt.appointment_time,
        service_or_problem: appt.service_or_problem,
        doctor_name: appt.doctor_name,
        trigger,
        status: 'queued',
        no_show_reason: null,
        created_at: new Date().toISOString(),
        completed_at: null,
      };
      appt.followup_status = 'auto_triggered';
      tasks.push(task);
      return { task };
    },
  } as unknown as ClinicDataStore;

  const syncHub = new RealtimeSyncHub();
  let broadcastFollowupsCount = 0;
  const origNotify = syncHub.notifyFollowupsChanged.bind(syncHub);
  syncHub.notifyFollowupsChanged = (followups) => {
    broadcastFollowupsCount += 1;
    origNotify(followups);
  };

  const scheduler = new NoShowAutoCallScheduler({
    repo: mockRepo,
    syncHub,
    outboundBridge: new BrowserTestOutboundBridge(),
    isDatabaseReady: () => true,
  });

  // Before appointment time (14:11) -> 0 triggered
  const early = await scheduler.tick(new Date(2026, 11, 5, 14, 11, 0));
  assert.equal(early.length, 0);
  assert.equal(broadcastFollowupsCount, 0);

  // At appointment time (14:12) -> triggers exactly once
  const onTime = await scheduler.tick(new Date(2026, 11, 5, 14, 12, 0));
  assert.equal(onTime.length, 1);
  assert.equal(onTime[0].trigger, 'automatic_scheduler');
  assert.equal(broadcastFollowupsCount, 1);
  assert.equal(appt.followup_status, 'auto_triggered');

  // Subsequent ticks (14:13, 14:15) -> NEVER triggers twice
  const repeat = await scheduler.tick(new Date(2026, 11, 5, 14, 15, 0));
  assert.equal(repeat.length, 0);
  assert.equal(tasks.length, 1);
  assert.equal(broadcastFollowupsCount, 1);
});

test('slotUtils normalizes 12h/24h times and detects doctor slot conflicts accurately', () => {
  assert.equal(parseTimeToMinutes('11:30 AM'), 690);
  assert.equal(parseTimeToMinutes('11:30'), 690);
  assert.equal(parseTimeToMinutes('4:00 PM'), 960);
  assert.equal(parseTimeToMinutes('16:00'), 960);

  assert.equal(doctorsConflictForSlot('Dr. Kavita Rao', 'Kavita Rao'), true);
  assert.equal(doctorsConflictForSlot('Dr. Kavita Rao', 'Dr. Arjun Nair'), false);
  assert.equal(doctorsConflictForSlot('Dr. Kavita Rao', ''), true);
});
