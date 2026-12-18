import process from "node:process";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// pi.events belongs to the old runtime. Bridge plain data only; never retain its APIs.
const bridge: EventEmitter = process;
const COMPLETED = "pi-packages:self-reload:completed:v2";
interface Request {
  continuation: string;
  reason?: string;
  expectedTools?: string[];
}
interface Completion extends Request {
  sessionId: string;
  status: "reloaded" | "failed";
  error?: string;
  delivered?: boolean;
}
interface ReloadState {
  unsubscribe?: () => void;
  pending: boolean;
  queued?: { token: string; request: Request };
}
const selfReloadParameters = () => Type.Object({
  continuation: Type.String({ minLength: 1, description: "What to verify or do after the reload." }),
  reason: Type.Optional(Type.String({ minLength: 1, description: "Short user-facing explanation of why a reload is needed." })),
  expectedTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Exact tool names to check are active afterward. This does not verify their behavior." })),
});
const clean = (text: string) => stripVTControlCharacters(text)
  .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();

function formatCompletionMessage(event: Completion, activeTools: readonly string[]) {
  const active = new Set(activeTools);
  const missingTools = event.status === "reloaded"
    ? (event.expectedTools ?? []).filter(name => !active.has(name)) : [];
  const availability = event.expectedTools?.length
    ? missingTools.length ? `Expected tools not active: ${missingTools.join(", ")}.`
      : "Expected tools are active."
    : "Tool availability has not been checked.";
  const content = event.status === "failed"
    ? `Reload failed: ${clean(event.error ?? "Unknown error")}\n` +
      "Inspect the error and runtime before continuing. Do not automatically retry the reload. " +
      "If tools are unavailable, fix the extension and use manual /reload or restart Pi.\n\n" +
      `Intended next step (not executed): ${event.continuation}`
    : "Reload complete — conversation preserved. " + availability + " " +
      "Reload does not verify extension behavior or guarantee every extension loaded.\n\n" +
      (missingTools.length ? "Investigate the missing tools before proceeding. Do not automatically reload again.\n\n" : "Next: ") +
      event.continuation;
  return {
    content,
    details: { status: event.status, reason: event.reason, expectedTools: event.expectedTools ?? [], missingTools },
  };
}

/**
 * TUI already renders the tool reason and Pi's native reload banner.
 * Direct commands have no tool result, so retain their impact warning.
 */
function notifyReloadStart(ctx: ExtensionCommandContext, completion: Completion, fromTool: boolean): void {
  if (!ctx.hasUI) return;
  if (ctx.mode === "rpc") {
    ctx.ui.notify("Reloading Pi resources" + (completion.reason ? ` — ${clean(completion.reason)}` : "") +
      ". Conversation preserved; extension-owned processes may stop.", "info");
  } else if (!fromTool) {
    ctx.ui.notify("Conversation preserved; extension-owned processes may stop.", "info");
  }
  ctx.ui.setStatus("self-reload", "Waiting for agent to finish…");
}

/**
 * Emit completion over the process bridge without calling old-runtime ctx/pi APIs,
 * which reload may already have invalidated (including on failure or missing listener).
 */
function emitCompletion(completion: Completion, undeliveredMessage: string): void {
  bridge.emit(COMPLETED, completion);
  if (!completion.delivered) throw new Error(undeliveredMessage);
}

async function runSelfReloadCommand(state: ReloadState, args: string, ctx: ExtensionCommandContext): Promise<void> {
  if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error("self_reload requires interactive or RPC mode.");
  if (state.pending) throw new Error("A self-reload is already pending.");
  const request = state.queued?.token === args.trim() ? state.queued.request : undefined;
  if (state.queued && !request) throw new Error("A self-reload is already queued.");
  state.queued = undefined;
  state.pending = true;
  const completion: Completion = {
    ...(request ?? { continuation: args.trim() || "Verify the expected tools are available, then continue the task. Do not reload again unless needed." }),
    sessionId: ctx.sessionManager.getSessionId(),
    status: "reloaded",
  };
  try {
    notifyReloadStart(ctx, completion, request !== undefined);
    await ctx.waitForIdle();
    if (ctx.hasUI) ctx.ui.setStatus("self-reload", ctx.mode === "rpc" ? "Reloading Pi resources…" : undefined);
    await ctx.reload();
  } catch (error) {
    state.pending = false;
    completion.status = "failed";
    completion.error = error instanceof Error ? error.message : String(error);
    emitCompletion(
      completion,
      `Reload failed: ${completion.error}. Automatic continuation unavailable; fix the extension and use manual /reload or restart Pi.`,
    );
    return;
  }
  emitCompletion(
    completion,
    "Reload returned but automatic continuation is unavailable. Check that self-reload loaded; fix it and use manual /reload or restart Pi.",
  );
}

