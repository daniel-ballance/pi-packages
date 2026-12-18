import type { Ledger } from "./ledger.ts";
import {
  forgeKey,
  keyFromForgeUrl,
  legacyAlias,
  receipt,
  record,
  relativeTarget,
  repoNumber,
  safeId,
  scopeId,
  TERMINAL,
  text,
  type Handle,
  type Json,
  type ReceiptScope,
  type Target,
} from "./receipt.ts";

/** These results identify the caller. Child links, schedule destinations and remote catalogs do not. */
export function observeScope(scope: ReceiptScope, tool: string, input: Json, result?: Json): ReceiptScope {
  if (!result || input.environmentId !== undefined) return scope;
  const thread = tool === "orchestrator_capabilities" ? result.parentThreadId : tool === "t3_thread_list" ? result.currentThreadId : undefined;
  const threadId = scopeId(thread);
  const environmentId = (tool === "t3_environment_read" || tool === "t3_environment_links") ? safeId(result.environmentId) : undefined;
  if (threadId && threadId !== scope.threadId) return { ...scope, threadId };
  if (environmentId && environmentId !== scope.environmentId) return { ...scope, environmentId };
  return scope;
}

/**
 * A PR watch belongs to its target thread. A delegate taskId belongs to its parent,
 * not the child it launched. Its nested target selects where that child runs.
 */
export function observationTarget(scope: ReceiptScope, tool: string, input: Json): Target | undefined | false {
  const pr = ["watch_pull_request", "unwatch_pull_request", "list_thread_pull_requests"].includes(tool);
  return relativeTarget(scope, { environmentId: input.environmentId, threadId: pr ? input.threadId : undefined });
}

