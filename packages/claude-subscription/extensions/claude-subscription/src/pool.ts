import type { Thinking } from "./models.js";
import { deferred } from "./sdk.js";
import type { AgentSession } from "./session.js";
import type { Entry, Transcript } from "./transcript.js";

/** Conversations beyond this are closed, least recently used first. */
const MAX_SESSIONS = 4;
/** A waiting conversation keeps its Claude Code process this long. */
const IDLE_MS = 30 * 60_000;
/** Requests without tools are mostly one-off calls such as summaries; they rarely continue. */
const IDLE_WITHOUT_TOOLS_MS = 5 * 60_000;
/** One-off sessions kept at once; they do not count against the conversations. */
const MAX_WITHOUT_TOOLS = 2;
/** How often idle sessions are looked for. */
const SWEEP_MS = 60_000;

/**
 * Live pool of Claude Code sessions with idle expiry, LRU eviction, startup cancellation,
 * and epoch tracking across Pi session shutdowns.
 */
export class SessionPool {
  private readonly sessions = new Set<AgentSession>();
  private sweeper: NodeJS.Timeout | undefined;
  /** Advanced when the sessions are closed, so a request still being set up does not start one after. */
  private currentEpoch = 0;
  /** Ends the wait of each request whose session is still starting. */
  private readonly starting = new Set<() => void>();

  get size(): number {
    return this.sessions.size;
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  add(session: AgentSession): void {
    this.sessions.add(session);
  }

  ensureSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), SWEEP_MS).unref();
  }

  findContinuing(
    transcript: Transcript,
    thinking: Thinking,
    scopeKey: string,
  ): { session: AgentSession; fresh: Entry[] } | undefined {
    this.sweep();
    for (const session of this.sessions) {
      const fresh = session.continues(transcript, thinking, scopeKey);
      if (fresh) return { session, fresh };
    }
    return undefined;
  }

  /** Whether the session started, waiting no longer than the request or Pi's session lasts. */
  async untilStarted(session: AgentSession, signal: AbortSignal | undefined): Promise<boolean> {
    const stopped = deferred<boolean>();
    const stop = (): void => stopped.resolve(false);
    signal?.addEventListener("abort", stop, { once: true });
    this.starting.add(stop);
    try {
      return await Promise.race([stopped.promise, session.started.then(() => true, () => false)]);
    } finally {
      signal?.removeEventListener("abort", stop);
      this.starting.delete(stop);
    }
  }

  /**
   * Drop finished and idle sessions, then the least recently used ones over the limit.
   * A session paused on Pi's tools is left alone however long the tools take; one that is
   * answering is never touched.
   */
  sweep(): void {
    const now = Date.now();
    for (const session of this.sessions) {
      if (session.closed) this.sessions.delete(session);
      else if (session.busy || session.awaitingTools) continue;
      else if (now - session.lastUsed > (session.hasTools ? IDLE_MS : IDLE_WITHOUT_TOOLS_MS)) this.drop(session);
    }
    for (const [withTools, limit] of [[true, MAX_SESSIONS], [false, MAX_WITHOUT_TOOLS]] as const) {
      const kind = [...this.sessions].filter(session => session.hasTools === withTools);
      const spare = kind.filter(session => !session.busy && !session.awaitingTools)
        .sort((a, b) => a.lastUsed - b.lastUsed);
      for (const session of spare.slice(0, Math.max(0, kind.length - limit))) this.drop(session);
    }
    if (!this.sessions.size) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  drop(session: AgentSession): void {
    session.close();
    this.sessions.delete(session);
  }

  closeAll(): void {
    this.currentEpoch++;
    for (const stop of [...this.starting]) stop();
    for (const session of [...this.sessions]) this.drop(session);
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}