const renderSelfReloadCall: NonNullable<ToolDefinition<ReturnType<typeof selfReloadParameters>>["renderCall"]> = (args, theme, context) => {
  const preview = typeof args?.reason === "string" ? clean(args.reason)
    : typeof args?.continuation === "string" ? clean(args.continuation) : "";
  let text = theme.fg("toolTitle", theme.bold("self reload"));
  if (args?.continuation != null && typeof args.continuation !== "string") text += " " + theme.fg("error", "[invalid arg]");
  else if (preview) text += " " + theme.fg("accent", context?.expanded || preview.length <= 80 ? preview : `${preview.slice(0, 80)}...`);
  else if (!context?.argsComplete) text += " " + theme.fg("toolOutput", "...");
  if (context?.expanded) {
    if (typeof args?.continuation === "string") text += "\n" + theme.fg("toolOutput", `Next: ${clean(args.continuation)}`);
    if (Array.isArray(args?.expectedTools)) text += "\n" + theme.fg("toolOutput", `Expected tools: ${args.expectedTools.filter((name: unknown) => typeof name === "string").map(clean).join(", ")}`);
  }
  const component = context?.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
  component.setText(text);
  return component;
};

/** Record the request and dispatch from non-aborted agent_settled so cancelled runs stay cancelled. */
function queueSelfReload(state: ReloadState, { continuation, reason, expectedTools }: Request, signal: AbortSignal | undefined, ctx: ExtensionContext) {
  signal?.throwIfAborted();
  if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error("self_reload requires interactive or RPC mode.");
  if (state.pending || state.queued) throw new Error("A self-reload is already pending.");
  if (!continuation.trim()) throw new Error("Provide a non-empty continuation instruction.");
  if (reason !== undefined && !reason.trim()) throw new Error("Provide a non-empty reason or omit it.");
  if (expectedTools?.some(name => !name.trim())) throw new Error("Expected tool names must not be blank.");
  const token = `request:${randomUUID()}`;
  state.queued = { token, request: { continuation, reason, expectedTools: expectedTools ? [...new Set(expectedTools)] : undefined } };
  return {
    content: [{ type: "text" as const, text: "Reload queued. Conversation preserved; extension-owned processes may stop. The next run will report completion and tool-availability checks; behavior still needs verification." }],
    details: { status: "queued", reason, expectedTools: expectedTools ?? [] },
    terminate: true,
  };
}

export default function selfReload(pi: ExtensionAPI) {
  const state: ReloadState = { pending: false };

  pi.on("session_start", (_event, ctx) => {
    state.unsubscribe?.();
    state.queued = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const completed = (event: Completion) => {
      if (event.sessionId !== sessionId) return;
      if (ctx.hasUI) ctx.ui.setStatus("self-reload", undefined);
      const { content, details } = formatCompletionMessage(event, pi.getActiveTools());
      pi.sendMessage({ customType: "self-reload", content, details, display: true }, { triggerTurn: true, deliverAs: "followUp" });
      event.delivered = true;
    };
    bridge.on(COMPLETED, completed);
    state.unsubscribe = () => bridge.off(COMPLETED, completed);
  });

  pi.on("agent_settled", event => {
    if (!state.queued) return;
    if (event.aborted) {
      state.queued = undefined;
      return;
    }
    const { token } = state.queued;
    try {
      pi.sendUserMessage(`/self-reload ${token}`, { expandPromptTemplates: true });
    } catch {
      state.queued = undefined;
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    state.queued = undefined;
    if (ctx.hasUI) ctx.ui.setStatus("self-reload", undefined);
    state.unsubscribe?.();
    state.unsubscribe = undefined;
  });

  pi.registerCommand("self-reload", {
    description: "Reload Pi resources, preserve the conversation, then continue with an optional instruction",
    handler: (args, ctx) => runSelfReloadCommand(state, args, ctx),
  });

  pi.registerTool({
    name: "self_reload",
    label: "Self Reload",
    exposure: "model-only",
    renderCall: renderSelfReloadCall,
    description: "Request a reload of Pi extensions, skills, prompts, themes, and context files; preserves the conversation. " +
      "Ends the current run, then resumes with a completion message. Call alone, after saving changes and running checks. " +
      "The immediate result means queued, not completed or verified. Inspect active subagents/workflows first and plan recovery: " +
      "reload runs shutdown hooks, stops subagent processes and stops workflow execution. TUI and RPC only.",
    parameters: selfReloadParameters(),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return queueSelfReload(state, params, signal, ctx);
    },
  });
}
