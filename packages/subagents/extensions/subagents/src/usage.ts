import type { AgentRecord } from "./agent-registry.js";
import type { RpcChild } from "./rpc.js";

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export function reportedCost(usage: unknown): number | undefined {
  return nonNegative(recordOf(usage)?.cost);
}

/** Compact token count, matching Pi's footer. */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/**
 * Bottom-left Pi footer stats. Zero token and cost parts are omitted, as in
 * the footer. Missing fields are omitted rather than shown as zero. `(sub)`
 * is not included: session stats do not report subscription billing.
 */
export function formatFooterStats(usage: unknown): string {
  const record = recordOf(usage);
  if (!record) return "";
  const tokens = recordOf(record.tokens);
  const parts: string[] = [];
  const input = tokens ? nonNegative(tokens.input) : undefined;
  const output = tokens ? nonNegative(tokens.output) : undefined;
  const cacheRead = tokens ? nonNegative(tokens.cacheRead) : undefined;
  const cacheWrite = tokens ? nonNegative(tokens.cacheWrite) : undefined;
  if (input) parts.push(`↑${formatTokens(input)}`);
  if (output) parts.push(`↓${formatTokens(output)}`);
  if (cacheRead) parts.push(`R${formatTokens(cacheRead)}`);
  if (cacheWrite) parts.push(`W${formatTokens(cacheWrite)}`);
  const cacheHit = nonNegative(record.cacheHitRate);
  if ((cacheRead || cacheWrite) && cacheHit !== undefined) parts.push(`CH${cacheHit.toFixed(1)}%`);
  const cost = reportedCost(usage);
  if (cost) parts.push(`$${cost.toFixed(3)}`);
  const context = recordOf(record.contextUsage);
  const contextWindow = context ? nonNegative(context.contextWindow) : undefined;
  if (context && contextWindow) {
    const percent = context.percent;
    let percentLabel: string | undefined;
    if (percent === null || percent === undefined) percentLabel = "?";
    else {
      const value = nonNegative(percent);
      if (value !== undefined) percentLabel = `${value.toFixed(1)}%`;
    }
    if (percentLabel) parts.push(`${percentLabel}/${formatTokens(contextWindow)}${record.autoCompaction === true ? " (auto)" : ""}`);
  }
  return parts.join(" ");
}

/** Keep footer-only fields when a session-stats snapshot replaces usage. */
export function retainFooterExtras(previous: unknown, stats: unknown): unknown {
  if (!stats || typeof stats !== "object") return stats;
  const prev = recordOf(previous);
  const extras: { cacheHitRate?: number; autoCompaction?: boolean } = {};
  const rate = nonNegative(prev?.cacheHitRate);
  if (rate !== undefined) extras.cacheHitRate = rate;
  if (typeof prev?.autoCompaction === "boolean") extras.autoCompaction = prev.autoCompaction;
  return { ...stats, ...extras };
}

/** Latest prompt cache-hit rate, using the same inputs as the footer. */
export function noteAssistantCacheHit(usage: unknown, message: unknown): unknown {
  const measured = recordOf(recordOf(message)?.usage);
  if (!measured) return usage;
  const input = nonNegative(measured.input);
  const cacheRead = nonNegative(measured.cacheRead);
  const cacheWrite = nonNegative(measured.cacheWrite);
  if (input === undefined || cacheRead === undefined || cacheWrite === undefined) return usage;
  const current = { ...(recordOf(usage) ?? {}) };
  const prompt = input + cacheRead + cacheWrite;
  if (prompt <= 0) {
    delete current.cacheHitRate;
    return current;
  }
  return { ...current, cacheHitRate: (cacheRead / prompt) * 100 };
}

export function noteAutoCompaction(usage: unknown, enabled: unknown): unknown {
  if (typeof enabled !== "boolean") return usage;
  return { ...(recordOf(usage) ?? {}), autoCompaction: enabled };
}

/** Each entry contains its child's latest cumulative session snapshot. */
export function summarizeAgents(records: readonly { status: string; pid?: number; usage?: unknown; unread?: number }[]) {
  return {
    tracked: records.length,
    live: records.filter(r => r.pid !== undefined).length,
    active: records.filter(r => ["starting", "working", "waiting_input"].includes(r.status)).length,
    reportedCost: records.reduce((sum, r) => sum + (reportedCost(r.usage) ?? 0), 0),
    missingCost: records.filter(r => reportedCost(r.usage) === undefined).length,
    unreadReports: records.reduce((sum, r) => sum + (r.unread ?? 0), 0),
  };
}

export interface ChildUsageReport {
  childId: string;
  childName: string;
  provider: string;
  model: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  };
}

export class ChildUsage {
  private reportedUsageKeys = new Set<string>();
  private usageRevision = new Map<string, number>();

  constructor(
    private readonly children: ReadonlyMap<string, RpcChild>,
    private readonly current: () => boolean,
    private readonly changed: () => void,
    private readonly onUsage?: (report: ChildUsageReport) => void,
  ) {}

  /** Accounting errors must never disrupt child event processing. */
  report(record: AgentRecord, provider: unknown, model: unknown, usage: unknown, sourceKey: string) {
    if (!this.onUsage || typeof provider !== "string" || !provider || typeof model !== "string" || !model) return;
    const u = recordOf(usage);
    if (!u) return;
    const input = typeof u.input === "number" && Number.isFinite(u.input) ? u.input : 0;
    const output = typeof u.output === "number" && Number.isFinite(u.output) ? u.output : 0;
    const cacheRead = typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
    const cacheWrite = typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
    const totalTokens = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens)
      ? u.totalTokens : input + output + cacheRead + cacheWrite;
    const rawCost = recordOf(u.cost) ?? {};
    const cost = {
      input: typeof rawCost.input === "number" && Number.isFinite(rawCost.input) ? rawCost.input : 0,
      output: typeof rawCost.output === "number" && Number.isFinite(rawCost.output) ? rawCost.output : 0,
      cacheRead: typeof rawCost.cacheRead === "number" && Number.isFinite(rawCost.cacheRead) ? rawCost.cacheRead : 0,
      cacheWrite: typeof rawCost.cacheWrite === "number" && Number.isFinite(rawCost.cacheWrite) ? rawCost.cacheWrite : 0,
      total: typeof rawCost.total === "number" && Number.isFinite(rawCost.total) ? rawCost.total : 0,
    };
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && cost.total === 0) return;
    const key = `${record.id}:${sourceKey}`;
    if (this.reportedUsageKeys.has(key)) return;
    this.reportedUsageKeys.add(key);
    try {
      this.onUsage({
        childId: record.id, childName: record.name, provider, model,
        usage: { input, output, cacheRead, cacheWrite, totalTokens, cost },
      });
    } catch {}
  }

  /** Keep the last known cumulative snapshot when a refresh fails. */
  async refresh(record: AgentRecord, timeout = 1000) {
    const child = this.children.get(record.id);
    if (!child) return;
    const revision = (this.usageRevision.get(record.id) ?? 0) + 1;
    this.usageRevision.set(record.id, revision);
    try {
      const stats = await child.request({ type: "get_session_stats" }, timeout);
      if (!this.current() || this.children.get(record.id) !== child || this.usageRevision.get(record.id) !== revision) return;
      record.usage = retainFooterExtras(record.usage, stats);
      this.changed();
    } catch {}
  }
}
