import { appendFileSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { capacityOf, type ChildLimit } from "./child-limit.js";
import type { Composition } from "./policy.js";
import { REPORT_KINDS, type ReadArgs } from "./read-page.js";
import { enforcePrivatePathIfPresent, ensurePrivateDirectory, RegistryStore } from "./registry.js";
import { ReportInbox, type Notice, type ReadReceipt, type SavedReport, type Update } from "./report-inbox.js";
import type { RpcChild } from "./rpc.js";
import { summarizeAgents } from "./usage.js";
import { BUSY, type WaitEnd } from "./wait.js";
import type { Worktree } from "./worktree.js";

export type InputDisposition = "started" | "queued" | "handled" | "unknown";
export type Status = "starting" | "working" | "waiting_input" | "idle" | "stopping" | "stopped" | "failed";
export interface SpawnOptions {
  name: string; task: string; cwd: string;
  /** Resolved checkout created for this spawn, not a request or a launch option. */
  worktree?: Worktree;
  model?: string; thinking?: string; tools?: string[];
  executable?: string; executableArgs?: string[]; cliArgs?: string[];
  inheritExtensions?: boolean; env?: Record<string, string>;
  selection?: Composition;
  toolSources?: Record<string, string>;
}

export interface Assignment { id: string; task: string; status: "running" | "completed" | "failed" | "cancelled"; at: string; finishedAt?: string; resultCursor?: number }
export interface ResultReview { assignmentId: string; status: "unreviewed" | "reviewed"; at?: string }
export interface PendingDialog {
  id: string;
  method: string;
  title?: string;
  readFull?: ReadArgs;
  [key: string]: unknown;
}

export interface AgentRecord {
  id: string; name: string; task: string; status: Status;
  config: Omit<SpawnOptions, "env" | "task" | "name" | "worktree">;
  worktree?: Worktree;
  sessionFile: string; sessionId?: string; logFile: string; stderrFile: string;
  createdAt: string; updatedAt: string; pid?: number;
  model?: string; thinking?: string; activity?: string; error?: string; lastError?: string;
  /** In-memory placeholder only. Its saved row still points to the archive. */
  archiveError?: string;
  rejected?: boolean; startedAt?: string;
  usage?: unknown; updates: Update[]; cursor: number; readCursor: number;
  lastSubmission?: { disposition: InputDisposition; at: string; workStarted?: false };
  uiRequests: PendingDialog[]; hadEnvOverrides: boolean;
  savedReports?: SavedReport[];
  runStartCursor?: number; aborted?: boolean; runRevision?: number;
  observedCursors?: number[];
  assignment?: Assignment; resultReview?: ResultReview;
  /** Prompt RPC timed out: acceptance might be delayed. Only observed process exit fences it. */
  uncertainSubmission?: { at: string; reason: string };
  /** A signalled process whose close was never observed still occupies a slot. */
  unconfirmedStop?: string;
  /** Submitted follow-ups are not assignments until a user message is delivered. */
  queuedAssignments?: { id: string; task: string; at: string }[];
}

/** Only ESRCH proves absence. A reused PID or permission failure retains the slot. */
function processGone(pid?: number) {
  if (!Number.isSafeInteger(pid) || !pid || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH"; }
}

function summarize({ updates, config, runStartCursor, runRevision, observedCursors, savedReports, ...record }: AgentRecord) {
  const unreadUpdates = updates.filter(u => u.cursor > record.readCursor && !u.consumed);
  return structuredClone({
    ...record, cwd: config.cwd,
    unread: unreadUpdates.filter(u => REPORT_KINDS.has(u.kind)).length,
    unreadAssistant: unreadUpdates.filter(u => u.kind === "assistant").length,
    unreadUpdates: unreadUpdates.length,
    uiRequests: record.uiRequests.map(({ id, method, title }) => ({ id, method, title })),
  });
}

const MAX_LOG = 20 * 1024 * 1024;

/** One parent's durable child records, report inbox and view of attached processes. */
export class AgentRegistry {
  private static owners = new Map<string, AgentRegistry>();
  protected get current() { return AgentRegistry.owners.get(this.store.path) === this; }
  protected readonly records = new Map<string, AgentRecord>();
  protected readonly children = new Map<string, RpcChild>();
  protected shuttingDown = false;
  readonly inbox: ReportInbox;
  private readonly logSizes = new Map<string, number>();
  private readonly store: RegistryStore;

  constructor(
    readonly directory: string,
    private notice: (notice: Notice) => void,
    protected changed: () => void,
    protected readonly limit: ChildLimit,
  ) {
    enforcePrivatePathIfPresent(directory, 0o700, true);
    this.store = new RegistryStore(resolve(directory, "registry.json"));
    this.inbox = new ReportInbox({
      directory, lookup: id => this.records.get(id),
      mayAnnounce: () => this.current && !this.shuttingDown,
      persist: (...changed) => this.persist(...changed), notify: notice => this.notice(notice),
    });
    const recoveredChanges = new Set<AgentRecord>();
    const stored = this.store.load();
    if (stored) {
      for (const record of stored.agents) {
        this.recover(record, recoveredChanges);
        this.records.set(record.id, record);
      }
      this.inbox.restoreNotices(stored.pendingNotices);
    }
    AgentRegistry.owners.set(this.store.path, this);
    if (recoveredChanges.size) this.persist(...recoveredChanges);
  }

  private recover(record: AgentRecord, recoveredChanges: Set<AgentRecord>) {
    if (record.archiveError) {
      record.activity = record.lastError = record.archiveError;
      return;
    }
    if (!record.sessionId && !record.startedAt && !existsSync(record.sessionFile) &&
        /^Error: Live-child limit \(\d+\) reached/.test(record.error ?? "")) record.rejected = true;
    if (record.assignment && !record.assignment.finishedAt) {
      record.assignment.status = record.status === "failed" ? "failed" : "cancelled";
      record.assignment.finishedAt ??= record.updatedAt;
      record.assignment.resultCursor ??= record.cursor;
      record.resultReview ??= { assignmentId: record.assignment.id, status: "unreviewed" };
    }
    if (record.status === "stopping" || record.uncertainSubmission || (record.pid !== undefined && !processGone(record.pid))) {
      record.unconfirmedStop ??= "Stop not confirmed before parent restart.";
    }
    if (record.unconfirmedStop && processGone(record.pid)) {
      delete record.unconfirmedStop; delete record.uncertainSubmission;
      record.status = "stopped"; recoveredChanges.add(record);
    }
    record.status = record.status === "failed" ? "failed" : "stopped";
    if (record.status === "stopped" && record.error) {
      record.lastError = record.error; delete record.error;
    }
    if (record.unconfirmedStop) record.status = "stopping";
    else delete record.pid;
    if (record.queuedAssignments?.length) recoveredChanges.add(record);
    record.queuedAssignments = [];
    record.uiRequests = [];
    record.activity = record.unconfirmedStop ?? "No process attached. Resume explicitly to continue the saved conversation.";
    enforcePrivatePathIfPresent(record.logFile, 0o600, false);
    enforcePrivatePathIfPresent(record.stderrFile, 0o600, false);
    if (this.inbox.restoreReports(record)) recoveredChanges.add(record);
  }

  protected releaseOwnership() {
    if (this.current) AgentRegistry.owners.delete(this.store.path);
  }

  protected persist(...changed: AgentRecord[]) {
    if (!this.current) return;
    this.store.save(this.records.values(), changed, r => !this.children.has(r.id) && !r.unconfirmedStop &&
      (r.status === "stopped" || r.status === "failed"), this.inbox.savedNotices());
    this.changed();
  }
  protected update(record: AgentRecord, kind: string, text: string, finalAnswer = false) {
    const update = this.inbox.appendUpdate(record, kind, text, finalAnswer);
    this.persist(record);
    return update;
  }

  protected log(path: string, text: string) {
    const size = this.logSizes.get(path) ?? (existsSync(path) ? statSync(path).size : 0);
    if (size >= MAX_LOG) return;
    ensurePrivateDirectory(this.directory);
    const bytes = Buffer.from(text);
    appendFileSync(path, bytes.subarray(0, MAX_LOG - size), { mode: 0o600 });
    this.logSizes.set(path, size + Math.min(bytes.length, MAX_LOG - size));
  }

  protected createRecord(id: string, { name, task, env, worktree }: Pick<SpawnOptions, "name" | "task" | "env" | "worktree">, config: AgentRecord["config"]) {
    const record: AgentRecord = {
      id, name, task, config, ...(worktree ? { worktree } : {}), status: "stopped",
      sessionFile: join(this.directory, `${id}.session.jsonl`),
      logFile: join(this.directory, `${id}.events.jsonl`),
      stderrFile: join(this.directory, `${id}.stderr.log`),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      updates: [], cursor: 0, readCursor: 0, uiRequests: [], hadEnvOverrides: !!env,
    };
    this.records.set(id, record);
    return record;
  }

  protected child(id: string) {
    const { error } = this.get(id);
    const child = this.children.get(id);
    if (!child) throw new Error(`${id} has no running process${error ? ` (${error})` : ""}. Use subagent_resume.`);
    return child;
  }

  pendingNotices() { return this.inbox.pendingNotices(); }
  markNoticesDelivered(keys: string[]) { this.inbox.markNoticesDelivered(keys); }
  acknowledgeRead(receipt: ReadReceipt, advanceCursor: boolean) {
    this.inbox.acknowledgeRead(receipt, advanceCursor);
  }
  get(id: string) {
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown subagent: ${id}`);
    return record;
  }

  list(includeRejected = false) {
    return [...this.records.values()].filter(record => includeRejected || !record.rejected).map(summarize);
  }
  overview(includeRejected = false) {
    return { totals: summarizeAgents(this.list()), agents: this.list(includeRejected) };
  }
  protected occupiedSlots() {
    return this.children.size + [...this.records.values()].filter(r => r.unconfirmedStop && !this.children.has(r.id)).length;
  }
  capacity() {
    return capacityOf(this.limit, this.occupiedSlots());
  }
  finalAnswer(id: string) { return this.inbox.finalAnswer(id); }
  readReportPage(id: string, page: string) { return this.inbox.readReportPage(id, page); }
  read(id: string, since?: number, acknowledge = true, allUpdates = false) {
    return this.inbox.read(id, since, acknowledge, allUpdates);
  }

  async wait(ids: readonly string[], mode: "any" | "all", timeoutMs?: number, signal?: AbortSignal, messageQueued?: () => boolean): Promise<WaitEnd> {
    const selected = ids.length ? [...ids] : [...this.records.values()]
      .filter(record => !record.rejected)
      .map(record => record.id);
    for (const id of selected) this.get(id);
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    const end = (wake: WaitEnd["wake"]): WaitEnd => ({ wake, ids: selected });
    while (true) {
      signal?.throwIfAborted();
      const records = selected.map(id => this.get(id));
      if (records.some(record => record.status === "waiting_input")) return end("input");
      const ready = records.filter(record => !BUSY.has(record.status)).length;
      if (!selected.length || (mode === "any" ? ready > 0 : ready === selected.length)) return end("settled");
      if (messageQueued?.()) return end("message");
      if (Date.now() >= deadline) return end("timeout");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
