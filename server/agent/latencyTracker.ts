export interface ToolLatencyRecord {
  name: string;
  ms: number;
  cached: boolean;
}

export interface TurnLatencyEntry {
  turnNumber: number;
  label: string;
  turnGapMs: number;
  tools: ToolLatencyRecord[];
  contextTokens: number | null;
  recordedAt: string;
}

/**
 * Tracks per-turn response latency for a Gemini Live voice session:
 *   - turn_gap_ms: caller speech end -> first model audio chunk
 *   - tool=<name>=<ms>ms(cache|db) for every tool executed during the turn
 *   - context_tokens=<promptTokenCount>
 */
export class SessionLatencyTracker {
  private readonly sessionId: string;
  private readonly logFn: (line: string) => void;
  private readonly history: TurnLatencyEntry[] = [];

  private turnCounter = 0;
  private pendingTurnEndMs: number | null = null;
  private pendingLabel = 'turn';
  private pendingFirstAudioMs: number | null = null;
  private pendingTools: ToolLatencyRecord[] = [];
  private latestContextTokens: number | null = null;

  constructor(
    sessionId: string,
    logFn: (line: string) => void = (line) => console.info(line)
  ) {
    this.sessionId = sessionId;
    this.logFn = logFn;
  }

  markCallerTurnEnded(label = 'turn', nowMs = Date.now()): void {
    this.pendingTurnEndMs = nowMs;
    this.pendingLabel = label;
    this.pendingFirstAudioMs = null;
    this.pendingTools = [];
  }

  recordToolCall(name: string, durationMs: number, cached: boolean): void {
    this.pendingTools.push({
      name,
      ms: Math.max(0, Math.round(durationMs)),
      cached,
    });
  }

  recordContextTokens(promptTokenCount: number): void {
    if (Number.isFinite(promptTokenCount) && promptTokenCount > 0) {
      this.latestContextTokens = Math.round(promptTokenCount);
    }
  }

  markFirstModelAudio(nowMs = Date.now()): number | null {
    if (this.pendingTurnEndMs === null || this.pendingFirstAudioMs !== null) {
      return null;
    }
    this.pendingFirstAudioMs = Math.max(0, Math.round(nowMs - this.pendingTurnEndMs));
    return this.pendingFirstAudioMs;
  }

  flushTurn(): TurnLatencyEntry | null {
    if (this.pendingTurnEndMs === null || this.pendingFirstAudioMs === null) {
      return null;
    }

    this.turnCounter += 1;
    const entry: TurnLatencyEntry = {
      turnNumber: this.turnCounter,
      label: this.pendingLabel,
      turnGapMs: this.pendingFirstAudioMs,
      tools: [...this.pendingTools],
      contextTokens: this.latestContextTokens,
      recordedAt: new Date().toISOString(),
    };
    this.history.push(entry);

    const toolSummary =
      entry.tools.length > 0
        ? ` tool=${entry.tools
            .map((t) => `${t.name}=${t.ms}ms(${t.cached ? 'cache' : 'db'})`)
            .join(',')}`
        : ' tool=none';
    const tokenSummary =
      entry.contextTokens !== null
        ? ` context_tokens=${entry.contextTokens}`
        : ' context_tokens=n/a';

    this.logFn(
      `[Latency] session=${this.sessionId} turn=${entry.turnNumber} (${entry.label}) turn_gap_ms=${entry.turnGapMs}ms${toolSummary}${tokenSummary}`
    );

    this.pendingTurnEndMs = null;
    this.pendingFirstAudioMs = null;
    this.pendingTools = [];
    return entry;
  }

  getHistory(): TurnLatencyEntry[] {
    return [...this.history];
  }
}
