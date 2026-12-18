import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { COMMAND_DESCRIPTION, registerT3Command, type T3CommandHost } from "./command.ts";
import { DEFAULT_CONFIG, LOADOUTS, readConfig, type Config, type Loadout } from "./config.ts";
import { detectHost } from "./host.ts";
import { ENTRY_TYPE, Ledger, observe, observationTarget, observeScope, rebuild, resultPayload, trackRunTab, type Handle, type ReceiptScope } from "./ledger.ts";
import { desiredTools, manageableTool, nextActive } from "./loadout.ts";
import { buildSection, SECTION } from "./prompt.ts";
import { isT3CommandDiscovery, modeLabel, runtimeMode, t3ToolName, T3_PREFIX, type Environment, type RuntimeMode } from "./runtime.ts";
import { workspaceReader, type Workspace } from "./workspace.ts";

export const STATUS_KEY = "t3-agent";
export const LOADOUT_ENTRY = "t3-agent.loadout";
export const REMINDER_TYPE = "t3-agent.reminder";
const MANAGED_ENTRY = "t3-agent.managed-tools";

const resources = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "resources");

type ScopedHandle = Handle & { version: 1; scope: ReceiptScope };
type DraftEntry = { type: "custom"; customType: typeof ENTRY_TYPE; data: ScopedHandle };

interface SessionState {
  readonly mode: RuntimeMode;
  readonly ledger: Ledger;
  config: Config;
  problems: string[];
  problemsReported: boolean;
  sessionLoadout: Loadout | undefined;
  managed: Set<string>;
  workspace: Workspace | undefined;
  scope: ReceiptScope | undefined;
  allowLegacy: boolean;
  pending: DraftEntry[];
  openedThisRun: Set<string>;
  reminded: boolean;
  lastStatus: string | undefined;
}

const discoverResources = () => ({ skillPaths: [join(resources, "skills")], promptPaths: [join(resources, "prompts")] });
const activeLoadout = (state: SessionState): Loadout => state.sessionLoadout ?? state.config.loadout;
const scopedHandle = (scope: ReceiptScope, handle: Handle): ScopedHandle => ({ ...handle, version: 1, scope });
const draftEntry = (data: ScopedHandle): DraftEntry => ({ type: "custom", customType: ENTRY_TYPE, data });

function createSessionState(mode: RuntimeMode): SessionState {
  return {
    mode,
    ledger: new Ledger(),
    config: DEFAULT_CONFIG,
    problems: [],
    problemsReported: false,
    sessionLoadout: undefined,
    managed: new Set(),
    workspace: undefined,
    scope: undefined,
    allowLegacy: true,
    pending: [],
    openedThisRun: new Set(),
    reminded: false,
    lastStatus: undefined,
  };
}

function isCodemodeOnly(pi: ExtensionAPI): boolean {
  return typeof pi.getSettings === "function"
    && pi.getSettings()?.codemode?.mode === "only"
    && pi.getActiveTools().includes("codemode");
}

function activeToolsReport(pi: ExtensionAPI): string {
  const names = pi.getActiveTools().filter(name => name.startsWith(T3_PREFIX)).map(name => name.slice(T3_PREFIX.length));
  return `Active T3 tools: ${names.length}${names.length ? ` (${names.join(", ")})` : ""}.`;
}

function applyLoadout(pi: ExtensionAPI, state: SessionState, ctx: ExtensionContext): void {
  const allTools = pi.getAllTools().filter(tool => manageableTool(tool, ctx.model?.api));
  const eligible = new Set(allTools.map(tool => tool.name));
  const desired = desiredTools({
    loadout: activeLoadout(state),
    extra: state.config.tools,
    mode: state.mode,
    ledger: state.ledger,
    allTools,
    codemodeOnly: isCodemodeOnly(pi),
  });
  const before = pi.getActiveTools();
  const next = nextActive(before, desired, new Set([...state.managed].filter(name => eligible.has(name))));
  if (next.changed) pi.setActiveTools(next.active);
  const actual = next.changed ? pi.getActiveTools() : before;
  const owned = [...next.managed].filter(name => actual.includes(name));
  if (state.managed.size !== owned.length || owned.some(name => !state.managed.has(name))) {
    state.managed = new Set(owned);
    pi.appendEntry(MANAGED_ENTRY, owned);
  }
}

