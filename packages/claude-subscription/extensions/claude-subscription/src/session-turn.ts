import type {
  AccountInfo,
  Options,
  SDKAssistantMessage,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import type { Thinking } from "./models.js";
import type { Response } from "./response.js";
import { formatStartupFailure, SIGN_IN, type QueryFunction } from "./sdk.js";
import { SERVER_NAME, type ToolBridge } from "./tools.js";
import { inputBlocks, seedBlocks, toolResult, type Entry, type Transcript, type UserBlock } from "./transcript.js";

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

export type TurnOutcome =
  | { kind: "toolUse"; toolIds: readonly string[] }
  | { kind: "done"; stopReason: "length" | "stop" };

export interface TurnStreamHooks {
  messages: AsyncIterator<SDKMessage>;
  model: Model<Api>;
  response: Response;
  options: StreamOptions | undefined;
  idleLimit: number | undefined;
  abortedMessage: string;
  isInterrupted(): boolean;
  hasUnconsumed(): boolean;
  stderr(): string;
  onConsumed(uuids: readonly string[]): void;
  onLastUuid(uuid: string): void;
  onRateLimit(info: SDKRateLimitInfo): void;
  onResult(result: SDKResultMessage): void;
  onInterruptedResult(): void;
}

function isBlocks(value: unknown): value is UserBlock[] {
  return Array.isArray(value) && value.every((block: unknown) =>
    typeof block === "object" && block !== null && "type" in block && (block.type === "text" || block.type === "image"));
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return typeof value === "object" && value !== null && "content" in value && Array.isArray(value.content);
}

/**
 * Options for starting one Agent SDK session owned by Pi:
 * - The transcript's system prompt replaces Claude Code's; Pi's tools are the only tools.
 * - The MCP bridge is always attached, even empty, so tools activated later join the running session.
 * - Pi gates its own tools; nothing else is offered, and anything else would be denied.
 * - User and project Claude Code configuration (hooks, memory files, MCP servers) stay out.
 * - Auto-compaction and auto-memory are disabled because Pi compacts its own transcript and
 *   Claude Code's memory directory is not governed by `settingSources`.
 * - Nothing is persisted to disk unless requested; the fixed title spares a naming model call;
 *   `verbatimPrompts` delivers Pi's text without slash-command or `@file` expansion.
 */
export function buildSessionOptions(
  host: SessionHost,
  model: Model<Api>,
  transcript: Transcript,
  thinking: Thinking,
  bridge: ToolBridge,
  persisted: Persisted | undefined,
  onStderr: (data: string) => void,
): Options {
  return {
    model: model.id,
    cwd: host.cwd,
    env: host.env,
    systemPrompt: transcript.systemPrompt,
    tools: [],
    mcpServers: { [SERVER_NAME]: bridge.config },
    strictMcpConfig: true,
    allowedTools: bridge.allowedTools,
    toolAliases: bridge.aliases,
    permissionMode: "default",
    permissionPrompts: "none",
    settingSources: [],
    settings: {
      autoCompactEnabled: false,
      idleCompaction: false,
      autoMemoryEnabled: false,
    },
    persistSession: persisted !== undefined,
    ...(persisted?.absorbed ? { resume: persisted.sessionId } : persisted ? { sessionId: persisted.sessionId } : {}),
    title: "Pi",
    verbatimPrompts: true,
    includePartialMessages: true,
    thinking: thinking.thinking,
    effort: thinking.effort,
    stderr: onStderr,
  };
}

/**
 * Build the user blocks and tool results for a turn, letting `onPayload` inspect or replace
 * them. There is no HTTP payload to show; this is what the session is about to be given, and
 * a replacement may change the user input or pending tool results while still open.
 */
export async function prepareTurnPayload(
  model: Model<Api>,
  fresh: readonly Entry[],
  seed: boolean,
  thinking: Thinking,
  options: StreamOptions | undefined,
  cancelled: Promise<never>,
): Promise<{ input: UserBlock[]; results: Map<string, CallToolResult> }> {
  const results = new Map<string, CallToolResult>();
  for (const entry of seed ? [] : fresh) {
    if (entry.kind === "toolResult") results.set(entry.message.toolCallId, toolResult(entry.message));
  }
  let input = seed ? seedBlocks(fresh) : inputBlocks(fresh);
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
  return { input, results };
}

/** The next SDK message, or an error once Claude Code has been silent for Pi's idle limit. */
async function nextMessage(
  messages: AsyncIterator<SDKMessage>,
  idleLimit: number | undefined,
): Promise<IteratorResult<SDKMessage>> {
  if (idleLimit === undefined) return messages.next();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      messages.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Request timed out: Claude Code sent nothing for ${Math.round(idleLimit / 1000)}s`)), idleLimit);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract the error text from a synthetic top-level assistant failure frame.
 * Claude Code reports a failed request as a synthetic message whose text is the error.
 */
function assistantFailureText(message: SDKAssistantMessage): string | undefined {
  if (!message.error || message.parent_tool_use_id !== null) return undefined;
  let failure = message.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")
    || `Claude request failed: ${message.error}`;
  if (message.error === "authentication_failed") failure += ` ${SIGN_IN}`;
  return failure;
}

/**
 * Evaluate a final SDK result frame. Returns undefined when a queued turn behind this one
 * still has output to deliver, or the terminal turn outcome when the turn is complete.
 */
function evaluateResult(
  message: SDKResultMessage,
  failure: string | undefined,
  hooks: TurnStreamHooks,
): TurnOutcome | undefined {
  hooks.onResult(message);
  if (hooks.isInterrupted()) {
    hooks.onInterruptedResult();
    throw new Error(hooks.abortedMessage);
  }
  if (message.is_error || message.subtype !== "success") {
    const detail = formatStartupFailure(message) || failure
      || (message.subtype === "success" ? message.result : message.errors.join("; "))
      || "Claude Code reported an error";
    throw new Error(detail);
  }
  if (hooks.hasUnconsumed() || (message.queued_turn_count ?? 0) > 0) return undefined;
  if (hooks.response.rawStopReason === "model_context_window_exceeded") {
    throw new Error("Context length exceeded: model_context_window_exceeded");
  }
  if (hooks.response.rawStopReason === "refusal") throw new Error("The model refused to complete the request");
  return { kind: "done", stopReason: hooks.response.rawStopReason === "max_tokens" ? "length" : "stop" };
}

/**
 * Consume SDK frames for one active turn until Claude Code pauses on Pi's tools or finishes.
 * Claude Code's persisted record is a chain of top-level assistant and user messages;
 * `onLastUuid` records where that chain ends.
 */
export async function consumeTurnStream(hooks: TurnStreamHooks): Promise<TurnOutcome> {
  let failure: string | undefined;
  for (;;) {
    const next = await nextMessage(hooks.messages, hooks.idleLimit);
    if (next.done) {
      const stderr = hooks.stderr();
      throw new Error(`Claude Code exited before the turn finished.${stderr ? ` ${stderr.trim()}` : ""}`);
    }
    const message = next.value;
    await hooks.options?.onProviderStreamEvent?.(message, hooks.model);
    if ("user_message_uuids" in message) hooks.onConsumed(message.user_message_uuids ?? []);
    if ((message.type === "assistant" || message.type === "user") && message.parent_tool_use_id === null && message.uuid) {
      hooks.onLastUuid(message.uuid);
    }
    if (message.type === "rate_limit_event") {
      hooks.onRateLimit(message.rate_limit_info);
    } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      if (hooks.response.apply(message.event) && hooks.response.rawStopReason === "tool_use"
        && hooks.response.calledTools.length && !hooks.isInterrupted()) {
        return { kind: "toolUse", toolIds: hooks.response.calledTools };
      }
    } else if (message.type === "assistant") {
      failure = assistantFailureText(message) ?? failure;
    } else if (message.type === "result") {
      const outcome = evaluateResult(message, failure, hooks);
      if (outcome) return outcome;
    }
  }
}
