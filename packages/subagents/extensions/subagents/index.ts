import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { FooterComponent, getAgentDir, truncateHead, type AgentToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StopUnconfirmedError, SubagentManager, type InputDisposition } from "./src/manager.js";
import { ensurePrivateDirectory } from "./src/registry.js";
import { formatSubagentSummary, installFooterDecoration } from "./src/footer.js";
import { capacityReachedText, recoverySummary } from "./src/child-limit.js";
import { builtInPolicy, loadedExtensions, SubagentPolicy } from "./src/policy.js";
import { NoticeScheduler } from "./src/notifications.js";
import { DEFAULT_WAIT_MODE, messageLatch, waitReport, type ChildNews } from "./src/wait.js";
import { cardsFromDetails, listingLine } from "./src/card.js";
import { subagentRenderers } from "./src/render.js";
import { detectHost, isT3CommandDiscovery } from "./src/host.js";
import { createWorktree, planWorktree, releaseCreationLock, removeWorktree, type Worktree } from "./src/worktree.js";

const id = Type.String({ description: "Stable subagent ID returned by subagent_spawn." });
const resources = Type.Optional(Type.Array(Type.String({ description: "Exact resource file path from subagent_catalog." })));
const message = Type.String({ minLength: 1, maxLength: 30000 });

type SpawnReceipt = ChildNews & {
  model?: string;
  thinking?: string;
  worktree?: Worktree;
  disposition?: InputDisposition;
  workStarted?: false;
};

const noticeKeys = (details: unknown): string[] => {
  if (!details || typeof details !== "object" || !("noticeKeys" in details) || !Array.isArray(details.noticeKeys)) return [];
  return details.noticeKeys.filter((key): key is string => typeof key === "string");
};

export default function subagents(pi: ExtensionAPI) {
  // Explicitly loading this package in a child still does not enable recursion.
  if (process.env.PI_SUBAGENT === "1") return;
  pi.registerFlag("disable-native-subagents", {
    description: "Disable native subagent tools, manager, and notifications for this launch",
    type: "boolean", default: false,
  });
  // T3 supplies its own delegation (and its composer discovery probe lists T3 commands only).
  // Accept the CLI flag, but install no hooks.
  if (detectHost() === "t3" || isT3CommandDiscovery()) return;
  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode === "tui" || ctx.mode === "rpc") return { skillPaths: [fileURLToPath(new URL("../../skills", import.meta.url))] };
  });
  // Pi applies parsed CLI flags after factories load. Register nothing else
  // until session_start, including on reload with the same launch flags.
  let initialized = false;
  pi.on("session_start", (_event, ctx) => {
    if (initialized || pi.getFlag("disable-native-subagents") === true) return;
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    initialized = true;
    initializeSubagents(pi, ctx);
  });
}