function statusText(state: SessionState): string {
  const counts: readonly [number, string][] = [
    [state.ledger.open("delegate").length, "delegate"],
    [state.ledger.open("schedule").length, "schedule"],
    [state.ledger.open("pr").length, "watched PR"],
    [state.ledger.open("preview").length, "tab"],
  ];
  const open = counts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}${count === 1 ? "" : "s"}`);
  return [`t3-agent: ${modeLabel(state.mode)}`, `${activeLoadout(state)} loadout`, ...open].join(" · ");
}

function refreshStatus(state: SessionState, ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  const status = statusText(state);
  if (status === state.lastStatus) return;
  ctx.ui.setStatus(STATUS_KEY, status);
  state.lastStatus = status;
}

function restoreBranch(state: SessionState, ctx: ExtensionContext): void {
  const branch = ctx.sessionManager.getBranch();
  state.pending = [];
  state.openedThisRun.clear();
  rebuild(state.ledger, branch, state.scope, state.allowLegacy);
  state.sessionLoadout = undefined;
  state.managed = new Set();
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === MANAGED_ENTRY && Array.isArray(entry.data)) {
      state.managed = new Set(entry.data.filter((name): name is string => typeof name === "string"));
    }
    if (entry.customType === LOADOUT_ENTRY && typeof entry.data === "object" && entry.data !== null && "loadout" in entry.data) {
      const loadoutValue = entry.data.loadout;
      const saved = LOADOUTS.find(candidate => candidate === loadoutValue);
      if (saved) state.sessionLoadout = saved;
    }
  }
}

function flushPending(state: SessionState): DraftEntry[] {
  const drafts = state.pending;
  state.pending = [];
  return drafts;
}

/**
 * Prepare turn state, report configuration problems on the first turn (T3 drops
 * notices outside a turn), refresh workspace/loadout, and inject the prompt section.
 */
async function handleBeforeAgentStart(
  pi: ExtensionAPI,
  state: SessionState,
  readWorkspace: (cwd: string) => Promise<Workspace | undefined>,
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  state.openedThisRun = new Set();
  state.reminded = false;
  if (ctx.hasUI && !state.problemsReported && state.problems.length > 0) {
    state.problemsReported = true;
    ctx.ui.notify(`t3-agent configuration:\n${state.problems.join("\n")}`, "warning");
  }
  state.workspace = await readWorkspace(ctx.cwd);
  applyLoadout(pi, state, ctx);
  const activeTools = pi.getActiveTools();
  const section = buildSection({
    mode: state.mode,
    workspace: state.workspace,
    active: activeTools.filter(name => name.startsWith(T3_PREFIX)).length,
    toolSearch: activeTools.includes("tool_search"),
    codemodeOnly: isCodemodeOnly(pi),
    ledger: state.ledger.render(),
  });
  const options = event.systemPromptOptions;
  if (options?.sections && options.forceSystemPrompt === undefined) {
    options.sections[SECTION] = section;
    return undefined;
  }
  return { systemPrompt: `${event.systemPrompt}\n\n${section}` };
}

function handleToolResult(pi: ExtensionAPI, state: SessionState, event: ToolResultEvent, ctx: ExtensionContext): undefined {
  const tool = t3ToolName(event.toolName);
  const previous = state.scope;
  if (tool === undefined || event.isError || previous === undefined) return undefined;
  const result = resultPayload(event.content, event.structuredContent);
  const scope = observeScope(previous, tool, event.input, result);
  if (scope !== previous) {
    if ((previous.threadId && scope.threadId !== previous.threadId) || (previous.environmentId && scope.environmentId !== previous.environmentId)) {
      state.openedThisRun.clear();
    }
    state.scope = scope;
    rebuild(state.ledger, [...ctx.sessionManager.getBranch(), ...state.pending], scope, state.allowLegacy);
    applyLoadout(pi, state, ctx);
    refreshStatus(state, ctx);
  }
  const target = observationTarget(scope, tool, event.input);
  if (target === false) return undefined;
  if (!target) trackRunTab(state.openedThisRun, tool, event.input, result);
  const updates = observe(tool, event.input, result, state.ledger, target);
  if (updates.length === 0) return undefined;
  for (const update of updates) {
    state.ledger.apply(update);
    state.pending.push(draftEntry(scopedHandle(scope, update)));
  }
  applyLoadout(pi, state, ctx);
  refreshStatus(state, ctx);
  return undefined;
}

/** Flush pending receipts and follow T3's guidance to remind once per run about unclosed preview tabs. */
function handleBeforeSettle(pi: ExtensionAPI, state: SessionState, event: AgentBeforeSettleEvent): AgentBeforeSettleEventResult | undefined {
  const entries = [...event.entries, ...flushPending(state)];
  const stale = [...state.openedThisRun].filter(id => state.ledger.open("preview").some(handle => handle.id === id));
  if (state.reminded || event.outcome !== "completed" || stale.length === 0) {
    return entries.length === event.entries.length ? undefined : { entries };
  }
  state.reminded = true;
  const tabs = stale.map(id => `\`${id}\``).join(", ");
  const closeTool = isCodemodeOnly(pi) ? "`tools.mcp__t3_code__t3_preview_close` inside a codemode script" : "`t3_preview_close`";
  return {
    entries: [...entries, {
      type: "custom_message",
      customType: REMINDER_TYPE,
      content: `Automated note from the t3-agent extension, not from the user: you opened T3 preview tab ${tabs} during this turn and it is still open. Close it with ${closeTool} before you reply, unless the user asked to keep it open or is using it; in that case reply without closing it.`,
      display: false,
    }],
    continue: true,
  };
}

