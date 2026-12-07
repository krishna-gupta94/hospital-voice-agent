import type { CollectedDetails, DoctorRecord } from '../../shared/types';
import type { IntakeFieldKey } from './conversationController';

export interface ContextTurn {
  role: 'caller' | 'agent';
  text: string;
  fieldAtTurn: IntakeFieldKey;
}

export interface CompactedContextSnapshot {
  summaryLine: string;
  recentTurns: ContextTurn[];
  promptBlock: string;
  droppedTurnCount: number;
  estimatedTokens: number;
}

export interface CompactionDecision {
  shouldCompact: boolean;
  reason:
    | 'none'
    | 'milestone_contact_captured'
    | 'milestone_schedule_captured'
    | 'periodic_turn_cap';
}

export interface SessionContextManagerOptions {
  /** Maximum number of recent un-pruned verbatim turns to retain (default 3). */
  maxRecentVerbatimTurns?: number;
  /** Maximum characters kept per individual verbatim turn (default 200). */
  maxTurnChars?: number;
  /** Periodic compaction threshold in caller turns for long calls (default 5). */
  periodicCompactInterval?: number;
}

/**
 * Coarse token estimator (~4 chars per token for mixed Hinglish/English/JSON).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Formats active doctors into an ultra-compact single-line-per-doctor catalog
 * containing ONLY fields needed for matching/scheduling (never verbose prose).
 */
export function formatCompressedDoctorCatalog(doctors: DoctorRecord[]): string {
  const active = doctors.filter((d) => d.active !== false);
  if (active.length === 0) return '';
  return active
    .map((d) => {
      const fee = d.consultation_fee ? `|Fee:${d.consultation_fee}` : '';
      return `${d.doctor_name}|${d.specializations_text}|${d.consultation_days}|${d.consultation_timings}${fee}`;
    })
    .join('\n');
}

function isFieldCapturedInDetails(
  field: IntakeFieldKey,
  details: CollectedDetails
): boolean {
  switch (field) {
    case 'greeting':
      return Boolean(
        details.name.trim() ||
          (details.intent && details.intent !== 'unknown')
      );
    case 'name':
      return Boolean(details.name.trim());
    case 'age':
      return Boolean(details.age.trim());
    case 'phone':
      return Boolean(details.phone.trim());
    case 'service':
      // Only drop service/problem turns once BOTH the problem AND matched doctor are locked
      return Boolean(details.service.trim() && details.doctor_name.trim());
    case 'doctor':
      return Boolean(details.doctor_name.trim());
    case 'date':
      return Boolean(details.date.trim());
    case 'time':
      return Boolean(details.time.trim());
    case 'confirm':
      return Boolean(details.confirmed);
    default:
      return false;
  }
}

/**
 * Manages the bounded conversational context sent to Gemini Live:
 * 1. Maintains ONLY a compact running `collectedState` summary plus the last
 *    2-3 verbatim turns.
 * 2. Immediately drops raw turns for any field once that detail is captured in
 *    `collectedState` (name, age, phone, problem+doctor, date, time).
 * 3. Decides deterministic mid-call compaction milestones so the Live session
 *    never accumulates and re-bills the full call transcript on every turn.
 */
export class SessionContextManager {
  private readonly maxRecentVerbatimTurns: number;
  private readonly maxTurnChars: number;
  private readonly periodicCompactInterval: number;

  private recentTurns: ContextTurn[] = [];
  private droppedTurnCount = 0;
  private phoneMilestoneCompacted = false;
  private scheduleMilestoneCompacted = false;
  private lastCompactedAtTurn = 0;
  private compactionCount = 0;

  constructor(options?: SessionContextManagerOptions) {
    this.maxRecentVerbatimTurns = Math.max(
      1,
      Math.min(4, options?.maxRecentVerbatimTurns ?? 3)
    );
    this.maxTurnChars = Math.max(80, options?.maxTurnChars ?? 200);
    this.periodicCompactInterval = Math.max(
      3,
      options?.periodicCompactInterval ?? 5
    );
  }

