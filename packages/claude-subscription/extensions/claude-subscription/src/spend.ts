import type { ModelUsage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SubscriptionModel } from "./models.js";

/** What this Pi process has sent through the provider, priced at Anthropic's list rates. */
export interface Spend {
  /** Claude Code's estimate of the API price of the same usage. Nothing is billed per token. */
  costUsd: number;
  turns: number;
  models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }>;
}

/** Fast mode as Claude Code last reported it, with the reason when it is unavailable. */
export interface FastModeStatus {
  state: string;
  reason?: string;
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "costUSD"] as const;

/** Usage totals read back from a record, or nothing if they are not what Claude Code reports. */
export function usageTotals(value: unknown): Record<string, ModelUsage> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const totals: Record<string, ModelUsage> = {};
  for (const [id, usage] of Object.entries(value)) {
    if (typeof usage !== "object" || usage === null) return undefined;
    if (!USAGE_FIELDS.every(field => field in usage && typeof usage[field as keyof typeof usage] === "number" && Number.isFinite(usage[field as keyof typeof usage]))) {
      return undefined;
    }
    totals[id] = usage as ModelUsage;
  }
  return totals;
}

/**
 * Add one turn's usage to `spend` and update model limits from Claude Code.
 * Pi compacts and judges truncation by `contextWindow` and `maxTokens`, so they must follow
 * the transport's own values. `counted` is what earlier turns of the same Claude Code session
 * already added; without it (a resumed session whose earlier totals are unknown) only the
 * limits are taken. Returns any newly reported fast-mode status.
 */
export function applyTurnSpend(
  spend: Spend,
  models: readonly SubscriptionModel[],
  result: SDKResultMessage,
  counted: Record<string, ModelUsage> | undefined,
): FastModeStatus | undefined {
  spend.turns++;
  for (const [id, usage] of Object.entries(result.modelUsage ?? {})) {
    const model = models.find(candidate => candidate.id === id);
    if (model && usage.contextWindow > 0) model.contextWindow = usage.contextWindow;
    if (model && usage.maxOutputTokens > 0) model.maxTokens = usage.maxOutputTokens;
    if (!counted) continue;
    const before = counted[id];
    const total = spend.models[id] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    const cost = usage.costUSD - (before?.costUSD ?? 0);
    total.input += usage.inputTokens - (before?.inputTokens ?? 0);
    total.output += usage.outputTokens - (before?.outputTokens ?? 0);
    total.cacheRead += usage.cacheReadInputTokens - (before?.cacheReadInputTokens ?? 0);
    total.cacheWrite += usage.cacheCreationInputTokens - (before?.cacheCreationInputTokens ?? 0);
    total.costUsd += cost;
    spend.costUsd += cost;
  }
  if (!result.fast_mode_state) return undefined;
  const reason = "fast_mode_disabled_reason" in result && typeof result.fast_mode_disabled_reason === "string"
    ? result.fast_mode_disabled_reason : undefined;
  return { state: result.fast_mode_state, reason };
}