function createCommandHost(pi: ExtensionAPI, state: SessionState): T3CommandHost {
  return {
    get mode() { return state.mode; },
    get ledger() { return state.ledger; },
    get config() { return state.config; },
    get problems() { return state.problems; },
    get sessionLoadout() { return state.sessionLoadout; },
    get workspace() { return state.workspace; },
    loadout: () => activeLoadout(state),
    activeToolsReport: () => activeToolsReport(pi),
    setSessionLoadout: (value, ctx) => {
      state.sessionLoadout = value;
      pi.appendEntry(LOADOUT_ENTRY, { loadout: value });
      applyLoadout(pi, state, ctx);
      refreshStatus(state, ctx);
    },
    forgetHandles: (target, ctx) => {
      const closing = state.ledger.forget(target);
      const scope = state.scope;
      if (closing.length === 0 || scope === undefined) return 0;
      for (const draft of flushPending(state)) pi.appendEntry(draft.customType, draft.data);
      for (const close of closing) pi.appendEntry(ENTRY_TYPE, scopedHandle(scope, close));
      applyLoadout(pi, state, ctx);
      refreshStatus(state, ctx);
      return closing.length;
    },
  };
}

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

  const state = createSessionState(runtimeMode(env));
  const readWorkspace = workspaceReader((command, args, options) => pi.exec(command, args, options));

  pi.on("resources_discover", discoverResources);

  pi.on("session_start", async (event, ctx) => {
    state.scope = { sessionId: ctx.sessionManager.getSessionId() };
    state.allowLegacy = event.reason !== "fork" && !ctx.sessionManager.getHeader()?.parentSession;
    ({ config: state.config, problems: state.problems } = readConfig(ctx.cwd, ctx.isProjectTrusted()));
    restoreBranch(state, ctx);
    state.workspace = await readWorkspace(ctx.cwd);
    applyLoadout(pi, state, ctx);
    refreshStatus(state, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreBranch(state, ctx);
    applyLoadout(pi, state, ctx);
    refreshStatus(state, ctx);
  });

  // A model change can reset the loadout the bridge reconciles; reapply ours after it.
  pi.on("model_select", (_event, ctx) => applyLoadout(pi, state, ctx));
  pi.on("before_agent_start", (event, ctx) => handleBeforeAgentStart(pi, state, readWorkspace, event, ctx));
  pi.on("tool_result", (event, ctx) => handleToolResult(pi, state, event, ctx));

  // Persist ledger changes at the turn boundary, where Pi accepts extension entries.
  pi.on("turn_end", event => state.pending.length === 0 ? undefined : { entries: [...event.entries, ...flushPending(state)] });
  pi.on("agent_before_settle", event => handleBeforeSettle(pi, state, event));
  pi.on("agent_settled", (_event, ctx) => refreshStatus(state, ctx));

  registerT3Command(pi, createCommandHost(pi, state));
}
