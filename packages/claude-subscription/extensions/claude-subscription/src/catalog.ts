import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import { isModelType, type AnyModel, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { PROVIDER_ID, discoveredModels, rehome, type SubscriptionModel } from "./models.js";
import type { AgentQuery } from "./sdk.js";

/** The account's model list changes rarely; ask Claude Code again after this long. */
const CATALOG_MAX_AGE_MS = 24 * 60 * 60_000;

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type ThinkingLevelMap = NonNullable<SubscriptionModel["thinkingLevelMap"]>;

function narrowThinkingMap(base: ThinkingLevelMap | undefined, stored: ThinkingLevelMap | undefined): ThinkingLevelMap | undefined {
  if (!base || !stored) return base;
  const map: ThinkingLevelMap = { ...base };
  for (const level of THINKING_LEVELS) {
    if (stored[level] === null) map[level] = null;
  }
  return map;
}

/**
 * Restore cached models from Pi's store. Capabilities follow the installed Pi wherever it
 * knows the model; limits and narrowed effort maps stay as Claude Code reported them for
 * this account.
 */
function restoreStoredModels(storedModels: readonly AnyModel[], baseline: readonly SubscriptionModel[]): SubscriptionModel[] {
  const known = new Map(baseline.map(model => [model.id, model]));
  const restored: SubscriptionModel[] = [];
  for (const model of storedModels) {
    if (model.provider !== PROVIDER_ID || !isModelType(model, "chat")) continue;
    const match = known.get(model.id);
    if (!match) {
      restored.push(rehome(model));
      continue;
    }
    const thinkingLevelMap = narrowThinkingMap(match.thinkingLevelMap, model.thinkingLevelMap);
    restored.push({
      ...match,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    });
  }
  return restored;
}

/**
 * Query Claude Code for the models available to the signed-in account and probe each model's
 * context window. Pi's catalog describes the API; through Claude Code some models get a
 * smaller window.
 */
async function discoverAccountModels(
  query: AgentQuery,
  baseline: readonly SubscriptionModel[],
  setAccount: (account: AccountInfo) => void,
): Promise<SubscriptionModel[]> {
  const { account, models: reported } = await query.initializationResult();
  setAccount(account);
  const discovered = discoveredModels(reported, baseline);
  for (const model of discovered) {
    await query.setModel(model.id);
    const window = (await query.getContextUsage({ detail: "summary" })).rawMaxTokens;
    if (window > 0) model.contextWindow = window;
  }
  return discovered;
}

export interface CatalogRefreshHost {
  baseline: readonly SubscriptionModel[];
  cliVersion?(signal: AbortSignal): Promise<string | undefined>;
  sdkVersion(): string | undefined;
  setModels(models: readonly SubscriptionModel[]): void;
  setAccount(account: AccountInfo): void;
  handshake<T>(signal: AbortSignal | undefined, use: (query: AgentQuery) => Promise<T>, scoped?: Record<string, string>): Promise<T>;
}

/**
 * Restore any persisted catalog and refresh from Claude Code when stale or forced.
 * Either a CLI or SDK upgrade can reveal new models.
 */
export async function refreshSubscriptionModels(context: RefreshModelsContext, host: CatalogRefreshHost): Promise<void> {
  if (context.stored) {
    const restored = restoreStoredModels(context.stored.models, host.baseline);
    if (restored.length && !(await context.publish({ update: () => { host.setModels(restored); } }))) return;
  }
  if (!context.allowNetwork || context.signal.aborted) return;
  const checkedAt = context.stored?.checkedAt;
  const cli = await host.cliVersion?.(context.signal);
  const validator = () => cli ? `${host.sdkVersion() ?? ""}/${cli}` : host.sdkVersion();
  const sameRuntime = context.stored?.etag === validator();
  if (!context.force && sameRuntime && checkedAt !== undefined && Date.now() - checkedAt < CATALOG_MAX_AGE_MS) return;
  const scoped = context.credential?.type === "api_key" ? context.credential.env : undefined;
  const models = await host.handshake(context.signal, query => discoverAccountModels(query, host.baseline, account => host.setAccount(account)), scoped);
  if (!models.length || context.signal.aborted) return;
  await context.publish({
    persist: { models, checkedAt: Date.now(), etag: validator() },
    update: () => { host.setModels(models); },
  });
}
