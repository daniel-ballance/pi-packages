import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, LOADOUTS, readConfig, type Config, type Loadout } from "./config.ts";
import { detectHost } from "./host.ts";
import { ENTRY_TYPE, Ledger, observe, observationTarget, observeScope, rebuild, resultPayload, trackRunTab, type Handle, type ReceiptScope } from "./ledger.ts";
import { desiredTools, manageableTool, nextActive } from "./loadout.ts";
import { buildSection, SECTION } from "./prompt.ts";
import { isT3CommandDiscovery, modeLabel, runtimeMode, t3ToolName, T3_PREFIX, type Environment } from "./runtime.ts";
import { workspaceReader, type Workspace } from "./workspace.ts";

export const STATUS_KEY = "t3-agent";
export const LOADOUT_ENTRY = "t3-agent.loadout";
export const REMINDER_TYPE = "t3-agent.reminder";
const MANAGED_ENTRY = "t3-agent.managed-tools";

const resources = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "resources");

type Entry = { type: string; customType?: string; data?: unknown };

const COMMAND_DESCRIPTION = "T3 agent status, or set this session's T3 tool loadout (lean, standard, full)";
const discoverResources = () => ({ skillPaths: [join(resources, "skills")], promptPaths: [join(resources, "prompts")] });

export default function t3Agent(pi: ExtensionAPI, env: Environment = process.env, argv: readonly string[] = process.argv): void {
  if (detectHost(env) !== "t3") {
    // T3 lists composer commands from a Pi it starts without T3_MCP_URL. Name the
    // shortcuts there so the `/` menu offers them; the thread's own Pi runs them.
    if (isT3CommandDiscovery(env, argv)) {
      pi.on("resources_discover", discoverResources);
      pi.registerCommand("t3-agent", { description: COMMAND_DESCRIPTION, handler: async () => {} });
    }
    // Otherwise the package does nothing at all: no tools, commands, prompt text or resources.
    return;
  }

  const mode = runtimeMode(env);
  const ledger = new Ledger();
  let config: Config = DEFAULT_CONFIG;
  let problems: string[] = [];
  let problemsReported = false;
  let sessionLoadout: Loadout | undefined;
  let managed = new Set<string>();
  let workspace: Workspace | undefined;
  let scope: ReceiptScope;
  let allowLegacy: boolean;
  const scoped = (handle: Handle) => ({ ...handle, version: 1, scope });
  const draft = (data: ReturnType<typeof scoped>) => ({ type: "custom" as const, customType: ENTRY_TYPE, data });
  let pending: ReturnType<typeof draft>[] = [];
  let openedThisRun = new Set<string>();
  let reminded = false;

  const loadout = () => sessionLoadout ?? config.loadout;

  pi.on("resources_discover", discoverResources);

  const isCodemodeOnly = () =>
    typeof pi.getSettings === "function"
    && pi.getSettings()?.codemode?.mode === "only"
    && pi.getActiveTools().includes("codemode");
  const activeT3Tools = () => pi.getActiveTools().filter(name => name.startsWith(T3_PREFIX));
  const activeToolsReport = () => {
    const names = activeT3Tools().map(name => name.slice(T3_PREFIX.length));
    return `Active T3 tools: ${names.length}${names.length ? ` (${names.join(", ")})` : ""}.`;
  };
  const applyLoadout = (ctx: ExtensionContext) => {
    const allTools = pi.getAllTools().filter(tool => manageableTool(tool, ctx.model?.api));
    const eligible = new Set(allTools.map(tool => tool.name));
    const desired = desiredTools({ loadout: loadout(), extra: config.tools, mode, ledger, allTools, codemodeOnly: isCodemodeOnly() });
    const before = pi.getActiveTools();
    const next = nextActive(before, desired, new Set([...managed].filter(name => eligible.has(name))));
    if (next.changed) pi.setActiveTools(next.active);
    const actual = next.changed ? pi.getActiveTools() : before;
    const owned = [...next.managed].filter(name => actual.includes(name));
    if (managed.size !== owned.length || owned.some(name => !managed.has(name))) {
      managed = new Set(owned);
      pi.appendEntry(MANAGED_ENTRY, owned);
    }
  };

  const statusText = () => {
    const counts = [
      [ledger.open("delegate").length, "delegate"],
      [ledger.open("schedule").length, "schedule"],
      [ledger.open("pr").length, "watched PR"],
      [ledger.open("preview").length, "tab"],
    ].filter(([count]) => (count as number) > 0).map(([count, label]) => `${count} ${label}${count === 1 ? "" : "s"}`);
    return [`t3-agent: ${modeLabel(mode)}`, `${loadout()} loadout`, ...counts].join(" · ");
  };
  let lastStatus: string | undefined;
  const refreshStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const status = statusText();
    if (status === lastStatus) return;
    ctx.ui.setStatus(STATUS_KEY, status);
    lastStatus = status;
  };

  const restore = (ctx: ExtensionContext) => {
    const branch = ctx.sessionManager.getBranch() as Entry[];
    pending = [];
    openedThisRun.clear();
    rebuild(ledger, branch, scope, allowLegacy);
    sessionLoadout = undefined;
    managed = new Set();
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      if (entry.customType === MANAGED_ENTRY && Array.isArray(entry.data)) managed = new Set(entry.data.filter(name => typeof name === "string"));
      const value = (entry.data as { loadout?: unknown } | undefined)?.loadout;
      if (entry.customType === LOADOUT_ENTRY && LOADOUTS.includes(value as Loadout)) sessionLoadout = value as Loadout;
    }
  };

  const readWorkspace = workspaceReader((command, args, options) => pi.exec(command, args, options));

  pi.on("session_start", async (event, ctx) => {
    scope = { sessionId: ctx.sessionManager.getSessionId() };
    allowLegacy = event.reason !== "fork" && !ctx.sessionManager.getHeader()?.parentSession;
    ({ config, problems } = readConfig(ctx.cwd, ctx.isProjectTrusted()));
    restore(ctx);
    workspace = await readWorkspace(ctx.cwd);
    applyLoadout(ctx);
    refreshStatus(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restore(ctx);
    applyLoadout(ctx);
    refreshStatus(ctx);
  });

  // A model change can reset the loadout the bridge reconciles; reapply ours after it.
  pi.on("model_select", (_event, ctx) => applyLoadout(ctx));

  pi.on("before_agent_start", async (event, ctx) => {
    openedThisRun = new Set();
    reminded = false;
    // T3 drops notices outside a turn, so report configuration problems on the first turn.
    if (ctx.hasUI && !problemsReported && problems.length > 0) {
      problemsReported = true;
      ctx.ui.notify(`t3-agent configuration:\n${problems.join("\n")}`, "warning");
    }
    workspace = await readWorkspace(ctx.cwd);
    applyLoadout(ctx);
    const activeTools = pi.getActiveTools();
    const codemodeOnly = isCodemodeOnly();
    const section = buildSection({
      mode,
      workspace,
      active: activeTools.filter(name => name.startsWith(T3_PREFIX)).length,
      toolSearch: activeTools.includes("tool_search"),
      codemodeOnly,
      ledger: ledger.render(),
    });
    const options = event.systemPromptOptions;
    if (options?.sections && options.forceSystemPrompt === undefined) {
      options.sections[SECTION] = section;
      return undefined;
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${section}` };
  });

  pi.on("tool_result", (event, ctx) => {
    const tool = t3ToolName(event.toolName);
    if (tool === undefined || event.isError) return undefined;
    const result = resultPayload(event.content, event.structuredContent);
    const caller = observeScope(scope, tool, event.input, result);
    if (caller !== scope) {
      if ((scope.threadId && caller.threadId !== scope.threadId) || (scope.environmentId && caller.environmentId !== scope.environmentId)) openedThisRun.clear();
      scope = caller;
      rebuild(ledger, [...ctx.sessionManager.getBranch(), ...pending], scope, allowLegacy);
      applyLoadout(ctx);
      refreshStatus(ctx);
    }
    const target = observationTarget(scope, tool, event.input);
    if (target === false) return undefined;
    if (!target) trackRunTab(openedThisRun, tool, event.input, result);
    const updates = observe(tool, event.input, result, ledger, target);
    if (updates.length === 0) return undefined;
    for (const update of updates) {
      ledger.apply(update);
      pending.push(draft(scoped(update)));
    }
    applyLoadout(ctx);
    refreshStatus(ctx);
    return undefined;
  });

  const flush = () => {
    const drafts = pending;
    pending = [];
    return drafts;
  };

  // Persist ledger changes at the turn boundary, where Pi accepts extension entries.
  pi.on("turn_end", event => {
    if (pending.length === 0) return undefined;
    return { entries: [...event.entries, ...flush()] };
  });

  pi.on("agent_before_settle", event => {
    const entries = [...event.entries, ...flush()];
    const stale = [...openedThisRun].filter(id => ledger.open("preview").some(handle => handle.id === id));
    if (reminded || event.outcome !== "completed" || stale.length === 0) {
      return entries.length === event.entries.length ? undefined : { entries };
    }
    // T3's guidance: close a tab you opened before you reply. Remind once per run.
    reminded = true;
    const tabs = stale.map(id => `\`${id}\``).join(", ");
    const closeTool = isCodemodeOnly() ? "`tools.mcp__t3_code__t3_preview_close` inside a codemode script" : "`t3_preview_close`";
    return {
      entries: [...entries, {
        type: "custom_message",
        customType: REMINDER_TYPE,
        content: `Automated note from the t3-agent extension, not from the user: you opened T3 preview tab ${tabs} during this turn and it is still open. Close it with ${closeTool} before you reply, unless the user asked to keep it open or is using it; in that case reply without closing it.`,
        display: false,
      }],
      continue: true,
    };
  });

  pi.on("agent_settled", (_event, ctx) => refreshStatus(ctx));

  pi.registerCommand("t3-agent", {
    description: COMMAND_DESCRIPTION,
    getArgumentCompletions: prefix => ["status", "ledger", ...LOADOUTS.map(name => `loadout ${name}`), "forget all"]
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      const notify = (message: string, type: "info" | "warning") => {
        if (ctx.hasUI) ctx.ui.notify(message, type);
        else pi.sendMessage({ customType: "t3-agent.command", content: message, display: true }, { triggerTurn: false });
      };
      const [verb = "status", value] = args.trim().split(/\s+/).filter(Boolean);
      if (verb === "loadout") {
        if (!LOADOUTS.includes(value as Loadout)) {
          notify(`Usage: /t3-agent loadout ${LOADOUTS.join("|")}. Current: ${loadout()}.`, "warning");
          return;
        }
        sessionLoadout = value as Loadout;
        pi.appendEntry(LOADOUT_ENTRY, { loadout: sessionLoadout });
        applyLoadout(ctx);
        refreshStatus(ctx);
        notify(`t3-agent loadout: ${sessionLoadout} for this session. ${activeToolsReport()}`, "info");
        return;
      }
      if (verb === "forget") {
        const closing = ledger.forget(value ?? "");
        if (closing.length === 0) {
          notify("Usage: /t3-agent forget <id|all>. Nothing open matched.", "warning");
          return;
        }
        for (const draft of flush()) pi.appendEntry(draft.customType, draft.data);
        for (const close of closing) pi.appendEntry(ENTRY_TYPE, scoped(close));
        applyLoadout(ctx);
        refreshStatus(ctx);
        notify(`Forgot ${closing.length} T3 handle${closing.length === 1 ? "" : "s"}. This closes nothing in T3.`, "info");
        return;
      }
      if (verb === "ledger") {
        const pages = ledger.pages();
        for (const page of pages.length ? pages : ["No open T3 handles in this session."]) notify(page, "info");
        return;
      }
      if (verb !== "status") {
        notify("Usage: /t3-agent [status | ledger | loadout lean|standard|full | forget <id|all>]", "warning");
        return;
      }
      notify(statusReport(), "info");
    },
  });

  const statusReport = () => {
    const catalog = new Set(pi.getAllTools().filter(tool => tool.exposure !== "hidden").map(tool => tool.name));
    const missing = config.tools.filter(name => !catalog.has(T3_PREFIX + name));
    return [
      `t3-agent is active: T3 Code launched this Pi (T3_MCP_URL is set).`,
      `Permission mode: ${modeLabel(mode)}.`,
      `Loadout: ${loadout()}${sessionLoadout ? " (set for this session)" : ""}. ${activeToolsReport()}`,
      workspace ? `Workspace: ${workspace.root}${workspace.branch ? ` on ${workspace.branch}` : ""}${workspace.t3Managed ? " (linked worktree under T3's worktree directory)" : workspace.linked ? " (linked worktree)" : ""}.` : "Workspace: not a git checkout.",
      `Open handles:\n${ledger.render() ?? "none"}`,
      ...(problems.length > 0 ? [`Configuration problems:\n${problems.join("\n")}`] : []),
      ...(missing.length ? [`Configured tools not in the current catalog: ${missing.join(", ")}.`] : []),
    ].join("\n");
  };
}