/** Parse a JSON object from text, returning undefined when the text is not JSON. */
function parseJsonObject(raw: string): Json | undefined {
  try {
    return record(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** T3 returns its result as JSON text; prefer structured content when a newer bridge supplies it. */
export function resultPayload(content: ReadonlyArray<{ type: string; text?: string }>, structured?: unknown): Json | undefined {
  const outer = record(structured);
  const inner = record(outer?.structuredContent) ?? (outer && !("content" in outer) ? outer : undefined);
  if (inner) return inner;
  for (const part of content) {
    if (part.type !== "text" || !part.text?.trimStart().startsWith("{")) continue;
    const parsed = parseJsonObject(part.text);
    if (parsed) return parsed;
  }
  return undefined;
}

function previewId(result?: Json): string | undefined {
  const tab = record(result?.tab);
  return safeId(result?.tabId ?? tab?.tabId ?? tab?.id);
}

/** Current bridges reuse by default and do not always return a reused flag. */
function isFreshPreviewOpen(input: Json, result?: Json): boolean {
  return !input.tabId && (result?.reused === false || (result?.reused === undefined && input.reuseExistingTab === false));
}

function isUnownedTab(control: Json | undefined): boolean {
  return control?.ownedByCaller === false || control?.owner === "human" || control?.owner === "unclaimed";
}

/**
 * Run-local provenance, never inferred from a replayed handle or a tab URL.
 * Status can also report a takeover of another tab, not just the current one.
 */
export function trackRunTab(opened: Set<string>, tool: string, input: Json, result?: Json): void {
  if (tool === "t3_preview_close") {
    if (typeof input.tabId === "string") opened.delete(input.tabId);
    return;
  }
  if (!tool.startsWith("preview_")) return;
  const id = previewId(result);
  const control = record(result?.control);
  const owned = control?.ownedByCaller === true && (control.owner === undefined || control.owner === "agent");
  if (id && tool === "preview_open" && result?.available !== false && owned && isFreshPreviewOpen(input, result)) {
    opened.add(id);
  }
  if (id && isUnownedTab(control)) opened.delete(id);
  for (const entry of Array.isArray(result?.tabs) ? result.tabs : []) {
    const tab = record(entry);
    if (typeof tab?.tabId === "string" && isUnownedTab(tab)) opened.delete(tab.tabId);
  }
}

function prKey(input: Json, result?: Json): string | undefined {
  const host = result?.host ?? input.host;
  if (host !== undefined) return forgeKey(host, result?.repository ?? input.repository, result?.number ?? input.number);
  const url = text(result?.url) ?? text(input.url);
  return url && keyFromForgeUrl(url);
}

/**
 * Observe delegated task lifecycle tools.
 * For `t3_thread_send`, only a send that started a fresh child task returns a taskId.
 */
function observeDelegate(tool: string, input: Json, result?: Json): Json[] {
  if (tool === "task_cancel") {
    const id = result?.taskId ?? input.taskId;
    const status = result?.status;
    if (status === "cancel_requested") return [{ kind: "delegate", id, open: true, status: "cancelling" }];
    return TERMINAL.some(state => state === status) ? [{ kind: "delegate", id, open: false, status }] : [];
  }
  const id = result?.taskId ?? (tool === "task_status" ? input.taskId : undefined);
  if (!id || !result) return [];
  const delivered = result.workState === "result_available" && TERMINAL.some(state => state === result.status);
  return [{
    kind: "delegate",
    id,
    open: !delivered,
    explicitTitle: tool === "delegate_task" ? input.title : undefined,
    link: result.link,
    status: delivered ? result.status : result.workState ?? result.status,
  }];
}

/**
 * Observe scheduled task mutations and project-filtered listings.
 * Lists are project-filtered, so absence alone does not establish deletion.
 */
function observeSchedule(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Json[] {
  if (tool === "delete_scheduled_task") {
    const id = result?.scheduledTaskId ?? input.scheduledTaskId;
    return result?.deleted === true ? [{ kind: "schedule", id, status: "deleted", open: false }] : [];
  }
  if (tool === "list_scheduled_tasks") {
    const tasks = result?.tasks;
    if (!Array.isArray(tasks)) return [];
    return (ledger?.open("schedule", target) ?? []).flatMap(h => {
      const task = record(tasks.find(t => record(t)?.scheduledTaskId === h.id));
      if (typeof task?.enabled !== "boolean") return [];
      const status = task.enabled ? "enabled" : "paused";
      return h.status === status ? [] : [{ kind: h.kind, id: h.id, open: true, status }];
    });
  }
  const id = text(result?.scheduledTaskId) ?? text(input.scheduledTaskId);
  if (!id) return [];
  const enabled = (result?.enabled ?? input.enabled) !== false;
  return [{ kind: "schedule", id, explicitTitle: input.title, open: true, status: enabled ? "enabled" : "paused" }];
}

function observePullRequests(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Json[] {
  if (tool !== "list_thread_pull_requests") {
    const id = prKey(input, result);
    const open = result?.watching;
    return id && typeof open === "boolean" ? [{ kind: "pr", id, status: open ? "watching" : "unwatched", open }] : [];
  }
  const prs = result?.pullRequests;
  if (!Array.isArray(prs)) return [];
  const watching = new Map<string, boolean>();
  const hostless = new Set<string>();
  for (const entry of prs) {
    const pr = record(entry);
    const repoNum = repoNumber(pr?.repository, pr?.number);
    const id = pr && repoNum ? forgeKey(pr.host, pr.repository, pr.number) : undefined;
    if (!pr || !id || !repoNum || typeof pr.watching !== "boolean") return [];
    watching.set(id, pr.watching);
    if (id.includes("@")) watching.set(legacyAlias(id), pr.watching);
    if (pr.watching) hostless.add(repoNum);
  }
  const complete = input.cursor === undefined && input.states === undefined && result?.nextCursor === null;
  return (ledger?.open("pr", target) ?? [])
    .filter(h => watching.has(h.id) ? !watching.get(h.id) : complete && !hostless.has(h.id))
    .map(h => ({ kind: h.kind, id: h.id, open: false, status: "unwatched" }));
}

function observeThreads(tool: string, input: Json, result?: Json): Json[] {
  if (tool === "t3_thread_launch") {
    const id = text(result?.threadId);
    return id ? [{ kind: "thread", id, explicitTitle: input.title, link: text(result?.link), open: true }] : [];
  }
  const threads = Array.isArray(result?.threads) ? result.threads : [];
  const requests = Array.isArray(input.threads) ? input.threads : [];
  return threads.flatMap((thread, index) => {
    const value = record(thread);
    const id = text(value?.threadId) ?? text(value?.id);
    return id ? [{ kind: "thread" as const, id, explicitTitle: record(requests[index])?.title, link: text(value?.link), open: true }] : [];
  });
}

function observePreview(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Json[] {
  if (tool === "preview_open") {
    const id = result?.available !== false ? previewId(result) : undefined;
    return id ? [{ kind: "preview", id, open: true }] : [];
  }
  if (tool === "t3_preview_close") {
    const id = text(input.tabId);
    return id ? [{ kind: "preview", id, open: false }] : [];
  }
  const tabs = result?.sessions;
  if (!Array.isArray(tabs) || result?.nextCursor !== null || (input.cursor ?? 0) !== 0) return [];
  const listed = new Set<string>();
  for (const entry of tabs) {
    const id = safeId(record(entry)?.tabId);
    if (!id) return [];
    listed.add(id);
  }
  return (ledger?.open("preview", target) ?? []).filter(h => !listed.has(h.id)).map(h => ({ kind: h.kind, id: h.id, open: false }));
}

function observeDevice(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Json[] {
  const device = record(result?.device);
  const id = device?.id ?? result?.deviceId ?? input.deviceId;
  const hostId = device?.hostId ?? result?.hostId ?? input.hostId;
  if (tool === "device_open") return id ? [{ kind: "device", id, hostId, open: true }] : [];
  return (ledger?.open("device", target) ?? [])
    .filter(h => (id === undefined || h.id === id) && (hostId === undefined || h.hostId === hostId))
    .map(h => ({ kind: "device", id: h.id, hostId: h.hostId, open: false }));
}

function observations(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Json[] {
  switch (tool) {
    case "delegate_task":
    case "t3_thread_send":
    case "task_status":
    case "task_cancel":
      return observeDelegate(tool, input, result);
    case "schedule_task":
    case "update_scheduled_task":
    case "delete_scheduled_task":
    case "list_scheduled_tasks":
      return observeSchedule(tool, input, result, ledger, target);
    case "list_thread_pull_requests":
    case "watch_pull_request":
    case "unwatch_pull_request":
      return observePullRequests(tool, input, result, ledger, target);
    case "t3_thread_launch":
    case "create_threads":
      return observeThreads(tool, input, result);
    case "preview_open":
    case "t3_preview_close":
    case "t3_preview_list":
      return observePreview(tool, input, result, ledger, target);
    case "device_open":
    case "device_close":
      return observeDevice(tool, input, result, ledger, target);
    default:
      return [];
  }
}

/** Translate one successful T3 tool call into ledger updates. Pure, so it is easy to test. */
export function observe(tool: string, input: Json, result: Json | undefined, ledger?: Ledger, target?: Target): Handle[] {
  return observations(tool, input, result, ledger, target).flatMap(raw => {
    const update = receipt(raw);
    return update ? [{ ...update, ...(target && { target }) }] : [];
  });
}
