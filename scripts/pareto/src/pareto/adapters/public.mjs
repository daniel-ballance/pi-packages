// @ts-check
/** Public metadata projections only. Never spread registry/provider objects. */
const RATE_KEYS = /** @type {const} */ (["input", "output", "cacheRead", "cacheWrite"]);
const THINKING_LEVELS = /** @type {const} */ (["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * @typedef {Partial<Record<(typeof RATE_KEYS)[number], number>>} Rates
 * @typedef {Rates & { tiers?: (Rates & { inputTokensAbove: number })[] }} ModelCost
 * @param {ModelCost | undefined} cost
 * @returns {ModelCost}
 */
export function rates(cost) {
  /** @type {ModelCost} */
  const result = {};
  for (const key of RATE_KEYS) {
    if (cost?.[key] !== undefined) result[key] = cost[key];
  }
  if (cost?.tiers !== undefined) {
    if (!Array.isArray(cost.tiers)) throw new Error("invalid rates");
    result.tiers = cost.tiers.map(tier => ({ inputTokensAbove: tier.inputTokensAbove, ...rates({
      input: tier.input, output: tier.output, cacheRead: tier.cacheRead, cacheWrite: tier.cacheWrite,
    }) }));
  }
  return result;
}

/**
 * @typedef {(typeof THINKING_LEVELS)[number]} ThinkingLevel
 * @typedef {{ provider: string, id: string, api: string, input: readonly ("text" | "image" | "audio" | "video")[],
 *   contextWindow: number, maxTokens: number, cost?: ModelCost,
 *   thinkingLevelMap?: Partial<Record<ThinkingLevel, string | number | null>> | null }} Model
 * @param {Model} model
 * @param {readonly ThinkingLevel[]} levels
 * @param {{ oauth: boolean, subscription: boolean }} billing
 */
export function publicModel(model, levels, billing) {
  const map = model.thinkingLevelMap;
  const thinkingLevelMap = map === undefined || map === null ? null :
    Object.fromEntries(THINKING_LEVELS.filter(key =>
      Object.hasOwn(map, key)).map(key => [key, map[key]]));
  return {
    id: `${model.provider}/${model.id}`, provider: model.provider, model: model.id,
    api: model.api, input: model.input, contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens,
    thinkingLevels: levels, thinkingLevelMap,
    pricing: { unit: "USD per million tokens; registry estimates, not billing", rates: rates(model.cost) },
    billing: { oauth: billing.oauth, subscription: billing.subscription },
  };
}

/** @param {string | undefined} raw @returns {string[]} */
export function exclusions(raw) {
  /** @type {unknown} */
  const value = JSON.parse(raw ?? "[]");
  if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.trim()) ||
      new Set(value).size !== value.length) throw new Error("invalid exclusions");
  return value;
}

/**
 * @template {Model} T
 * @param {readonly T[]} models
 * @param {readonly string[]} excluded
 * @param {(model: T) => ReturnType<typeof publicModel>} describe
 */
export function selected(models, excluded, describe) {
  return models.filter(model => !excluded.includes(model.id) && !excluded.includes(`${model.provider}/${model.id}`))
    .map(describe).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
