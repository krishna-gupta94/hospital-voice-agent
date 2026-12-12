import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_COLLECTED_DETAILS,
  type BookingRecord,
  type CollectedDetails,
  type DoctorRecord,
  type HospitalSettings,
} from '../../shared/types';
import {
  CallCollectedState,
  cleanPersonName,
  extractSpokenAge,
  extractSpokenPhoneDigits,
} from './collectedState';
import {
  detectAskedFieldInAgentText,
  evaluateReplyCompleteness,
  sanitizeAgentUtterance,
} from './replyCompleteness';
import {
  ConversationController,
  type SilenceAction,
  type TimerAdapter,
  type WatchdogTimeoutAction,
} from './conversationController';
import {
  classifyCallerUtterance,
  INACTIVITY_WARNING_LINE,
} from './inactivityWatchdog';
import {
  computePcm16Base64Rms,
  VOICE_AUDIO_RMS_THRESHOLD,
} from './voiceSession';
import { matchActiveDoctorsByProblems } from '../storage/doctorMatcher';
import { executeAgentTool } from './tools';
import type { ClinicDataStore } from '../db/clinicRepository';
import { LocalOnlySyncHook } from '../integrations/sync/syncHook';

const LIVE_HOSPITAL_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    doctor_name: 'Dr. Arvind Menon',
    specializations_text: 'General Physician',
    specialization_tags: ['General Physician'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '9:00 AM - 6:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-2',
    doctor_name: 'Dr. Meera Deshmukh',
    specializations_text:
      'Routine Dental Checkup, Teeth Cleaning and Scaling, Tooth Pain Consultation',
    specialization_tags: [
      'Routine Dental Checkup',
      'Teeth Cleaning and Scaling',
      'Tooth Pain Consultation',
    ],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹700',
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-3',
    doctor_name: 'Dr. Rohan Kulkarni',
    specializations_text:
      'Routine Dental Checkup, Teeth Cleaning and Scaling, Tooth Pain Consultation',
    specialization_tags: [
      'Routine Dental Checkup',
      'Teeth Cleaning and Scaling',
      'Tooth Pain Consultation',
    ],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 7:00 PM',
    consultation_fee: '₹800',
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-4',
    doctor_name: 'Dr. Sunita Rao',
    specializations_text: 'Internal Medicine',
    specialization_tags: ['Internal Medicine'],
    consultation_days: 'Mon-Fri',
    consultation_timings: '9:30 AM - 5:00 PM',
    consultation_fee: '₹600',
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-5',
    doctor_name: 'Dr. Vikram Patel',
    specializations_text: 'Orthopedics',
    specialization_tags: ['Orthopedics'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 6:00 PM',
    consultation_fee: '₹900',
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

const TEST_SETTINGS: HospitalSettings = {
  hospital_name: 'CareFirst Multi-Specialty Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'General Medicine', 'Internal Medicine'],
  clinic_timings: 'Mon-Sat 9:00 AM - 7:00 PM',
  address: 'MG Road, Pune',
  human_callback_number: '+91 20 1234 5678',
  default_language: 'Hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 15,
  updated_at: '2026-01-01T00:00:00Z',
};

describe('Problem 1 — Mid-sentence cutoff detection & complete-reply safeguard', () => {
  it('flags exact mid-sentence cutoffs seen in the live call', () => {
    const cutoffs = [
      'Bahut badhiya. Ab…',
      'Bahut badhiya. Ab...',
      'Bahut badhiya. Ab',
      'Dhanyavaad. Aapka…',
      'Dhanyavaad. Aapka.',
      'Oh, ye to pareshani ki baat…',
      'Oh, ye to pareshani ki baat',
    ];
    for (const sample of cutoffs) {
      const res = evaluateReplyCompleteness(sample, 'phone', { hadAudio: true });
      assert.equal(res.complete, false, `Expected cutoff to be detected: "${sample}"`);
    }
  });

  it('flags server-interrupted or empty zero-audio replies', () => {
    assert.equal(
      evaluateReplyCompleteness('Aapka poora naam kya hai?', 'name', {
        interruptedByServer: true,
        hadAudio: true,
      }).complete,
      false
    );
    assert.equal(
      evaluateReplyCompleteness('', 'name', { hadAudio: false }).complete,
      false
    );
  });

  it('accepts complete Hindi, Hinglish, and English receptionist replies', () => {
    const completeReplies = [
      'Namaste! CareFirst Multi-Specialty Hospital mein aapka swagat hai. Main aapki kya madad kar sakti hoon?',
      'Bahut badhiya Krishna ji. Ab aapki umar kitni hai?',
      'Dhanyavaad. Aapka 10-digit phone number kya hai?',
      'Could you please share your 10-digit phone number?',
      'What is your preferred appointment date?',
      'Aapki appointment Dr. Meera Deshmukh ke saath kal subah 11 baje confirm ho gayi hai. Dhanyavaad!',
    ];
    for (const reply of completeReplies) {
      const res = evaluateReplyCompleteness(reply, 'phone', { hadAudio: true });
      assert.equal(
        res.complete,
        true,
        `Expected complete reply to pass: "${reply}" (got ${res.reason})`
      );
    }
  });
});

describe('Problem 2 — Strict forward-only locked fields (never re-ask captured fields)', () => {
  it('locks name and age and moves strictly forward to phone without ever regressing', () => {
    const state = new CallCollectedState();
    const controller = new ConversationController({
      onSilenceAction: () => {},
    });

    controller.beginInitialGreeting();
    controller.onGeminiTurnComplete('Namaste! Main aapki kya madad kar sakti hoon?');
    controller.onAgentPlaybackDone(controller.getCurrentResponseId());
    assert.equal(controller.getCurrentField(), 'name');

    // Step 2a: Caller gives name
    const nameIngest = state.ingestCallerUtterance(
      'Mera naam hai Krishna Gupta.',
      controller.getCurrentField(),
      LIVE_HOSPITAL_DOCTORS
    );
    assert.deepEqual(nameIngest.newlyCaptured, ['name']);
    assert.equal(state.getDetails().name, 'Krishna Gupta');
    assert.equal(state.isFieldLocked('name'), true);
    controller.syncDetails(state.getDetails());
    assert.equal(controller.getCurrentField(), 'age');

    // Step 2b: Caller gives age
    const ageIngest = state.ingestCallerUtterance(
      'Meri umr hai 20 saal.',
      controller.getCurrentField(),
      LIVE_HOSPITAL_DOCTORS
    );
    assert.deepEqual(ageIngest.newlyCaptured, ['age']);
    assert.equal(state.getDetails().age, '20');
    assert.equal(state.isFieldLocked('age'), true);
    controller.syncDetails(state.getDetails());
    assert.equal(controller.getCurrentField(), 'phone');

    // Even if a recovery turn runs or a partial details object is synced, currentField NEVER moves backwards
    controller.beginRecoveryTurn();
    controller.syncDetails({ ...INITIAL_COLLECTED_DETAILS, name: 'Krishna Gupta' });
    assert.equal(controller.getCurrentField(), 'phone');
    assert.equal(state.isFieldLocked('name'), true);
    assert.equal(state.isFieldLocked('age'), true);
    controller.dispose();
  });
});

describe('Problem 3 — Bridging line does not lock out the real reply', () => {
  it('keeps model output unlocked after bridging turn completes', () => {
    const controller = new ConversationController({
      onSilenceAction: () => {},
    });
    controller.beginInitialGreeting();
    controller.onGeminiTurnComplete('Namaste! Kaise madad karoon?');
    controller.onAgentPlaybackDone(controller.getCurrentResponseId());
    controller.onCallerTranscript('Kal subah 11 baje slot hai kya?');

    // Tool takes >750ms -> bridging line fires
    controller.allowBridgingOutput();
    assert.equal(controller.shouldForwardModelAudio().allowed, true);
    controller.onGeminiTurnComplete('Ek minute, main check kar rahi hoon.');

    // Real tool response arrives immediately after bridging line -> MUST be allowed!
    assert.equal(controller.shouldForwardModelAudio().allowed, true);
    controller.dispose();
  });
});

describe('Problem 4 — Instant clean Collected Details panel & exact doctor alignment', () => {
  it('cleans filler words from name, age, and spoken/numeric phone numbers and ignores intent/ack phrases', () => {
    assert.equal(cleanPersonName('Mera naam hai Krishna Gupta.'), 'Krishna Gupta');
    assert.equal(cleanPersonName('Haan ji mera poora naam Rahul Verma hai'), 'Rahul Verma');
    assert.equal(cleanPersonName('Mujhe ek appointment book karni hai.'), '');
    assert.equal(extractSpokenAge('Meri umr hai 20 saal.'), 20);
    assert.equal(extractSpokenAge('bees saal'), 20);
    assert.equal(
      extractSpokenPhoneDigits('Mera phone number 9876543210 hai.'),
      '9876543210'
    );
    assert.equal(
      extractSpokenPhoneDigits('nine eight seven six five four three two one zero'),
      '9876543210'
    );

    const state = new CallCollectedState();
    state.ingestCallerUtterance('Mujhe ek appointment book karni hai.', 'name', LIVE_HOSPITAL_DOCTORS);
    assert.equal(state.getDetails().name, '');
    assert.equal(state.getDetails().intent, 'booking');

    state.ingestCallerUtterance('Haan, bilkul sahi hai.', 'service', LIVE_HOSPITAL_DOCTORS);
    assert.equal(state.getDetails().service, '');
  });

  it('updates phone immediately on panel and aligns panel doctor with the exact doctor being discussed', () => {
    const state = new CallCollectedState();

    // Phone spoken -> panel gets formatted 98765 43210 immediately (never "Pending")
    state.ingestCallerUtterance(
      'Mera phone number 9876543210 hai.',
      'phone',
      LIVE_HOSPITAL_DOCTORS
    );
    assert.equal(state.getDetails().phone, '98765 43210');

    // Multiple doctors offered -> stale unconfirmed doctor is cleared
    state.applyToolPatch({ doctor_name: 'Dr. Rohan Kulkarni' }, { lockDoctor: false });
    assert.equal(state.getDetails().doctor_name, 'Dr. Rohan Kulkarni');
    state.clearUnconfirmedDoctor();
    assert.equal(state.getDetails().doctor_name, '');

    // Agent suggests Dr. Meera Deshmukh -> stored as suggestion ONLY (NOT silently committed before caller says yes!)
    const changed = state.ingestAgentUtterance(
      'Dr. Meera Deshmukh kal subah 11 baje available hain. Kya main unke saath book kar doon?',
      LIVE_HOSPITAL_DOCTORS
    );
    assert.equal(changed, true);
    assert.equal(state.getSuggestedDoctorName(), 'Dr. Meera Deshmukh');
    assert.equal(state.getDetails().doctor_name, '');

    // Once caller explicitly says yes, doctor_name commits & locks cleanly!
    state.ingestCallerUtterance('Haan, book kar dijiye.', 'doctor', LIVE_HOSPITAL_DOCTORS);
    assert.equal(state.getDetails().doctor_name, 'Dr. Meera Deshmukh');
  });
});

describe('Problem 5 — Multi-problem specialty matching (Dental + Orthopedics) & naming ALL matched doctors', () => {
  it('matches Orthopedics (Dr. Vikram Patel) AND BOTH Dental doctors for "daant ka ilaaj aur pair mein chot"', () => {
    const result = matchActiveDoctorsByProblems(
      LIVE_HOSPITAL_DOCTORS,
      'Mujhe daant ka ilaaj karana hai aur pair mein chot hai.'
    );
    const names = result.doctors.map((d) => d.doctor_name);
    assert.ok(names.includes('Dr. Meera Deshmukh'), 'Should include Dr. Meera Deshmukh');
    assert.ok(names.includes('Dr. Rohan Kulkarni'), 'Should include Dr. Rohan Kulkarni');
    assert.ok(names.includes('Dr. Vikram Patel'), 'Should include Dr. Vikram Patel (Orthopedics)');
    assert.equal(result.problemGroups.length, 2, 'Should split into 2 distinct problem groups');
  });

  it('get_doctors_for_problem tool returns all 3 doctors across both specialties and instructs Gemini to name ALL of them', async () => {
    let currentDetails: CollectedDetails = { ...INITIAL_COLLECTED_DETAILS };
    const stubRepo = {
      listDoctors: async () => LIVE_HOSPITAL_DOCTORS,
      listAppointments: async () => [] as BookingRecord[],
    } as unknown as ClinicDataStore;

    const toolRes = await executeAgentTool(
      'get_doctors_for_problem',
      { problem: 'Mujhe daant ka ilaaj karana hai aur pair mein chot hai.' },
      {
        settings: TEST_SETTINGS,
        repo: stubRepo,
        syncHook: new LocalOnlySyncHook(),
        mode: 'inbound',
        followupId: null,
        followupAppointmentId: null,
        getTranscript: () => [],
        getDetails: () => currentDetails,
        setDetails: (next) => {
          currentDetails = next;
        },
      }
    );

    assert.equal(toolRes.response.ok, true);
    assert.equal(toolRes.response.matched_count, 3);
    const doctors = toolRes.response.doctors as Array<{ doctor_name: string }>;
    const docNames = doctors.map((d) => d.doctor_name);
    assert.ok(docNames.includes('Dr. Meera Deshmukh'));
    assert.ok(docNames.includes('Dr. Rohan Kulkarni'));
    assert.ok(docNames.includes('Dr. Vikram Patel'));

    const instruction = String(toolRes.response.instruction || '');
    assert.ok(instruction.includes('Dr. Meera Deshmukh'));
    assert.ok(instruction.includes('Dr. Rohan Kulkarni'));
    assert.ok(instruction.includes('Dr. Vikram Patel'));
    // Must NOT auto-assign a single doctor into details when multiple match
    assert.equal(currentDetails.doctor_name, '');
  });
});

class RegressionClock implements TimerAdapter {
  private nowMs = 0;
  private nextId = 1;
  private tasks = new Map<number, { runAt: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.tasks.set(id, { runAt: this.nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.tasks.delete(handle as unknown as number);
  };

  now = (): number => this.nowMs;

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let nextEntry: [number, { runAt: number; fn: () => void }] | null = null;
      for (const entry of this.tasks.entries()) {
        if (
          entry[1].runAt <= target &&
          (!nextEntry || entry[1].runAt < nextEntry[1].runAt)
        ) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, task] = nextEntry;
      this.tasks.delete(id);
      this.nowMs = task.runAt;
      task.fn();
    }
    this.nowMs = target;
  }
}

describe('Regression Fix (3:06 PM & 3:07 PM IST live calls) — Devanagari, watchdog survival, warning+grace, sanitization, and deduplication', () => {
  it('recognizes Devanagari booking intent, name, and age ("मुझे एक पर्चा लगाना है।", "कृष्णा गुप्ता", "मेरी उम्र 19 साल है।", "19 साल") and populates Collected Details immediately', () => {
    // 1. Watchdog classifier MUST treat all of these as meaningful (NEVER off_topic!)
    const intentClass = classifyCallerUtterance('मुझे एक पर्चा लगाना है।', 'name');
    assert.equal(intentClass.resetsWatchdog, true);
    assert.notEqual(intentClass.category, 'off_topic');

    const nameClass = classifyCallerUtterance('कृष्णा गुप्ता', 'name');
    assert.equal(nameClass.resetsWatchdog, true);
    assert.equal(nameClass.category, 'meaningful_answer');

    const ageEvenOnNameClass = classifyCallerUtterance('मेरी उम्र 19 साल है।', 'name');
    assert.equal(ageEvenOnNameClass.resetsWatchdog, true);
    assert.equal(ageEvenOnNameClass.category, 'meaningful_answer');

    const shortAgeClass = classifyCallerUtterance('19 साल', 'age');
    assert.equal(shortAgeClass.resetsWatchdog, true);
    assert.equal(shortAgeClass.category, 'meaningful_answer');

    // 2. Collected Details extraction MUST parse Devanagari cleanly
    assert.equal(cleanPersonName('मुझे एक पर्चा लगाना है।'), '');
    assert.equal(cleanPersonName('कृष्णा गुप्ता'), 'कृष्णा गुप्ता');
    assert.equal(cleanPersonName('मेरा नाम कृष्णा गुप्ता है।'), 'कृष्णा गुप्ता');
    assert.equal(extractSpokenAge('मेरी उम्र 19 साल है।'), 19);
    assert.equal(extractSpokenAge('19 साल'), 19);
    assert.equal(extractSpokenAge('उन्नीस साल'), 19);

    const state = new CallCollectedState();
    state.ingestCallerUtterance('मुझे एक पर्चा लगाना है।', 'name', LIVE_HOSPITAL_DOCTORS);
    assert.equal(state.getDetails().intent, 'booking');
    assert.equal(state.getDetails().name, '');

    const nameRes = state.ingestCallerUtterance('मेरा नाम कृष्णा गुप्ता है।', 'name', LIVE_HOSPITAL_DOCTORS);
    assert.deepEqual(nameRes.newlyCaptured, ['name']);
    assert.equal(state.getDetails().name, 'कृष्णा गुप्ता');

    const ageRes = state.ingestCallerUtterance('मेरी उम्र 19 साल है।', 'age', LIVE_HOSPITAL_DOCTORS);
    assert.deepEqual(ageRes.newlyCaptured, ['age']);
    assert.equal(state.getDetails().age, '19');
  });

  it('simulated caller answers name and age with long pauses (including just before old 30s timeout) -> call survives, captures BOTH fields, and continues to phone', () => {
    const clock = new RegressionClock();
    const silenceActions: SilenceAction[] = [];
    const timeouts: WatchdogTimeoutAction[] = [];
    const endedCalls: string[] = [];
    const state = new CallCollectedState();

    const ctrl = new ConversationController(
      {
        onSilenceAction: (a) => silenceActions.push(a),
        onWatchdogTimeout: (t) => timeouts.push(t),
        onAutoEndCall: (_reason, code) => endedCalls.push(code),
      },
      {
        timers: clock,
        silenceWaitMs: 10_000,
        inactivityTimeoutMs: 30_000,
        inactivityWarningGraceMs: 18_000,
        recentActivityGuardMs: 5_000,
      }
    );

    // Greeting completes
    const greetId = ctrl.beginInitialGreeting();
    ctrl.shouldForwardModelAudio();
    clock.advance(3_000);
    ctrl.onGeminiTurnComplete('Hello, thank you for calling. How can I assist you today?');
    ctrl.onAgentPlaybackDone(greetId);

    // Caller says "मुझे एक पर्चा लगाना है।"
    clock.advance(2_000);
    assert.equal(ctrl.onCallerTranscript('मुझे एक पर्चा लगाना है।').action, 'meaningful');
    state.ingestCallerUtterance('मुझे एक पर्चा लगाना है।', ctrl.getCurrentField(), LIVE_HOSPITAL_DOCTORS);
    ctrl.syncDetails(state.getDetails());

    // Agent asks for name
    const nameQ = ctrl.shouldForwardModelAudio();
    clock.advance(2_000);
    ctrl.onGeminiTurnComplete('Ji bilkul, kripya apna poora naam batayein.');
    ctrl.onAgentPlaybackDone(nameQ.responseId);
    assert.equal(ctrl.getCurrentField(), 'name');

    // Caller stays silent 10s -> gentle reminder fires on NAME (never skips to age!)
    clock.advance(10_000);
    assert.equal(silenceActions.length, 1);
    assert.equal(silenceActions[0].kind, 'reminder');
    assert.equal(silenceActions[0].field, 'name');
    assert.equal(ctrl.getCurrentField(), 'name');

    const remAudio = ctrl.shouldForwardModelAudio();
    clock.advance(3_000);
    ctrl.onGeminiTurnComplete('Maaf kijiye, shayad awaaz nahi aayi — kripya apna poora naam batayein.');
    ctrl.onAgentPlaybackDone(remAudio.responseId);

    // Caller waits another 18s (total 28s true silence — right before old 30s timeout!) then starts speaking
    clock.advance(18_000);
    assert.equal(timeouts.length, 0);
    assert.equal(endedCalls.length, 0);

    // Audio VAD arrives as caller starts speaking -> resets watchdog & pauses silence timer!
    ctrl.onCallerActivity('audio_vad');
    clock.advance(1_500);
    ctrl.onCallerActivity('partial_transcript');
    const nameAns = ctrl.onCallerTranscript('मेरा नाम कृष्णा गुप्ता है।');
    assert.equal(nameAns.action, 'meaningful');
    state.ingestCallerUtterance('मेरा नाम कृष्णा गुप्ता है।', ctrl.getCurrentField(), LIVE_HOSPITAL_DOCTORS);
    ctrl.syncDetails(state.getDetails());
    ctrl.onCallerSpeechEnded();

    assert.equal(state.getDetails().name, 'कृष्णा गुप्ता');
    assert.equal(ctrl.getCurrentField(), 'age');

    // Agent asks for age
    const ageQ = ctrl.shouldForwardModelAudio();
    assert.equal(ageQ.allowed, true);
    clock.advance(2_000);
    ctrl.onGeminiTurnComplete('Dhanyavaad Krishna ji, kripya apni umar batayein.');
    ctrl.onAgentPlaybackDone(ageQ.responseId);

    // Caller pauses 29s (past 10s reminder, right before 30s warning!) then answers "मेरी उम्र 19 साल है।"
    clock.advance(10_000);
    const ageRem = ctrl.shouldForwardModelAudio();
    clock.advance(2_000);
    ctrl.onGeminiTurnComplete('Kripya apni umar batayein.');
    ctrl.onAgentPlaybackDone(ageRem.responseId);

    clock.advance(19_000); // 29s total true silence -> still alive!
    assert.equal(timeouts.length, 0);
    assert.equal(endedCalls.length, 0);

    ctrl.onCallerActivity('audio_vad');
    clock.advance(1_000);
    const ageAns = ctrl.onCallerTranscript('मेरी उम्र 19 साल है।');
    assert.equal(ageAns.action, 'meaningful');
    state.ingestCallerUtterance('मेरी उम्र 19 साल है।', ctrl.getCurrentField(), LIVE_HOSPITAL_DOCTORS);
    ctrl.syncDetails(state.getDetails());
    ctrl.onCallerSpeechEnded();

    // Call survived! BOTH name and age captured cleanly, controller now on PHONE step!
    assert.equal(state.getDetails().name, 'कृष्णा गुप्ता');
    assert.equal(state.getDetails().age, '19');
    assert.equal(ctrl.getCurrentField(), 'phone');
    assert.equal(timeouts.length, 0);
    assert.equal(endedCalls.length, 0);
    ctrl.dispose();
  });

  it('cancels pending inactivity warning if caller speaks during the 18s grace period, and detects voice RMS vs silence PCM16 frames', () => {
    const clock = new RegressionClock();
    const silenceActions: SilenceAction[] = [];
    const timeouts: WatchdogTimeoutAction[] = [];

    const ctrl = new ConversationController(
      {
        onSilenceAction: (a) => silenceActions.push(a),
        onWatchdogTimeout: (t) => timeouts.push(t),
      },
      {
        timers: clock,
        silenceWaitMs: 10_000,
        inactivityTimeoutMs: 30_000,
        inactivityWarningGraceMs: 18_000,
      }
    );

    const greetId = ctrl.beginInitialGreeting();
    ctrl.shouldForwardModelAudio();
    ctrl.onGeminiTurnComplete('Hello.');
    ctrl.onAgentPlaybackDone(greetId);

    // 10s reminder -> agent speaks -> 20s more true silence -> warning fires
    clock.advance(10_000);
    const rem = ctrl.shouldForwardModelAudio();
    ctrl.onGeminiTurnComplete('Kripya apna naam batayein.');
    ctrl.onAgentPlaybackDone(rem.responseId);

    clock.advance(20_000);
    assert.equal(silenceActions[1].kind, 'inactivity_warning');
    assert.equal(ctrl.isInactivityWarningSent(), true);
    const warn = ctrl.shouldForwardModelAudio();
    ctrl.onGeminiTurnComplete(INACTIVITY_WARNING_LINE);
    ctrl.onAgentPlaybackDone(warn.responseId);

    // 14s into the 18s grace window -> caller sends voice audio -> warning cancelled, call stays alive!
    clock.advance(14_000);
    ctrl.onCallerActivity('audio_vad');
    assert.equal(ctrl.isInactivityWarningSent(), false);
    clock.advance(10_000); // Well past original 18s mark -> still NO timeout!
    assert.equal(timeouts.length, 0);
    ctrl.dispose();

    // Verify PCM16 RMS detector separates silence from voice
    const silenceBuf = Buffer.alloc(640, 0);
    assert.ok(
      computePcm16Base64Rms(silenceBuf.toString('base64')) < VOICE_AUDIO_RMS_THRESHOLD
    );
    const voiceBuf = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      voiceBuf.writeInt16LE(Math.round(Math.sin(i * 0.2) * 4000), i * 2);
    }
    assert.ok(
      computePcm16Base64Rms(voiceBuf.toString('base64')) >= VOICE_AUDIO_RMS_THRESHOLD
    );
  });

  it('sanitizes fragmented trailing " -" artifacts ("Kripya apni umar batayein. -") and suppresses consecutive duplicate field questions', () => {
    const cleaned = sanitizeAgentUtterance('Kripya apni umar batayein. -');
    assert.equal(cleaned, 'Kripya apni umar batayein.');
    assert.equal(
      evaluateReplyCompleteness('Kripya apni umar batayein. -', 'age', {
        hadAudio: true,
      }).complete,
      true
    );
    assert.equal(detectAskedFieldInAgentText(cleaned), 'age');

    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    const greetId = ctrl.beginInitialGreeting();
    ctrl.shouldForwardModelAudio();
    ctrl.onGeminiTurnComplete('Hello, how can I help?');
    ctrl.onAgentPlaybackDone(greetId);

    ctrl.onCallerTranscript('Krishna Gupta');
    const q1 = ctrl.shouldForwardModelAudio();
    assert.equal(q1.allowed, true);
    ctrl.checkModelUtteranceText('Kripya apni umar batayein. -');
    ctrl.onGeminiTurnComplete('Kripya apni umar batayein. -');

    // Even if model tries a differently worded consecutive Age question without caller speech, suppress it!
    ctrl.beginPostToolResponse();
    const dupCheck = ctrl.checkModelUtteranceText('Aapki age kitni hai please batayein?');
    assert.equal(dupCheck.suppress, true);
    assert.equal(dupCheck.reason, 'duplicate_utterance_guard');
    ctrl.dispose();
  });
});

