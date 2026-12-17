import { randomUUID } from "node:crypto";
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Usage } from "@earendil-works/pi-ai";
import {
  classify,
  clip,
  createCanUseTool,
  inline,
  plain,
  REFUSED_BY_RULE,
  summarize,
  type Access,
  type Approvals,
  type Caller,
} from "./delegate-approvals.js";
import type { ClaudeCodeDetails, Counts, Params, Result } from "./delegate-card.js";
import { resolveRunTarget, startOptions, type ClaudeCodeHost } from "./delegate-options.js";
import { formatStartupFailure, Inbox, requireSubscriptionAccount, SIGN_IN, type AgentQuery } from "./sdk.js";

const INTERRUPT_GRACE_MS = 5_000;
/** The card and the session entry keep this many tool lines; the count stays exact. */
const MAX_TOOL_LINES = 200;
/** A report beyond this is cut for the calling model, which can resume the session and ask for the rest. */
const MAX_REPORT_CHARS = 50_000;

interface Reported {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Token counts of a run: each model request reports its own, and later reports of a request replace earlier ones. */
class Tokens {
  private earlier: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private current: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  begin(reported: Reported): void {
    this.earlier = this.total;
    this.current = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.note(reported);
  }

  note(reported: Reported): void {
    if (reported.input_tokens != null) this.current.input = reported.input_tokens;
    if (reported.output_tokens != null) this.current.output = reported.output_tokens;
    if (reported.cache_read_input_tokens != null) this.current.cacheRead = reported.cache_read_input_tokens;
    if (reported.cache_creation_input_tokens != null) this.current.cacheWrite = reported.cache_creation_input_tokens;
  }