function initializeSubagents(pi: ExtensionAPI, initialContext: ExtensionContext) {
  let manager: SubagentManager | undefined;
  let notifications: NoticeScheduler | undefined;
  let policy: SubagentPolicy | undefined;
  const loaded = () => loadedExtensions([...pi.getCommands().filter(command => command.source === "extension"), ...pi.getAllTools()]);
  const getPolicy = (ctx: ExtensionContext) => policy ??= new SubagentPolicy({
    cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted(),
    guardPath: fileURLToPath(new URL("./src/child-guard.ts", import.meta.url)),
    models: () => ctx.modelRegistry.getAvailable().map(model => ({ ...model, thinkingLevels: getSupportedThinkingLevels(model) })),
    builtIn: builtInPolicy(loaded()),
    loadedExtensions: loaded,
    extensionProviders: () => (ctx.modelRegistry as { getRegisteredProviderIds?: () => readonly string[] }).getRegisteredProviderIds?.() ?? [],
    toolSources: () => Object.fromEntries(pi.getAllTools().filter(tool => tool.sourceInfo?.path).map(tool => [tool.name, tool.sourceInfo!.path])),
    tools: () => {
      const names = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", ...(process.platform === "win32" ? ["powershell"] : [])]);
      for (const tool of pi.getAllTools()) {
        if (tool.exposure === "hidden") names.delete(tool.name); else names.add(tool.name);
      }
      return [...names];
    },
  });
  let context: ExtensionContext | undefined;
  let footerLabel = "";
  let restoreFooter: (() => void) | undefined;

  const refresh = () => {
    if (!manager || !context?.hasUI) return;
    footerLabel = formatSubagentSummary(manager.list(), manager.capacity().limit);
    context.ui.setStatus("subagents", context.mode === "tui" ? undefined : footerLabel || undefined);
  };
  const get = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error("subagents requires TUI or RPC mode");
    context = ctx;
    if (!manager) {
      const policy = getPolicy(ctx);
      const appendUsage = typeof (pi as { appendUsage?: unknown }).appendUsage === "function"
        ? (report: { childName: string; provider: string; model: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } } }) => {
          (pi as { appendUsage: (record: unknown) => void }).appendUsage({
            kind: "subagent", provider: report.provider, model: report.model, usage: report.usage, note: report.childName,
          });
        }
        : undefined;
      manager = new SubagentManager(join(getAgentDir(), "subagents", ctx.sessionManager.getSessionId()), () => notifications?.wake(), refresh, policy.childLimit, config => {
        if (!config.selection) throw new Error("Legacy child has no allowlisted composition. Spawn a new child using subagent_catalog instead of resuming unrestricted v1 parameters.");
        return policy.compile(config.cwd, config.selection);
      }, appendUsage);
    }
    return manager;
  };
  const result = (data: unknown, ctx: ExtensionContext, structured = false): AgentToolResult<unknown> => {
    const text = JSON.stringify(data, null, 2);
    const truncated = truncateHead(text, { maxBytes: 30000, maxLines: 1000 });
    if (!truncated.truncated) {
      return {
        content: [{ type: "text" as const, text }],
        ...(structured && data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: JSON.parse(text) } : {}),
        details: data,
      };
    }
    const directory = get(ctx).directory, path = join(directory, `result-${randomUUID()}.json`);
    ensurePrivateDirectory(directory);
    writeFileSync(path, text, { mode: 0o600 });
    const spilled = { fullResult: path, truncated: true };
    return {
      content: [{ type: "text" as const, text: `${truncated.content}\n[Truncated. Full result: ${path}]` }],
      ...(structured ? { structuredContent: spilled } : {}),
      details: { fullResult: path },
    };
  };

  const startSession = (ctx: ExtensionContext) => {
    context = ctx;
    restoreFooter?.();
    if (ctx.mode === "tui" && ctx.hasUI) {
      restoreFooter = installFooterDecoration(FooterComponent.prototype,
        () => footerLabel, text => ctx.ui.theme.fg("dim", text));
    }
    if (ctx.mode === "tui" || ctx.mode === "rpc") {
      const manager = get(ctx);
      const delivered = ctx.sessionManager.getEntries().flatMap(entry =>
        entry.type === "custom_message" && entry.customType === "subagent-report" ? noticeKeys(entry.details) : []);
      if (delivered.length) manager.markNoticesDelivered(delivered);
      notifications?.dispose();
      notifications = new NoticeScheduler({
        idle: () => context?.isIdle() === true,
        pending: () => manager.pendingNotices(),
        send: batch => pi.sendMessage({
          customType: "subagent-report", content: batch.content, display: true,
          details: { noticeKeys: batch.notices.map(notice => notice.key) },
        }, { deliverAs: "followUp", triggerTurn: true }),
        error: error => { if (context?.hasUI) context.ui.notify(`Subagent report delivery failed; unread reports retained: ${error}`, "warning"); },
      });
      notifications.wake();
      refresh();
      const policy = getPolicy(ctx);
      policy.catalog();
      if (policy.diagnostics.length && ctx.hasUI) ctx.ui.notify(`Subagent policy: ${policy.diagnostics.length} diagnostic(s). See /subagents diagnostics.`, "warning");
    }
  };
  pi.on("session_start", (_event, ctx) => startSession(ctx));
  pi.on("agent_start", () => { notifications?.busy(); });
  pi.on("agent_settled", () => { notifications?.wake(); });
  pi.on("message_end", event => {
    if ("customType" in event.message && event.message.customType === "subagent-report") {
      const keys = noticeKeys(event.message.details);
      if (keys.length) {
        manager?.markNoticesDelivered(keys);
        notifications?.delivered(keys);
      }
    }
  });
  pi.on("session_shutdown", async () => {
    notifications?.dispose();
    notifications = undefined;
    try { await manager?.shutdown(); }
    finally {
      restoreFooter?.();
      restoreFooter = undefined;
      footerLabel = "";
      manager = undefined;
      policy = undefined;
      context = undefined;
    }
  });

  const displayName = (id: string) => {
    try { return manager?.get(id).name; }
    catch { return undefined; }
  };
  const render = (action: Parameters<typeof subagentRenderers>[0]) => subagentRenderers(action, displayName);

  const namespace = { name: "subagents", aliases: ["subagent"], description: "Persistent Pi child agents managed by the parent session" };
  const openObject = Type.Object({}, { additionalProperties: true });

  pi.registerTool({
    name: "subagent_catalog", label: "Subagent Catalog",
    namespace,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...render("catalog"),
    description: "Check allowed child models, tools, required extensions, directories, and live-child limits before spawning.",
    parameters: Type.Object({}, { additionalProperties: false }),
    outputSchema: openObject,
    async execute(_call, _args, _signal, _update, ctx) {
      return result(getPolicy(ctx).catalog(), ctx, true);
    },
  });
  pi.registerTool({
    name: "subagent_spawn", label: "Spawn Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    ...render("spawn"),
    description: "Start a child with a name, task, absolute cwd, catalog model and tools. Returns its ID on acceptance, not its result. Use worktree for a separate checkout.",
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 120 }), task: message,
      cwd: Type.String({ description: "Absolute child working directory." }),
      model: Type.String({ description: "Exact provider/model:thinking from subagent_catalog." }),
      tools: Type.Array(Type.String(), { description: "Optional tool selections; [] selects none. Policy alwaysTools still apply." }),
      extensions: resources, skills: resources, promptTemplates: resources, themes: resources,
      systemPrompt: Type.Optional(Type.String()), appendSystemPrompt: Type.Optional(Type.String()),
      contextFiles: Type.Optional(Type.Boolean({ description: "Load normal AGENTS.md context files if permitted. Defaults to policy allowance." })),
      worktree: Type.Optional(Type.Union([Type.Boolean(), Type.Object({
        base: Type.Optional(Type.String({ minLength: 1, description: "Branch, tag or commit to start from; default HEAD of cwd's repository." })),
        branch: Type.Optional(Type.String({ minLength: 1, description: "New branch name; default subagent/<directory>." })),
      }, { additionalProperties: false })], { description: "Run the child in a new git worktree under <repository of cwd>/.pi/worktrees/." })),
    }, { additionalProperties: false }),
    outputSchema: openObject,
    async execute(_call, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const { name, task, cwd: requested, worktree: wanted, ...selection } = args;
      const manager = get(ctx);
      const policy = getPolicy(ctx);
      let config = policy.compile(requested, selection);
      const capacity = manager.capacity();
      if (!capacity.available) throw new Error(`${capacityReachedText(capacity)} Recovery: ${JSON.stringify(recoverySummary(manager.list(), capacity))}`);
      if (!name.trim() || !task.trim()) throw new Error("name and task must not be empty");
      const plan = wanted ? planWorktree({ cwd: requested, name, ...(typeof wanted === "object" ? wanted : {}) }) : undefined;
      if (plan) policy.newDirectory(plan.path);
      const creationLock = plan ? `pending subagent spawn ${randomUUID()}` : undefined;
      let worktree: Worktree | undefined, accepted = false;
      try {
        if (plan) worktree = createWorktree(plan, creationLock);
        const cwd = worktree?.path ?? requested;
        if (worktree) config = policy.compile(cwd, selection);
        const child = await manager.spawn({ name, task, ...config, worktree });
        accepted = true; // A lost receipt must not remove a live child's checkout.
        if (worktree && creationLock) releaseCreationLock(worktree, creationLock);
        const record = manager.get(child.id);
        const receipt: SpawnReceipt = {
          ...manager.inbox.news(child.id),
          disposition: child.lastSubmission?.disposition,
          ...(child.lastSubmission?.workStarted === false ? { workStarted: false } : {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.thinking ? { thinking: record.thinking } : {}),
          ...(worktree ? { worktree } : {}),
        };
        return result(receipt, ctx, true);
      } catch (error) {
        if (worktree && error instanceof StopUnconfirmedError) {
          throw new Error(`${error.message}. Kept locked checkout ${worktree.path} (branch ${worktree.branch}); confirm stop before manual cleanup.`, { cause: error });
        }
        if (worktree && !accepted) removeWorktree(worktree, error, creationLock);
        throw error;
      }
    },
  });
  pi.registerTool({
    name: "subagent_list", label: "List Subagents",
    namespace,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ...render("list"),
    description: "List tracked children with IDs, status, capacity and reported usage. Set includeRejected for old rejected spawns.",
    parameters: Type.Object({ includeRejected: Type.Optional(Type.Boolean()) }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) {
      const manager = get(ctx);
      return result({ ...manager.overview(args.includeRejected), recovery: recoverySummary(manager.list(), manager.capacity()) }, ctx, true);
    },
  });
  pi.registerTool({
    name: "subagent_send", label: "Message Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    ...render("send"),
    description: "Prompt a live child. If busy, choose steer (at a tool boundary) or followUp (after current work). Returns acceptance, not a reply.",
    parameters: Type.Object({ id, message, behavior: Type.Optional(Type.Unsafe<"steer" | "followUp">({ type: "string", enum: ["steer", "followUp"] })) }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) { return result(await get(ctx).send(args.id, args.message, args.behavior), ctx, true); },
  });
  pi.registerTool({
    name: "subagent_read", label: "Read Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ...render("read"),
    description: "Read child updates and dialogs; since replays updates only. For full report pages pass readFull, then nextRead until absent. The last page consumes the report.",
    parameters: Type.Object({ id, since: Type.Optional(Type.Integer({ minimum: 0 })), page: Type.Optional(Type.String({ description: "Opaque report page handle from readFull or nextRead." })) }, { additionalProperties: false }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) {
      const manager = get(ctx);
      if (args.page !== undefined && args.since !== undefined) throw new Error("Use page for report text or since for update replay, not both");
      const { data, acknowledge } = args.page === undefined
        ? manager.inbox.prepareRead(args.id, args.since) : manager.inbox.readReportPage(args.id, args.page);
      acknowledge();
      const text = JSON.stringify(data);
      return { content: [{ type: "text", text }], structuredContent: JSON.parse(text), details: data };
    },
  });
  const rootLatch = messageLatch(pi);
  pi.registerTool({
    name: "subagent_wait", label: "Wait for Subagents",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ...render("wait"),
    description: "Collect child reports when any selected child settles. Pass ids and mode all to wait for every selected child; check wake for input, queued messages or timeout. Cancelling the wait leaves children running. With nothing else to do, end your turn: finished children's reports wake you.",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(id)),
      mode: Type.Optional(Type.Unsafe<"any" | "all">({ type: "string", enum: ["any", "all"] })),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 0, description: "Return after this many seconds even without news. Omit to wait until there is news." })),
      collect: Type.Optional(Type.Boolean({ description: "Default true: return and acknowledge new reports. false: status only, nothing acknowledged." })),
      final: Type.Optional(Type.Boolean({ description: "Return a settled child's last report instead of progress; does not change when the wait returns." })),
    }),
    outputSchema: openObject,
    async execute(_call, args, signal, _update, ctx) {
      const manager = get(ctx);
      const end = await manager.wait(args.ids ?? [], args.mode ?? DEFAULT_WAIT_MODE,
        args.timeoutSeconds === undefined ? undefined : args.timeoutSeconds * 1000, signal, () => rootLatch(ctx.hasPendingMessages()));
      signal?.throwIfAborted();
      const { report, acknowledge } = waitReport(manager, end, args.collect ?? true, undefined, args.final ?? false);
      const output = result(report, ctx, true);
      if (output.details !== report) return output;
      return result(acknowledge(), ctx, true);
    },
  });
  pi.registerTool({
    name: "subagent_abort", label: "Abort Subagent Work",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ...render("abort"),
    description: "Cancel queued and current work on a live child, keeping its process available for redirection.",
    parameters: Type.Object({ id }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) { return result(await get(ctx).abort(args.id), ctx, true); },
  });
  pi.registerTool({
    name: "subagent_close", label: "Close Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    ...render("close"),
    description: "Stop the child. Keeps saved conversations, results and worktrees; dismisses ordinary notices.",
    parameters: Type.Object({ id }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) { return result(await get(ctx).close(args.id), ctx, true); },
  });
  pi.registerTool({
    name: "subagent_resume", label: "Resume Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    ...render("resume"),
    description: "Restart a stopped child's saved conversation under current policy; optionally send a new message. No automatic replay.",
    parameters: Type.Object({ id, message: Type.Optional(message) }, { additionalProperties: false }),
    outputSchema: openObject,
    async execute(_call, args, _signal, _update, ctx) { return result(await get(ctx).resume(args.id, args.message), ctx, true); },
  });
  pi.registerTool({
    name: "subagent_respond", label: "Respond to Subagent UI",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ...render("respond"),
    description: "Answer a dialog from subagent_read with one of value, confirmed or cancelled. Ask the user for human decisions. Queued does not confirm receipt.",
    parameters: Type.Object({ id, requestId: Type.String(), value: Type.Optional(Type.String()), confirmed: Type.Optional(Type.Boolean()), cancelled: Type.Optional(Type.Boolean()) }),
    outputSchema: openObject,
    async execute(_call, { id, requestId, ...response }, _signal, _update, ctx) {
      if (Object.values(response).filter(v => v !== undefined).length !== 1) throw new Error("Supply exactly one of value, confirmed, cancelled");
      return result(await get(ctx).respond(id, requestId, response), ctx, true);
    },
  });

  pi.registerCommand("subagents", {
    description: "Inspect or stop children: /subagents [list | diagnostics | abort <id> | kill <id> | confirm-stopped <id>].",
    handler: async (args, ctx) => {
      const [action, target] = args.trim().split(/\s+/);
      const manager = get(ctx);
      if (action === "diagnostics") {
        if (!ctx.hasUI) return;
        const policy = getPolicy(ctx);
        policy.catalog();
        const lines = [
          `Policy: ${policy.source}`,
          policy.diagnostics.join("\n") || "No policy diagnostics.",
          ...(policy.ignoredModels.length
            ? [
                `Ignored unavailable models (${policy.ignoredModels.length}):`,
                ...policy.ignoredModels.map(entry => `  ${entry.id} (${entry.reason})`),
              ]
            : []),
        ];
        ctx.ui.notify(lines.join("\n"), policy.diagnostics.length ? "warning" : "info");
        return;
      }
      if (action === "confirm-stopped" && target) {
        if (!ctx.hasUI) throw new Error("Interactive UI is required to confirm a detached stop.");
        const child = manager.get(target);
        if (await ctx.ui.confirm("Confirm detached process is gone?", `Have you independently checked that ${child.name} (${target}, recorded PID ${child.pid ?? "unknown"}) is no longer running? This releases its slot without signalling any process.`)) {
          manager.confirmDetachedStop(target);
          ctx.ui.notify(`Stop confirmed for ${target}; slot released. No work started.`, "info");
        }
        return;
      }
      if (action === "abort" && target) {
        await manager.abort(target);
        if (ctx.hasUI) ctx.ui.notify(`Aborted active work for ${target}.`, "info");
        return;
      }
      if (action === "kill" && target) {
        if (!ctx.hasUI) throw new Error("Interactive UI is required to confirm killing a subagent.");
        const child = manager.get(target);
        if (!await ctx.ui.confirm("Kill subagent process?", `Force-stop ${child.name} (${child.id})? Saved history remains, edits are not rolled back, and detached subprocesses may remain.`)) return;
        await manager.kill(target);
        ctx.ui.notify(`Killed ${child.name} (${child.id}). Saved conversation retained.`, "info");
        return;
      }
      if (action && action !== "list") throw new Error("Usage: /subagents [list | diagnostics | abort <id> | kill <id> | confirm-stopped <id>].");
      if (!ctx.hasUI) return;
      await manager.refreshUsageSnapshots();
      ctx.ui.notify(cardsFromDetails(manager.list(), "summary").map(card => listingLine(card).text).join("\n") || "No subagents tracked.", "info");
    },
  });

  // session_start handlers added during dispatch run on the next event only.
  startSession(initialContext);
}
