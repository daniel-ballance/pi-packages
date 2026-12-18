import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { truncateHead, type AgentToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StopUnconfirmedError, SubagentManager, type InputDisposition } from "./manager.js";
import { ensurePrivateDirectory } from "./registry.js";
import { capacityReachedText, recoverySummary } from "./child-limit.js";
import type { SubagentPolicy } from "./policy.js";
import { DEFAULT_WAIT_MODE, messageLatch, waitReport, type ChildNews } from "./wait.js";
import { subagentRenderers } from "./render.js";
import { createWorktree, planWorktree, releaseCreationLock, removeWorktree, type Worktree } from "./worktree.js";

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

interface ToolSession {
  get(ctx: ExtensionContext): SubagentManager;
  getPolicy(ctx: ExtensionContext): SubagentPolicy;
  displayName(id: string): string | undefined;
}

function toolContext(pi: ExtensionAPI, session: ToolSession) {
  const get = (ctx: ExtensionContext) => session.get(ctx);
  const getPolicy = (ctx: ExtensionContext) => session.getPolicy(ctx);
  const displayName = (id: string) => session.displayName(id);
  const render = (action: Parameters<typeof subagentRenderers>[0]) => subagentRenderers(action, displayName);

  const namespace = { name: "subagents", aliases: ["subagent"], description: "Persistent Pi child agents managed by the parent session" };
  const openObject = Type.Object({}, { additionalProperties: true });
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
  return { pi, get, getPolicy, render, namespace, openObject, result };
}

type ToolContext = ReturnType<typeof toolContext>;

const spawnParameters = Type.Object({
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
}, { additionalProperties: false });

/** Once spawn succeeds, even a lost receipt must leave the live child's checkout intact. */
function registerSpawn({ pi, get, getPolicy, render, namespace, openObject, result }: ToolContext) {
  pi.registerTool({
    name: "subagent_spawn", label: "Spawn Subagent",
    namespace,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    ...render("spawn"),
    description: "Start a child with a name, task, absolute cwd, catalog model and tools. Returns its ID on acceptance, not its result. Use worktree for a separate checkout.",
    parameters: spawnParameters,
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
        accepted = true;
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
}

function registerReports({ pi, get, render, namespace, openObject, result }: ToolContext) {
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
}

function registerControls({ pi, get, render, namespace, openObject, result }: ToolContext) {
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
}

export function registerTools(pi: ExtensionAPI, session: ToolSession) {
  const context = toolContext(pi, session);
  const { get, getPolicy, render, namespace, openObject, result } = context;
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
  registerSpawn(context);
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
  registerReports(context);
  registerControls(context);
}
