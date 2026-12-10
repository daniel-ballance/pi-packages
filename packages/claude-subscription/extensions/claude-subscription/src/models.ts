import type { EffortLevel, ModelInfo, ThinkingConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model, SimpleStreamOptions, ThinkingLevel } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

export const PROVIDER_ID = "claude";
export const PROVIDER_NAME = "Claude (Agent SDK)";
/** Custom API id: these models stream through the Agent SDK, not an HTTP endpoint Pi knows. */
export const API_ID = "claude-agent-sdk";
export type SubscriptionModel = Model<typeof API_ID>;

// Turns are priced as the API would bill them, as Pi prices other subscription providers.
// A model newer than Pi's catalog has no known price, so it counts as free until Pi lists it.
const UNKNOWN_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

function isEffort(value: unknown): value is EffortLevel {
  return EFFORTS.some(effort => effort === value);
}

/** A model as this provider lists it: same limits and API prices, served through the Agent SDK. */
export function rehome(model: Model<Api>): SubscriptionModel {
  return {
    id: model.id,
    name: model.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "",
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input,
    inputLimits: model.inputLimits,
    cost: { ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

/** Pi's own Claude catalog, so limits and thinking levels follow the installed Pi release. */
export function baselineModels(): SubscriptionModel[] {
  return getBuiltinModels("anthropic").map(rehome);
}

/** Narrow a model's thinkingLevelMap to efforts Claude Code explicitly reported for it. */
export function reconcileThinkingLevelMap(
  base: SubscriptionModel["thinkingLevelMap"],
  reportedEfforts: readonly EffortLevel[],
): SubscriptionModel["thinkingLevelMap"] {
  if (!reportedEfforts.length) return base;
  const supported = new Set(reportedEfforts);
  const pick = (effort: EffortLevel): EffortLevel | null => supported.has(effort) ? effort : null;
  if (!base) {
    return {
      off: null, minimal: null,
      low: pick("low"), medium: pick("medium"), high: pick("high"), xhigh: pick("xhigh"), max: pick("max"),
    };
  }
  const map: NonNullable<SubscriptionModel["thinkingLevelMap"]> = { ...base };
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const mapped = map[level];
    if (isEffort(mapped) && !supported.has(mapped)) map[level] = null;
  }
  return map;
}

/**
 * Models the signed-in account offers, as reported by Claude Code. Pi's catalog supplies
 * the metadata for models it knows; a model newer than the installed Pi gets conservative limits.
 * Multiple rows (such as "default" and "opus") that resolve to the same canonical model id are
 * merged so a generic alias never masks explicit capability metadata from a specific row.
 */
export function discoveredModels(reported: readonly ModelInfo[], baseline: readonly SubscriptionModel[]): SubscriptionModel[] {
  const known = new Map(baseline.map(model => [model.id, model]));
  const grouped = new Map<string, ModelInfo[]>();
  for (const info of reported) {
    // Aliases such as "opus" resolve to a concrete id; the bare "default" row repeats one of them.
    const id = info.resolvedModel ?? info.value;
    if (!id.startsWith("claude-")) continue;
    const rows = grouped.get(id);
    if (rows) rows.push(info);
    else grouped.set(id, [info]);
  }
  const models: SubscriptionModel[] = [];
  for (const [id, rows] of grouped) {
    // Prefer a specific alias/id row over a generic "default" row for displayName and capabilities.
    const primary = rows.find(row => row.value !== "default" && (row.supportedEffortLevels?.length || row.supportsAdaptiveThinking !== undefined))
      ?? rows.find(row => row.value !== "default")
      ?? rows[0];
    const reportedEfforts = [...new Set(rows.flatMap(row => row.supportedEffortLevels ?? []).filter(isEffort))];
    const adaptive = rows.some(row => row.supportsAdaptiveThinking === true);
    const match = known.get(id);
    if (match) {
      // A copy: the caller corrects its limits, and the baseline stays as Pi ships it.
      const thinkingLevelMap = reconcileThinkingLevelMap(match.thinkingLevelMap, reportedEfforts);
      models.push({ ...match, ...(thinkingLevelMap ? { thinkingLevelMap } : {}) });
      continue;
    }
    models.push({
      id,
      name: primary.displayName.startsWith("Claude") ? primary.displayName : `Claude ${primary.displayName}`,
      api: API_ID,
      provider: PROVIDER_ID,
      baseUrl: "",
      reasoning: reportedEfforts.length > 0 || adaptive,
      // A model that reports effort levels takes adaptive thinking, which cannot be switched off.
      thinkingLevelMap: reportedEfforts.length > 0 ? reconcileThinkingLevelMap(undefined, reportedEfforts) : undefined,
      input: ["text", "image"],
      cost: UNKNOWN_COST,
      contextWindow: 200_000,
      maxTokens: 32_000,
    });
  }
  return models;
}

export interface Thinking {
  thinking: ThinkingConfig;
  effort?: EffortLevel;
}

const DEFAULT_BUDGETS: Record<ThinkingLevel, number> = {
  minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 16384, max: 16384,
};

/** Effort for a level, as Pi's own Anthropic adapter picks it: the model's map first, then the nearest level it surely has. */
function effortFor(model: Model<Api>, level: ThinkingLevel | undefined): EffortLevel {
  const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
  if (isEffort(mapped)) return mapped;
  return level === "minimal" || level === "low" ? "low" : level === "medium" ? "medium" : "high";
}

/**
 * Translate Pi's thinking level for a Claude Code session. Models with a level map take
 * adaptive thinking steered by effort; the older ones take a token budget.
 */
export function thinkingFor(model: Model<Api>, options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined): Thinking {
  const level = options?.reasoning;
  if (model.thinkingLevelMap) {
    // `off: null` marks a model whose thinking cannot be disabled; without a level it runs at Pi's default effort.
    if (!level && model.thinkingLevelMap.off !== null) return { thinking: { type: "disabled" } };
    return { thinking: { type: "adaptive", display: "summarized" }, effort: effortFor(model, level) };
  }
  if (!level || !model.reasoning) return { thinking: { type: "disabled" } };
  const budgets: Partial<Record<ThinkingLevel, number>> = options?.thinkingBudgets ?? {};
  return { thinking: { type: "enabled", budgetTokens: budgets[level] ?? DEFAULT_BUDGETS[level], display: "summarized" } };
}
