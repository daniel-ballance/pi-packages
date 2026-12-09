import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Status } from "./manager.js";
import { formatFooterStats, reportedCost } from "./usage.js";

export type CardState = "starting" | "working" | "waiting" | "failed" | "unread" | "reviewed" | "stopped";
export type Group = "attention" | "working" | "results" | "history";
export type StateRole = "accent" | "warning" | "error" | "success" | "dim";
export interface StateStyle { readonly glyph: string; readonly word: string; readonly role: StateRole; readonly group: Group }

export const STATES: { readonly [S in CardState]: StateStyle } = {
  starting: { glyph: "○", word: "starting", role: "accent", group: "working" },
  working: { glyph: "●", word: "working", role: "accent", group: "working" },
  waiting: { glyph: "?", word: "waiting", role: "warning", group: "attention" },
  failed: { glyph: "!", word: "failed", role: "error", group: "attention" },
  unread: { glyph: "*", word: "unread", role: "warning", group: "results" },
  reviewed: { glyph: "✓", word: "reviewed", role: "success", group: "history" },
  stopped: { glyph: "·", word: "stopped", role: "dim", group: "history" },
};

export type Review = "unread" | "reviewed" | "none";

interface StateFacts { readonly status: Status; readonly errored: boolean; readonly review: Review }

function deriveState({ status, errored, review }: StateFacts): CardState {
  if (status === "failed" || errored) return "failed";
  if (status === "waiting_input") return "waiting";
  if (status === "starting" || status === "working") return status;
  if (review === "unread") return "unread";
  return status === "idle" && review === "reviewed" ? "reviewed" : "stopped";
}

export interface ModelBadge {
  readonly full: string;
  readonly short: string;
  readonly effort?: string;
}
export interface Elapsed {
  readonly ms: number;
  readonly lastObserved: boolean;
}

export interface AgentCard {
  readonly kind: "agent";
  readonly id: string;
  readonly name: string;
  readonly state: CardState;
  readonly review: Review;
  readonly model?: ModelBadge;
  readonly activity: string;
  readonly elapsed?: Elapsed;
  readonly turns?: number;
  readonly cost?: number;
  readonly stats: string;
}

type Data = Record<string, unknown>;
type Request = { readonly title?: unknown; readonly method?: unknown };
interface AgentFacts {
  readonly id: unknown;
  readonly name: unknown;
  readonly status: Status;
  readonly error?: unknown;
  readonly review: Review;
  readonly model?: unknown;
  readonly thinking?: unknown;
  readonly activity?: unknown;
  readonly requests: readonly Request[];
  readonly outcome?: string;
  readonly elapsed?: Elapsed;
  readonly usage?: unknown;
}

const STATUSES: ReadonlySet<string> = new Set<Status>(["starting", "working", "waiting_input", "idle", "stopping", "stopped", "failed"]);
const OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

export function cardsFromDetails(items: readonly unknown[], shape: "summary" | "read"): AgentCard[] {
  return items.flatMap(raw => {
    const item = object(raw);
    if (!item || !isStatus(item.status)) return [];
    const assignment = object(item.assignment), resultReview = object(item.resultReview);
    const review: Review = shape === "read"
      ? resultReview?.status === "unreviewed" ? "unread" : resultReview?.status === "reviewed" ? "reviewed" : "none"
      : count(item.unread) || resultReview?.status === "unreviewed" ? "unread" : resultReview?.status === "reviewed" ? "reviewed" : "none";
    return [agentCard({
      id: item.id, name: item.name,
      status: item.status, error: item.error, review, model: item.model, thinking: item.thinking,
      activity: item.activity, requests: array(item.uiRequests).map(object).filter((request): request is Data => !!request),
      outcome: outcomeOf(assignment, item.aborted), elapsed: elapsedOf(assignment, item), usage: item.usage,
    })];
  });
}

function agentCard(facts: AgentFacts): AgentCard {
  const state = deriveState({ status: facts.status, errored: !!inline(facts.error), review: facts.review });
  const model = inline(facts.model);
  const usage = object(facts.usage);
  return {
    kind: "agent", id: inline(facts.id), name: fit(inline(facts.name).toLowerCase(), 120) || inline(facts.id) || "subagent",
    state, review: facts.review,
    model: model ? { full: model, short: shortModel(model), effort: inline(facts.thinking) || undefined } : undefined,
    activity: activityOf(state, facts), elapsed: facts.elapsed,
    turns: count(usage?.assistantMessages), cost: reportedCost(usage), stats: formatFooterStats(usage),
  };
}

function activityOf(state: CardState, facts: AgentFacts): string {
  const text = (() => {
    switch (state) {
      case "starting": case "working": return facts.activity;
      case "waiting": {
        const [first, ...more] = facts.requests;
        if (!first) return facts.activity;
        return `needs input: ${inline(first.title) || inline(first.method) || "request"}${more.length ? ` (+${more.length} more)` : ""}`;
      }
      case "failed": return firstLine(facts.error) || facts.activity;
      default: return facts.status === "stopping" ? "stopping" : facts.outcome;
    }
  })();
  const line = fit(inline(text), 160);
  return line.toLowerCase() === STATES[state].word ? "" : line;
}

function outcomeOf(assignment: { status?: unknown } | undefined, aborted: unknown): string | undefined {
  if (aborted === true) return "cancelled";
  return typeof assignment?.status === "string" && OUTCOMES.has(assignment.status) ? assignment.status : undefined;
}

