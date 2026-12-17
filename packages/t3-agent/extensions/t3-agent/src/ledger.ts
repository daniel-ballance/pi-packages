// The handle ledger remembers the T3 objects this session created (delegated tasks,
// schedules, watched pull requests, launched threads, preview tabs, devices). T3 tool
// results carry the identifiers only once; after compaction the model would otherwise
// lose the taskId it needs for task_cancel, or forget the tab it must close.

import {
  ENTRY_TYPE,
  forgeUrlParts,
  legacyAlias,
  receipt,
  record,
  relativeTarget,
  scopeId,
  scopedId,
  targetKey,
  type Handle,
  type HandleKind,
  type ReceiptScope,
  type Target,
} from "./receipt.ts";

export { ENTRY_TYPE, scopedId, type Handle, type HandleKind, type ReceiptScope } from "./receipt.ts";
export { observe, observationTarget, observeScope, resultPayload, trackRunTab } from "./observe.ts";

const MAX_LINES = 24;
const MAX_THREADS = 5;

// Replay-only provenance, never part of a saved receipt.
type ListedHandle = Handle & { unconfirmedIn?: string };

export class Ledger {
  private readonly handles = new Map<string, ListedHandle>();

  apply(update: Handle, unconfirmedIn?: string): void {
    const key = `${update.kind}:${scopedId(update)}`;
    if (update.kind === "pr" && !update.id.startsWith("legacy:")) {
      const dropAlias = (id: string) => this.handles.delete(`pr:${scopedId({ ...update, id })}`);
      const at = update.id.indexOf("@");
      if (at >= 0) { // Structured self-hosted key: repo#number@host.
        dropAlias(legacyAlias(update.id));
        dropAlias(update.id.slice(0, at));
      } else {
        const parts = forgeUrlParts(update.id);
        if (parts) dropAlias(`${parts[1]}#${parts[2]}`); // The receipt already canonicalized the repository.
      }
    }
    const previous = this.handles.get(key);
    // Re-insert open receipts so iteration order is most recent last. Closed IDs need no cache.
    this.handles.delete(key);
    if (update.open) this.handles.set(key, { ...previous, ...update, unconfirmedIn });
  }

  clear(): void {
    this.handles.clear();
  }

  open(kind?: HandleKind, target?: Target): ListedHandle[] {
    const key = targetKey(target);
    return [...this.handles.values()].filter(h => (kind === undefined || h.kind === kind) && targetKey(h.target) === key);
  }

  /** Drop matching handles locally; the caller persists just their closing receipts. */
  forget(target: string): Handle[] {
    const closing = [...this.handles.values()].filter(handle => target === "all" || scopedId(handle) === target)
      .map(({ kind, id, hostId, target }) => ({ kind, id, ...(hostId && { hostId }), ...(target && { target }), open: false }));
    for (const update of closing) this.apply(update);
    return closing;
  }

  /** Compact text for the system prompt, or undefined when nothing is open. */
  render(): string | undefined {
    const open = this.open();
    const threads = this.open("thread").slice(-MAX_THREADS);
    const shown = [...open.filter(handle => handle.kind !== "thread"), ...threads].slice(0, MAX_LINES).map(handleLine);
    const omitted = open.length - shown.length;
    if (omitted) shown.push(`- … ${omitted} more; run /t3-agent ledger`);
    if (this.handles.size > open.length) shown.push(`- ${this.handles.size - open.length} in other targets; run /t3-agent ledger`);
    return shown.join("\n") || undefined;
  }

  /** Human listing: page the output, not the underlying set of handles. */
  pages(): string[] {
    const open = [...this.handles.values()];
    const pages: string[] = [];
    for (let i = 0; i < open.length; i += MAX_LINES) {
      const header = open.length > MAX_LINES ? `T3 handles (${1 + i / MAX_LINES}/${Math.ceil(open.length / MAX_LINES)})\n` : "";
      pages.push(header + open.slice(i, i + MAX_LINES).map(h => handleLine(h) + (h.target ? ` [${scopedId(h)}]` : "")).join("\n"));
    }
    return pages;
  }
}

function handleLine(handle: ListedHandle): string {
  return describeHandle(handle) + (handle.unconfirmedIn ? ` (recorded in ${handle.unconfirmedIn}; not yet confirmed)` : "");
}

function describeHandle(handle: Handle): string {
  const { kind, explicitTitle, id, status, link, hostId } = handle;
  const label = explicitTitle ? ` "${explicitTitle}"` : "";
  const state = status ? `, status ${status}` : "";
  switch (kind) {
    case "delegate": return `- delegate${label} taskId=${id}${state}${link ? ` link ${link}` : ""}`;
    case "schedule": return `- schedule${label} scheduledTaskId=${id}${state}`;
    case "pr": return `- watching PR ${id}`;
    case "preview": return `- preview tab tabId=${id}`;
    case "device": return `- device deviceId=${id}${hostId ? ` on hostId=${hostId}` : ""}`;
    case "thread": return `- thread${label} ${link ?? id}`;
  }
}

/** Rebuild from the custom entries on the current branch. */
export function rebuild(ledger: Ledger, entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>, scope?: ReceiptScope, allowLegacy = true): void {
  ledger.clear();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
    const data = record(entry.data);
    if (!data) continue;
    const update = receipt(data);
    if (!update) continue;
    if (data.version === undefined && data.scope === undefined) {
      if (allowLegacy && data.target === undefined) ledger.apply(update);
      continue;
    }
    const saved = record(data.scope);
    if (data.version !== 1 || !scope || saved?.sessionId !== scope.sessionId) continue;
    if (data.target !== undefined) {
      const raw = record(data.target);
      if (!raw || (raw.threadId === undefined && raw.environmentId === undefined)) continue;
      const target = relativeTarget(scope, raw);
      if (target === false) continue;
      if (target) update.target = target;
    }
    const fields = ["threadId", "environmentId"] as const;
    if (fields.some(k => saved[k] !== undefined && (!scopeId(saved[k]) || (scope[k] !== undefined && saved[k] !== scope[k])))) continue;
    const unconfirmed = fields.some(k => saved[k] !== undefined && scope[k] === undefined);
    const recordedIn = [saved.threadId && `thread ${saved.threadId}`, saved.environmentId && `environment ${saved.environmentId}`];
    ledger.apply(update, unconfirmed ? recordedIn.filter(Boolean).join(", ") : undefined);
  }
}
