import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { FooterComponent, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SubagentManager, type ChildUsageReport } from "./src/manager.js";
import { formatSubagentSummary, installFooterDecoration } from "./src/footer.js";
import { builtInPolicy, loadedExtensions, SubagentPolicy } from "./src/policy.js";
import { NoticeScheduler } from "./src/notifications.js";
import { cardsFromDetails, listingLine } from "./src/card.js";
import { detectHost, isT3CommandDiscovery } from "./src/host.js";
import { registerTools } from "./src/tools.js";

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

function sessionPolicy(pi: ExtensionAPI, ctx: ExtensionContext) {
  const loaded = () => loadedExtensions([...pi.getCommands().filter(command => command.source === "extension"), ...pi.getAllTools()]);
  return new SubagentPolicy({
    cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted(),
    guardPath: fileURLToPath(new URL("./src/child-guard.ts", import.meta.url)),
    models: () => ctx.modelRegistry.getAvailable().map(model => ({ ...model, thinkingLevels: getSupportedThinkingLevels(model) })),
    builtIn: builtInPolicy(loaded()),
    loadedExtensions: loaded,
    extensionProviders: () => ctx.modelRegistry.getRegisteredProviderIds?.() ?? [],
    toolSources: () => Object.fromEntries(pi.getAllTools().flatMap(tool => {
      const path = tool.sourceInfo?.path;
      return path ? [[tool.name, path]] : [];
    })),
    tools: () => {
      const names = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", ...(process.platform === "win32" ? ["powershell"] : [])]);
      for (const tool of pi.getAllTools()) {
        if (tool.exposure === "hidden") names.delete(tool.name); else names.add(tool.name);
      }
      return [...names];
    },
  });
}

class SubagentSession {
  private manager?: SubagentManager;
  private policy?: SubagentPolicy;
  private notifications?: NoticeScheduler;
  private context?: ExtensionContext;
  private footerLabel = "";
  private restoreFooter?: () => void;

  constructor(private readonly pi: ExtensionAPI) {}

  getPolicy(ctx: ExtensionContext) {
    return this.policy ??= sessionPolicy(this.pi, ctx);
  }

  private refresh() {
    if (!this.manager || !this.context?.hasUI) return;
    this.footerLabel = formatSubagentSummary(this.manager.list(), this.manager.capacity().limit);
    this.context.ui.setStatus("subagents", this.context.mode === "tui" ? undefined : this.footerLabel || undefined);
  }

  get(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error("subagents requires TUI or RPC mode");
    this.context = ctx;
    if (!this.manager) {
      const policy = this.getPolicy(ctx);
      const appendUsage = typeof this.pi.appendUsage === "function"
        ? (report: ChildUsageReport) => this.pi.appendUsage({
            kind: "subagent", provider: report.provider, model: report.model, usage: report.usage, note: report.childName,
          })
        : undefined;
      this.manager = new SubagentManager(join(getAgentDir(), "subagents", ctx.sessionManager.getSessionId()), () => this.notifications?.wake(), () => this.refresh(), policy.childLimit, config => {
        if (!config.selection) throw new Error("Legacy child has no allowlisted composition. Spawn a new child using subagent_catalog instead of resuming unrestricted v1 parameters.");
        return policy.compile(config.cwd, config.selection);
      }, appendUsage);
    }
    return this.manager;
  }

  displayName(id: string) {
    try { return this.manager?.get(id).name; }
    catch { return undefined; }
  }

  startSession(ctx: ExtensionContext) {
    this.context = ctx;
    this.restoreFooter?.();
    if (ctx.mode === "tui" && ctx.hasUI) {
      this.restoreFooter = installFooterDecoration(FooterComponent.prototype,
        () => this.footerLabel, text => ctx.ui.theme.fg("dim", text));
    }
    if (ctx.mode === "tui" || ctx.mode === "rpc") {
      const manager = this.get(ctx);
      const delivered = ctx.sessionManager.getEntries().flatMap(entry =>
        entry.type === "custom_message" && entry.customType === "subagent-report" ? noticeKeys(entry.details) : []);
      if (delivered.length) manager.markNoticesDelivered(delivered);
      this.notifications?.dispose();
      this.notifications = new NoticeScheduler({
        idle: () => this.context?.isIdle() === true,
        pending: () => manager.pendingNotices(),
        send: batch => this.pi.sendMessage({
          customType: "subagent-report", content: batch.content, display: true,
          details: { noticeKeys: batch.notices.map(notice => notice.key) },
        }, { deliverAs: "followUp", triggerTurn: true }),
        error: error => { if (this.context?.hasUI) this.context.ui.notify(`Subagent report delivery failed; unread reports retained: ${error}`, "warning"); },
      });
      this.notifications.wake();
      this.refresh();
      const policy = this.getPolicy(ctx);
      policy.catalog();
      if (policy.diagnostics.length && ctx.hasUI) ctx.ui.notify(`Subagent policy: ${policy.diagnostics.length} diagnostic(s). See /subagents diagnostics.`, "warning");
    }
  }

  installHooks() {
    this.pi.on("session_start", (_event, ctx) => this.startSession(ctx));
    this.pi.on("agent_start", () => { this.notifications?.busy(); });
    this.pi.on("agent_settled", () => { this.notifications?.wake(); });
    this.pi.on("message_end", event => {
      if ("customType" in event.message && event.message.customType === "subagent-report") {
        const keys = noticeKeys(event.message.details);
        if (keys.length) {
          this.manager?.markNoticesDelivered(keys);
          this.notifications?.delivered(keys);
        }
      }
    });
    this.pi.on("session_shutdown", async () => {
      this.notifications?.dispose();
      this.notifications = undefined;
      try { await this.manager?.shutdown(); }
      finally {
        this.restoreFooter?.();
        this.restoreFooter = undefined;
        this.footerLabel = "";
        this.manager = undefined;
        this.policy = undefined;
        this.context = undefined;
      }
    });
  }
}

function registerCommand(pi: ExtensionAPI, session: SubagentSession) {
  pi.registerCommand("subagents", {
    description: "Inspect or stop children: /subagents [list | diagnostics | abort <id> | kill <id> | confirm-stopped <id>].",
    handler: async (args, ctx) => {
      const [action, target] = args.trim().split(/\s+/);
      const manager = session.get(ctx);
      if (action === "diagnostics") {
        if (!ctx.hasUI) return;
        const policy = session.getPolicy(ctx);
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
}

/** Hooks added during session_start dispatch run on the next event, so start this session explicitly. */
function initializeSubagents(pi: ExtensionAPI, initialContext: ExtensionContext) {
  const session = new SubagentSession(pi);
  session.installHooks();
  registerTools(pi, session);
  registerCommand(pi, session);
  session.startSession(initialContext);
}
