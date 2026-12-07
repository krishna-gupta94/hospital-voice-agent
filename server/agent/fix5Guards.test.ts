import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_COLLECTED_DETAILS,
  type BookingRecord,
  type DoctorRecord,
  type HospitalSettings,
} from '../../shared/types';
import type { ClinicDataStore } from '../db/clinicRepository';
import { CallCollectedState } from './collectedState';
import { ConversationController } from './conversationController';
import { normalizePhoneDigits } from './detailExtractor';
import {
  CLARIFICATION_LINE,
  SILENCE_BRIDGE_DELAY_MS,
  SILENCE_BRIDGE_LINE,
  SessionToolCache,
  validateOutboundSpeech,
} from './outboundSpeechGuard';
import { executeAgentTool } from './tools';

const TEST_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'General Medicine'],
  clinic_timings: 'Mon-Sat 9 AM - 8 PM',
  address: '12 MG Road, Lucknow',
  human_callback_number: '9999000011',
  default_language: 'hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 30,
  updated_at: '2026-12-06T00:00:00.000Z',
};

const TEST_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    doctor_name: 'Dr. Rohan Kulkarni',
    specializations_text: 'Dentist, Dental Surgery, Toothache, Broken Tooth',
    specialization_tags: ['dentist', 'dental', 'broken tooth', 'tooth', 'daant'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'doc-2',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text: 'Dentist, Cosmetic Dentistry, Teeth Cleaning',
    specialization_tags: ['dentist', 'dental', 'cleaning', 'tooth', 'daant'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

function createTestRepo(initialBookings: BookingRecord[] = []) {
  const bookings: BookingRecord[] = initialBookings.map((b) => ({ ...b }));
  let seq = 500;
  let doctorListReads = 0;

  const repo = {
    getSettings: async () => TEST_SETTINGS,
    listDoctors: async () => {
      doctorListReads += 1;
      return TEST_DOCTORS;
    },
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
          targetPhone && normalizePhoneDigits(b.phone) === targetPhone;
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
        id: `APT-FIX5-${++seq}`,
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

  return {
    repo,
    bookings,
    getDoctorListReads: () => doctorListReads,
  };
}

function syncControllerWithState(
  ctrl: ConversationController,
  collected: CallCollectedState,
  savedBooking: BookingRecord | null = null,
  now = new Date('2026-12-06T12:00:00Z')
): void {
  ctrl.syncDetails(collected.getDetails());
  const pending = collected.getPendingFieldChange();
  if (pending) {
    ctrl.unlockForSingleFieldChange(pending.field);
  } else if (collected.getDetails().confirmed && !collected.isReconfirmationRequired()) {
    ctrl.lockConfirmation();
  }
  ctrl.syncGuardContext({
    details: collected.getDetails(),
    savedBooking,
    lockedFields: collected.getLockedFieldSet(),
    hospitalCallbackNumber: TEST_SETTINGS.human_callback_number,
    now,
  });
}

describe('Fix Prompt #5 — Server-Side Outbound Speech, Step Lock, Confirmation Lock, Order & Silence Guards', () => {
  it('(a) emits the phone question AT MOST ONCE even when caller replies unclearly twice — uses clarification line instead', () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const now = new Date('2026-12-06T12:00:00Z');

    try {
      // Greeting
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, thank you for calling Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      // Capture name & age -> current step is now 'phone'
      collected.ingestCallerUtterance('Mera naam Krishna Gupta hai.', 'name', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Meri umar 25 saal hai.', 'age', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.getCurrentField(), 'phone');

      // Turn 1: Phone question emitted ONCE -> allowed!
      ctrl.onCallerTranscript('Haan ji');
      ctrl.shouldForwardModelAudio();
      const firstPhoneQ = ctrl.checkModelUtteranceText(
        'Dhanyavaad Krishna ji. Kripya apna 10-digit mobile number batayein.'
      );
      assert.equal(firstPhoneQ.suppress, false);
      ctrl.onGeminiTurnComplete(
        'Dhanyavaad Krishna ji. Kripya apna 10-digit mobile number batayein.'
      );
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      assert.equal(ctrl.hasStepQuestionBeenEmitted('phone'), true);

      // Caller replies unclearly #1 (phone still empty) -> model tries to emit phone question a 2nd time -> BLOCKED!
      ctrl.onCallerTranscript('Hello haan sunai de raha hai');
      ctrl.shouldForwardModelAudio();
      const secondPhoneAttempt = ctrl.checkModelUtteranceText(
        'Kripya apna 10-digit mobile number batayein.'
      );
      assert.equal(secondPhoneAttempt.suppress, true);
      assert.equal(secondPhoneAttempt.reason, 'step_question_already_asked');
      assert.equal(secondPhoneAttempt.replacement, CLARIFICATION_LINE);
      ctrl.onGeminiTurnComplete('Kripya apna 10-digit mobile number batayein.');

      // Recovery emits the short clarification line instead -> ALLOWED!
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      const clarify1 = ctrl.checkModelUtteranceText(CLARIFICATION_LINE);
      assert.equal(clarify1.suppress, false);
      ctrl.onGeminiTurnComplete(CLARIFICATION_LINE);
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Caller replies unclearly #2 -> model tries a differently worded phone question a 3rd time -> STILL BLOCKED!
      ctrl.onCallerTranscript('Dobara boliye');
      ctrl.shouldForwardModelAudio();
      const thirdPhoneAttempt = ctrl.checkModelUtteranceText(
        'Aapka phone number kya hai, kripya share karein?'
      );
      assert.equal(thirdPhoneAttempt.suppress, true);
      assert.equal(thirdPhoneAttempt.reason, 'step_question_already_asked');
      assert.equal(thirdPhoneAttempt.replacement, CLARIFICATION_LINE);
    } finally {
      ctrl.dispose();
    }
  });

  it('(b) blocks invented phone digit readback ("1 2 3 4 5 6 7 8 0") when collectedState.phone is empty', () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const now = new Date('2026-12-06T12:00:00Z');

    try {
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      collected.ingestCallerUtterance('Krishna Gupta', 'name', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(collected.getDetails().phone, '');

      // Direct unit check on outbound guard
      const directVerdict = validateOutboundSpeech({
        text: 'Aapka number hai 1 2 3 4 5 6 7 8 0. Kya yeh sahi hai?',
        details: collected.getDetails(),
        currentStep: 'phone',
        stepQuestionsEmitted: new Set(['phone']),
        lockedFields: collected.getLockedFieldSet(),
        confirmationLocked: false,
        hospitalCallbackNumber: TEST_SETTINGS.human_callback_number,
        now,
      });
      assert.equal(directVerdict.allowed, false);
      assert.equal(directVerdict.reason, 'invented_phone_readback');
      assert.equal(directVerdict.replacement, CLARIFICATION_LINE);

      // End-to-end mid-stream check through ConversationController
      ctrl.markStepQuestionEmitted('phone');
      ctrl.onCallerTranscript('Haan');
      ctrl.shouldForwardModelAudio();
      const streamCheck = ctrl.checkModelUtteranceText(
        'Aapka number hai 1 2 3 4 5 6 7 8 0. Kya yeh sahi hai?'
      );
      assert.equal(streamCheck.suppress, true);
      assert.equal(streamCheck.reason, 'invented_phone_readback');
      assert.equal(streamCheck.replacement, CLARIFICATION_LINE);
      // Audio forwarding for that suppressed turn is immediately blocked!
      assert.equal(ctrl.shouldForwardModelAudio().allowed, false);

      // Hospital's own callback number is still allowed (never false-positive blocked)
      const callbackVerdict = validateOutboundSpeech({
        text: `Aap hamare reception number ${TEST_SETTINGS.human_callback_number} par call kar sakte hain.`,
        details: collected.getDetails(),
        currentStep: 'phone',
        stepQuestionsEmitted: new Set(),
        lockedFields: collected.getLockedFieldSet(),
        confirmationLocked: false,
        hospitalCallbackNumber: TEST_SETTINGS.human_callback_number,
        now,
      });
      assert.equal(callbackVerdict.allowed, true);
    } finally {
      ctrl.dispose();
    }
  });

  it('(c) locks confirmation after caller confirms — blocks a 2nd confirmation request and blocks re-asking confirmed time (5:00 PM)', () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const now = new Date('2026-12-06T12:00:00Z');

    try {
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      // Capture all 6 fields + doctor cleanly
      collected.ingestCallerUtterance('Krishna Gupta', 'name', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Daant toot gaya hai', 'service', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Dr. Rohan Kulkarni', 'doctor', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Kal', 'date', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('5:00 PM', 'time', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.getCurrentField(), 'confirm');
      assert.equal(collected.getDetails().time, '5:00 PM');

      // Agent asks confirmation ONCE -> allowed
      ctrl.onCallerTranscript('5 baje theek hai');
      ctrl.shouldForwardModelAudio();
      const confirm1 = ctrl.checkModelUtteranceText(
        'Krishna Gupta, 25 saal, 9410460640, Dr. Rohan Kulkarni, 7 December, 5:00 PM. Kya ye saari details sahi hain?'
      );
      assert.equal(confirm1.suppress, false);
      ctrl.onGeminiTurnComplete(
        'Krishna Gupta, 25 saal, 9410460640, Dr. Rohan Kulkarni, 7 December, 5:00 PM. Kya ye saari details sahi hain?'
      );
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Caller confirms -> confirmation becomes HARD-LOCKED!
      collected.ingestCallerUtterance('Haan bilkul sahi hai, confirm kar dijiye.', 'confirm', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(collected.getDetails().confirmed, true);
      assert.equal(ctrl.isConfirmationLocked(), true);

      // Attempt 1: Agent tries to emit a 2nd confirmation summary -> IMPOSSIBLE (blocked)!
      ctrl.onCallerTranscript('Haan ji');
      ctrl.shouldForwardModelAudio();
      const confirm2 = ctrl.checkModelUtteranceText(
        'Ek baar phir confirm kar dijiye — kya main ye saari details confirm kar doon?'
      );
      assert.equal(confirm2.suppress, true);
      assert.equal(confirm2.reason, 'confirmation_already_locked');
      ctrl.onGeminiTurnComplete(
        'Ek baar phir confirm kar dijiye — kya main ye saari details confirm kar doon?'
      );

      // Attempt 2: Agent tries to re-ask the confirmed time (e.g. trying to move 5:00 PM -> 7:00 PM) -> BLOCKED!
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      const reaskTime = ctrl.checkModelUtteranceText(
        'Aapko kis samay ka slot chahiye? Kya 7:00 PM theek rahega?'
      );
      assert.equal(reaskTime.suppress, true);
      assert.ok(
        reaskTime.reason === 'mismatched_time_readback' ||
          reaskTime.reason === 'locked_field_reask',
        `Expected mismatched_time_readback or locked_field_reask, got ${reaskTime.reason}`
      );
      ctrl.onGeminiTurnComplete('Aapko kis samay ka slot chahiye?');

      // Pure re-ask of time without citing 7:00 PM is ALSO blocked by locked_field_reask!
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      const plainReaskTime = ctrl.checkModelUtteranceText(
        'Aapko kis samay ka slot chahiye?'
      );
      assert.equal(plainReaskTime.suppress, true);
      assert.equal(plainReaskTime.reason, 'locked_field_reask');

      // Confirmed time stays 5:00 PM untouched!
      assert.equal(collected.getDetails().time, '5:00 PM');
    } finally {
      ctrl.dispose();
    }
  });

  it('(d) enforces strict step order — date question CANNOT be emitted before problem AND doctor are captured', () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const now = new Date('2026-12-06T12:00:00Z');

    try {
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      // Capture name, age, phone -> problem (service) & doctor still empty!
      collected.ingestCallerUtterance('Krishna Gupta', 'name', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.getCurrentField(), 'service');

      // Attempt 1: Asking date while problem is missing -> BLOCKED!
      ctrl.onCallerTranscript('9410460640');
      ctrl.shouldForwardModelAudio();
      const dateBeforeProblem = ctrl.checkModelUtteranceText(
        'Aapko kis tareekh ki appointment chahiye?'
      );
      assert.equal(dateBeforeProblem.suppress, true);
      assert.equal(dateBeforeProblem.reason, 'out_of_order_step');
      ctrl.onGeminiTurnComplete('Aapko kis tareekh ki appointment chahiye?');

      // Now capture problem ONLY (doctor still missing!) -> currentField MUST be 'doctor'!
      collected.ingestCallerUtterance('Mere daant mein dard hai.', 'service', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.getCurrentField(), 'doctor');

      // Attempt 2: Asking date before doctor is chosen -> STILL BLOCKED!
      ctrl.onCallerTranscript('Daant mein dard hai');
      ctrl.shouldForwardModelAudio();
      const dateBeforeDoctor = ctrl.checkModelUtteranceText(
        'Aapko kis din ki appointment chahiye?'
      );
      assert.equal(dateBeforeDoctor.suppress, true);
      assert.equal(dateBeforeDoctor.reason, 'out_of_order_step');
      ctrl.onGeminiTurnComplete('Aapko kis din ki appointment chahiye?');

      // Capture doctor -> currentField advances to 'date', NOW date question is ALLOWED!
      collected.ingestCallerUtterance('Dr. Rohan Kulkarni', 'doctor', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.getCurrentField(), 'date');

      ctrl.onCallerTranscript('Dr. Rohan Kulkarni');
      ctrl.shouldForwardModelAudio();
      const dateAfterDoctor = ctrl.checkModelUtteranceText(
        'Aapko kis tareekh ki appointment chahiye?'
      );
      assert.equal(dateAfterDoctor.suppress, false);
    } finally {
      ctrl.dispose();
    }
  });

  it('(e) caller-volunteered change to one confirmed field re-confirms ONLY that field and saved booking matches it', async () => {
    const { repo } = createTestRepo();
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const now = new Date('2026-12-06T12:00:00Z');

    try {
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      // Complete intake & initial confirmation with 5:00 PM on 2026-12-07
      collected.ingestCallerUtterance('Krishna Gupta', 'name', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('25 saal', 'age', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('9410460640', 'phone', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Broken tooth', 'service', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Dr. Rohan Kulkarni', 'doctor', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Kal', 'date', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('5:00 PM', 'time', TEST_DOCTORS, now);
      collected.ingestCallerUtterance('Haan confirm kar dijiye', 'confirm', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(ctrl.isConfirmationLocked(), true);
      assert.equal(collected.getDetails().time, '5:00 PM');

      // Caller volunteers a change to ONE confirmed field: time -> 6:00 PM!
      const changeRes = collected.ingestCallerUtterance(
        'Actually time 6:00 PM kar dijiye.',
        'confirm',
        TEST_DOCTORS,
        now
      );
      syncControllerWithState(ctrl, collected, null, now);

      assert.equal(changeRes.volunteeredChange?.field, 'time');
      assert.equal(changeRes.volunteeredChange?.previousValue, '5:00 PM');
      assert.equal(changeRes.volunteeredChange?.newValue, '6:00 PM');
      assert.equal(ctrl.getPendingChangeField(), 'time');
      assert.equal(collected.isReconfirmationRequired(), true);
      // All other fields stay intact & locked!
      assert.equal(collected.getDetails().name, 'Krishna Gupta');
      assert.equal(collected.getDetails().date, '2026-12-07');
      assert.equal(collected.getDetails().doctor_name, 'Dr. Rohan Kulkarni');

      // Trying to recite the full 6-field confirmation recap is BLOCKED — only single-field re-confirm allowed!
      ctrl.onCallerTranscript('Actually time 6:00 PM kar dijiye.');
      ctrl.shouldForwardModelAudio();
      const fullRecapBlocked = ctrl.checkModelUtteranceText(
        'Krishna Gupta, 25 saal, 9410460640, Dr. Rohan Kulkarni, 7 December, 6:00 PM — kya ye saari details sahi hain?'
      );
      assert.equal(fullRecapBlocked.suppress, true);
      assert.equal(fullRecapBlocked.reason, 'single_field_reconfirm_only');
      ctrl.onGeminiTurnComplete('full recap blocked');

      // Re-confirming ONLY that single changed field IS ALLOWED!
      const singleFieldPrompt = collected.buildSingleFieldReconfirmPrompt()!;
      assert.ok(singleFieldPrompt.includes('6:00 PM'));
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      const singleCheck = ctrl.checkModelUtteranceText(singleFieldPrompt);
      assert.equal(singleCheck.suppress, false);
      ctrl.onGeminiTurnComplete(singleFieldPrompt);
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Caller confirms the single changed field -> pendingFieldChange clears, confirmation re-locks!
      collected.ingestCallerUtterance('Haan theek hai', 'confirm', TEST_DOCTORS, now);
      syncControllerWithState(ctrl, collected, null, now);
      assert.equal(collected.getPendingFieldChange(), null);
      assert.equal(collected.isReconfirmationRequired(), false);
      assert.equal(collected.getDetails().confirmed, true);
      assert.equal(ctrl.isConfirmationLocked(), true);

      // Save booking and verify persisted record matches caller's updated 6:00 PM!
      const saveResult = await executeAgentTool(
        'save_booking',
        {
          name: collected.getDetails().name,
          age: Number(collected.getDetails().age),
          phone: collected.getDetails().phone,
          service: collected.getDetails().service,
          doctor_name: collected.getDetails().doctor_name,
          date: collected.getDetails().date,
          time: collected.getDetails().time,
        },
        {
          settings: TEST_SETTINGS,
          repo,
          syncHook: {
            name: 'test-noop',
            onBookingCreated: async () => {},
            onBookingRescheduled: async () => {},
            onBookingCancelled: async () => {},
          },
          requireCapturedInCall: true,
          isReconfirmationRequired: () => collected.isReconfirmationRequired(),
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: () => {},
        }
      );

      assert.equal(saveResult.response.ok, true);
      assert.equal(saveResult.booking?.appointment_time, '6:00 PM');
      assert.equal(saveResult.booking?.appointment_date, '2026-12-07');
      assert.equal(saveResult.booking?.doctor_name, 'Dr. Rohan Kulkarni');
      assert.equal(saveResult.booking?.phone, '9410460640');
    } finally {
      ctrl.dispose();
    }
  });

  it('enforces Rule 5: single 6.5s bridging line per gap, no back-to-back non-bridging agent turns, and per-session tool cache', async () => {
    assert.equal(SILENCE_BRIDGE_DELAY_MS, 6_500);
    assert.equal(SILENCE_BRIDGE_LINE, 'Ek second, check kar rahi hoon…');

    // 5a & 5b: Bridging line allowed at most ONCE per gap; back-to-back non-bridging responses blocked
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    try {
      const greetId = ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(greetId);

      ctrl.onCallerTranscript('Dr. Rohan kab milte hain?');
      assert.equal(ctrl.allowBridgingOutput(), true);
      assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
      const bridgeDone = ctrl.onGeminiTurnComplete(SILENCE_BRIDGE_LINE);
      assert.equal(bridgeDone.isBridging, true);

      // 2nd bridging line in the same gap is BLOCKED!
      assert.equal(ctrl.allowBridgingOutput(), false);

      // The real substantive answer after bridging IS allowed
      assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
      ctrl.onGeminiTurnComplete(
        'Dr. Rohan Kulkarni Monday se Saturday subah 10 se shaam 6 baje tak milte hain.'
      );

      // A 2nd back-to-back non-bridging agent response without an intervening caller turn is BLOCKED!
      assert.equal(ctrl.shouldForwardModelAudio().allowed, false);
      assert.equal(
        ctrl.checkModelUtteranceText('Kripya apna naam batayein.').suppress,
        true
      );
      // Even a read-only tool call cannot grant a 2nd back-to-back non-bridging turn!
      ctrl.onToolCall('get_hospital_info', INITIAL_COLLECTED_DETAILS);
      assert.equal(ctrl.shouldForwardModelAudio().allowed, false);
    } finally {
      ctrl.dispose();
    }

    // 5c: Per-session cache for read-only tools (get_doctor_schedule, get_hospital_info, get_doctors_for_problem)
    const { repo, getDoctorListReads } = createTestRepo();
    const cache = new SessionToolCache();

    const runToolWithCache = async (
      name: string,
      args: Record<string, unknown>
    ) => {
      const hit = cache.get(name, args);
      if (hit) return hit;
      const fresh = await executeAgentTool(name, args, {
        settings: TEST_SETTINGS,
        repo,
        syncHook: {
          name: 'noop',
          onBookingCreated: async () => {},
          onBookingRescheduled: async () => {},
          onBookingCancelled: async () => {},
        },
        getTranscript: () => [],
        getDetails: () => INITIAL_COLLECTED_DETAILS,
        setDetails: () => {},
      });
      cache.set(name, args, fresh);
      return fresh;
    };

    const first = await runToolWithCache('get_doctors_for_problem', {
      problem: 'Broken Tooth',
    });
    assert.equal(first.response.ok, true);
    const readsAfterFirst = getDoctorListReads();

    // Identical lookup (even with different casing/spacing) hits session cache with ZERO extra repo calls!
    const second = await runToolWithCache('get_doctors_for_problem', {
      problem: '  broken   tooth ',
    });
    assert.equal(second.cached, true);
    assert.equal(getDoctorListReads(), readsAfterFirst);
    assert.equal(cache.getStats().hits, 1);

    // Doctor schedule lookup caches too, and invalidates cleanly on booking mutation
    await runToolWithCache('get_doctor_schedule', {
      doctor_name: 'Dr. Rohan Kulkarni',
      date: '2026-12-07',
    });
    const cachedSchedule = await runToolWithCache('get_doctor_schedule', {
      doctor_name: 'dr. rohan kulkarni',
      date: '2026-12-07',
    });
    assert.equal(cachedSchedule.cached, true);
    assert.equal(cache.getStats().hits, 2);

    cache.invalidateSchedules();
    assert.equal(
      cache.get('get_doctor_schedule', {
        doctor_name: 'Dr. Rohan Kulkarni',
        date: '2026-12-07',
      }),
      undefined
    );
  });
});
