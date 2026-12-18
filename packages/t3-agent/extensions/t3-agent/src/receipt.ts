import { createHash } from "node:crypto";

const KINDS = ["delegate", "schedule", "pr", "thread", "preview", "device"] as const;
export type HandleKind = (typeof KINDS)[number];

export const TERMINAL = ["completed", "failed", "cancelled", "canceled", "interrupted", "stopped"] as const;
const STATES = [...TERMINAL, "queued", "starting", "running", "waiting", "working", "waiting_for_children",
  "result_available", "cancelling", "enabled", "paused", "deleted", "watching", "unwatched"] as const;
type State = (typeof STATES)[number];

export interface Handle {
  kind: HandleKind;
  id: string;
  target?: Target;
  /** Part of a device's identity. */
  hostId?: string;
  /** Old `title` fields could contain prompt text; never replay them. */
  explicitTitle?: string;
  link?: string;
  status?: State;
  open: boolean;
}

export interface Target { threadId?: string; environmentId?: string }
export interface ReceiptScope extends Target { sessionId: string }

export const ENTRY_TYPE = "t3-agent.handle";

export type Json = Record<string, unknown>;

export const record = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;

export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** IDs must survive verbatim for later tool calls. Reject unsafe or overlong IDs rather than truncate. */
export const safeId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w][\w.:-]{0,255}$/.test(value) ? value : undefined;

