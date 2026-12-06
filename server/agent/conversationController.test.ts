import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_COLLECTED_DETAILS,
  type CollectedDetails,
  type ConversationState,
} from '../../shared/types';
import {
  CLOSING_WAIT_MS,
  ConversationController,
  isDuplicateOrNearDuplicate,
  SILENCE_WAIT_MS,
  type SilenceAction,
  type TimerAdapter,
} from './conversationController';

class FakeClock implements TimerAdapter {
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

test('near-duplicate guard catches repeated Hindi/Hinglish lines and allows genuinely new questions', () => {
  assert.equal(
    isDuplicateOrNearDuplicate(
      'Dhanyavaad Krishna ji, kripya apni umar batayein.',
      'Dhanyavaad Krishna ji kripya apni umar batayein!'
    ),
    true
  );
  assert.equal(
    isDuplicateOrNearDuplicate(
      'Dhanyavaad Krishna ji, kripya apni umar batayein.',
      'Dhanyavaad Krishna ji, ab kripya apna phone number batayein.'
    ),
    false
  );
});

test('no-loop guard: agent speaks once per turn and suppresses unsolicited or post-tool repeats', () => {
  const clock = new FakeClock();
  const silenceActions: SilenceAction[] = [];
  const ctrl = new ConversationController(
    { onSilenceAction: (a) => silenceActions.push(a) },
    { timers: clock, silenceWaitMs: SILENCE_WAIT_MS }
  );

  const greetId = ctrl.beginInitialGreeting();
  assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
  ctrl.onGeminiTurnComplete('Hello, thank you for calling.');
  ctrl.onAgentPlaybackDone(greetId);
  assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

  // Caller gives name
  ctrl.onCallerSpeechDetected();
  assert.equal(ctrl.getState(), 'CALLER_SPEAKING');
  ctrl.onCallerSpeechEnded();

  // Agent replies once thanking Krishna & asking age
  const firstAudio = ctrl.shouldForwardModelAudio();
  assert.equal(firstAudio.allowed, true);
  assert.equal(ctrl.getState(), 'AGENT_SPEAKING');

  const detailsWithName: CollectedDetails = {
    ...INITIAL_COLLECTED_DETAILS,
    intent: 'booking',
    name: 'Krishna Sharma',
  };
  ctrl.onToolCall('update_collected_details', detailsWithName);
  assert.equal(ctrl.getCurrentField(), 'age');

  const done = ctrl.onGeminiTurnComplete(
    'Dhanyavaad Krishna ji, kripya apni umar batayein.'
  );
  assert.equal(done.wasSuppressed, false);
  ctrl.onAgentPlaybackDone(done.responseId);
  assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

  // Unsolicited second turn without caller speaking MUST be blocked on byte 0
  assert.equal(ctrl.shouldForwardModelAudio().allowed, false);
  assert.equal(
    ctrl.checkModelUtteranceText(
      'Dhanyavaad Krishna ji, kripya apni umar batayein.'
    ).suppress,
    true
  );

  // During the first 9.9 seconds of silence, nothing repeats
  clock.advance(9999);
  assert.equal(silenceActions.length, 0);
});

test('two-stage 10-second silence timer: 1 reminder at 10s, 1 wait notice at 20s, then silent forever', () => {
  const clock = new FakeClock();
  const silenceActions: SilenceAction[] = [];
  const ctrl = new ConversationController(
    { onSilenceAction: (a) => silenceActions.push(a) },
    { timers: clock, silenceWaitMs: 10_000, inactivityTimeoutMs: 0 }
  );

  const gId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  ctrl.onGeminiTurnComplete('Hello, thank you for calling.');
  ctrl.onAgentPlaybackDone(gId);

  ctrl.onCallerSpeechDetected();
  ctrl.onCallerSpeechEnded();
  ctrl.onToolCall('update_collected_details', {
    ...INITIAL_COLLECTED_DETAILS,
    intent: 'booking',
    name: 'Krishna Sharma',
  });
  const ageReply = ctrl.shouldForwardModelAudio();
  assert.equal(ageReply.allowed, true);
  ctrl.onGeminiTurnComplete('Dhanyavaad Krishna ji, kripya apni umar batayein.');

  // Timer must NOT start until playback actually finishes!
  clock.advance(12_000);
  assert.equal(silenceActions.length, 0);

  // Browser reports playback finished -> NOW 10s silence timer begins
  ctrl.onAgentPlaybackDone(ageReply.responseId);
  assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');
  assert.equal(ctrl.getAskedCount('age'), 1);

  clock.advance(9500);
  assert.equal(silenceActions.length, 0);

  // Full 10 seconds -> Stage 1 reminder fires ONCE for 'age'
  clock.advance(500);
  assert.equal(silenceActions.length, 1);
  assert.deepEqual(silenceActions[0], {
    kind: 'reminder',
    field: 'age',
    askedCount: 2,
  });

  const remAudio = ctrl.shouldForwardModelAudio();
  assert.equal(remAudio.allowed, true);
  ctrl.onGeminiTurnComplete('Kripya apni umar bata dijiye?');
  ctrl.onAgentPlaybackDone(remAudio.responseId);
  assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

  // Another full 10 seconds -> Stage 2 wait_notice fires ONCE
  clock.advance(9999);
  assert.equal(silenceActions.length, 1);
  clock.advance(1);
  assert.equal(silenceActions.length, 2);
  assert.deepEqual(silenceActions[1], {
    kind: 'wait_notice',
    field: 'age',
  });

  const waitAudio = ctrl.shouldForwardModelAudio();
  assert.equal(waitAudio.allowed, true);
  ctrl.onGeminiTurnComplete(
    'Lagta hai aap kuch soch rahe hain, main intezaar karti hoon, jab ready ho batayein.'
  );
  ctrl.onAgentPlaybackDone(waitAudio.responseId);

  // Stay silent for 60 more seconds -> NEVER asks a 3rd time!
  clock.advance(60_000);
  assert.equal(silenceActions.length, 2);
  assert.equal(ctrl.getAskedCount('age'), 2);
});

test('Bug 3 (never pause on noise): agent audio completes uninterrupted and buffered caller speech is evaluated after playback', () => {
  const clock = new FakeClock();
  const silenceActions: SilenceAction[] = [];
  const ctrl = new ConversationController(
    { onSilenceAction: (a) => silenceActions.push(a) },
    { timers: clock, silenceWaitMs: 10_000 }
  );

  const gId = ctrl.beginInitialGreeting();
  assert.equal(ctrl.shouldForwardModelAudio().allowed, true);
  assert.equal(ctrl.getState(), 'AGENT_SPEAKING');

  // Raw VAD / noise during AGENT_SPEAKING must NEVER cancel or pause playback
  ctrl.onCallerSpeechDetected();
  assert.equal(ctrl.getState(), 'AGENT_SPEAKING');
  assert.equal(ctrl.shouldForwardModelAudio().allowed, true);

  ctrl.onGeminiTurnComplete('Hello, thank you for calling. How can I assist you?');

  // Noise buffered during playback is discarded cleanly on playback done
  const noiseOutcome = ctrl.onAgentPlaybackDone(gId, '[noise] (cough) umm');
  assert.equal(noiseOutcome.action, 'wait_for_caller');
  assert.equal(ctrl.getState(), 'WAITING_FOR_CALLER');

  // Caller speaks normally, agent replies
  ctrl.onCallerSpeechDetected();
  ctrl.onCallerSpeechEnded();
  const replyAudio = ctrl.shouldForwardModelAudio();
  assert.equal(replyAudio.allowed, true);
  ctrl.onGeminiTurnComplete('Dhanyavaad, kripya apna poora naam batayein.');

  // Caller speaks real words while agent is finishing -> evaluated right after playback finishes!
  const realOutcome = ctrl.onAgentPlaybackDone(
    replyAudio.responseId,
    'Mera naam Rohan Sharma hai'
  );
  assert.equal(realOutcome.action, 'handle_buffered_speech');
  if (realOutcome.action === 'handle_buffered_speech') {
    assert.equal(realOutcome.bufferedText, 'Mera naam Rohan Sharma hai');
  }
  assert.equal(ctrl.getState(), 'CALLER_SPEAKING');
  assert.equal(silenceActions.length, 0);
});

test('Bug 2 (auto-closing): enters CLOSING after completed work and auto-ends after 5s of silence while ignoring noise', () => {
  const clock = new FakeClock();
  const states: ConversationState[] = [];
  const endedReasons: string[] = [];
  const silenceActions: SilenceAction[] = [];

  const ctrl = new ConversationController(
    {
      onStateChange: (s) => states.push(s),
      onSilenceAction: (a) => silenceActions.push(a),
      onAutoEndCall: (reason) => endedReasons.push(reason),
    },
    { timers: clock, silenceWaitMs: 10_000, closingWaitMs: CLOSING_WAIT_MS }
  );

  // Greeting
  const gId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  ctrl.onGeminiTurnComplete('Hello, thank you for calling.');
  ctrl.onAgentPlaybackDone(gId);

  // Booking confirmed -> markWorkCompleteForClosing()
  ctrl.onCallerSpeechDetected();
  ctrl.onCallerSpeechEnded();
  ctrl.markWorkCompleteForClosing();
  assert.equal(ctrl.isPendingCloseAfterPlayback(), true);

  const confirmAudio = ctrl.shouldForwardModelAudio();
  assert.equal(confirmAudio.allowed, true);
  ctrl.onGeminiTurnComplete(
    'Aapki appointment confirm ho gayi hai, dhanyavaad!'
  );

  // Playback completes -> enters CLOSING state (NOT WAITING_FOR_CALLER)
  const outcome = ctrl.onAgentPlaybackDone(confirmAudio.responseId, '');
  assert.equal(outcome.action, 'enter_closing');
  assert.equal(ctrl.getState(), 'CLOSING');

  // Raw VAD or background noise during CLOSING must NOT cancel the 5-second timer
  clock.advance(2_000);
  ctrl.onCallerSpeechDetected();
  assert.equal(ctrl.getState(), 'CLOSING');
  assert.equal(ctrl.onClosingCallerTranscript('[noise] uh'), 'ignored');
  assert.equal(endedReasons.length, 0);

  // At 4.99s still waiting
  clock.advance(2_999);
  assert.equal(endedReasons.length, 0);

  // At exactly 5.0s -> auto-ends cleanly without ever triggering the 10s silence reminder
  clock.advance(1);
  assert.equal(endedReasons.length, 1);
  assert.match(endedReasons[0], /5 seconds/i);
  assert.equal(silenceActions.length, 0);
  assert.ok(states.includes('CLOSING'));
});

test('Bug 2 (auto-closing): clear goodbye ends immediately, and real follow-up question cancels CLOSING then re-arms 5s timer', () => {
  const clock = new FakeClock();
  const endedReasons: string[] = [];

  const ctrl = new ConversationController(
    {
      onSilenceAction: () => {},
      onAutoEndCall: (reason) => endedReasons.push(reason),
    },
    { timers: clock, silenceWaitMs: 10_000, closingWaitMs: 5_000 }
  );

  // Greeting + complete work
  const gId = ctrl.beginInitialGreeting();
  ctrl.shouldForwardModelAudio();
  ctrl.onGeminiTurnComplete('Hello.');
  ctrl.onAgentPlaybackDone(gId);

  ctrl.onCallerSpeechDetected();
  ctrl.onCallerSpeechEnded();
  ctrl.markWorkCompleteForClosing();

  const confirmAudio = ctrl.shouldForwardModelAudio();
  ctrl.onGeminiTurnComplete('Your appointment is confirmed, thank you!');
  ctrl.onAgentPlaybackDone(confirmAudio.responseId);
  assert.equal(ctrl.getState(), 'CLOSING');

  // Caller asks a genuine follow-up question at 2s -> cancels CLOSING!
  clock.advance(2_000);
  const reopen = ctrl.onClosingCallerTranscript(
    'Thank you, ek aur sawaal hai fees kitni hai?'
  );
  assert.equal(reopen, 'reopen_conversation');
  assert.equal(ctrl.getState(), 'CALLER_SPEAKING');

  // Even after 6 seconds, previous closing timer MUST be cancelled
  clock.advance(6_000);
  assert.equal(endedReasons.length, 0);

  // Agent answers follow-up question -> CLOSING re-arms with a fresh 5s timer
  const answerAudio = ctrl.shouldForwardModelAudio();
  assert.equal(answerAudio.allowed, true);
  ctrl.onGeminiTurnComplete('Consultation fee 500 rupees hai, dhanyavaad!');
  const reOutcome = ctrl.onAgentPlaybackDone(answerAudio.responseId);
  assert.equal(reOutcome.action, 'enter_closing');
  assert.equal(ctrl.getState(), 'CLOSING');

  // Now caller says clear goodbye -> ends IMMEDIATELY without waiting 5 seconds!
  clock.advance(500);
  const byeOutcome = ctrl.onClosingCallerTranscript('ok bye bas ho gaya');
  assert.equal(byeOutcome, 'end_call_immediately');
  assert.equal(endedReasons.length, 1);
  assert.match(endedReasons[0], /goodbye/i);
});
