import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { LOADOUTS, type Config, type Loadout } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import { modeLabel, T3_PREFIX, type RuntimeMode } from "./runtime.ts";
import type { Workspace } from "./workspace.ts";

export const COMMAND_DESCRIPTION = "T3 agent status, or set this session's T3 tool loadout (lean, standard, full)";

export interface T3CommandHost {
  readonly mode: RuntimeMode;
  readonly ledger: Ledger;
  readonly config: Config;
  readonly problems: readonly string[];
  readonly sessionLoadout: Loadout | undefined;
  readonly workspace: Workspace | undefined;
  loadout(): Loadout;
  activeToolsReport(): string;
  setSessionLoadout(value: Loadout, ctx: ExtensionCommandContext): void;
  forgetHandles(target: string, ctx: ExtensionCommandContext): number;
}

function notify(pi: ExtensionAPI, ctx: ExtensionCommandContext, message: string, type: "info" | "warning"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else pi.sendMessage({ customType: "t3-agent.command", content: message, display: true }, { triggerTurn: false });
}

function statusReport(pi: ExtensionAPI, host: T3CommandHost): string {
  const catalog = new Set(pi.getAllTools().filter(tool => tool.exposure !== "hidden").map(tool => tool.name));
  const missing = host.config.tools.filter(name => !catalog.has(T3_PREFIX + name));
  const { workspace } = host;
  return [
    `t3-agent is active: T3 Code launched this Pi (T3_MCP_URL is set).`,
    `Permission mode: ${modeLabel(host.mode)}.`,
    `Loadout: ${host.loadout()}${host.sessionLoadout ? " (set for this session)" : ""}. ${host.activeToolsReport()}`,
    workspace ? `Workspace: ${workspace.root}${workspace.branch ? ` on ${workspace.branch}` : ""}${workspace.t3Managed ? " (linked worktree under T3's worktree directory)" : workspace.linked ? " (linked worktree)" : ""}.` : "Workspace: not a git checkout.",
    `Open handles:\n${host.ledger.render() ?? "none"}`,
    ...(host.problems.length > 0 ? [`Configuration problems:\n${host.problems.join("\n")}`] : []),
    ...(missing.length ? [`Configured tools not in the current catalog: ${missing.join(", ")}.`] : []),
  ].join("\n");
}

function handleCommand(pi: ExtensionAPI, host: T3CommandHost, args: string, ctx: ExtensionCommandContext): void {
  const [verb = "status", value] = args.trim().split(/\s+/).filter(Boolean);
  if (verb === "loadout") {
    const selected = LOADOUTS.find(candidate => candidate === value);
    if (!selected) {
      notify(pi, ctx, `Usage: /t3-agent loadout ${LOADOUTS.join("|")}. Current: ${host.loadout()}.`, "warning");
      return;
    }
    host.setSessionLoadout(selected, ctx);
    notify(pi, ctx, `t3-agent loadout: ${selected} for this session. ${host.activeToolsReport()}`, "info");
    return;
  }
  if (verb === "forget") {
    const count = host.forgetHandles(value ?? "", ctx);
    if (count === 0) {
      notify(pi, ctx, "Usage: /t3-agent forget <id|all>. Nothing open matched.", "warning");
      return;
    }
    notify(pi, ctx, `Forgot ${count} T3 handle${count === 1 ? "" : "s"}. This closes nothing in T3.`, "info");
    return;
  }
  if (verb === "ledger") {
    const pages = host.ledger.pages();
    for (const page of pages.length ? pages : ["No open T3 handles in this session."]) notify(pi, ctx, page, "info");
    return;
  }
  if (verb !== "status") {
    notify(pi, ctx, "Usage: /t3-agent [status | ledger | loadout lean|standard|full | forget <id|all>]", "warning");
    return;
  }
  notify(pi, ctx, statusReport(pi, host), "info");
}

export function registerT3Command(pi: ExtensionAPI, host: T3CommandHost): void {
  pi.registerCommand("t3-agent", {
    description: COMMAND_DESCRIPTION,
    getArgumentCompletions: prefix => ["status", "ledger", ...LOADOUTS.map(name => `loadout ${name}`), "forget all"]
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => handleCommand(pi, host, args, ctx),
  });
}
