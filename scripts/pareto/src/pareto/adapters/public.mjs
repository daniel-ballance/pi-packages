/** Public metadata projections only. Never spread registry/provider objects. */
export function rates(cost) {
  const result = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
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

export function publicModel(model, levels, billing) {
  const thinkingLevelMap = model.thinkingLevelMap === undefined || model.thinkingLevelMap === null ? null :
    Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter(key =>
      Object.hasOwn(model.thinkingLevelMap, key)).map(key => [key, model.thinkingLevelMap[key]]));
  return {
    id: `${model.provider}/${model.id}`, provider: model.provider, model: model.id,
    api: model.api, input: model.input, contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens,
    thinkingLevels: levels, thinkingLevelMap,
    pricing: { unit: "USD per million tokens; registry estimates, not billing", rates: rates(model.cost) },
    billing: { oauth: billing.oauth, subscription: billing.subscription },
  };
}

export function exclusions(raw) {
  const value = JSON.parse(raw ?? "[]");
  if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.trim()) ||
      new Set(value).size !== value.length) throw new Error("invalid exclusions");
  return value;
}

export function selected(models, excluded, describe) {
  return models.filter(model => !excluded.includes(model.id) && !excluded.includes(`${model.provider}/${model.id}`))
    .map(describe).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
