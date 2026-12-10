import { randomUUID } from "node:crypto";
import type { AccountInfo, EffortLevel, Options, SDKMessage, SDKRateLimitInfo, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessageEventStream,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import type { Thinking } from "./models.js";
import { Response } from "./response.js";
import { credentialScopeKey, formatStartupFailure, Inbox, requireSubscriptionAccount, SIGN_IN, type AgentQuery, type QueryFunction } from "./sdk.js";
import { SERVER_NAME, ToolBridge } from "./tools.js";
import { assistantKey, inputBlocks, seedBlocks, toolResult, type Entry, type Transcript, type UserBlock } from "./transcript.js";

/** What a session needs from its surroundings; the provider supplies it, tests script it. */
export interface SessionHost {
  query: QueryFunction;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Caller-scoped Pi session identity, isolating pooled processes across sessions. */
  sessionScope?: string;
  onAccount?(account: AccountInfo): void;
  onRateLimit?(info: SDKRateLimitInfo): void;
  /** Claude Code's accounting for a turn that ended, whether it succeeded or not. */
  onResult?(result: SDKResultMessage): void;
  /** A response ended: the session is now waiting, paused on tools, or closed. */
  onSettled?(): void;
  /** Names of every tool Pi has registered, including ones not active now. */
  knownTools?(): readonly string[];
}

/**
 * A session Claude Code keeps on disk, so that a later Pi process can continue it with its
 * real history instead of a replay as text. `absorbed` names a session being resumed: the
 * transcript entries it already holds.
 */
export interface Persisted {
  sessionId: string;
  absorbed?: readonly string[];
}

/** How long an interrupted turn may take to wind down before the session is discarded. */
const INTERRUPT_GRACE_MS = 5_000;
/** Pi passes this when the user switched its idle timeout off. */
const NO_TIMEOUT_MS = 2_147_483_647;

const ABORTED = "Request was aborted";

function isBlocks(value: unknown): value is UserBlock[] {
  return Array.isArray(value) && value.every((block: unknown) =>
    typeof block === "object" && block !== null && "type" in block && (block.type === "text" || block.type === "image"));
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return typeof value === "object" && value !== null && "content" in value && Array.isArray(value.content);
}

type State = "idle" | "streaming" | "awaiting-tools" | "closed";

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
    const options: Options = {
      model: model.id,
      cwd: host.cwd,
      env: host.env,
      // The transcript's system prompt replaces Claude Code's; Pi's tools are the only tools.
      systemPrompt: transcript.systemPrompt,
      tools: [],
      // Always attached, even empty: a tool Pi activates later is added to the running session.
      mcpServers: { [SERVER_NAME]: this.bridge.config },
      strictMcpConfig: true,
      // Pi gates its own tools. Nothing else is offered, and anything else would be denied.
      allowedTools: this.bridge.allowedTools,
      toolAliases: this.bridge.aliases,
      permissionMode: "default",
      permissionPrompts: "none",
      // No user or project Claude Code configuration: hooks, memory files and MCP servers stay out.
      settingSources: [],
      settings: {
        // Pi compacts its own transcript; a second compaction here would hide history from it.
        autoCompactEnabled: false,
        idleCompaction: false,
        // Claude Code's memory directory is not a settings source, so it is switched off by name.
        autoMemoryEnabled: false,
      },
      // Nothing is written to disk unless the user asked for sessions that survive a restart.
      persistSession: persisted !== undefined,
      ...(persisted?.absorbed ? { resume: persisted.sessionId } : persisted ? { sessionId: persisted.sessionId } : {}),
      // A given title spares the model call that would otherwise name the session.
      title: "Pi",
      // Deliver Pi's text as written, without slash-command or @file handling.
      verbatimPrompts: true,
      includePartialMessages: true,
      thinking: thinking.thinking,
      effort: thinking.effort,
      stderr: data => {
        this.stderr = (this.stderr + data).slice(-2_000);
      },
    };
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

  private async run(
    model: Model<Api>, transcript: Transcript, fresh: readonly Entry[], seed: boolean, thinking: Thinking,
    options: StreamOptions | undefined, stream: AssistantMessageEventStream,
  ): Promise<void> {
    const response = new Response(model, stream, wire => this.bridge.piName(wire));
    const { output } = response;
    const signal = options?.signal;
    const before = this.state;
    this.state = "streaming";
    let delivered = false;
    /** A control request went out and has not been confirmed, so the session's settings are unknown. */
    let unsettled = false;
    let interrupted = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    let cancel: ((reason: Error) => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = reject;
    });
    cancelled.catch(() => {});
    // Until input is delivered an abort only has to stop the waiting; after that the turn is interrupted.
    const abort = (): void => {
      if (!delivered) cancel?.(new Error(ABORTED));
      else if (!interrupted) {
        interrupted = true;
        this.query.interrupt().catch(() => {});
        grace = setTimeout(() => this.close(), INTERRUPT_GRACE_MS);
      }
    };
    const idleLimit = options?.timeoutMs && options.timeoutMs > 0 && options.timeoutMs < NO_TIMEOUT_MS ? options.timeoutMs : undefined;
    try {
      if (signal?.aborted) throw new Error(ABORTED);
      signal?.addEventListener("abort", abort, { once: true });
      const results = new Map<string, CallToolResult>();
      for (const entry of seed ? [] : fresh) {
        if (entry.kind === "toolResult") results.set(entry.message.toolCallId, toolResult(entry.message));
      }
      let input = seed ? seedBlocks(fresh) : inputBlocks(fresh);
      // There is no HTTP payload to show; this is what the session is about to be given.
      // A replacement may change the user input, the one part still open at this point.
      const replaced = await Promise.race([cancelled, Promise.resolve(options?.onPayload?.({
        model: model.id,
        session: seed ? "new" : "continued",
        thinking: thinking.thinking,
        effort: thinking.effort,
        toolResults: Object.fromEntries(results),
        input,
      }, model))]);
      if (typeof replaced === "object" && replaced !== null) {
        if ("input" in replaced && isBlocks(replaced.input)) input = replaced.input;
        if ("toolResults" in replaced && typeof replaced.toolResults === "object" && replaced.toolResults !== null) {
          for (const [id, value] of Object.entries(replaced.toolResults as Record<string, unknown>)) {
            if (results.has(id) && isCallToolResult(value)) results.set(id, value);
          }
        }
      }
      await Promise.race([cancelled, this.ready]);
      // Bring the running session to what this request asks for, keeping its history.
      if (model.id !== this.modelId) {
        unsettled = true;
        await Promise.race([cancelled, this.query.setModel(model.id)]);
        this.modelId = model.id;
      }
      if (thinking.effort !== this.effort) {
        unsettled = true;
        await Promise.race([cancelled, this.query.applyFlagSettings({ effortLevel: thinking.effort ?? null })]);
        this.effort = thinking.effort;
      }
      if (transcript.toolsKey !== this.toolsKey) {
        unsettled = true;
        await Promise.race([cancelled, this.bridge.replace(transcript.tools)]);
        this.toolsKey = transcript.toolsKey;
        this.toolCount = transcript.tools.length;
      }
      unsettled = false;
      if (signal?.aborted) throw new Error(ABORTED);

      delivered = true;
      for (const entry of fresh) this.keys.push(entry.key);
      // Input goes in before the tool results that unblock the turn, so Claude Code
      // folds it into the same turn instead of running it as a second one.
      if (input.length) {
        const uuid = randomUUID();
        this.unconsumed.add(uuid);
        this.inbox.push({ type: "user", message: { role: "user", content: input }, parent_tool_use_id: null, uuid });
      }
      for (const id of this.owed) {
        this.bridge.resolve(id, results.get(id) ?? { content: [{ type: "text", text: "No result provided" }], isError: true });
      }
      this.owed.clear();

      let failure: string | undefined;
      for (;;) {
        const next = await this.next(idleLimit);
        if (next.done) throw new Error(`Claude Code exited before the turn finished.${this.stderr ? ` ${this.stderr.trim()}` : ""}`);
        const message = next.value;
        await options?.onProviderStreamEvent?.(message, model);
        if ("user_message_uuids" in message) for (const uuid of message.user_message_uuids ?? []) this.unconsumed.delete(uuid);
        // Claude Code's record is a chain of these two kinds of message; the last one names where it ends.
        if ((message.type === "assistant" || message.type === "user") && message.parent_tool_use_id === null && message.uuid) {
          this.lastUuid = message.uuid;
        }
        if (message.type === "rate_limit_event") {
          this.host.onRateLimit?.(message.rate_limit_info);
        } else if (message.type === "stream_event") {
          if (message.parent_tool_use_id !== null) continue;
          if (response.apply(message.event) && response.rawStopReason === "tool_use" && response.calledTools.length && !interrupted) {
            for (const id of response.calledTools) this.owed.add(id);
            output.stopReason = "toolUse";
            this.keys.push(assistantKey(output));
            this.state = "awaiting-tools";
            stream.push({ type: "done", reason: "toolUse", message: output });
            return;
          }
        } else if (message.type === "assistant") {
          // Claude Code reports a failed request as a synthetic message; its text is the error.
          if (message.error && message.parent_tool_use_id === null) {
            failure = message.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")
              || `Claude request failed: ${message.error}`;
            if (message.error === "authentication_failed") failure += ` ${SIGN_IN}`;
          }
        } else if (message.type === "result") {
          this.host.onResult?.(message);
          if (interrupted) {
            settled = true;
            throw new Error(ABORTED);
          }
          if (message.is_error || message.subtype !== "success") {
            throw new Error(formatStartupFailure(message) || failure
              || (message.subtype === "success" ? message.result : message.errors.join("; "))
              || "Claude Code reported an error");
          }
          // A turn queued behind this one still has output to deliver.
          if (this.unconsumed.size > 0 || (message.queued_turn_count ?? 0) > 0) continue;
          if (response.rawStopReason === "model_context_window_exceeded") {
            throw new Error("Context length exceeded: model_context_window_exceeded");
          }
          if (response.rawStopReason === "refusal") throw new Error("The model refused to complete the request");
          response.start();
          output.stopReason = response.rawStopReason === "max_tokens" ? "length" : "stop";
          this.keys.push(assistantKey(output));
          this.bridge.release("The turn ended before this tool ran.");
          this.state = "idle";
          stream.push({ type: "done", reason: output.stopReason, message: output });
          return;
        }
      }
    } catch (error) {
      const aborted = interrupted || signal?.aborted === true;
      output.stopReason = aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      if (aborted && !delivered && !seed && !unsettled && !this.closed) {
        // Nothing reached Claude Code: the session is exactly where it was.
        this.state = before;
      } else if (settled && this.unconsumed.size === 0 && !this.closed) {
        // An interrupted turn that wound down leaves a usable session behind.
        this.owed.clear();
        this.bridge.release("Interrupted before a result was available.");
        this.state = "idle";
      } else {
        this.close();
      }
      stream.push({ type: "error", reason: output.stopReason, error: output });
    } finally {
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
      this.lastUsed = Date.now();
      stream.end();
      this.host.onSettled?.();
    }
  }

  /** The next SDK message, or an error once Claude Code has been silent for Pi's idle limit. */
  private async next(idleLimit: number | undefined): Promise<IteratorResult<SDKMessage>> {
    if (idleLimit === undefined) return this.messages.next();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.messages.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Request timed out: Claude Code sent nothing for ${Math.round(idleLimit / 1000)}s`)), idleLimit);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.inbox.end();
    this.bridge.release("The session was closed.");
    this.query.close();
  }
}