  get total(): Counts {
    const { earlier, current } = this;
    return {
      input: earlier.input + current.input, output: earlier.output + current.output,
      cacheRead: earlier.cacheRead + current.cacheRead, cacheWrite: earlier.cacheWrite + current.cacheWrite,
    };
  }
}

/** Pi adds a tool's `usage` to the session totals. Nothing is billed per token on a subscription, so the cost stays zero. */
function piUsage(counts: Counts): Usage {
  return {
    ...counts, totalTokens: counts.input + counts.output + counts.cacheRead + counts.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function snapshot(details: ClaudeCodeDetails): ClaudeCodeDetails {
  return { ...details, tools: details.tools.map(line => ({ ...line })), denials: details.denials.map(denial => ({ ...denial })), usage: { ...details.usage } };
}

/** The line that ends every result: where the session id comes from, for the model and for a reader of print output. */
function trailer(details: ClaudeCodeDetails): string {
  const parts = [
    details.sessionId ? `session ${details.sessionId} (pass as "resume" to continue it)` : "no session",
    `${details.turns} turn${details.turns === 1 ? "" : "s"}`,
    `${details.toolCount} tool call${details.toolCount === 1 ? "" : "s"}`,
  ];
  const denied = details.denials.map(denial => `${denial.tool} ${clip(inline(denial.target), 80)} (${denial.reason})`);
  return `[claude_code: ${parts.join(" · ")}]${denied.length ? `\n[not run: ${denied.join("; ")}]` : ""}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Mutable state and SDK message reducer for a single delegated Claude Code run. */
class DelegatedRun {
  readonly details: ClaudeCodeDetails;
  readonly tokens = new Tokens();
  /** Tool call id -> why it did not run. */
  private readonly refused = new Map<string, string>();
  stderr = "";
  aborted: boolean;
  private failure: string | undefined;

  constructor(
    private readonly host: ClaudeCodeHost,
    private readonly onUpdate: ((partial: Result) => void) | undefined,
    access: Access,
    private readonly cwd: string,
    projectSettings: boolean,
    aborted: boolean,
  ) {
    this.aborted = aborted;
    this.details = {
      status: "running", access, cwd, projectSettings, turns: 0, toolCount: 0, tools: [], denials: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, text: "",
    };
  }

  /**
   * Finalize the run into a Pi tool result. `details.text` is cleared because the report is
   * already in `content` and the session entry does not need it twice.
   */
  finish(status: ClaudeCodeDetails["status"], text: string): Result {
    const { details } = this;
    details.status = status;
    details.usage = this.tokens.total;
    if (status !== "done") details.error = text;
    details.text = "";
    for (const line of details.tools) if (line.status === "running") line.status = status === "done" ? "done" : "failed";
    const body = text.length > MAX_REPORT_CHARS
      ? `${text.slice(0, MAX_REPORT_CHARS)}\n[report cut at ${MAX_REPORT_CHARS} characters; resume the session and ask for the rest]` : text;
    const snap = snapshot(details);
    return {
      content: [{ type: "text", text: `${body}\n\n${trailer(details)}` }],
      structuredContent: {
        status: status === "running" ? "failed" : status,
        report: body,
        ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
        ...(snap.model ? { model: snap.model } : {}),
        access: snap.access,
        cwd: snap.cwd,
        turns: snap.turns,
        toolCount: snap.toolCount,
        denials: snap.denials,
        ...(snap.error ? { error: snap.error } : {}),
      },
      details: snap, usage: piUsage(details.usage), ...(status === "done" ? {} : { isError: true }),
    };
  }

  private update(): void {
    this.details.usage = this.tokens.total;
    this.onUpdate?.({ content: [{ type: "text", text: this.details.text || "Claude Code is working…" }], details: snapshot(this.details) });
  }

  notRun(id: string, tool: string, target: string, reason: string): void {
    if (this.refused.has(id)) return;
    this.refused.set(id, reason);
    this.details.denials.push({ id, tool, target: clip(plain(target), 300), reason });
    const line = this.details.tools.find(candidate => candidate.id === id);
    if (line) Object.assign(line, { status: "denied", note: reason });
    this.update();
  }

  stopped(): Result {
    return this.finish("aborted",
      `Aborted. Claude Code was stopped${this.details.sessionId ? "; what it did so far is kept in the session" : ""}.${this.details.text ? `\n\nIts last message:\n${this.details.text}` : ""}`);
  }

  /**
   * Apply one SDK message to the run. A resumed session may answer under a new `session_id`
   * (the latest one is kept for resume), and `permission_denied` records calls refused by
   * Claude Code's own rules.
   */
  handleMessage(message: SDKMessage): Result | "aborted" | undefined {
    if ("session_id" in message && typeof message.session_id === "string" && message.session_id) {
      this.details.sessionId = message.session_id;
    }
    if (message.type === "system" && message.subtype === "init") {
      this.details.model = message.model;
      this.update();
    } else if (message.type === "system" && message.subtype === "permission_denied") {
      const target = this.details.tools.find(line => line.id === message.tool_use_id)?.summary ?? "";
      this.notRun(message.tool_use_id, message.tool_name, target, REFUSED_BY_RULE);
    } else if (message.type === "rate_limit_event") {
      this.host.onRateLimit?.(message.rate_limit_info);
    } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      if (message.event.type === "message_start") {
        this.details.turns++;
        this.tokens.begin(message.event.message.usage);
      } else if (message.event.type === "message_delta") {
        this.tokens.note(message.event.usage);
      }
    } else if (message.type === "assistant") {
      this.handleAssistant(message);
    } else if (message.type === "user") {
      this.handleUser(message);
    } else if (message.type === "result") {
      return this.handleResult(message);
    }
    return undefined;
  }

  /**
   * Record assistant output and tool calls. Claude Code reports a failed request as a
   * synthetic assistant message carrying the error text, and a refusal can arrive before the
   * frame that shows the call.
   */
  private handleAssistant(message: SDKAssistantMessage): void {
    if (message.parent_tool_use_id !== null) return;
    if (message.error) {
      let failure = message.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n") || `Claude request failed: ${message.error}`;
      if (message.error === "authentication_failed") failure += ` ${SIGN_IN}`;
      if (message.error === "rate_limit") failure += " The Claude plan limit was reached: wait for it to reset (/claude-subscription shows when) or carry on without claude_code.";
      this.failure = failure;
      return;
    }
    for (const block of message.message.content) {
      if (block.type === "text" && block.text.trim()) this.details.text = plain(block.text).trim();
      else if (block.type === "tool_use") {
        this.details.toolCount++;
        const note = this.refused.get(block.id);
        this.details.tools.push({
          id: block.id, name: block.name, ...(note === undefined ? { status: "running" } : { status: "denied", note }),
          summary: clip(summarize(block.name, isObjectRecord(block.input) ? block.input : {}, this.cwd), 200),
        });
        if (this.details.tools.length > MAX_TOOL_LINES) this.details.tools.shift();
      }
    }
    this.update();
  }

  private handleUser(message: SDKUserMessage): void {
    if (message.parent_tool_use_id !== null || !Array.isArray(message.message.content)) return;
    for (const block of message.message.content) {
      if (block.type !== "tool_result") continue;
      const line = this.details.tools.find(candidate => candidate.id === block.tool_use_id);
      if (line?.status === "running") line.status = block.is_error ? "failed" : "done";
    }
    this.update();
  }

  /**
   * Handle the final result frame. `permission_denials` is the authoritative record of
   * refusals, though an older Claude Code may not send it.
   */
  private handleResult(message: SDKResultMessage): Result | "aborted" {
    this.host.onResult?.(message);
    this.details.turns = Math.max(this.details.turns, message.num_turns);
    for (const denial of message.permission_denials ?? []) {
      this.notRun(denial.tool_use_id, denial.tool_name, classify(denial.tool_name, denial.tool_input, this.cwd).target, REFUSED_BY_RULE);
    }
    if (this.aborted) return "aborted";
    if (message.subtype === "success" && !message.is_error) {
      return this.finish("done", plain(message.result).trim() || this.details.text || "(Claude Code finished without a report.)");
    }
    if (message.subtype === "error_max_turns") {
      return this.finish("failed", `Claude Code stopped after ${message.num_turns} turns without finishing. Resume the session to let it continue, or raise maxTurns.${this.details.text ? `\n\nIts last message:\n${this.details.text}` : ""}`);
    }
    const startup = formatStartupFailure(message);
    return this.finish("failed", (startup ? plain(startup) : undefined) || this.failure
      || (message.subtype === "success" ? plain(message.result) : plain(message.errors.join("; ")))
      || `Claude Code reported an error (${message.subtype}).`);
  }
}

/**
 * Manage graceful interruption on abort: interrupts Claude Code so it can stop its tool and
 * report usage, then rejects `gaveUp` after `graceMs` so the run closes regardless.
 */
function createAbortGrace(
  signal: AbortSignal | undefined,
  graceMs: number,
  getQuery: () => AgentQuery | undefined,
  onAborted: () => void,
): { gaveUp: Promise<never>; cleanup(): void } {
  let grace: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  const gaveUp = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  gaveUp.catch(() => {});
  const onAbort = (): void => {
    onAborted();
    const query = getQuery();
    if (!query) return;
    query.interrupt().catch(() => {});
    grace ??= setTimeout(() => controller.abort(), graceMs);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    gaveUp,
    cleanup() {
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Run one delegated task in a short-lived Claude Code process.
 * The login is verified to be a first-party subscription before any prompt is sent so nothing
 * bills per token; in all outcomes the input stream ends and the process is closed.
 */
export async function runDelegation(
  host: ClaudeCodeHost, approvals: Approvals, params: Params, signal: AbortSignal | undefined,
  onUpdate: ((partial: Result) => void) | undefined, caller: Caller,
): Promise<Result> {
  const { access, cwd, projectSettings } = resolveRunTarget(params, caller);
  const run = new DelegatedRun(host, onUpdate, access, cwd, projectSettings, signal?.aborted === true);
  let query: AgentQuery | undefined;
  const abort = createAbortGrace(signal, host.interruptGraceMs ?? INTERRUPT_GRACE_MS, () => query, () => { run.aborted = true; });
  const canUseTool = createCanUseTool(approvals, access, cwd, caller, signal, (id, tool, target, reason) => run.notRun(id, tool, target, reason));
  const inbox = new Inbox();
  try {
    if (run.aborted) return run.finish("aborted", "Aborted before Claude Code started.");
    const [load, env] = await Promise.all([host.loadQuery(), typeof host.env === "function" ? host.env(caller) : host.env]);
    if (run.aborted) return run.finish("aborted", "Aborted before Claude Code started.");
    query = load({
      prompt: inbox,
      options: startOptions(params, access, cwd, projectSettings, env, canUseTool, data => {
        run.stderr = (run.stderr + data).slice(-2_000);
      }),
    });
    const { account } = await Promise.race([query.initializationResult(), abort.gaveUp]);
    try {
      requireSubscriptionAccount(account);
    } catch (error) {
      return run.finish("failed", error instanceof Error ? error.message : String(error));
    }
    inbox.push({ type: "user", message: { role: "user", content: params.task }, parent_tool_use_id: null, uuid: randomUUID() });
    const messages = query[Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([messages.next(), abort.gaveUp]);
      if (next.done) {
        if (run.aborted) break;
        return run.finish("failed", `Claude Code exited before finishing the task.${run.stderr.trim() ? ` ${plain(run.stderr).trim()}` : ""}${run.details.sessionId ? " The session can be resumed." : ""}`);
      }
      const outcome = run.handleMessage(next.value);
      if (outcome === "aborted") break;
      if (outcome) return outcome;
    }
    return run.stopped();
  } catch (error) {
    if (run.aborted) return run.stopped();
    return run.finish("failed", `Claude Code could not run the task: ${error instanceof Error ? error.message : String(error)}${run.stderr.trim() ? ` ${plain(run.stderr).trim()}` : ""}`);
  } finally {
    abort.cleanup();
    inbox.end();
    query?.close();
  }
}
