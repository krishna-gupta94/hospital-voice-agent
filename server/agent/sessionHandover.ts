export interface LiveSessionHandoverResult<TSession> {
  ok: boolean;
  generation: number;
  session: TSession | null;
  replayedFrames: number;
  fallbackKeptExisting: boolean;
  error?: unknown;
}

export interface PerformHandoverOptions<TSession> {
  openReplacement: (generation: number) => Promise<TSession>;
  closeSession: (session: TSession) => void;
  replayAudioFrame: (session: TSession, frame: string) => void;
  isCallClosed: () => boolean;
}

/**
 * Race-free generational handover manager for Gemini Live session restarts
 * (e.g., mid-call milestone context compaction or compression fallback).
 *
 * Guarantees:
 * 1. Every Live session connection owns a monotonically increasing `generation` ID.
 *    Once a replacement session is promoted, `isActiveGeneration(oldGen)` immediately
 *    becomes `false`, so the retiring session's asynchronous `onclose(1000)` / `onerror`
 *    callback can NEVER close or disrupt the live call.
 * 2. If opening the replacement session fails, the existing session remains active,
 *    buffered mic audio is flushed back to the existing session, and the call continues
 *    without dropping.
 * 3. Incoming caller audio frames arriving during the brief handover are buffered
 *    and replayed in order onto the active session immediately after swap.
 */
export class LiveSessionHandover<TSession> {
  private activeSession: TSession | null = null;
  private activeGeneration = 0;
  private nextGenerationCounter = 0;
  private compacting = false;
  private readonly pendingAudioFrames: string[] = [];
  private readonly maxBufferedFrames: number;

  constructor(options?: { maxBufferedFrames?: number }) {
    this.maxBufferedFrames = Math.max(10, options?.maxBufferedFrames ?? 60);
  }

  /** Reserves a fresh generation ID for an upcoming Live connection attempt. */
  reserveGeneration(): number {
    this.nextGenerationCounter += 1;
    return this.nextGenerationCounter;
  }

  /** Installs the initial Live session as the active generation. */
  installInitialSession(session: TSession, generation: number): void {
    this.activeSession = session;
    this.activeGeneration = generation;
  }

  getActiveSession(): TSession | null {
    return this.activeSession;
  }

  getActiveGeneration(): number {
    return this.activeGeneration;
  }

  isActiveGeneration(generation: number): boolean {
    return (
      this.activeGeneration > 0 &&
      generation === this.activeGeneration &&
      this.activeSession !== null
    );
  }

  isCompacting(): boolean {
    return this.compacting;
  }

  getBufferedFrameCount(): number {
    return this.pendingAudioFrames.length;
  }

  /** Buffers a mic audio frame while a compaction handover is in progress. */
  bufferAudioFrame(frame: string): boolean {
    if (this.pendingAudioFrames.length >= this.maxBufferedFrames) {
      return false;
    }
    this.pendingAudioFrames.push(frame);
    return true;
  }

  clear(): void {
    this.activeSession = null;
    this.activeGeneration = 0;
    this.compacting = false;
    this.pendingAudioFrames.length = 0;
  }

  /**
   * Seamlessly swaps the active Live session to a newly compacted replacement.
   * Never drops the call on replacement failure and never lets the old session's
   * async `onclose` event terminate the active call.
   */
  async performHandover(
    options: PerformHandoverOptions<TSession>
  ): Promise<LiveSessionHandoverResult<TSession>> {
    if (this.compacting || options.isCallClosed()) {
      return {
        ok: false,
        generation: this.activeGeneration,
        session: this.activeSession,
        replayedFrames: 0,
        fallbackKeptExisting: false,
      };
    }

    const oldSession = this.activeSession;
    const oldGeneration = this.activeGeneration;
    const nextGeneration = this.reserveGeneration();
    this.compacting = true;

    try {
      const nextSession = await options.openReplacement(nextGeneration);

      // If the user hung up while the replacement session was connecting, close it cleanly.
      if (options.isCallClosed()) {
        this.compacting = false;
        this.pendingAudioFrames.length = 0;
        try {
          options.closeSession(nextSession);
        } catch {
          // ignore
        }
        return {
          ok: false,
          generation: this.activeGeneration,
          session: null,
          replayedFrames: 0,
          fallbackKeptExisting: false,
        };
      }

      // Atomically promote the new session BEFORE closing the old one so the old
      // session's async `onclose(1000)` sees `isActiveGeneration(oldGen) === false`.
      this.activeGeneration = nextGeneration;
      this.activeSession = nextSession;
      this.compacting = false;

      if (oldSession && oldSession !== nextSession) {
        try {
          options.closeSession(oldSession);
        } catch {
          // ignore close errors on retired session
        }
      }

      const replayedFrames = this.flushBufferedAudio(
        nextSession,
        options.replayAudioFrame
      );

      return {
        ok: true,
        generation: nextGeneration,
        session: nextSession,
        replayedFrames,
        fallbackKeptExisting: false,
      };
    } catch (error) {
      // Replacement failed to open: keep the EXISTING live session active and
      // replay buffered audio onto it so the call continues uninterrupted!
      this.activeSession = oldSession;
      this.activeGeneration = oldGeneration;
      this.compacting = false;

      const replayedFrames = oldSession
        ? this.flushBufferedAudio(oldSession, options.replayAudioFrame)
        : 0;

      return {
        ok: false,
        generation: oldGeneration,
        session: oldSession,
        replayedFrames,
        fallbackKeptExisting: Boolean(oldSession),
        error,
      };
    }
  }

  private flushBufferedAudio(
    target: TSession,
    replayAudioFrame: (session: TSession, frame: string) => void
  ): number {
    const frames = this.pendingAudioFrames.splice(0);
    let sent = 0;
    for (const frame of frames) {
      try {
        replayAudioFrame(target, frame);
        sent += 1;
      } catch {
        break;
      }
    }
    return sent;
  }
}
