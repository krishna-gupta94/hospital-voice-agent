export interface ToolLatencyRecord {
  name: string;
  ms: number;
  cached?: boolean;
}

export interface TurnLatencyEntry {
  turnIndex: number;
  label: string;
  turnGapMs: number | null;
  firstAudioAtMs: number | null;
  tools: ToolLatencyRecord[];
  contextTokens: number | null;
  bridgingLineSpoken: boolean;
}

/**
 * Pure per-turn latency tracker for Gemini Live voice sessions.
 * Measures:
 * - `turn_gap_ms`: caller speech end / turn handoff -> first model audio chunk out
 * - `tool_name` + `tool_ms`: exact execution time of every tool call in the turn
 * - `context_tokens`: current turn's total context/text-input token count from `usageMetadata`
 */
export class SessionLatencyTracker {
  private readonly sessionId: string;
  private readonly logFn: (line: string) => void;
  private turnCounter = 0;
  private callerTurnEndedAtMs: number | null = null;
  private activeTurnLabel = 'turn';
  private activeTurnGapMs: number | null = null;
  private activeFirstAudioAtMs: number | null = null;
  private activeTools: ToolLatencyRecord[] = [];
  private activeContextTokens: number | null = null;
  private activeBridgingSpoken = false;
  private readonly history: TurnLatencyEntry[] = [];

  constructor(
    sessionId: string,
    logFn: (line: string) => void = (line) => console.info(line)
  ) {
    this.sessionId = sessionId;
    this.logFn = logFn;
  }

  /** Called when caller stops speaking (activity end / turn submitted to Gemini). */
  markCallerTurnEnded(label = 'caller_turn', nowMs: number = Date.now()): void {
    // If a previous turn had recorded tools or audio and wasn't flushed yet, flush it cleanly first.
    if (
      this.callerTurnEndedAtMs !== null &&
      (this.activeFirstAudioAtMs !== null || this.activeTools.length > 0)
    ) {
      this.flushTurn({ force: true });
    }
    this.callerTurnEndedAtMs = nowMs;
    this.activeTurnLabel = label;
    this.activeTurnGapMs = null;
    this.activeFirstAudioAtMs = null;
    this.activeTools = [];
    this.activeContextTokens = null;
    this.activeBridgingSpoken = false;
  }

  /** Called on every outgoing model audio chunk; captures ONLY the first chunk per turn. */
  markFirstModelAudio(nowMs: number = Date.now()): number | null {
    if (this.activeTurnGapMs !== null) {
      return this.activeTurnGapMs;
    }
    if (this.callerTurnEndedAtMs === null) {
      return null;
    }
    const gap = Math.max(0, Math.round(nowMs - this.callerTurnEndedAtMs));
    this.activeTurnGapMs = gap;
    this.activeFirstAudioAtMs = nowMs;
    return gap;
  }

  /** Records a tool invocation duration in ms. */
  recordToolCall(name: string, ms: number, cached?: boolean): void {
    this.activeTools.push({
      name,
      ms: Math.max(0, Math.round(ms)),
      cached,
    });
  }

  /** Marks that the 800ms bridging line was spoken during a slow tool wait. */
  markBridgingLineSpoken(): void {
    this.activeBridgingSpoken = true;
  }

  /** Records context/prompt token size from Gemini's `usageMetadata`. */
  recordContextTokens(promptTokenCount: number | undefined | null): void {
    const n = Number(promptTokenCount);
    if (Number.isFinite(n) && n > 0) {
      this.activeContextTokens = Math.round(n);
    }
  }

  /**
   * Finalizes the current turn, prints the `[Latency]` log line, and resets per-turn state.
   * When `force` is false (default), ignores intermediate tool-only `turnComplete` frames
   * where no model audio has arrived yet so `turn_gap_ms` spans caller end -> tool -> first audio.
   */
  flushTurn(options?: {
    force?: boolean;
    overrideLabel?: string;
  }): TurnLatencyEntry | null {
    if (
      this.callerTurnEndedAtMs === null &&
      this.activeTools.length === 0 &&
      this.activeContextTokens === null
    ) {
      return null;
    }

    if (!options?.force && this.activeFirstAudioAtMs === null) {
      return null;
    }

    this.turnCounter += 1;
    const entry: TurnLatencyEntry = {
      turnIndex: this.turnCounter,
      label: options?.overrideLabel || this.activeTurnLabel,
      turnGapMs: this.activeTurnGapMs,
      firstAudioAtMs: this.activeFirstAudioAtMs,
      tools: [...this.activeTools],
      contextTokens: this.activeContextTokens,
      bridgingLineSpoken: this.activeBridgingSpoken,
    };

    this.history.push(entry);

    const toolPart =
      entry.tools.length > 0
        ? entry.tools
            .map(
              (t) =>
                `${t.name}=${t.ms}ms${t.cached === true ? '(cache)' : t.cached === false ? '(db)' : ''}`
            )
            .join(',')
        : 'none';
    const gapPart =
      entry.turnGapMs !== null ? `${entry.turnGapMs}ms` : 'n/a';
    const ctxPart =
      entry.contextTokens !== null ? String(entry.contextTokens) : 'n/a';
    const bridgePart = entry.bridgingLineSpoken ? ' bridging=yes' : '';

    this.logFn(
      `[Latency] session=${this.sessionId} turn=${entry.turnIndex} (${entry.label}) turn_gap_ms=${gapPart} tool=${toolPart} context_tokens=${ctxPart}${bridgePart}`
    );

    this.callerTurnEndedAtMs = null;
    this.activeTurnLabel = 'turn';
    this.activeTurnGapMs = null;
    this.activeFirstAudioAtMs = null;
    this.activeTools = [];
    this.activeContextTokens = null;
    this.activeBridgingSpoken = false;

    return entry;
  }

  getHistory(): TurnLatencyEntry[] {
    return [...this.history];
  }
}