function elapsedOf(assignment: { at?: unknown; status?: unknown; finishedAt?: unknown } | undefined,
  record: { startedAt?: unknown; createdAt?: unknown; updatedAt?: unknown }, clock?: number): Elapsed | undefined {
  const settled = !!assignment && assignment.status !== "running";
  const end = settled ? time(assignment.finishedAt ?? record.updatedAt) : clock ?? time(record.updatedAt);
  const ms = end - time(assignment?.at ?? record.startedAt ?? record.createdAt);
  return Number.isFinite(ms) ? { ms: Math.max(0, ms), lastObserved: settled && !assignment.finishedAt } : undefined;
}

const MODEL_SUFFIXES = { release: /-(?:next|latest|preview)$/, date: /-\d{8}$/, activeParams: /-[wa]\d+b$/i };
function shortModel(full: string): string {
  let id = full.slice(full.lastIndexOf("/") + 1).replace(/^claude-/, "");
  for (let changed = true; changed;) {
    changed = false;
    for (const suffix of Object.values(MODEL_SUFFIXES)) if (suffix.test(id)) { id = id.replace(suffix, ""); changed = true; }
  }
  return fit(id || full, 24);
}

export type Role = "text" | "dim" | "muted" | "accent" | "success" | "warning" | "error";
export interface Span { readonly text: string; readonly role: Role; readonly bold?: true }
export interface Line { readonly text: string; readonly spans: readonly Span[] }

const MIN_NAME = 8;
const MIN_HEAD = 12;

export function cardLines(card: AgentCard, columns: number): Line[] {
  const style = STATES[card.state];
  const fixed = visibleWidth(`${style.glyph}  ${style.word}`);
  const { name, badge } = nameAndBadge(card.name, card.model ? badgeText(card.model, " · ") : "", columns - fixed, 2);
  const first = line([
    { text: style.glyph, role: style.role }, { text: " ", role: "text" }, { text: name, role: "text", bold: true },
    { text: " ", role: "text" }, { text: style.word, role: style.role },
    ...(badge ? [{ text: " ".repeat(columns - fixed - visibleWidth(name) - visibleWidth(badge)), role: "text" }, { text: badge, role: "muted" }] as const : []),
  ], columns);

  const lead = "↳ ";
  const metrics = [card.elapsed ? duration(card.elapsed.ms) : "", turnsText(card.turns), moneyText(card.cost)].filter(Boolean);
  let head = card.activity;
  if (!head && !metrics.length) return [first];
  const reserved = () => metrics.length ? visibleWidth(metrics.join(" · ")) + (head ? 3 : 0) : 0;
  if (visibleWidth(lead) + visibleWidth(head) + reserved() > columns) {
    while (metrics.length > 1 && columns - visibleWidth(lead) - reserved() < MIN_HEAD) metrics.shift();
    head = fit(head, Math.max(1, columns - visibleWidth(lead) - reserved()));
  }
  return [first, line([{ text: lead + [head, ...metrics].filter(Boolean).join(" · "), role: "dim" }], columns)];
}

export function listingLine(card: AgentCard): Line {
  const style = STATES[card.state];
  const usage = card.stats ? card.cost === undefined ? `${card.stats} · cost unknown` : card.stats : moneyText(card.cost) || "cost unknown";
  return line([{ text: [`${style.glyph} ${card.name} (${card.id})`, style.word,
    card.model ? `${card.model.full}:${card.model.effort ?? "unknown"}` : "no model", card.activity,
    card.elapsed ? duration(card.elapsed.ms) : "", turnsText(card.turns) || "turns unknown", usage].filter(Boolean).join(" · "), role: "text" }]);
}

export function paint(theme: Pick<Theme, "fg" | "bold">, spans: readonly Span[], highlight?: Role): string {
  return spans.map(span => {
    const styled = theme.fg(highlight && (span.role === "text" || span.role === "dim") ? highlight : span.role, plain(span.text).replace(/\n/g, " "));
    return span.bold ? theme.bold(styled) : styled;
  }).join("");
}

export function duration(ms: number): string {
  if (!Number.isFinite(ms)) return "unknown";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

export const plain = (value: unknown): string => typeof value === "string"
  ? stripVTControlCharacters(value).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") : "";
export const inline = (value: unknown): string => plain(value).replace(/\s+/g, " ").trim();

function line(spans: readonly Span[], columns = Infinity): Line {
  const kept: Span[] = [];
  let used = 0;
  for (const span of spans) {
    if (!span.text) continue;
    const width = visibleWidth(span.text);
    if (used + width > columns) {
      const text = fit(span.text, columns - used);
      if (text) kept.push({ ...span, text });
      break;
    }
    kept.push(span);
    used += width;
  }
  return { text: kept.map(span => span.text).join(""), spans: kept };
}

function nameAndBadge(name: string, badge: string, budget: number, gap: number): { name: string; badge: string } {
  const beside = badge ? visibleWidth(badge) + gap : 0;
  if (visibleWidth(name) + beside <= budget) return { name, badge };
  if (budget - beside >= Math.min(MIN_NAME, visibleWidth(name))) return { name: fit(name, budget - beside), badge };
  return { name: fit(name, budget), badge: "" };
}

// pi-tui wraps its ellipsis in SGR resets; spans stay plain text.
function fit(text: string, columns: number): string {
  return columns <= 0 ? "" : stripVTControlCharacters(truncateToWidth(text, columns, "…")).replace(/\s+…$/, "…");
}

const badgeText = (model: ModelBadge, joiner: string) => model.effort ? `${model.short}${joiner}${model.effort}` : model.short;
const turnsText = (turns?: number) => turns === undefined ? "" : `${turns} ${turns === 1 ? "turn" : "turns"}`;
const moneyText = (cost?: number) => cost === undefined ? "" : `$${cost.toFixed(3)}`;
const firstLine = (value: unknown) => plain(value).split("\n").map(part => part.trim()).find(Boolean) ?? "";
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;
const isStatus = (value: unknown): value is Status => typeof value === "string" && STATUSES.has(value);
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
