import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  BookingRecord,
  DoctorRecord,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types';
import { CallCollectedState, cleanPersonName } from './collectedState';
import { ConversationController } from './conversationController';
import { extractDetailsFromTurn } from './detailExtractor';
import { isUnexpectedCancellationReply } from './replyCompleteness';
import { executeAgentTool } from './tools';
import type { ClinicDataStore } from '../db/clinicRepository';

const TEST_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics'],
  clinic_timings: 'Mon-Sat 9 AM - 8 PM',
  address: '42 MG Road, Indore',
  human_callback_number: '+91 98260 12345',
  default_language: 'hinglish',
  autocall_enabled: false,
  autocall_grace_minutes: 30,
  updated_at: '2026-12-06T00:00:00Z',
};

const TEST_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dentist, Tooth Pain, Root Canal',
    specialization_tags: ['dentist', 'tooth pain', 'root canal'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 2:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
];

function createFakeRepo(): { repo: ClinicDataStore; bookings: BookingRecord[] } {
  const bookings: BookingRecord[] = [];
  const repo = {
    getSettings: async () => TEST_SETTINGS,
    listDoctors: async () => TEST_DOCTORS,
    findDoctorByName: async (name: string) =>
      TEST_DOCTORS.find((d) =>
        d.doctor_name.toLowerCase().includes(name.toLowerCase())
      ) ?? null,
    createAppointment: async (input: {
      patient_name: string;
      age: number;
      phone: string;
      service_or_problem: string;
      doctor_name: string;
      appointment_date: string;
      appointment_time: string;
      source: 'agent_call';
      full_transcript: TranscriptEntry[];
    }) => {
      const booking: BookingRecord = {
        id: `APT-${bookings.length + 1}`,
        patient_name: input.patient_name,
        age: input.age,
        phone: input.phone,
        service_or_problem: input.service_or_problem,
        doctor_name: input.doctor_name,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        status: 'booked',
        source: input.source,
        no_show_reason: null,
        followup_status: 'none',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        full_transcript: input.full_transcript,
      };
      bookings.push(booking);
      return { booking };
    },
    cancelAppointment: async () => null,
  } as unknown as ClinicDataStore;
  return { repo, bookings };
}

