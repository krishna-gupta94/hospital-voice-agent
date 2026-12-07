import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_COLLECTED_DETAILS,
  type CollectedDetails,
  type DoctorRecord,
  type HospitalSettings,
} from '../../shared/types';
import {
  estimateCumulativeTextInputTokens,
  estimateTokens,
  formatCompressedDoctorCatalog,
  SessionContextManager,
} from './contextManager';
import { buildSystemInstruction, buildFollowupSystemInstruction } from './systemPrompt';
import { buildAgentFunctionDeclarations } from './tools';
import {
  deduplicateReplySentences,
  hasCrossTurnDuplicateSentence,
} from './replyCompleteness';
import { ConversationController } from './conversationController';

const SAMPLE_SETTINGS: HospitalSettings = {
  hospital_name: 'Sunrise Health Hospital',
  hospital_type: 'Multi-Specialty Hospital',
  services: ['Dental', 'Orthopedics', 'Cardiology'],
  clinic_timings: 'Mon-Sat 9 AM - 8 PM',
  address: '42 MG Road, Indore',
  human_callback_number: '+91 98260 12345',
  default_language: 'hinglish',
  autocall_enabled: true,
  autocall_grace_minutes: 30,
  updated_at: '2026-12-06T00:00:00Z',
};

const SAMPLE_DOCTORS: DoctorRecord[] = [
  {
    id: 'doc-1',
    doctor_name: 'Dr. Ananya Sharma',
    specializations_text: 'Dentist, Root Canal, Tooth Pain',
    specialization_tags: ['dentist', 'root canal', 'tooth pain'],
    consultation_days: 'Mon-Sat',
    consultation_timings: '10:00 AM - 2:00 PM',
    consultation_fee: '₹500',
    active: true,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
  {
    id: 'doc-2',
    doctor_name: 'Dr. Vikram Mehta',
    specializations_text: 'Orthopedics, Fracture, Joint Pain',
    specialization_tags: ['orthopedics', 'fracture', 'joint pain'],
    consultation_days: 'Mon-Fri',
    consultation_timings: '4:00 PM - 8:00 PM',
    consultation_fee: '₹700',
    active: true,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
  {
    id: 'doc-3',
    doctor_name: 'Dr. Retired Rao',
    specializations_text: 'General Medicine',
    specialization_tags: ['general medicine'],
    consultation_days: 'Mon',
    consultation_timings: '9:00 AM - 11:00 AM',
    consultation_fee: '₹400',
    active: false,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  },
];

describe('SessionContextManager (Cost Reduction)', () => {
  it('drops raw turns immediately once details are captured in collectedState and keeps <=3 recent turns', () => {
    const mgr = new SessionContextManager({ maxRecentVerbatimTurns: 3 });

    mgr.recordTurn('agent', 'Hello, thank you for calling Sunrise Health Hospital.', 'greeting');
    mgr.recordTurn('caller', 'Mujhe appointment book karni hai.', 'greeting');
    mgr.recordTurn('agent', 'Kripya apna poora naam batayein.', 'name');
    mgr.recordTurn('caller', 'Mera naam Krishna Sharma hai.', 'name');

    // Before name is captured, recent buffer is capped at 3
    assert.equal(mgr.getRecentTurns().length, 3);

    // Once intent + name are captured in collectedState, greeting & name turns are pruned!
    const detailsAfterName: CollectedDetails = {
      ...INITIAL_COLLECTED_DETAILS,
      intent: 'booking',
      name: 'Krishna Sharma',
    };
    const pruned = mgr.pruneCapturedFieldTurns(detailsAfterName);
    assert.equal(pruned, 3);
    assert.equal(mgr.getRecentTurns().length, 0);

    // Uncaptured age turn stays until age is locked
    mgr.recordTurn('agent', 'Dhanyavaad Krishna ji. Aapki umar kitni hai?', 'age');
    mgr.recordTurn('caller', 'Meri umar 24 saal hai.', 'age');
    assert.equal(mgr.getRecentTurns().length, 2);

    const detailsAfterAge: CollectedDetails = {
      ...detailsAfterName,
      age: '24',
    };
    const snapshot = mgr.buildCompactedContextBlock(detailsAfterAge, 'phone');
    assert.equal(snapshot.recentTurns.length, 0);
    assert.equal(
      snapshot.summaryLine,
      'State[intent=booking|name=Krishna Sharma|age=24] Next=phone'
    );
    assert.ok(snapshot.droppedTurnCount >= 5);
  });

  it('triggers milestone compaction after contact capture and again after schedule capture', () => {
    const mgr = new SessionContextManager({
      maxRecentVerbatimTurns: 3,
      periodicCompactInterval: 5,
    });

    const partial: CollectedDetails = {
      ...INITIAL_COLLECTED_DETAILS,
      name: 'Krishna Sharma',
      age: '24',
    };
    assert.equal(mgr.shouldCompactSession(partial, 2).shouldCompact, false);

    // Milestone 1: name + age + phone captured
    const contactDone: CollectedDetails = {
      ...partial,
      phone: '9876543210',
    };
    const d1 = mgr.shouldCompactSession(contactDone, 3);
    assert.equal(d1.shouldCompact, true);
    assert.equal(d1.reason, 'milestone_contact_captured');
    mgr.markCompacted(3, d1.reason);

    // Should not compact again immediately on turn 4
    assert.equal(mgr.shouldCompactSession(contactDone, 4).shouldCompact, false);

    // Milestone 2: problem + doctor + date captured
    const scheduleDone: CollectedDetails = {
      ...contactDone,
      service: 'Tooth pain',
      doctor_name: 'Dr. Ananya Sharma',
      date: '2026-12-07',
    };
    const d2 = mgr.shouldCompactSession(scheduleDone, 6);
    assert.equal(d2.shouldCompact, true);
    assert.equal(d2.reason, 'milestone_schedule_captured');
    mgr.markCompacted(6, d2.reason);
    assert.equal(mgr.getCompactionCount(), 2);
  });

  it('compresses active doctors catalog cleanly without inactive doctors', () => {
    const catalog = formatCompressedDoctorCatalog(SAMPLE_DOCTORS);
    assert.ok(catalog.includes('Dr. Ananya Sharma|Dentist'));
    assert.ok(catalog.includes('Dr. Vikram Mehta|Orthopedics'));
    assert.ok(!catalog.includes('Dr. Retired Rao'));
    assert.equal(catalog.split('\n').length, 2);
  });
});

describe('Prompt & Tool Schema Compression', () => {
  it('keeps compressed inbound system prompt under 2,500 chars while retaining all critical rules', () => {
    const prompt = buildSystemInstruction(SAMPLE_SETTINGS, SAMPLE_DOCTORS);
    assert.ok(
      prompt.length < 2500,
      `Expected compact system prompt <2500 chars, got ${prompt.length}`
    );
    assert.ok(prompt.includes('Sunrise Health Hospital'));
    assert.ok(prompt.includes('get_hospital_info'));
    assert.ok(prompt.includes('get_doctors_for_problem'));
    assert.ok(prompt.includes('get_doctor_schedule'));
    assert.ok(prompt.includes('save_booking'));
    assert.ok(prompt.includes('DIGIT BY DIGIT'));
    assert.ok(
      prompt.includes(
        'Lagta hai aap abhi vyast hain, isliye main call yahin samapt kar rahi hoon.'
      )
    );
    assert.ok(!prompt.includes('42 MG Road, Indore'));
    assert.ok(!prompt.includes('Dr. Ananya Sharma'));

    const followupPrompt = buildFollowupSystemInstruction(
      SAMPLE_SETTINGS,
      SAMPLE_DOCTORS,
      {
        id: 'f-1',
        appointment_id: 'APT-101',
        patient_name: 'Aarav Patel',
        patient_phone: '9876543210',
        doctor_name: 'Dr. Ananya Sharma',
        service_or_problem: 'Dental Checkup',
        appointment_date: '2026-12-06',
        appointment_time: '10:00 AM',
        trigger: 'manual_click',
        status: 'queued',
        no_show_reason: null,
        created_at: '2026-12-06T10:00:00Z',
        completed_at: null,
      },
      null
    );
    assert.ok(followupPrompt.length < 1300);
    assert.ok(followupPrompt.includes('save_no_show_reason'));
  });

  it('mode-filters tool declarations and keeps schema payload compact', () => {
    const inboundTools = buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound');
    const inboundNames = inboundTools.map((t) => t.name);
    assert.ok(inboundNames.includes('save_booking'));
    assert.ok(!inboundNames.includes('save_no_show_reason'));

    const followupTools = buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'followup');
    const followupNames = followupTools.map((t) => t.name);
    assert.ok(followupNames.includes('save_no_show_reason'));
    assert.ok(!followupNames.includes('save_booking'));

    const schemaChars = JSON.stringify(inboundTools).length;
    assert.ok(
      schemaChars < 2300,
      `Expected compact inbound tool schemas <2300 chars, got ${schemaChars}`
    );
  });

  it('estimates ~49-53% Text Input token savings for a typical 2-minute (12-14 turn) booking call', () => {
    const newPromptTokens = estimateTokens(
      buildSystemInstruction(SAMPLE_SETTINGS, SAMPLE_DOCTORS)
    );
    const newToolTokens = estimateTokens(
      JSON.stringify(buildAgentFunctionDeclarations(SAMPLE_SETTINGS, 'inbound'))
    );
    const newPrefix = newPromptTokens + newToolTokens;

    // Baseline before optimization: ~960 prompt + ~880 tools = 1,840 static prefix,
    // no effective compression (trigger=16000 never fired), ~125 tokens added/turn
    const before12 = estimateCumulativeTextInputTokens({
      turns: 12,
      staticPrefixTokens: 1840,
      perTurnTextGrowthTokens: 125,
      slidingWindowTriggerTokens: 16000,
      slidingWindowTargetTokens: 8000,
    });
    const after12 = estimateCumulativeTextInputTokens({
      turns: 12,
      staticPrefixTokens: newPrefix,
      perTurnTextGrowthTokens: 75,
      slidingWindowTriggerTokens: 2600,
      slidingWindowTargetTokens: 1300,
      compactionAfterTurns: [5, 9],
      compactStateTokens: 60,
    });

    const reduction12 = ((before12 - after12) / before12) * 100;
    assert.ok(
      reduction12 >= 48,
      `Expected >=48% Text Input reduction on 12-turn call, got ${reduction12.toFixed(1)}% (before=${before12}, after=${after12})`
    );

    const before14 = estimateCumulativeTextInputTokens({
      turns: 14,
      staticPrefixTokens: 1840,
      perTurnTextGrowthTokens: 125,
      slidingWindowTriggerTokens: 16000,
      slidingWindowTargetTokens: 8000,
    });
    const after14 = estimateCumulativeTextInputTokens({
      turns: 14,
      staticPrefixTokens: newPrefix,
      perTurnTextGrowthTokens: 75,
      slidingWindowTriggerTokens: 2600,
      slidingWindowTargetTokens: 1300,
      compactionAfterTurns: [5, 9, 13],
      compactStateTokens: 60,
    });

    const reduction14 = ((before14 - after14) / before14) * 100;
    assert.ok(
      reduction14 >= 50,
      `Expected >=50% Text Input reduction on 14-turn call, got ${reduction14.toFixed(1)}% (before=${before14}, after=${after14})`
    );
  });
});

describe('Outgoing Reply Deduplication Guard', () => {
  it('strips 2x and 3x repeated sentences and empathy+question blocks inside a single reply', () => {
    const repeated3x =
      'Oh, sun kar bura laga. Kya aap apni pareshani batayenge? Oh, sun kar bura laga. Kya aap apni pareshani batayenge? Oh, sun kar bura laga. Kya aap apni pareshani batayenge?';
    const res = deduplicateReplySentences(repeated3x);
    assert.equal(res.hadDuplicate, true);
    assert.equal(res.duplicateCount, 4);
    assert.equal(
      res.cleaned,
      'Oh, sun kar bura laga. Kya aap apni pareshani batayenge?'
    );
  });

  it('detects streaming partial repeat immediately before the 2nd copy finishes', () => {
    const streamingPartial =
      'Dhanyavaad Krishna ji, ab kripya apni umar batayein. Dhanyavaad Krishna ji, ab';
    const res = deduplicateReplySentences(streamingPartial);
    assert.equal(res.hadDuplicate, true);
    assert.equal(
      res.cleaned,
      'Dhanyavaad Krishna ji, ab kripya apni umar batayein.'
    );
  });

  it('catches cross-turn repeated substantive sentences without blocking short polite acks', () => {
    const prev = 'Oh, ye sun kar bura laga. Aap kis doctor se milna chahenge?';
    assert.equal(
      hasCrossTurnDuplicateSentence(
        prev,
        'Oh, ye sun kar bura laga. Kripya doctor ka naam batayein.'
      ),
      true
    );
    assert.equal(
      hasCrossTurnDuplicateSentence(
        'Dhanyavaad. Kripya apni umar batayein.',
        'Dhanyavaad. Ab apna 10-digit phone number batayein.'
      ),
      false
    );
  });

  it('stops intra-turn repeat in ConversationController while preserving the clean first copy', () => {
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    try {
      ctrl.beginInitialGreeting();
      assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
      assert.equal(
        ctrl.checkModelUtteranceText('Hello, thank you for calling Sunrise.').suppress,
        false
      );
      ctrl.onGeminiTurnComplete('Hello, thank you for calling Sunrise.');
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Caller speaks -> agent replies and starts repeating the same sentence twice
      ctrl.onCallerTranscript('Mujhe appointment book karni hai.');
      assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
      assert.equal(
        ctrl.checkModelUtteranceText('Ji zaroor, kripya apna poora naam batayein.').suppress,
        false
      );

      const repeatCheck = ctrl.checkModelUtteranceText(
        'Ji zaroor, kripya apna poora naam batayein. Ji zaroor, kripya apna'
      );
      assert.equal(repeatCheck.suppress, true);
      assert.equal(repeatCheck.reason, 'intra_turn_repeat_guard');
      assert.equal(
        repeatCheck.cleanedText,
        'Ji zaroor, kripya apna poora naam batayein.'
      );
      // Further audio chunks in this turn are blocked immediately!
      assert.equal(ctrl.shouldForwardModelAudio().allowed, false);

      // Turn finishes cleanly (NOT marked suppressed so the first valid copy is retained!)
      const done = ctrl.onGeminiTurnComplete(
        'Ji zaroor, kripya apna poora naam batayein.'
      );
      assert.equal(done.wasSuppressed, false);
    } finally {
      ctrl.dispose();
    }
  });

  it('blocks consecutive cross-turn repeat of the same empathy+question line', () => {
    const ctrl = new ConversationController({ onSilenceAction: () => {} });
    try {
      ctrl.beginInitialGreeting();
      ctrl.shouldForwardModelAudio();
      ctrl.onGeminiTurnComplete('Hello, welcome to Sunrise.');
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      ctrl.onCallerTranscript('Daant me dard hai.');
      ctrl.shouldForwardModelAudio();
      const first = 'Oh, sun kar bura laga. Kya aap Dr. Ananya Sharma se milna chahenge?';
      assert.equal(ctrl.checkModelUtteranceText(first).suppress, false);
      ctrl.onGeminiTurnComplete(first);
      ctrl.onAgentPlaybackDone(ctrl.getCurrentResponseId());

      // Next turn immediately tries to repeat the same empathy+question line
      ctrl.onCallerTranscript('Haan ji');
      ctrl.shouldForwardModelAudio();
      const second = ctrl.checkModelUtteranceText(
        'Oh, sun kar bura laga. Kya aap Dr. Ananya Sharma se milna chahenge?'
      );
      assert.equal(second.suppress, true);
      assert.equal(second.reason, 'cross_turn_repeat_guard');
    } finally {
      ctrl.dispose();
    }
  });
});
