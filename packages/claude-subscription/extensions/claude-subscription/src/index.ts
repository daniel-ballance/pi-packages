import { join } from "node:path";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.js";
import { registerClaudeCode } from "./delegate.js";
import { PROVIDER_ID } from "./models.js";
import { SessionStore } from "./resume.js";
import { ClaudeSubscription } from "./provider.js";
import { installedSdkVersion, loadQuery, packageVersion, subscriptionEnv } from "./sdk.js";
import { readUsage, renderReport, resetTime } from "./usage.js";
import { registerWebTools } from "./webtools.js";

const COMMAND = "claude-subscription";

async function resolveScopedEnv(
  ctx: { modelRegistry?: Partial<Pick<ExtensionContext["modelRegistry"], "getProviderAuth">> } | undefined,
  version: string,
): Promise<Record<string, string | undefined>> {
  let scoped: Record<string, string> | undefined;
  try {
    scoped = (await ctx?.modelRegistry?.getProviderAuth?.(PROVIDER_ID))?.env;
  } catch {
    scoped = undefined;
  }
  return subscriptionEnv(process.env, version, scoped);
}

export default function claudeSubscription(pi: ExtensionAPI) {
  const version = packageVersion();
  let settings = loadConfig(getAgentDir());
  let currentCwd: string | undefined;
  let currentCtx: ExtensionContext | undefined;
  let lastRateLimitNotice: string | undefined;

  const notifyRateLimit = (info: SDKRateLimitInfo): void => {
    if (!currentCtx?.hasUI) return;
    if (info.status !== "allowed_warning" && info.status !== "rejected") {
      lastRateLimitNotice = undefined;
      return;
    }
    const key = `${info.status}:${info.rateLimitType ?? ""}:${info.resetsAt ?? ""}`;
    if (key === lastRateLimitNotice) return;
    lastRateLimitNotice = key;
    const windowLabel = info.rateLimitType ? info.rateLimitType.replace(/_/g, " ") : "plan";
    const reset = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) ? ` · resets ${resetTime(info.resetsAt * 1000)}` : "";
    const message = info.status === "rejected"
      ? `Claude ${windowLabel} limit reached${reset}. Run /claude-subscription for details.`
      : `Claude ${windowLabel} limit warning${reset}. Run /claude-subscription for details.`;
    currentCtx.ui.notify(message, "warning");
  };

  const subscription = new ClaudeSubscription({
    version,
    sdkVersion: installedSdkVersion(),
    cwd: () => currentCwd ?? process.cwd(),
    // Only when asked for: Claude Code then writes each conversation under its own directory.
    resume: settings.config.resume ? {
      store: new SessionStore(join(getAgentDir(), "claude-subscription", "sessions")),
      read: async () => (await import("@anthropic-ai/claude-agent-sdk")).getSessionMessages,
    } : undefined,
    knownTools: () => pi.getAllTools().map(tool => tool.name),
    onRateLimit: notifyRateLimit,
  });
  pi.registerProvider(subscription.provider);

  // The extras each run their own short-lived Claude Code process, apart from the conversation's.
  if (settings.config.webTools) {
    registerWebTools(pi, {
      loadQuery,
      env: ctx => resolveScopedEnv(ctx, version),
      cwd: ctx => ctx.cwd || currentCwd || process.cwd(),
      onRateLimit: event => subscription.noteRateLimit(event.rate_limit_info),
    });
  }
  if (settings.config.claudeCode) {
    registerClaudeCode(pi, {
      loadQuery,
      env: ctx => resolveScopedEnv(ctx, version),
      onRateLimit: info => subscription.noteRateLimit(info),
      onResult: result => subscription.countRun(result),
    });
  }

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    currentCwd = ctx.cwd;
    lastRateLimitNotice = undefined;
  });

  // Each Claude Code process belongs to the conversation that started it.
  pi.on("session_shutdown", () => {
    currentCtx = undefined;
    currentCwd = undefined;
    lastRateLimitNotice = undefined;
    subscription.closeSessions();
  });

  pi.registerCommand(COMMAND, {
    description: "Show the Claude account, plan limits and usage behind the claude-subscription provider",
    async handler(_args, ctx) {
      // Print and JSON modes have nowhere to show it, and it would start a process for nothing.
      if (!ctx.hasUI) return;
      settings = loadConfig(getAgentDir());
      let scoped: Record<string, string> | undefined;
      try {
        scoped = (await ctx.modelRegistry?.getProviderAuth?.(PROVIDER_ID))?.env;
      } catch {
        scoped = undefined;
      }
      const status = await subscription.status(ctx.signal, scoped, ctx.cwd || currentCwd).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
      const failed = "problem" in status;
      ctx.ui.notify(renderReport(readUsage(failed ? undefined : status.plan, subscription.rateLimit), {
        account: failed ? subscription.account : status.account,
        // A known account stands on its own: a cancelled or failed look-up only costs the plan rows.
        accountProblem: failed && !subscription.account ? status.problem : undefined,
        fastMode: subscription.fastMode, spend: subscription.spend, openSessions: subscription.openSessions,
        configProblems: settings.problems, configPath: settings.path,
      }), "info");
    },
  });
}
