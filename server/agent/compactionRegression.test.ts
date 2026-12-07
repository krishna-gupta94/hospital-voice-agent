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
import { SessionContextManager } from './contextManager';
import { extractDetailsFromTurn } from './detailExtractor';
import { isUnexpectedCancellationReply } from './replyCompleteness';
import { LiveSessionHandover } from './sessionHandover';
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

interface FakeLiveSession {
  id: string;
  generation: number;
  closed: boolean;
  receivedAudio: string[];
  close: () => void;
}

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

describe('Regression Fix (CALL-D83791F2): Compaction Handover, Flow Progression & Name Cleanup', () => {
  it('(a) milestone compaction hands over seamlessly, ignores retiring session async onclose(1000), replays buffered audio, and completes the booking', async () => {
    const handover = new LiveSessionHandover<FakeLiveSession>();
    const collected = new CallCollectedState();
    const contextMgr = new SessionContextManager({ maxRecentVerbatimTurns: 3 });
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const { repo, bookings } = createFakeRepo();

    let callStoppedReason: string | null = null;
    const stopCall = (reason: string) => {
      callStoppedReason = reason;
    };

    const connectFakeSession = async (
      generation: number,
      delayMs = 5
    ): Promise<FakeLiveSession> => {
      await new Promise((r) => setTimeout(r, delayMs));
      const sess: FakeLiveSession = {
        id: `live-gen-${generation}`,
        generation,
        closed: false,
        receivedAudio: [],
        close() {
          this.closed = true;
          // Reproduce exact WebSocket race: async onclose(1000) fires AFTER handover finishes!
          setTimeout(() => {
            if (
              handover.isCompacting() ||
              (handover.getActiveGeneration() > 0 &&
                !handover.isActiveGeneration(generation))
            ) {
              return;
            }
            stopCall('gemini_closed');
          }, 10);
        },
      };
      return sess;
    };

    try {
      // 1. Open initial Live session (gen 1)
      const gen1 = handover.reserveGeneration();
      const sess1 = await connectFakeSession(gen1, 1);
      handover.installInitialSession(sess1, gen1);

      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete(
        'Hello, thank you for calling Sunrise Health Hospital.'
      );
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      assert.equal(ctrl.getCurrentField(), 'name');

      // 2. Capture name ("Meenu Gupta hai."), age ("32 saal"), phone ("9876543210")
      const turns: Array<{ text: string; expectedNext: string }> = [
        { text: 'Mera naam Meenu Gupta hai.', expectedNext: 'age' },
        { text: 'Meri umar 32 saal hai.', expectedNext: 'phone' },
        { text: '9876543210', expectedNext: 'service' },
      ];

      let completedCallerTurns = 0;
      for (const t of turns) {
        const preField = ctrl.getCurrentField();
        collected.ingestCallerUtterance(t.text, preField, TEST_DOCTORS);
        contextMgr.recordTurn('caller', t.text, preField);
        contextMgr.pruneCapturedFieldTurns(collected.getDetails());
        ctrl.onCallerTranscript(t.text);
        ctrl.syncDetails(collected.getDetails());
        completedCallerTurns += 1;

        assert.equal(ctrl.getCurrentField(), t.expectedNext);

        // Agent replies & finishes playback -> WAITING_FOR_CALLER
        ctrl.shouldForwardModelAudio();
        ctrl.onGeminiTurnComplete(`Dhanyavaad, ab ${t.expectedNext} batayein.`);
        ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());
      }

      // 3. Milestone 1 compaction triggers now (name + age + phone captured)
      const decision = contextMgr.shouldCompactSession(
        collected.getDetails(),
        completedCallerTurns
      );
      assert.equal(decision.shouldCompact, true);
      assert.equal(decision.reason, 'milestone_contact_captured');

      const compacted = contextMgr.buildCompactedContextBlock(
        collected.getDetails(),
        ctrl.getCurrentField()
      );
      assert.equal(
        compacted.summaryLine,
        'State[intent=booking|name=Meenu Gupta|age=32|phone=98765 43210] Next=service'
      );

      // Start compaction handover AND simulate caller audio frames arriving mid-swap
      const handoverPromise = handover.performHandover({
        openReplacement: (gen) => connectFakeSession(gen, 20),
        closeSession: (s) => s.close(),
        replayAudioFrame: (s, frame) => {
          s.receivedAudio.push(frame);
        },
        isCallClosed: () => callStoppedReason !== null,
      });

      assert.equal(handover.isCompacting(), true);
      handover.bufferAudioFrame('pcm-chunk-1');
      handover.bufferAudioFrame('pcm-chunk-2');
      handover.bufferAudioFrame('pcm-chunk-3');

      const result = await handoverPromise;
      assert.equal(result.ok, true);
      assert.equal(result.generation, 2);
      assert.equal(result.replayedFrames, 3);
      assert.equal(sess1.closed, true);
      assert.deepEqual(result.session?.receivedAudio, [
        'pcm-chunk-1',
        'pcm-chunk-2',
        'pcm-chunk-3',
      ]);

      // Wait past sess1's async onclose(1000) timer to prove it NEVER ended the call!
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        callStoppedReason,
        null,
        'Retiring session async onclose(1000) must NEVER stop the live call'
      );

      // 4. Verify collectedState & currentField remained intact and finish booking!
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
          getTranscript: () => [],
          getDetails: () => collected.getDetails(),
          setDetails: (next) => collected.applyToolPatch(next),
        }
      );

      assert.equal(saveRes.response.ok, true);
      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].patient_name, 'Meenu Gupta');
      assert.equal(bookings[0].age, 32);
      assert.equal(callStoppedReason, null);
    } finally {
      ctrl.dispose();
    }
  });

  it('(a2) falls back cleanly to the existing Live session if compaction replacement fails to open', async () => {
    const handover = new LiveSessionHandover<FakeLiveSession>();
    const gen1 = handover.reserveGeneration();
    const existing: FakeLiveSession = {
      id: 'live-gen-1',
      generation: gen1,
      closed: false,
      receivedAudio: [],
      close() {
        this.closed = true;
      },
    };
    handover.installInitialSession(existing, gen1);

    const handoverPromise = handover.performHandover({
      openReplacement: async () => {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error('Transient Live API 503');
      },
      closeSession: (s) => s.close(),
      replayAudioFrame: (s, frame) => {
        s.receivedAudio.push(frame);
      },
      isCallClosed: () => false,
    });

    handover.bufferAudioFrame('fallback-chunk-1');
    handover.bufferAudioFrame('fallback-chunk-2');

    const res = await handoverPromise;
    assert.equal(res.ok, false);
    assert.equal(res.fallbackKeptExisting, true);
    assert.equal(res.generation, gen1);
    assert.equal(handover.getActiveSession(), existing);
    assert.equal(existing.closed, false);
    assert.deepEqual(existing.receivedAudio, [
      'fallback-chunk-1',
      'fallback-chunk-2',
    ]);
  });

  it('(b) age capture advances flow strictly past greeting to phone and NEVER enters the cancellation branch', async () => {
    const collected = new CallCollectedState();
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const { repo } = createFakeRepo();

    try {
      // Simulate the exact greeting-recovery edge case from CALL-D83791F2:
      // beginInitialGreeting() -> beginRecoveryTurn() changed currentTurnKind to 'recovery'!
      ctrl.beginInitialGreeting();
      ctrl.beginRecoveryTurn();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise Health Hospital.');
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Must NOT stay stuck at 'greeting'!
      assert.equal(ctrl.getCurrentField(), 'name');

      // Caller gives name, then age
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

      // Even if a fresh controller somehow still had greetingCompleted=false, syncDetails MUST advance past greeting!
      const stuckCtrl = new ConversationController({ onSilenceAction: () => {} });
      try {
        stuckCtrl.beginInitialGreeting();
        stuckCtrl.syncDetails(collected.getDetails());
        assert.equal(stuckCtrl.getCurrentField(), 'phone');
      } finally {
        stuckCtrl.dispose();
      }

      // Unexpected cancellation reply guard catches wrong-branch replies during booking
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
      // Opening greeting itself is never flagged
      assert.equal(
        isUnexpectedCancellationReply(
          "Hello, thank you for calling Sunrise. I'm here to help you schedule, reschedule or cancel an appointment.",
          'unknown'
        ),
        false
      );

      // Stray cancel_booking tool call during a booking call is blocked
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

      // Explicit caller cancellation intent DOES enter cancel flow cleanly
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

    // Verify CallCollectedState stores cleaned name directly
    const state = new CallCollectedState();
    state.ingestCallerUtterance('Meenu Gupta hai.', 'name');
    assert.equal(state.getDetails().name, 'Meenu Gupta');

    const devanagariState = new CallCollectedState();
    devanagariState.ingestCallerUtterance('मेरा नाम मीनू गुप्ता है।', 'name');
    assert.equal(devanagariState.getDetails().name, 'मीनू गुप्ता');

    // Verify detailExtractor fallback also strips trailing "hai."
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