  recordTurn(
    role: 'caller' | 'agent',
    rawText: string,
    fieldAtTurn: IntakeFieldKey
  ): void {
    const cleaned = String(rawText || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return;

    const text =
      cleaned.length > this.maxTurnChars
        ? `${cleaned.slice(0, this.maxTurnChars - 1).trimEnd()}…`
        : cleaned;

    this.recentTurns.push({ role, text, fieldAtTurn });
    this.enforceMaxTurns();
  }

  /**
   * Immediately drops raw turns whose target intake field has already been
   * captured in `collectedState` so the model relies on the compact summary
   * instead of re-reading old Q&A turns.
   */
  pruneCapturedFieldTurns(details: CollectedDetails): number {
    if (this.recentTurns.length === 0) return 0;

    const kept: ContextTurn[] = [];
    let prunedNow = 0;

    for (const turn of this.recentTurns) {
      if (isFieldCapturedInDetails(turn.fieldAtTurn, details)) {
        prunedNow += 1;
      } else {
        kept.push(turn);
      }
    }

    if (prunedNow > 0) {
      this.recentTurns = kept;
      this.droppedTurnCount += prunedNow;
    }

    return prunedNow;
  }

  private enforceMaxTurns(): void {
    while (this.recentTurns.length > this.maxRecentVerbatimTurns) {
      this.recentTurns.shift();
      this.droppedTurnCount += 1;
    }
  }

  getRecentTurns(): ContextTurn[] {
    return [...this.recentTurns];
  }

  getDroppedTurnCount(): number {
    return this.droppedTurnCount;
  }

  getCompactionCount(): number {
    return this.compactionCount;
  }

  /**
   * Compact single-line summary of captured details + next expected step.
   */
  buildCompactStateSummary(
    details: CollectedDetails,
    nextField: IntakeFieldKey
  ): string {
    const parts: string[] = [];
    if (details.intent && details.intent !== 'unknown') {
      parts.push(`intent=${details.intent}`);
    }
    if (details.name.trim()) parts.push(`name=${details.name.trim()}`);
    if (details.age.trim()) parts.push(`age=${details.age.trim()}`);
    if (details.phone.trim()) parts.push(`phone=${details.phone.trim()}`);
    if (details.service.trim()) parts.push(`problem=${details.service.trim()}`);
    if (details.doctor_name.trim()) {
      parts.push(`doctor=${details.doctor_name.trim()}`);
    }
    if (details.date.trim()) parts.push(`date=${details.date.trim()}`);
    if (details.time.trim()) parts.push(`time=${details.time.trim()}`);
    if (details.matchedBookingId.trim()) {
      parts.push(`bookingId=${details.matchedBookingId.trim()}`);
    }

    let effectiveNext = nextField;
    if (effectiveNext === 'greeting' && parts.length > 0) {
      if (!details.name.trim()) effectiveNext = 'name';
      else if (!details.age.trim()) effectiveNext = 'age';
      else if (!details.phone.trim()) effectiveNext = 'phone';
      else if (!details.service.trim()) effectiveNext = 'service';
      else if (!details.doctor_name.trim()) effectiveNext = 'doctor';
      else if (!details.date.trim()) effectiveNext = 'date';
      else if (!details.time.trim()) effectiveNext = 'time';
      else effectiveNext = 'confirm';
    }

    const stateStr = parts.length > 0 ? parts.join('|') : 'none';
    return `State[${stateStr}] Next=${effectiveNext}`;
  }

  /**
   * Builds the minimal replacement context for a compacted Live session:
   * ONLY the compact `collectedState` summary plus any still-active recent turns (<= 3).
   */
  buildCompactedContextBlock(
    details: CollectedDetails,
    nextField: IntakeFieldKey
  ): CompactedContextSnapshot {
    this.pruneCapturedFieldTurns(details);
    const summaryLine = this.buildCompactStateSummary(details, nextField);
    const recent = this.getRecentTurns();

    const lines = [
      summaryLine,
      'Continue: greeting DONE (never repeat greeting); never re-ask captured fields; ask ONLY Next.',
    ];
    if (recent.length > 0) {
      lines.push(
        ...recent.map(
          (t) => `${t.role === 'caller' ? 'C' : 'A'}: ${t.text}`
        )
      );
    }

    const promptBlock = lines.join('\n');
    return {
      summaryLine,
      recentTurns: recent,
      promptBlock,
      droppedTurnCount: this.droppedTurnCount,
      estimatedTokens: estimateTokens(promptBlock),
    };
  }

  /**
   * Determines whether the Live session should drop accumulated raw history now
   * and resume from the compact `collectedState` summary + recent un-pruned turns.
   */
  shouldCompactSession(
    details: CollectedDetails,
    completedCallerTurns: number
  ): CompactionDecision {
    // Milestone 1: Contact details (name + age + phone) are all locked.
    // Compacts away greeting + intent + name + age + phone raw turns before doctor lookup.
    if (
      !this.phoneMilestoneCompacted &&
      Boolean(details.name.trim()) &&
      Boolean(details.age.trim()) &&
      Boolean(details.phone.trim()) &&
      completedCallerTurns >= 3
    ) {
      return { shouldCompact: true, reason: 'milestone_contact_captured' };
    }

    // Milestone 2: Problem + matched doctor + date are locked.
    // Compacts away tool lookup results + symptom discussion before final time & confirmation.
    if (
      !this.scheduleMilestoneCompacted &&
      Boolean(details.service.trim()) &&
      Boolean(details.doctor_name.trim()) &&
      Boolean(details.date.trim()) &&
      completedCallerTurns >= this.lastCompactedAtTurn + 3
    ) {
      return { shouldCompact: true, reason: 'milestone_schedule_captured' };
    }

    // Periodic safety cap for longer/multi-question calls
    if (
      completedCallerTurns - this.lastCompactedAtTurn >=
      this.periodicCompactInterval
    ) {
      return { shouldCompact: true, reason: 'periodic_turn_cap' };
    }

    return { shouldCompact: false, reason: 'none' };
  }

  markCompacted(
    completedCallerTurns: number,
    reason: CompactionDecision['reason']
  ): void {
    if (reason === 'milestone_contact_captured') {
      this.phoneMilestoneCompacted = true;
    } else if (reason === 'milestone_schedule_captured') {
      this.scheduleMilestoneCompacted = true;
    }
    this.lastCompactedAtTurn = completedCallerTurns;
    this.compactionCount += 1;
  }
}

export interface CallTextTokenEstimateInput {
  /** Number of model turns in a typical 2-minute booking call (e.g. 12). */
  turns: number;
  /** Static prefix per turn (system prompt + tool declarations) in tokens. */
  staticPrefixTokens: number;
  /** Average new text tokens added per turn (transcript + tool/system cues). */
  perTurnTextGrowthTokens: number;
  /** Optional Live API slidingWindow target cap (tokens) when triggered. */
  slidingWindowTriggerTokens?: number;
  slidingWindowTargetTokens?: number;
  /** Turn indices (1-based) where milestone session compaction resets history to compactStateTokens. */
  compactionAfterTurns?: number[];
  compactStateTokens?: number;
}

/**
 * Deterministic model for estimating cumulative Text Input tokens across a
 * multi-turn Gemini Live call (each model turn bills static prefix + retained history).
 */
export function estimateCumulativeTextInputTokens(
  input: CallTextTokenEstimateInput
): number {
  const compactionSet = new Set(input.compactionAfterTurns ?? []);
  const compactState = input.compactStateTokens ?? 65;
  let historyTokens = 0;
  let total = 0;

  for (let turn = 1; turn <= input.turns; turn++) {
    historyTokens += input.perTurnTextGrowthTokens;
    let turnContext = input.staticPrefixTokens + historyTokens;

    if (
      input.slidingWindowTriggerTokens &&
      input.slidingWindowTargetTokens &&
      turnContext > input.slidingWindowTriggerTokens
    ) {
      historyTokens = Math.max(
        compactState,
        input.slidingWindowTargetTokens - input.staticPrefixTokens
      );
      turnContext = input.staticPrefixTokens + historyTokens;
    }

    total += turnContext;

    if (compactionSet.has(turn)) {
      historyTokens = compactState;
    }
  }

  return Math.round(total);
}