/** T3 uses encodeURIComponent on the command id inside the delegated node id. */
function taskId(value: string): string | undefined {
  return value.length <= 256 && /^node:delegated-task:(?:[\w.!~*'()-]|%[\da-fA-F]{2})+$/.test(value) ? value : safeId(value);
}

/** Drop URL-like titles rather than copying even part of a credential or webhook path. */
function safeTitle(value: unknown): string | undefined {
  const line = text(value)?.split(/[\r\n]/, 1)[0];
  if (!line || /[\/\\?@#=]/.test(line)) return undefined;
  const clean = line.replace(/[^\p{L}\p{M}\p{N} .,:'()-]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean.length > 70 ? `${clean.slice(0, 69)}…` : clean || undefined;
}

/** T3 returns bare URLs, autolinks and Markdown links. Never retain the supplied label. */
function threadLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  const href = value.match(/^\[[^\n]*\]\((.+)\)$/)?.[1] ?? value;
  const url = URL.parse(href.replace(/^<(.+)>$/, "$1"));
  if (!url || url.pathname.length > 480) return undefined;
  if (url.protocol === "t3-thread:" && !url.port) {
    const path = url.hostname === "v1" ? /^\/[\w.%:-]+$/ : url.hostname === "v2" ? /^\/[\w.%:-]+\/[\w.%:-]+$/ : undefined;
    if (path?.test(url.pathname)) return `<t3-thread://${url.hostname}${url.pathname}>`;
  }
  if (url.origin === "https://app.t3.codes" && /^\/threads\/[\w%-]+\/[\w%-]+$/.test(url.pathname)) return url.origin + url.pathname;
  return undefined;
}

const forgeRoutes = new Map([
  ["github.com", "pull"], ["gitlab.com", "-/merge_requests"], ["bitbucket.org", "pull-requests"],
  ["codeberg.org", "pulls"], ["dev.azure.com", "pullrequest"],
]);

export function repoNumber(repository: unknown, number: unknown): string | undefined {
  if (typeof repository !== "string" || repository.length > 256 || !/^(?:[\w.-]+\/)+[\w.-]+$/.test(repository) ||
    repository.split("/").some(part => part === "." || part === "..") ||
    typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return undefined;
  return `${repository.toLowerCase()}#${number}`;
}

/**
 * Canonical PR identifier: verified web URL for known forges, or `repo#number@host`
 * for a reported self-hosted target (not a verified web link).
 */
export function forgeKey(host: unknown, repository: unknown, number: unknown): string | undefined {
  if (typeof host !== "string" || host.length > 253 || !/^[\w-]+(?:\.[\w-]+)*(?::\d{1,5})?$/.test(host) ||
    typeof repository !== "string" || !repoNumber(repository, number)) return undefined;
  const authority = host.toLowerCase(), repo = repository.toLowerCase();
  const route = forgeRoutes.get(authority);
  if (!route) return `${repo}#${number}@${authority}`;
  if (authority === "dev.azure.com" ? !/\/_git\/[\w.-]+$/.test(repo) : authority !== "gitlab.com" && repo.split("/").length !== 2) return undefined;
  return `https://${authority}/${repo}/${route}/${number}`;
}

export function forgeUrlParts(value: string): [host: string, repository: string, number: number] | undefined {
  if (value.length > 2048) return undefined;
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || !forgeRoutes.has(url.host)) return undefined;
  const match = /^\/(.+?)\/(pull|pulls|pull-requests|-\/merge_requests|pullrequest)\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
  return match && match[2] === forgeRoutes.get(url.host) ? [url.host, match[1], Number(match[3])] : undefined;
}

export function keyFromForgeUrl(value: string): string | undefined {
  const parts = forgeUrlParts(value);
  return parts && forgeKey(...parts);
}

/**
 * The old URL-only writer could mistake a callback path for a repository. Match a later
 * structured result by digest without copying that path into another prompt or entry.
 */
export function legacyAlias(key: string): string {
  return `legacy:${createHash("sha256").update(key).digest("hex").slice(0, 24)}${key.slice(key.indexOf("#"))}`;
}

/** Old entries stored canonical HTTPS links, without userinfo, suffix, query or fragment. */
function legacyPrUrlId(value: string): string | undefined {
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || forgeRoutes.has(url.host) || url.origin + url.pathname !== value) return undefined;
  const match = /^\/(.+?)\/(?:pull|pulls|pull-requests|-\/merge_requests|pullrequest)\/([1-9]\d*)$/.exec(url.pathname);
  const key = match && forgeKey(url.host, match[1], Number(match[2]));
  return key ? legacyAlias(key) : undefined;
}

function prId(value: string, oldWatch: boolean): string | undefined {
  if (value.length > 2048) return undefined;
  const scoped = /^([\w./-]+)#([1-9]\d*)(?:@([\w.:-]+))?$/.exec(value);
  if (scoped) return scoped[3] ? forgeKey(scoped[3], scoped[1], Number(scoped[2])) : repoNumber(scoped[1], Number(scoped[2]));
  if (/^legacy:[a-f\d]{24}#[1-9]\d{0,15}@[\w.:-]{1,253}$/.test(value)) return value;
  const known = keyFromForgeUrl(value);
  return known || !oldWatch ? known : legacyPrUrlId(value);
}

/**
 * The same allowlist gates live writes and replay of untrusted, older session entries.
 * Older receipts confused pausing a schedule with deleting it, so paused schedules stay open.
 */
export function receipt(data: unknown): Handle | undefined {
  const raw = record(data);
  const kind = raw ? KINDS.find(candidate => candidate === raw.kind) : undefined;
  if (!raw || !kind || typeof raw.id !== "string") return undefined;
  if (raw.open !== undefined && typeof raw.open !== "boolean") return undefined;
  const id = kind === "pr" ? prId(raw.id, raw.status === "watching" || raw.open === false) : kind === "delegate" ? taskId(raw.id) : safeId(raw.id);
  if (!id) return undefined;
  const explicitTitle = safeTitle(raw.explicitTitle);
  const link = kind === "delegate" || kind === "thread" ? threadLink(raw.link) : undefined;
  const status = STATES.find(state => state === raw.status);
  const hostId = kind === "device" ? safeId(raw.hostId) : undefined;
  if (kind === "device" && raw.hostId !== undefined && !hostId) return undefined;
  const open = kind === "schedule" && status === "paused" ? true : raw.open ?? true;
  return { kind, id, open, ...(hostId && { hostId }), ...(explicitTitle && { explicitTitle }), ...(link && { link }), ...(status && { status }) };
}

export const scopeId = (id: unknown): string | undefined =>
  typeof id === "string" && id.length <= 256 && /^(?:[\w.:-]|%[\da-fA-F]{2})+$/.test(id) ? id : undefined;

/** Undefined is the caller; false is malformed, never a fallback to the caller. */
export function relativeTarget(scope: ReceiptScope, raw: Json): Target | undefined | false {
  const env = scopeId(raw.environmentId), thread = scopeId(raw.threadId);
  if ((raw.environmentId !== undefined && !env) || (raw.threadId !== undefined && !thread)) return false;
  const environmentId = env !== scope.environmentId ? env : undefined;
  const threadId = environmentId || thread !== scope.threadId ? thread : undefined;
  return environmentId || threadId ? { ...(environmentId && { environmentId }), ...(threadId && { threadId }) } : undefined;
}

export const targetKey = (t?: Target): string =>
  [t?.environmentId && `env=${t.environmentId}`, t?.threadId && `thread=${t.threadId}`].filter(Boolean).join(",");

export const scopedId = (h: Handle): string =>
  [targetKey(h.target), h.hostId, h.id].filter(Boolean).join("/");
