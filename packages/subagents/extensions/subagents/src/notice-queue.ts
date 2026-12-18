import type { AgentRecord } from "./agent-registry.js";
import { reportPage, type ReadArgs } from "./read-page.js";

export interface Notice { id: string; name: string; kind: string; text: string; cursor: number; key: string; requestId?: string; assignmentId?: string; fullLength?: number; readFull?: ReadArgs }

/** Durable pending notifications and the cursors already observed by the parent. */
export class NoticeQueue {
  private notices = new Map<string, Notice>();
  constructor(protected readonly options: {
    directory: string;
    lookup: (id: string) => AgentRecord | undefined;
    mayAnnounce: (id: string, kind: string) => boolean;
    persist: (...changed: AgentRecord[]) => void;
    notify: (notice: Notice) => void;
  }) {}
  protected get(id: string) {
    const record = this.options.lookup(id);
    if (!record) throw new Error(`Unknown subagent: ${id}`);
    return record;
  }

  /** Restore only persisted notices. Reconstructing notices from history could deliver them twice. */
  restoreNotices(notices: Notice[]) {
    for (const notice of notices) {
      const record = this.options.lookup(notice.id);
      if (record && notice.kind !== "input_requested" && !record.observedCursors?.includes(notice.cursor)) {
        this.notices.set(notice.key, notice);
      }
    }
  }
  savedNotices() { return [...this.notices.values()]; }
  dismissRoutine(record: AgentRecord) {
    this.observe(record, this.savedNotices().filter(n => n.id === record.id).map(n => n.cursor));
    this.options.persist(record);
  }

  announce(record: AgentRecord, kind: string, text: string, cursor = record.cursor, requestId?: string) {
    if (!this.options.mayAnnounce(record.id, kind) || record.observedCursors?.includes(cursor)) return;
    const key = `${record.id}:${cursor}:${kind}`;
    if (this.notices.has(key)) return;
    const saved = record.savedReports?.find(r => r.updateCursor === cursor);
    const fullLength = saved?.fullLength ?? text.length;
    const notice = { id: record.id, name: record.name, kind, text: text.slice(0, 4000), cursor, key, requestId,
      ...(fullLength > 600 && (saved || record.updates.some(u => u.cursor === cursor)) ? {
        assignmentId: saved?.assignmentId ?? record.assignment?.id, fullLength, readFull: reportPage(record.id, cursor),
      } : {}) };
    this.notices.set(key, notice);
    this.options.persist(record);
    this.options.notify(notice);
    return notice;
  }
  pendingNotices(): Notice[] { return this.savedNotices(); }
  protected observe(record: AgentRecord, cursors: number[]) {
    record.observedCursors = [...new Set([...(record.observedCursors ?? []), ...cursors])].sort((a, b) => a - b).slice(-200);
    const seen = new Set(cursors);
    for (const [key, notice] of this.notices) {
      if (notice.id !== record.id || !seen.has(notice.cursor)) continue;
      this.notices.delete(key);
    }
  }
  markNoticesDelivered(keys: string[]) {
    const changed = new Set<AgentRecord>();
    for (const key of keys) {
      const notice = this.notices.get(key);
      if (notice) {
        const record = this.get(notice.id);
        this.observe(record, [notice.cursor]);
        changed.add(record);
      }
    }
    this.options.persist(...changed);
  }
  expireInputNotices(record: AgentRecord) {
    const live = new Set(record.uiRequests.map(request => request.id));
    for (const [key, notice] of this.notices) {
      if (notice.id === record.id && notice.requestId && !live.has(notice.requestId)) this.notices.delete(key);
    }
  }
}
