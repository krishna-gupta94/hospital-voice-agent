import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
} from '../../shared/types';
import type { ClinicDataStore } from '../db/clinicRepository';
import {
  buildConfirmationSummary,
  CallCollectedState,
  extractSpokenPhoneDigits,
  resolveDateFromSpeech,
} from './collectedState';
import { ConversationController } from './conversationController';
import { SessionContextManager } from './contextManager';
import {
  formatReadableCalendarDate,
  isValidPhone,
  normalizePhoneDigits,
} from './detailExtractor';
import {
  detectAskedFieldInAgentText,
  isFalseBookingConfirmationReply,
  isRepeatedGreetingUtterance,
} from './replyCompleteness';
import { LiveSessionHandover } from './sessionHandover';
import { buildSystemInstruction } from './systemPrompt';
import { executeAgentTool } from './tools';

const TEST_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'General Medicine'],
  clinic_timings: 'Mon-Sat 9 AM - 8 PM',
  address: '42 MG Road, Indore',
  human_callback_number: '+91 98260 12345',
  default_language: 'hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 30,
  updated_at: '2026-12-06T00:00:00Z',
};

const TEST_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-meera',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dentist, Dental Checkup, Oral Surgery',
    specialization_tags: ['dentist', 'dental', 'tooth', 'daant'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
  {
    id: 'doc-rohan',
    doctor_name: 'Dr. Rohan Kulkarni',
    specializations_text: 'Dentist, Broken Tooth, Root Canal, Dental Implants',
    specialization_tags: ['dentist', 'dental', 'broken tooth', 'tooth', 'daant'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '11:00 AM - 7:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
];

const NOOP_SYNC_HOOK = {
  name: 'test-noop',
  onBookingCreated: async () => {},
  onBookingRescheduled: async () => {},
  onBookingCancelled: async () => {},
};

function createTestRepo(initialBookings: BookingRecord[] = []) {
  const bookings: BookingRecord[] = initialBookings.map((b) => ({ ...b }));
  let seq = 100;

  const repo = {
    getSettings: async () => TEST_SETTINGS,
    listDoctors: async () => TEST_DOCTORS,
    findDoctorByName: async (q: string) =>
      TEST_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(q.toLowerCase())
      ) ?? null,
    listAppointments: async () => [...bookings],
    findAppointments: async (query: { phone?: string; name?: string }) => {
      const targetPhone = query.phone ? normalizePhoneDigits(query.phone) : '';
      const targetName = (query.name || '').trim().toLowerCase();
      return bookings.filter((b) => {
        const phoneHit =
          targetPhone &&
          normalizePhoneDigits(b.phone) === targetPhone;
        const nameHit =
          targetName && b.patient_name.toLowerCase().includes(targetName);
        return Boolean(phoneHit || nameHit);
      });
    },
    createAppointment: async (input: {
      patient_name: string;
      age: number | null;
      phone: string;
      service_or_problem: string;
      doctor_name?: string;
      appointment_date: string;
      appointment_time: string;
    }) => {
      const conflict = bookings.find(
        (b) =>
          b.status !== 'cancelled' &&
          b.appointment_date === input.appointment_date &&
          b.appointment_time.toLowerCase() === input.appointment_time.toLowerCase() &&
          (b.doctor_name || '').toLowerCase() ===
            (input.doctor_name || '').toLowerCase()
      );
      if (conflict) return { conflict };

      const created: BookingRecord = {
        id: `APT-NEW-${++seq}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name || '',
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: '2026-12-06T12:00:00.000Z',
        updated_at: '2026-12-06T12:00:00.000Z',
        full_transcript: [],
      };
      bookings.push(created);
      return { booking: created };
    },
  } as unknown as ClinicDataStore;

  return { repo, bookings };
}

describe('Combined Hallucination Fix (CALL-A8B82C48 & 17:09 IST)', () => {
  const fixedNow = new Date(2026, 11, 6, 17, 9, 0); // 6 Dec 2026

  it('(a) returning caller with previous bookings books a NEW appointment with different doctor & problem — saved record uses ONLY this call details and asks age fresh', async () => {
    const oldBooking: BookingRecord = {
      id: 'APT-OLD-001',
      patient_name: 'Krishna Gupta',
      age: 20,
      phone: '9410460640',
      service_or_problem: 'dental and injury consultation',
      doctor_name: 'Dr. Meera Deshmukh',
      appointment_date: '2026-12-08',
      appointment_time: '5:00 PM',
      status: 'booked',
      source: 'agent_call',
      no_show_reason: null,
      followup_status: 'none',
      created_at: '2026-12-04T10:00:00.000Z',
      updated_at: '2026-12-04T10:00:00.000Z',
      full_transcript: [],
    };
    const oldBookingOtherPhone: BookingRecord = {
      ...oldBooking,
      id: 'APT-OLD-002',
      phone: '9410453210',
    };

    const { repo, bookings } = createTestRepo([oldBooking, oldBookingOtherPhone]);
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });

    try {
      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete(
        "Hello, thank you for calling Sunrise Health Hospital. I'm here to help you schedule, reschedule or cancel an appointment. How can I assist you today?"
      );
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Caller asks for a NEW appointment and gives name (NOT age yet!)
      collected.ingestCallerUtterance(
        'Mujhe ek naya appointment book karna hai. Mera naam Krishna Gupta hai.',
        ctrl.getCurrentField(),
        TEST_DOCTORS,
        fixedNow
      );
      ctrl.syncDetails(collected.getDetails());
      assert.equal(collected.getDetails().intent, 'booking');
      assert.equal(collected.getDetails().name, 'Krishna Gupta');
      assert.equal(collected.getDetails().age, '');
      assert.equal(ctrl.getCurrentField(), 'age', 'Age must be asked fresh');

      // Suppose Gemini calls find_booking for this returning caller's phone/name:
      // Previous bookings MUST be read-only and MUST NOT pollute collectedState!
      const findRes = await executeAgentTool(
        'find_booking',
        { phone: '9410460640', name: 'Krishna Gupta' },
        {
          settings: TEST_SETTINGS,
          repo,
          syncHook: NOOP_SYNC_HOOK,
          mode: 'inbound',
          requireCapturedInCall: true,
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: (next) => collected.applyToolPatch(next),
        }
      );

      assert.equal(findRes.response.ok, true);
      assert.equal(findRes.response.read_only_reference, true);
      assert.equal(findRes.response.count, 2);

      // Verify ZERO old-booking data bleed into collectedState!
      assert.equal(collected.getDetails().age, '', 'Old age 20 must NOT bleed into this call');
      assert.equal(collected.getDetails().phone, '', 'Old phone must NOT bleed into this call');
      assert.equal(collected.getDetails().service, '', 'Old problem must NOT bleed into this call');
      assert.equal(collected.getDetails().doctor_name, '', 'Old doctor Dr. Meera Deshmukh must NOT bleed');
      assert.equal(collected.getDetails().date, '', 'Old date 2026-12-08 must NOT bleed');
      assert.equal(collected.getDetails().time, '', 'Old time 5:00 PM must NOT bleed');
      assert.equal(collected.getDetails().matchedBookingId, '', 'Old booking ID must NOT attach to NEW booking');
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'age', 'Flow must STILL ask age fresh!');

      // Caller now states THIS call's fresh details: age 25, phone 9410460640, broken tooth, Dr. Rohan Kulkarni, kal 6:00 PM
      collected.ingestCallerUtterance('Meri umar 25 saal hai.', ctrl.getCurrentField(), TEST_DOCTORS, fixedNow);
      ctrl.syncDetails(collected.getDetails());
      assert.equal(collected.getDetails().age, '25');
      assert.equal(ctrl.getCurrentField(), 'phone');

      collected.ingestCallerUtterance('Mera number 9410460640 hai.', ctrl.getCurrentField(), TEST_DOCTORS, fixedNow);
      ctrl.syncDetails(collected.getDetails());
      assert.equal(collected.getDetails().phone, '94104 60640');
      assert.equal(ctrl.getCurrentField(), 'service');

      collected.ingestCallerUtterance(
        'Mera daant toot gaya hai, Dr. Rohan Kulkarni se milna hai.',
        ctrl.getCurrentField(),
        TEST_DOCTORS,
        fixedNow
      );
      ctrl.syncDetails(collected.getDetails());
      assert.equal(collected.getDetails().doctor_name, 'Dr. Rohan Kulkarni');
      assert.equal(ctrl.getCurrentField(), 'date');

      // Even if a stray schedule lookup or agent utterance mentions old Dr. Meera Deshmukh,
      // THIS call's chosen Dr. Rohan Kulkarni MUST stay locked!
      await executeAgentTool(
        'get_doctor_schedule',
        { doctor_name: 'Dr. Meera Deshmukh' },
        {
          settings: TEST_SETTINGS,
          repo,
          syncHook: NOOP_SYNC_HOOK,
          mode: 'inbound',
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: (next) => collected.applyToolPatch(next),
        }
      );
      collected.ingestAgentUtterance(
        'Dr. Meera Deshmukh ki purani booking hai.',
        TEST_DOCTORS
      );
      assert.equal(collected.getDetails().doctor_name, 'Dr. Rohan Kulkarni');

      collected.ingestCallerUtterance('Kal sham 6 baje.', ctrl.getCurrentField(), TEST_DOCTORS, fixedNow);
      ctrl.syncDetails(collected.getDetails());
      assert.equal(collected.getDetails().date, '2026-12-07');
      assert.equal(collected.getDetails().time, '6:00 PM');
      assert.equal(ctrl.getCurrentField(), 'confirm');

      // Confirmation summary contains ONLY this call's details
      const summary = buildConfirmationSummary(collected.getDetails());
      assert.ok(summary.includes('Age: 25'));
      assert.ok(summary.includes('94104 60640'));
      assert.ok(summary.includes('Dr. Rohan Kulkarni'));
      assert.ok(summary.includes('7 December 2026'));
      assert.ok(!summary.includes('Dr. Meera Deshmukh'));
      assert.ok(!summary.includes('9410453210'));

      // Save succeeds with ONLY this call's details
      const saveRes = await executeAgentTool(
        'save_booking',
        {
          name: 'Krishna Gupta',
          age: 25,
          phone: '9410460640',
          service: collected.getDetails().service,
          doctor_name: 'Dr. Rohan Kulkarni',
          date: '2026-12-07',
          time: '6:00 PM',
        },
        {
          settings: TEST_SETTINGS,
          repo,
          syncHook: NOOP_SYNC_HOOK,
          mode: 'inbound',
          requireCapturedInCall: true,
          isReconfirmationRequired: () => collected.isReconfirmationRequired(),
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: (next) => collected.applyToolPatch(next, { allowOverwriteLocked: true, lockDoctor: true }),
        }
      );

      assert.equal(saveRes.response.ok, true);
      assert.equal(bookings.length, 3);
      const saved = saveRes.booking!;
      assert.equal(saved.patient_name, 'Krishna Gupta');
      assert.equal(saved.age, 25);
      assert.equal(saved.phone, '9410460640');
      assert.equal(saved.doctor_name, 'Dr. Rohan Kulkarni');
      assert.equal(saved.appointment_date, '2026-12-07');
      assert.equal(saved.appointment_time, '6:00 PM');
      assert.ok(
        saved.service_or_problem.toLowerCase().includes('daant'),
        `Expected broken tooth problem, got "${saved.service_or_problem}"`
      );
    } finally {
      ctrl.dispose();
    }
  });

  it('(b) blocks save_booking whenever any of the 6 fields was NOT captured in THIS call or args bleed old booking values', async () => {
    const { repo, bookings } = createTestRepo();
    const collected = new CallCollectedState();

    // Capture 5 of 6 fields — AGE intentionally NEVER stated by caller!
    collected.ingestCallerUtterance('Mera naam Krishna Gupta hai.', 'name', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('Broken tooth, Dr. Rohan Kulkarni', 'service', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('Kal 6:00 PM', 'date', TEST_DOCTORS, fixedNow);

    assert.equal(collected.getDetails().age, '');

    // Model tries to sneak in age=20 from an old booking -> MUST BE BLOCKED!
    const missingAgeSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 20,
        phone: '9410460640',
        service: 'Broken tooth',
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-07',
        time: '6:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next),
      }
    );

    assert.equal(missingAgeSave.response.ok, false);
    assert.equal(missingAgeSave.response.blocked_reason, 'missing_current_call_fields');
    assert.deepEqual(missingAgeSave.response.missing_fields, ['age']);
    assert.equal(missingAgeSave.response.do_not_confirm, true);
    assert.equal(bookings.length, 0);

    // Also test missing DATE (captured name, age, phone, service, time — date missing)
    const noDateState = new CallCollectedState();
    noDateState.ingestCallerUtterance('Mera naam Meenu Gupta hai.', 'name', TEST_DOCTORS, fixedNow);
    noDateState.ingestCallerUtterance('32 saal', 'age', TEST_DOCTORS, fixedNow);
    noDateState.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, fixedNow);
    noDateState.ingestCallerUtterance('Dental checkup', 'service', TEST_DOCTORS, fixedNow);
    noDateState.ingestCallerUtterance('5:00 PM', 'time', TEST_DOCTORS, fixedNow);

    const missingDateSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Meenu Gupta',
        age: 32,
        phone: '9410460640',
        service: 'Dental checkup',
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-07',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => noDateState.getDetails(),
        setDetails: (next) => noDateState.applyToolPatch(next),
      }
    );
    assert.equal(missingDateSave.response.ok, false);
    assert.equal(missingDateSave.response.blocked_reason, 'missing_current_call_fields');
    assert.deepEqual(missingDateSave.response.missing_fields, ['date']);
    assert.equal(bookings.length, 0);

    // Now capture age=25, but model tries to save with old doctor Dr. Meera Deshmukh -> BLOCKED!
    collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, fixedNow);
    const wrongDocSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: 'Broken tooth',
        doctor_name: 'Dr. Meera Deshmukh',
        date: '2026-12-07',
        time: '6:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next),
      }
    );
    assert.equal(wrongDocSave.response.ok, false);
    assert.equal(wrongDocSave.response.blocked_reason, 'doctor_mismatch');
    assert.equal(bookings.length, 0);
  });

  it('(c) speaks the full greeting strictly ONCE across compaction restarts and never re-asks captured fields or confirms prematurely', async () => {
    const initialPrompt = buildSystemInstruction(TEST_SETTINGS, TEST_DOCTORS, fixedNow);
    const compactedPrompt = buildSystemInstruction(TEST_SETTINGS, TEST_DOCTORS, fixedNow, {
      isCompactionResume: true,
    });

    assert.ok(
      initialPrompt.includes('Hello, thank you for calling Sunrise Health Hospital'),
      'Initial prompt should include the opening greeting once'
    );
    assert.ok(
      !compactedPrompt.includes('Hello, thank you for calling Sunrise Health Hospital'),
      'Compacted prompt MUST NOT contain the full opening greeting text'
    );
    assert.ok(
      compactedPrompt.includes('NEVER repeat the greeting'),
      'Compacted prompt must instruct continuation without re-greeting'
    );

    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const collected = new CallCollectedState();
    const ctxMgr = new SessionContextManager({ maxRecentVerbatimTurns: 3 });
    const handover = new LiveSessionHandover<{ id: string; closed: boolean }>();

    try {
      const gen1 = handover.reserveGeneration();
      handover.installInitialSession({ id: 'gen-1', closed: false }, gen1);

      // Turn 1: Opening greeting spoken ONCE
      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      const greetingLine =
        "Hello, thank you for calling Sunrise Health Hospital. I'm here to help you schedule, reschedule or cancel an appointment. How can I assist you today?";
      assert.equal(ctrl.checkModelUtteranceText(greetingLine).suppress, false);
      ctrl.onGeminiTurnComplete(greetingLine);
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      assert.equal(ctrl.hasGreetingBeenSpoken(), true);
      assert.equal(ctrl.getGreetingSpokenCount(), 1);

      // Capture contact details (name + age + phone) -> triggers milestone compaction
      collected.ingestCallerUtterance('Mera naam Krishna Gupta hai.', 'name', TEST_DOCTORS, fixedNow);
      collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, fixedNow);
      collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, fixedNow);
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'service');

      const compactDecision = ctxMgr.shouldCompactSession(collected.getDetails(), 3);
      assert.equal(compactDecision.shouldCompact, true);
      const compactBlock = ctxMgr.buildCompactedContextBlock(
        collected.getDetails(),
        ctrl.getCurrentField()
      );
      assert.ok(compactBlock.promptBlock.includes('greeting DONE'));

      // Handover to gen 2
      const res = await handover.performHandover({
        openReplacement: async (gen) => ({ id: `gen-${gen}`, closed: false }),
        closeSession: (s) => {
          s.closed = true;
        },
        replayAudioFrame: () => {},
        isCallClosed: () => false,
      });
      assert.equal(res.ok, true);
      assert.equal(res.generation, 2);

      // Caller speaks after compaction -> if model tries to repeat the greeting, guard suppresses it!
      ctrl.onCallerTranscript('Daant toot gaya hai.');
      ctrl.shouldForwardModelAudio();
      const repeatAttempt = ctrl.checkModelUtteranceText(greetingLine);
      assert.equal(repeatAttempt.suppress, true);
      assert.equal(repeatAttempt.reason, 'repeated_greeting_guard');
      assert.equal(ctrl.shouldForwardModelAudio().allowed, false);
      ctrl.onGeminiTurnComplete(greetingLine);
      assert.equal(
        ctrl.getGreetingSpokenCount(),
        1,
        'Greeting spoken count must remain strictly 1 after compaction'
      );

      // Continuation turn on the actual next field succeeds cleanly
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      const continuationLine =
        'Ji, daant ke ilaaj ke liye Dr. Rohan Kulkarni aur Dr. Meera Deshmukh available hain. Aap kisse milna chahenge?';
      assert.equal(ctrl.checkModelUtteranceText(continuationLine).suppress, false);
      assert.equal(isRepeatedGreetingUtterance(continuationLine), false);
      ctrl.onGeminiTurnComplete(continuationLine);
      assert.equal(ctrl.getGreetingSpokenCount(), 1);

      // Premature confirmation detection catches asking to confirm while date/time are missing
      assert.equal(
        detectAskedFieldInAgentText('Kya main ye saari details confirm kar doon?'),
        'confirm'
      );
      assert.notEqual(ctrl.getCurrentField(), 'confirm');
    } finally {
      ctrl.dispose();
    }
  });

  it('(d) resolves relative & Hindi dates ("kal", "parso", "10 tareek"), handles post-confirmation date change, and enforces SAID = DONE on conflicts', async () => {
    // 1. Date resolution (relative + Devanagari + "10 tareek" + month-first)
    assert.equal(resolveDateFromSpeech('kal', fixedNow), '2026-12-07');
    assert.equal(resolveDateFromSpeech('कल', fixedNow), '2026-12-07');
    assert.equal(resolveDateFromSpeech('parso', fixedNow), '2026-12-08');
    assert.equal(resolveDateFromSpeech('परसों', fixedNow), '2026-12-08');
    assert.equal(resolveDateFromSpeech('10 tareek ko kar dijiye', fixedNow), '2026-12-10');
    assert.equal(resolveDateFromSpeech('10 तारीख को कर दीजिए', fixedNow), '2026-12-10');
    assert.equal(resolveDateFromSpeech('दस तारीख', fixedNow), '2026-12-10');
    assert.equal(resolveDateFromSpeech('December 10', fixedNow), '2026-12-10');
    assert.equal(formatReadableCalendarDate('2026-12-10'), '10 December 2026');

    const { repo, bookings } = createTestRepo([
      // Existing conflicting slot on 2026-12-07 6:00 PM for Dr. Rohan Kulkarni to verify SAID=DONE
      {
        id: 'APT-BUSY-1',
        patient_name: 'Other Patient',
        age: 40,
        phone: '9999988888',
        service_or_problem: 'Root Canal',
        doctor_name: 'Dr. Rohan Kulkarni',
        appointment_date: '2026-12-07',
        appointment_time: '6:00 PM',
        status: 'booked',
        source: 'agent_call',
        no_show_reason: null,
        followup_status: 'none',
        created_at: '2026-12-05T10:00:00.000Z',
        updated_at: '2026-12-05T10:00:00.000Z',
        full_transcript: [],
      },
    ]);

    const collected = new CallCollectedState();
    collected.ingestCallerUtterance('Mera naam Krishna Gupta hai.', 'name', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('Daant toot gaya hai, Dr. Rohan Kulkarni', 'service', TEST_DOCTORS, fixedNow);
    collected.ingestCallerUtterance('Kal 6 baje', 'date', TEST_DOCTORS, fixedNow);
    assert.equal(collected.getDetails().date, '2026-12-07');
    assert.equal(collected.getDetails().time, '6:00 PM');

    // Caller confirms first slot -> slot conflict occurs (SAID = DONE!)
    collected.ingestCallerUtterance('Haan bilkul sahi hai', 'confirm', TEST_DOCTORS, fixedNow);
    const conflictRes = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: collected.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-07',
        time: '6:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        isReconfirmationRequired: () => collected.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next),
      }
    );
    assert.equal(conflictRes.response.ok, false);
    assert.equal(conflictRes.response.conflict, true);
    assert.equal(conflictRes.response.do_not_confirm, true);

    // False confirmation detector catches claiming confirmation on a blocked slot
    assert.equal(
      isFalseBookingConfirmationReply('Main aapki appointment confirm kar raha hoon.'),
      true
    );
    assert.equal(
      isFalseBookingConfirmationReply('Aapki appointment book ho gayi hai.'),
      true
    );
    assert.equal(
      isFalseBookingConfirmationReply('Kya main ye saari details confirm kar doon?'),
      false
    );

    // Caller changes date & time AFTER confirming: "10 tareek ko 5 baje kar dijiye"
    collected.ingestCallerUtterance(
      '10 tareek ko 5 baje kar dijiye',
      'confirm',
      TEST_DOCTORS,
      fixedNow
    );
    assert.equal(collected.getDetails().date, '2026-12-10');
    assert.equal(collected.getDetails().time, '5:00 PM');
    assert.equal(collected.getDetails().confirmed, false);
    assert.equal(collected.isReconfirmationRequired(), true);

    // Saving BEFORE re-confirmation OR with stale date MUST be blocked!
    const preReconfirmSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: collected.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-10',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        isReconfirmationRequired: () => collected.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next),
      }
    );
    assert.equal(preReconfirmSave.response.ok, false);
    assert.equal(preReconfirmSave.response.blocked_reason, 'reconfirmation_required');

    // Caller re-confirms updated 10 December 5:00 PM slot
    collected.ingestCallerUtterance('Haan ji, bilkul sahi hai', 'confirm', TEST_DOCTORS, fixedNow);
    assert.equal(collected.isReconfirmationRequired(), false);

    // Trying to save the OLD date (2026-12-07) is STILL blocked (date_mismatch)!
    const staleDateSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: collected.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-07',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        isReconfirmationRequired: () => collected.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next),
      }
    );
    assert.equal(staleDateSave.response.ok, false);
    assert.equal(staleDateSave.response.blocked_reason, 'date_mismatch');

    // Final save with caller's LAST instruction (2026-12-10, 5:00 PM) succeeds & exact_readback matches!
    const finalSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: collected.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-10',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        isReconfirmationRequired: () => collected.isReconfirmationRequired(),
        getTranscript: () => [],
        getDetails: () => collected.getDetails(),
        setDetails: (next) => collected.applyToolPatch(next, { allowOverwriteLocked: true, lockDoctor: true }),
      }
    );
    assert.equal(finalSave.response.ok, true);
    assert.equal(finalSave.booking?.appointment_date, '2026-12-10');
    assert.equal(finalSave.booking?.appointment_time, '5:00 PM');
    assert.equal(bookings.length, 2);
    const readback = finalSave.response.exact_readback as Record<string, string>;
    assert.equal(readback.appointment_date, '2026-12-10');
    assert.equal(readback.readable_date, '10 December 2026');
    assert.equal(readback.appointment_time, '5:00 PM');
    assert.equal(readback.doctor_name, 'Dr. Rohan Kulkarni');
  });

  it('(e) stores the phone number digit-exact as confirmed and NEVER garbles into "10460 64055" or substitutes an old booking phone', async () => {
    // 1. Garbled 12-digit concatenation ("941046064055") MUST NOT be sliced into "10460 64055"!
    assert.equal(isValidPhone('941046064055'), false);
    const garbledExtracted = extractSpokenPhoneDigits('941046064055');
    assert.equal(isValidPhone(garbledExtracted), false);
    assert.notEqual(garbledExtracted, '1046064055');

    // 2. Standalone 10-digit phone followed by stray digits ("9410460640 55") preserves exact "9410460640"
    assert.equal(extractSpokenPhoneDigits('9410460640 55'), '9410460640');

    // 3. CallCollectedState refuses to lock garbled >10 digits or <10 digits
    const state = new CallCollectedState();
    state.ingestCallerUtterance('941046064055', 'phone', TEST_DOCTORS, fixedNow);
    assert.equal(state.getDetails().phone, '');
    assert.equal(state.isFieldLocked('phone'), false);

    state.ingestCallerUtterance('94104 606', 'phone', TEST_DOCTORS, fixedNow);
    assert.equal(state.getDetails().phone, '');

    // 4. Exact 10-digit number spoken cleanly locks digit-for-digit
    state.ingestCallerUtterance('Mera number 9410460640 hai.', 'phone', TEST_DOCTORS, fixedNow);
    assert.equal(state.getDetails().phone, '94104 60640');
    assert.equal(normalizePhoneDigits(state.getDetails().phone), '9410460640');

    // 5. Attempting to save with an old booking's phone (9410453210) or garbled phone is BLOCKED!
    const { repo, bookings } = createTestRepo();
    state.ingestCallerUtterance('Mera naam Krishna Gupta hai.', 'name', TEST_DOCTORS, fixedNow);
    state.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, fixedNow);
    state.ingestCallerUtterance('Broken tooth, Dr. Rohan Kulkarni', 'service', TEST_DOCTORS, fixedNow);
    state.ingestCallerUtterance('10 tareek ko 5 baje', 'date', TEST_DOCTORS, fixedNow);

    const oldPhoneSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410453210',
        service: state.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-10',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (next) => state.applyToolPatch(next),
      }
    );
    assert.equal(oldPhoneSave.response.ok, false);
    assert.equal(oldPhoneSave.response.blocked_reason, 'phone_mismatch');
    assert.equal(bookings.length, 0);

    // 6. Saving with the confirmed phone stores exact "9410460640"
    const exactSave = await executeAgentTool(
      'save_booking',
      {
        name: 'Krishna Gupta',
        age: 25,
        phone: '9410460640',
        service: state.getDetails().service,
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-10',
        time: '5:00 PM',
      },
      {
        settings: TEST_SETTINGS,
        repo,
        syncHook: NOOP_SYNC_HOOK,
        mode: 'inbound',
        requireCapturedInCall: true,
        getTranscript: () => [],
        getDetails: () => state.getDetails(),
        setDetails: (next) => state.applyToolPatch(next, { allowOverwriteLocked: true, lockDoctor: true }),
      }
    );
    assert.equal(exactSave.response.ok, true);
    assert.equal(exactSave.booking?.phone, '9410460640');
    assert.equal(bookings.length, 1);
  });
});
