import { randomUUID } from "node:crypto";
import type { EffortLevel, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import type { Thinking } from "./models.js";
import { Response } from "./response.js";
import { credentialScopeKey, Inbox, requireSubscriptionAccount, type AgentQuery } from "./sdk.js";
import {
  buildSessionOptions,
  consumeTurnStream,
  prepareTurnPayload,
  type Persisted,
  type SessionHost,
  type TurnOutcome,
} from "./session-turn.js";
import { ToolBridge } from "./tools.js";
import { assistantKey, type Entry, type Transcript, type UserBlock } from "./transcript.js";

export type { Persisted, SessionHost } from "./session-turn.js";

/** How long an interrupted turn may take to wind down before the session is discarded. */
const INTERRUPT_GRACE_MS = 5_000;
/** Pi passes this when the user switched its idle timeout off. */
const NO_TIMEOUT_MS = 2_147_483_647;

const ABORTED = "Request was aborted";

type State = "idle" | "streaming" | "awaiting-tools" | "closed";

interface TurnState {
  delivered: boolean;
  /** A control request went out and has not been confirmed, so the session's settings are unknown. */
  unsettled: boolean;
  interrupted: boolean;
  settled: boolean;
}

/**
 * One Claude Code session held open for one Pi conversation.
 *
 * Pi stays the harness: it owns the transcript, the tools and the loop. This class keeps
 * a streaming Agent SDK query alive between Pi's requests so a turn that calls tools can
 * pause on them, take Pi's results and carry on with its native history and prompt cache.
 * `keys` records which transcript entries the session has absorbed; a request continues
 * the session only when its transcript extends that record.
 *
 * The model, the effort and the tool set are all changed on the running session, so a
 * `/model` switch or a tool activated mid-conversation keeps that history too.
 */
export class AgentSession {
  lastUsed = Date.now();
  private state: State = "idle";
  private readonly keys: string[] = [];
  /** Tool calls the model made that Pi has not answered yet. */
  private readonly owed = new Set<string>();
  /** User turns handed to Claude Code that no model turn has taken up yet. */
  private readonly unconsumed = new Set<string>();
  private readonly inbox = new Inbox();
  private readonly bridge: ToolBridge;
  private readonly query: AgentQuery;
  private readonly messages: AsyncIterator<SDKMessage>;
  private readonly ready: Promise<void>;
  readonly scopeKey: string;
  private readonly leadingKey: string;
  private readonly thinkingKey: string;
  private modelId: string;
  private toolsKey: string;
  private toolCount: number;
  private effort: EffortLevel | undefined;
  private stderr = "";
  /** uuid of the last message in Claude Code's own record of the conversation. */
  private lastUuid: string | undefined;

  constructor(
    private readonly host: SessionHost, model: Model<Api>, transcript: Transcript, thinking: Thinking,
    private readonly persisted?: Persisted,
  ) {
    if (persisted?.absorbed) this.keys.push(...persisted.absorbed);
    this.scopeKey = `${credentialScopeKey(host.env)}:${host.cwd}:${host.sessionScope ?? ""}`;
    this.modelId = model.id;
    this.leadingKey = transcript.leadingKey;
    this.toolsKey = transcript.toolsKey;
    this.toolCount = transcript.tools.length;
    this.thinkingKey = JSON.stringify(thinking.thinking);
    this.effort = thinking.effort;
    this.bridge = new ToolBridge(transcript.tools, host.knownTools?.());
    const options = buildSessionOptions(host, model, transcript, thinking, this.bridge, persisted, data => {
      this.stderr = (this.stderr + data).slice(-2_000);
    });
    this.query = host.query({ prompt: this.inbox, options });
    this.messages = this.query[Symbol.asyncIterator]();
    this.ready = this.verify();
    this.ready.catch(() => {});
  }

  /** The login is Claude Code's own; refuse anything that is not a first-party subscription. */
  private async verify(): Promise<void> {
    const { account } = await this.query.initializationResult();
    this.host.onAccount?.(account);
    requireSubscriptionAccount(account);
  }

  get closed(): boolean {
    return this.state === "closed";
  }

  get busy(): boolean {
    return this.state === "streaming";
  }

  /** Paused on tool calls Pi is running, which can take as long as the tools do. */
  get awaitingTools(): boolean {
    return this.state === "awaiting-tools";
  }

  /** Requests without tools are one-off calls such as summaries; they rarely continue. */
  get hasTools(): boolean {
    return this.toolCount > 0;
  }

  /** Settles once Claude Code has started and named a subscription; rejects when it cannot. */
  get started(): Promise<void> {
    return this.ready;
  }

  /**
   * What the session on disk now holds, for a later Pi process to find. Nothing while the
   * session is not kept, is mid-answer or closed, or has not said where its record ends.
   */
  get record(): { sessionId: string; cwd: string; leadingKey: string; toolsKey: string; thinkingKey: string; keys: string[]; lastUuid: string; paused: boolean } | undefined {
    if (!this.persisted || !this.lastUuid || (this.state !== "idle" && this.state !== "awaiting-tools")) return undefined;
    return {
      sessionId: this.persisted.sessionId, cwd: this.host.cwd, leadingKey: this.leadingKey, toolsKey: this.toolsKey,
      thinkingKey: this.thinkingKey, keys: [...this.keys], lastUuid: this.lastUuid, paused: this.state === "awaiting-tools",
    };
  }

  /**
   * The entries this session has not seen, when the transcript continues the conversation
   * it holds: the same prompt and way of thinking, its record as a prefix, and new input
   * it can take. The model and the tools may differ; `respond` brings the session to them.
   */
  continues(transcript: Transcript, thinking: Thinking, scopeKey?: string): Entry[] | undefined {
    if (this.state !== "idle" && this.state !== "awaiting-tools") return undefined;
    if (scopeKey !== undefined && scopeKey !== this.scopeKey) return undefined;
    if (transcript.leadingKey !== this.leadingKey || JSON.stringify(thinking.thinking) !== this.thinkingKey) return undefined;
    const { entries } = transcript;
    if (entries.length <= this.keys.length || this.keys.some((key, index) => entries[index].key !== key)) return undefined;
    const fresh = entries.slice(this.keys.length);
    let answered = false;
    let asked = false;
    for (const entry of fresh) {
      if (entry.kind === "assistant") return undefined;
      if (entry.kind === "toolResult") {
        if (!this.owed.has(entry.message.toolCallId)) return undefined;
        answered = true;
      } else if (entry.kind === "user") asked = true;
    }
    return answered || asked ? fresh : undefined;
  }

  /** Stream the next assistant message for `fresh`; `seed` marks a session with no history yet. */
  respond(
    model: Model<Api>, transcript: Transcript, fresh: readonly Entry[], seed: boolean, thinking: Thinking,
    options?: StreamOptions,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    this.lastUsed = Date.now();
    void this.run(model, transcript, fresh, seed, thinking, options, stream);
    return stream;
  }

  /**
   * Run one streamed turn. Until input is delivered an abort only stops waiting; after
   * delivery the running turn is interrupted with a grace window before closing.
   */
  private async run(
    model: Model<Api>, transcript: Transcript, fresh: readonly Entry[], seed: boolean, thinking: Thinking,
    options: StreamOptions | undefined, stream: AssistantMessageEventStream,
  ): Promise<void> {
    const response = new Response(model, stream, wire => this.bridge.piName(wire));
    const signal = options?.signal;
    const before = this.state;
    this.state = "streaming";
    const turn: TurnState = { delivered: false, unsettled: false, interrupted: false, settled: false };
    let grace: NodeJS.Timeout | undefined;
    let cancel: ((reason: Error) => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => { cancel = reject; });
    cancelled.catch(() => {});
    const abort = (): void => {
      if (!turn.delivered) cancel?.(new Error(ABORTED));
      else if (!turn.interrupted) {
        turn.interrupted = true;
        this.query.interrupt().catch(() => {});
        grace = setTimeout(() => this.close(), INTERRUPT_GRACE_MS);
      }
    };
    const idleLimit = options?.timeoutMs && options.timeoutMs > 0 && options.timeoutMs < NO_TIMEOUT_MS ? options.timeoutMs : undefined;
    try {
      if (signal?.aborted) throw new Error(ABORTED);
      signal?.addEventListener("abort", abort, { once: true });
      const { input, results } = await prepareTurnPayload(model, fresh, seed, thinking, options, cancelled);
      await this.syncSettings(model, transcript, thinking, cancelled, turn);
      if (signal?.aborted) throw new Error(ABORTED);
      turn.delivered = true;
      this.deliverTurn(fresh, input, results);
      const outcome = await consumeTurnStream({
        messages: this.messages, model, response, options, idleLimit, abortedMessage: ABORTED,
        isInterrupted: () => turn.interrupted, hasUnconsumed: () => this.unconsumed.size > 0, stderr: () => this.stderr,
        onConsumed: uuids => { for (const uuid of uuids) this.unconsumed.delete(uuid); },
        onLastUuid: uuid => { this.lastUuid = uuid; },
        onRateLimit: info => this.host.onRateLimit?.(info),
        onResult: result => this.host.onResult?.(result),
        onInterruptedResult: () => { turn.settled = true; },
      });
      this.completeTurn(outcome, response, stream);
    } catch (error) {
      this.failTurn(error, response.output, stream, before, seed, signal, turn);
    } finally {
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
      this.lastUsed = Date.now();
      stream.end();
      this.host.onSettled?.();
    }
  }

  /** Bring the running session to what this request asks for, keeping its history. */
  private async syncSettings(
    model: Model<Api>, transcript: Transcript, thinking: Thinking, cancelled: Promise<never>, turn: TurnState,
  ): Promise<void> {
    await Promise.race([cancelled, this.ready]);
    if (model.id !== this.modelId) {
      turn.unsettled = true;
      await Promise.race([cancelled, this.query.setModel(model.id)]);
      this.modelId = model.id;
    }
    if (thinking.effort !== this.effort) {
      turn.unsettled = true;
      await Promise.race([cancelled, this.query.applyFlagSettings({ effortLevel: thinking.effort ?? null })]);
      this.effort = thinking.effort;
    }
    if (transcript.toolsKey !== this.toolsKey) {
      turn.unsettled = true;
      await Promise.race([cancelled, this.bridge.replace(transcript.tools)]);
      this.toolsKey = transcript.toolsKey;
      this.toolCount = transcript.tools.length;
    }
    turn.unsettled = false;
  }

  /**
   * Hand fresh input and tool results to Claude Code. Input goes in before the tool results
   * that unblock the turn, so Claude Code folds it into the same turn instead of a second one.
   */
  private deliverTurn(fresh: readonly Entry[], input: UserBlock[], results: Map<string, CallToolResult>): void {
    for (const entry of fresh) this.keys.push(entry.key);
    if (input.length) {
      const uuid = randomUUID();
      this.unconsumed.add(uuid);
      this.inbox.push({ type: "user", message: { role: "user", content: input }, parent_tool_use_id: null, uuid });
    }
    for (const id of this.owed) {
      this.bridge.resolve(id, results.get(id) ?? { content: [{ type: "text", text: "No result provided" }], isError: true });
    }
    this.owed.clear();
  }

  private completeTurn(outcome: TurnOutcome, response: Response, stream: AssistantMessageEventStream): void {
    if (outcome.kind === "toolUse") {
      for (const id of outcome.toolIds) this.owed.add(id);
      response.output.stopReason = "toolUse";
      this.keys.push(assistantKey(response.output));
      this.state = "awaiting-tools";
      stream.push({ type: "done", reason: "toolUse", message: response.output });
      return;
    }
    response.start();
    response.output.stopReason = outcome.stopReason;
    this.keys.push(assistantKey(response.output));
    this.bridge.release("The turn ended before this tool ran.");
    this.state = "idle";
    stream.push({ type: "done", reason: outcome.stopReason, message: response.output });
  }

  /**
   * Recover or close the session after a turn error. When aborted before anything reached
   * Claude Code the session stays exactly where it was; an interrupted turn that wound down
   * leaves a usable session behind.
   */
  private failTurn(
    error: unknown,
    output: AssistantMessage,
    stream: AssistantMessageEventStream,
    before: State,
    seed: boolean,
    signal: AbortSignal | undefined,
    turn: TurnState,
  ): void {
    const aborted = turn.interrupted || signal?.aborted === true;
    output.stopReason = aborted ? "aborted" : "error";
    output.errorMessage = error instanceof Error ? error.message : String(error);
    if (aborted && !turn.delivered && !seed && !turn.unsettled && !this.closed) {
      this.state = before;
    } else if (turn.settled && this.unconsumed.size === 0 && !this.closed) {
      this.owed.clear();
      this.bridge.release("Interrupted before a result was available.");
      this.state = "idle";
    } else {
      this.close();
    }
    stream.push({ type: "error", reason: output.stopReason, error: output });
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.inbox.end();
    this.bridge.release("The session was closed.");
    this.query.close();
  }
}