describe('Regression Fix (CALL-D83791F2): Flow Progression, Cancellation Guard & Name Cleanup', () => {
  it('(a) completes the full 7-field booking flow cleanly in a single session without compaction', async () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const { repo, bookings } = createFakeRepo();

    try {
      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete(
        'Namaste, Sunrise Health Hospital me aapka swagat hai. Main aapki kya madad kar sakti hoon?'
      );
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      assert.equal(ctrl.getCurrentField(), 'name');

      const turns: Array<{ text: string; expectedNext: string }> = [
        { text: 'Mera naam Meenu Gupta hai.', expectedNext: 'age' },
        { text: 'Meri umar 32 saal hai.', expectedNext: 'phone' },
        { text: '9876543210', expectedNext: 'service' },
      ];

      for (const t of turns) {
        const preField = ctrl.getCurrentField();
        collected.ingestCallerUtterance(t.text, preField, TEST_DOCTORS);
        ctrl.onCallerTranscript(t.text);
        ctrl.syncDetails(collected.getDetails());
        assert.equal(ctrl.getCurrentField(), t.expectedNext);

        ctrl.shouldForwardModelAudio();
        ctrl.onGeminiTurnComplete(`Dhanyavaad, ab ${t.expectedNext} batayein.`);
        ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      }

      assert.equal(ctrl.getCurrentField(), 'service');
      assert.equal(collected.getDetails().name, 'Meenu Gupta');
      assert.equal(collected.getDetails().age, '32');

      collected.ingestCallerUtterance(
        'Daant mein dard hai, Dr. Ananya Sharma se milna hai',
        ctrl.getCurrentField(),
        TEST_DOCTORS
      );
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'date');

      collected.ingestCallerUtterance(
        'Kal subah 11 baje',
        ctrl.getCurrentField(),
        TEST_DOCTORS,
        new Date('2026-12-06T10:00:00Z')
      );
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'confirm');

      collected.ingestCallerUtterance(
        'Haan, bilkul sahi hai.',
        'confirm',
        TEST_DOCTORS,
        new Date('2026-12-06T10:00:00Z')
      );
      ctrl.syncDetails(collected.getDetails());

      const saveRes = await executeAgentTool(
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
          mode: 'inbound',
          now: new Date('2026-12-06T10:00:00Z'),
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: (next) =>
            collected.applyToolPatch(next, { now: new Date('2026-12-06T10:00:00Z') }),
        }
      );

      assert.equal(saveRes.response.ok, true);
      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].patient_name, 'Meenu Gupta');
      assert.equal(bookings[0].age, 32);
    } finally {
      ctrl.dispose();
    }
  });

  it('(b) age capture advances flow strictly past greeting to phone and NEVER enters the cancellation branch', async () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const { repo } = createFakeRepo();

    try {
      ctrl.beginInitialGreeting();
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Namaste, Sunrise Health Hospital me aapka swagat hai.');
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      assert.equal(ctrl.getCurrentField(), 'name');

      collected.ingestCallerUtterance('Mera naam Meenu Gupta hai.', 'name');
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'age');
      assert.equal(collected.getDetails().intent, 'booking');

      collected.ingestCallerUtterance('मेरी उम्र 32 साल है।', 'age');
      ctrl.syncDetails(collected.getDetails());
      assert.equal(ctrl.getCurrentField(), 'phone');
      assert.equal(collected.getDetails().age, '32');
      assert.equal(
        collected.getDetails().intent,
        'booking',
        'Capturing age must keep booking intent and NEVER switch to cancel'
      );

      const stuckCtrl = new ConversationController({ onSilenceAction: () => {} });
      try {
        stuckCtrl.beginInitialGreeting();
        stuckCtrl.syncDetails(collected.getDetails());
        assert.equal(stuckCtrl.getCurrentField(), 'phone');
      } finally {
        stuckCtrl.dispose();
      }

      assert.equal(
        isUnexpectedCancellationReply(
          'Booking cancel karne ke liye kripya apna naam batayein.',
          collected.getDetails().intent
        ),
        true
      );
      assert.equal(
        isUnexpectedCancellationReply(
          'Please share your name to cancel the booking.',
          collected.getDetails().intent
        ),
        true
      );
      assert.equal(
        isUnexpectedCancellationReply(
          "Hello, thank you for calling Sunrise. I'm here to help you schedule, reschedule or cancel an appointment.",
          'unknown'
        ),
        false
      );

      const cancelRes = await executeAgentTool(
        'cancel_booking',
        { id: 'APT-99' },
        {
          settings: TEST_SETTINGS,
          repo,
          syncHook: {
            name: 'test-noop',
            onBookingCreated: async () => {},
            onBookingRescheduled: async () => {},
            onBookingCancelled: async () => {},
          },
          mode: 'inbound',
          getTranscript: () => [
            {
              id: 'c1',
              speaker: 'caller',
              text: 'Mera naam Meenu Gupta hai.',
              timestamp: new Date().toISOString(),
            },
            {
              id: 'c2',
              speaker: 'caller',
              text: 'Meri umar 32 saal hai.',
              timestamp: new Date().toISOString(),
            },
          ],
          getDetails: () => collected.getDetails(),
          setDetails: (next) => collected.applyToolPatch(next),
        }
      );
      assert.equal(cancelRes.response.ok, false);
      assert.match(String(cancelRes.response.error), /booking.*not cancelling/i);

      const cancelState = new CallCollectedState();
      cancelState.ingestCallerUtterance(
        'Mujhe apni appointment cancel karni hai',
        'greeting'
      );
      assert.equal(cancelState.getDetails().intent, 'cancel');
      assert.equal(
        isUnexpectedCancellationReply(
          'Booking cancel karne ke liye kripya apna naam batayein.',
          cancelState.getDetails().intent
        ),
        false
      );
    } finally {
      ctrl.dispose();
    }
  });

  it('(c) strips trailing Hindi copula "hai"/"है" from Latin and Devanagari names while preserving combining marks', () => {
    assert.equal(cleanPersonName('Meenu Gupta Hai'), 'Meenu Gupta');
    assert.equal(cleanPersonName('Meenu Gupta hai.'), 'Meenu Gupta');
    assert.equal(cleanPersonName('Mera naam Meenu Gupta hai.'), 'Meenu Gupta');
    assert.equal(
      cleanPersonName('Meenu Gupta hai, meri umar 32 saal hai'),
      'Meenu Gupta'
    );
    assert.equal(cleanPersonName('मीनू गुप्ता है।'), 'मीनू गुप्ता');
    assert.equal(cleanPersonName('मीनू गुप्ता है.'), 'मीनू गुप्ता');
    assert.equal(cleanPersonName('मेरा नाम कृष्णा गुप्ता है।'), 'कृष्णा गुप्ता');

    const state = new CallCollectedState();
    state.ingestCallerUtterance('Meenu Gupta hai.', 'name');
    assert.equal(state.getDetails().name, 'Meenu Gupta');

    const devanagariState = new CallCollectedState();
    devanagariState.ingestCallerUtterance('मेरा नाम मीनू गुप्ता है।', 'name');
    assert.equal(devanagariState.getDetails().name, 'मीनू गुप्ता');

    const extracted = extractDetailsFromTurn(
      state.getDetails().name
        ? { ...state.getDetails(), name: '' }
        : state.getDetails(),
      'Mera naam Meenu Gupta hai.',
      'name'
    );
    assert.equal(extracted.name, 'Meenu Gupta');
  });
});
