import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { RpcChild, RpcRejectedError, type Packet } from "./rpc.js";
import { allows, capacityOf, capacityReachedText, OMITTED_CHILD_LIMIT, permanentRefusal, type ChildLimit } from "./child-limit.js";
import type { Composition } from "./policy.js";
import { noteAssistantCacheHit, noteAutoCompaction, retainFooterExtras, summarizeAgents } from "./usage.js";
import { BUSY, type WaitEnd } from "./wait.js";
import { REPORT_KINDS } from "./read-page.js";
import { enforcePrivatePathIfPresent, ensurePrivateDirectory, RegistryStore } from "./registry.js";
import { ReportInbox, type Notice, type ReadReceipt, type SavedReport, type Update } from "./report-inbox.js";
export type { Notice, ReadReceipt, Update } from "./report-inbox.js";
export { reportPage, REPORT_KINDS } from "./read-page.js";
export { BUSY } from "./wait.js";
import { gitEnv, type Worktree } from "./worktree.js";

/** The child's checkout may still be in use. */
export class StopUnconfirmedError extends Error {}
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
export interface AgentRecord {
  id: string; name: string; task: string; status: Status;
  config: Omit<SpawnOptions, "env" | "task" | "name" | "worktree">;
  worktree?: Worktree;
  sessionFile: string; sessionId?: string; logFile: string; stderrFile: string;
  createdAt: string; updatedAt: string; pid?: number;
  model?: string; thinking?: string; activity?: string; error?: string; lastError?: string;
  archiveError?: string; // In-memory placeholder only; its saved row still points to the archive.
  rejected?: boolean; startedAt?: string;
  usage?: unknown; updates: Update[]; cursor: number; readCursor: number;
  lastSubmission?: { disposition: InputDisposition; at: string; workStarted?: false };
  uiRequests: Packet[]; hadEnvOverrides: boolean;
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
interface InputDelivery {
  followUp?: string[];
  steering?: string[];
  removed?: { queue: "followUp" | "steering"; text: string; queuedId?: string };
  firstUser?: boolean;
  batch?: boolean;
  lastResult?: Update;
  error?: string;
  cancelled?: boolean;
}

const MAX_LOG = 20 * 1024 * 1024;
const RESERVED = new Set(["--mode", "-p", "--print", "--session", "--session-dir", "--no-session", "--fork", "-c", "--continue", "-r", "--resume", "--export", "--"]);

// Deliberately narrow: a generic failure mentioning cancellation is still a failure.
export function isCancellationError(message: unknown): boolean {
  return typeof message === "string" && /^(?:AbortError:\s*)?(?:(?:(?:the|this) )?operation (?:was )?aborted|request (?:was )?aborted|aborted|cancelled|canceled)[.!]?$/i.test(message.trim());
}

// Only ESRCH proves absence; a reused PID or permission failure retains the slot.
function processGone(pid?: number) {
  if (!Number.isSafeInteger(pid) || !pid || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Resolve the parent's own Pi executable when running under Pi, falling back to "pi" on PATH. */
export function defaultPiInvocation(
  execPath = process.execPath,
  argv1 = process.argv[1],
): { executable: string; executableArgs: string[] } {
  const isBunVirtual = argv1 !== undefined && (argv1.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(argv1));
  if (argv1 && !isBunVirtual && /(?:^|[\\/])(?:pi|cli\.[cm]?[jt]s)$/.test(argv1) && existsSync(argv1)) {
    return { executable: execPath, executableArgs: [argv1] };
  }
  const execName = basename(execPath).toLowerCase();
  if (!/^(node|bun|tsx)(\.exe)?$/.test(execName)) {
    return { executable: execPath, executableArgs: [] };
  }
  return { executable: "pi", executableArgs: [] };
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

export class SubagentManager {
  private static owners = new Map<string, SubagentManager>();
  private get current() { return SubagentManager.owners.get(this.store.path) === this; }
  private records = new Map<string, AgentRecord>();
  private children = new Map<string, RpcChild>();
  private logSizes = new Map<string, number>();
  private shuttingDown = false;
  private verifiedTools = new Map<string, { tools: string[]; active?: string[] }>();
  private reportedUsageKeys = new Set<string>();
  readonly inbox: ReportInbox;
  private activeRuns = new Set<string>();
  private abortIntents = new Map<string, { revision: number; awaitingStart: boolean }>();
  private aborting = new Set<string>();
  private responding = new Set<string>();
  private submitting = new Map<string, number>();
  private usageRevision = new Map<string, number>();
  private readonly store: RegistryStore;

  constructor(
    readonly directory: string,
    private notice: (notice: Notice) => void = () => {},
    private changed: () => void = () => {},
    private readonly limit: ChildLimit = OMITTED_CHILD_LIMIT,
    private authorize?: (config: AgentRecord["config"]) => AgentRecord["config"],
    private onUsage?: (report: ChildUsageReport) => void,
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
        if (record.archiveError) {
          record.activity = record.lastError = record.archiveError;
          this.records.set(record.id, record);
          continue;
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
        this.records.set(record.id, record);
      }
      this.inbox.restoreNotices(stored.pendingNotices);
    }
    SubagentManager.owners.set(this.store.path, this);
    if (recoveredChanges.size) this.persist(...recoveredChanges);
  }
  private persist(...changed: AgentRecord[]) {
    if (!this.current) return;
    this.store.save(this.records.values(), changed, r => !this.children.has(r.id) && !r.unconfirmedStop &&
      (r.status === "stopped" || r.status === "failed"), this.inbox.savedNotices());
    this.changed();
  }
  private update(record: AgentRecord, kind: string, text: string, finalAnswer = false) {
    const update = this.inbox.appendUpdate(record, kind, text, finalAnswer);
    this.persist(record);
    return update;
  }
  private log(path: string, text: string) {
    const size = this.logSizes.get(path) ?? (existsSync(path) ? statSync(path).size : 0);
    if (size >= MAX_LOG) return;
    ensurePrivateDirectory(this.directory);
    const bytes = Buffer.from(text);
    appendFileSync(path, bytes.subarray(0, MAX_LOG - size), { mode: 0o600 });
    this.logSizes.set(path, size + Math.min(bytes.length, MAX_LOG - size));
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
  private child(id: string) {
    this.get(id);
    const child = this.children.get(id);
    if (!child) throw new Error(`${id} has no running process. Use subagent_resume.`);
    return child;
  }
  list(includeRejected = false) {
    return [...this.records.values()].filter(record => includeRejected || !record.rejected).map(({ updates, config, runStartCursor, runRevision, observedCursors, savedReports, ...record }) => {
      const unreadUpdates = updates.filter(u => u.cursor > record.readCursor && !u.consumed);
      return structuredClone({
        ...record, cwd: config.cwd,
        unread: unreadUpdates.filter(u => REPORT_KINDS.has(u.kind)).length,
        unreadAssistant: unreadUpdates.filter(u => u.kind === "assistant").length,
        unreadUpdates: unreadUpdates.length,
        uiRequests: record.uiRequests.map(({ id, method, title }) => ({ id, method, title })),
      });
    });
  }
  overview(includeRejected = false) {
    return { totals: summarizeAgents(this.list()), agents: this.list(includeRejected) };
  }
  private occupiedSlots() {
    return this.children.size + [...this.records.values()].filter(r => r.unconfirmedStop && !this.children.has(r.id)).length;
  }
  capacity() {
    return capacityOf(this.limit, this.occupiedSlots());
  }
  private preflight(config: AgentRecord["config"], overrides?: Record<string, string>) {
    if (this.shuttingDown) throw new Error("Manager is shutting down");
    if (this.authorize && overrides) throw new Error("Environment overrides are disabled by managed spawn policy");
    const checked = this.authorize ? this.authorize(config) : config;
    if (!allows(this.limit, this.occupiedSlots() + 1)) {
      throw new Error(permanentRefusal(this.limit, 1) ?? capacityReachedText(this.capacity()));
    }
    if (!isAbsolute(checked.cwd) || !statSync(checked.cwd).isDirectory()) throw new Error("cwd must be an existing absolute directory");
    if ((checked.cliArgs ?? []).some(arg => RESERVED.has(arg.split("=")[0]))) throw new Error("cliArgs cannot override manager-owned RPC mode/session flags, print/export modes, or contain --");
    return checked;
  }
  finalAnswer(id: string) { return this.inbox.finalAnswer(id); }
  readReportPage(id: string, page: string) { return this.inbox.readReportPage(id, page); }
  read(id: string, since?: number, acknowledge = true, allUpdates = false) {
    return this.inbox.read(id, since, acknowledge, allUpdates);
  }
  private beginAssignment(record: AgentRecord, task: string, id: string = randomUUID(), at = new Date().toISOString()) {
    record.assignment = { id, task, status: "running", at };
    record.resultReview = undefined;
    this.persist(record);
  }
  async spawn(options: SpawnOptions) {
    const id = `subagent-${randomUUID().slice(0, 8)}`;
    const { name, task, env, worktree, ...requested } = options;
    if (!name.trim() || !task.trim()) throw new Error("name and task must not be empty");
    const config = this.preflight(requested, env);
    const record: AgentRecord = {
      id, name, task, config, ...(worktree ? { worktree } : {}), status: "stopped",
      sessionFile: join(this.directory, `${id}.session.jsonl`),
      logFile: join(this.directory, `${id}.events.jsonl`),
      stderrFile: join(this.directory, `${id}.stderr.log`),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      updates: [], cursor: 0, readCursor: 0, uiRequests: [], hadEnvOverrides: !!env,
    };
    this.records.set(id, record);
    try {
      await this.start(record, env);
      await this.send(id, task);
      return this.summary(id);
    } catch (error) {
      return this.failedLaunch(record, error);
    }
  }
  private async failedLaunch(record: AgentRecord, error: unknown): Promise<never> {
    const { id } = record;
    let cleanup: string | undefined;
    if (this.children.has(id)) {
      try {
        await this.closeOne(record, false);
      } catch (stopError) { cleanup = String(stopError); }
    }
    record.error = String(error);
    if (!cleanup) record.status = "failed";
    const detail = `${id}: ${error}. Diagnostics: ${record.stderrFile}`;
    this.update(record, "error", record.error);
    if (cleanup) throw new StopUnconfirmedError(`${detail}; stop unconfirmed: ${cleanup}`);
    throw new Error(detail, { cause: error });
  }
  private async start(record: AgentRecord, overrides?: Record<string, string>) {
    if (this.children.has(record.id)) throw new Error(`${record.id} already has a process`);
    const config = this.preflight(record.config, overrides);
    enforcePrivatePathIfPresent(record.logFile, 0o600, false);
    enforcePrivatePathIfPresent(record.stderrFile, 0o600, false);
    record.config = config;
    const extra = config.cliArgs ?? [];
    const fallback = config.executable ? undefined : defaultPiInvocation();
    const args = [...(config.executableArgs ?? fallback?.executableArgs ?? [])];
    if (!config.inheritExtensions) args.push("--no-extensions");
    if (config.model) args.push("--model", config.model, "--models", config.model);
    if (config.thinking) args.push("--thinking", config.thinking);
    // Managed children rely on child-guard to activate the exact allowed set
    // (including extension-provided tools such as todo).
    if (!config.selection) {
      if (config.tools?.length) args.push("--tools", config.tools.join(","));
      else if (config.tools) args.push("--no-tools");
    }
    args.push(...extra, "--mode", "rpc", "--session", record.sessionFile);
    const env: NodeJS.ProcessEnv = { ...gitEnv(), PI_SUBAGENT: "1" };
    for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "PI_SUBAGENT_TOOL_SOURCES", "PI_SUBAGENT_MODEL"]) delete env[key];
    if (this.authorize && overrides) throw new Error("Environment overrides are disabled by managed spawn policy");
    Object.assign(env, overrides);
    env.PI_SUBAGENT = "1";
    if (config.selection) {
      env.PI_SUBAGENT_ALLOWED_TOOLS = JSON.stringify(config.tools ?? []);
      env.PI_SUBAGENT_MODEL = config.selection.model;
      if (config.toolSources && Object.keys(config.toolSources).length) {
        env.PI_SUBAGENT_TOOL_SOURCES = JSON.stringify(config.toolSources);
      }
    }
    this.verifiedTools.delete(record.id);
    this.abortIntents.delete(record.id);
    this.activeRuns.delete(record.id);
    record.aborted = false;
    record.status = "starting";
    record.error = undefined;
    record.uiRequests = [];
    const delivery: InputDelivery = {};
    ensurePrivateDirectory(this.directory);
    const child = new RpcChild({
      executable: config.executable || fallback?.executable || "pi", args, cwd: resolve(config.cwd), env,
      event: packet => { if (this.current) this.event(record, packet, delivery); },
      stderr: text => { if (this.current) this.log(record.stderrFile, text); },
      exit: error => {
        if (!this.current) { this.children.delete(record.id); delete record.unconfirmedStop; return; }
        this.children.delete(record.id);
        this.activeRuns.delete(record.id);
        this.abortIntents.delete(record.id);
        record.queuedAssignments = [];
        delete record.unconfirmedStop;
        delete record.uncertainSubmission;
        delete record.pid;
        const expected = record.status === "stopping" || this.shuttingDown;
        record.status = expected ? "stopped" : "failed";
        record.activity = expected ? "Stopped; saved conversation available" : "Process exited";
        record.uiRequests = [];
        this.inbox.expireInputNotices(record);
        if (!expected) {
          const exitReason = error?.message || "Child exited unexpectedly";
          record.error = delivery.error ? `${delivery.error}; then ${exitReason}` : exitReason;
        } else if (delivery.error) record.error = delivery.error;
        const update = this.inbox.appendUpdate(record, expected ? "lifecycle" : "error", expected ? "Child stopped; conversation saved." : record.error!);
        if (record.assignment?.status === "running") {
          record.assignment.status = expected ? "cancelled" : "failed";
          record.assignment.finishedAt = new Date().toISOString();
          record.assignment.resultCursor = update.cursor;
          record.resultReview = { assignmentId: record.assignment.id, status: "unreviewed" };
        }
        if (expected && record.error) { record.lastError = record.error; delete record.error; }
        if (expected || !this.inbox.announce(record, "failure", record.error!, update.cursor)) this.persist(record);
      },
    });
    this.children.set(record.id, child);
    record.pid = child.child.pid;
    if (record.pid) record.startedAt ??= new Date().toISOString();
    this.persist(record);
    const state = await child.request({ type: "get_state" });
    if (!state.sessionFile || resolve(state.sessionFile) !== resolve(record.sessionFile)) {
      throw new Error("Child did not use the managed persistent session file");
    }
    if (config.selection) {
      const expected = config.selection.model;
      const actual = state.model ? `${state.model.provider}/${state.model.id}:${state.thinkingLevel}` : "no-model";
      if (actual !== expected) throw new Error(`Child resolved ${actual}, expected exactly ${expected}; refusing fallback.`);
      await child.request({ type: "prompt", message: "/_child-policy-check" });
      const verified = this.verifiedTools.get(record.id);
      const tools = verified?.tools;
      const active = verified?.active;
      if (!tools || tools.some(name => name.startsWith("subagent_"))
        || (config.tools ?? []).some(name => !tools.includes(name))
        || (active && (active.some(name => name.startsWith("subagent_")) || (config.tools ?? []).some(name => !active.includes(name))))) {
        throw new Error("Child tool policy check failed: selected tools unavailable, or mandatory guard did not load.");
      }
    }
    record.sessionId = state.sessionId;
    record.model = state.model ? `${state.model.provider}/${state.model.id}` : undefined;
    record.thinking = state.thinkingLevel;
    record.usage = noteAutoCompaction(record.usage, state.autoCompactionEnabled);
    record.status = state.isStreaming ? "working" : "idle";
    this.update(record, "lifecycle", `Child ready: ${record.model ?? "no model"}, thinking=${record.thinking}`);
    await this.refreshUsage(record);
  }
  private reportUsage(record: AgentRecord, provider: unknown, model: unknown, usage: unknown, sourceKey: string) {
    if (!this.onUsage || typeof provider !== "string" || !provider || typeof model !== "string" || !model) return;
    if (!usage || typeof usage !== "object") return;
    const u = usage as Record<string, unknown>;
    const input = typeof u.input === "number" && Number.isFinite(u.input) ? u.input : 0;
    const output = typeof u.output === "number" && Number.isFinite(u.output) ? u.output : 0;
    const cacheRead = typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
    const cacheWrite = typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
    const totalTokens = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens)
      ? u.totalTokens : input + output + cacheRead + cacheWrite;
    const rawCost = u.cost && typeof u.cost === "object" ? u.cost as Record<string, unknown> : {};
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
    } catch { /* Never let accounting errors disrupt child event processing. */ }
  }
  private async refreshUsage(record: AgentRecord, timeout = 1000) {
    const child = this.children.get(record.id);
    if (!child) return;
    const revision = (this.usageRevision.get(record.id) ?? 0) + 1;
    this.usageRevision.set(record.id, revision);
    try {
      const stats = await child.request({ type: "get_session_stats" }, timeout);
      if (!this.current || this.children.get(record.id) !== child || this.usageRevision.get(record.id) !== revision) return;
      record.usage = retainFooterExtras(record.usage, stats);
      this.changed();
    } catch { /* Keep the last known cumulative snapshot on failure. */ }
  }
  /** Refresh live snapshots before a user listing. Stopped children keep their last stats. */
  async refreshUsageSnapshots() {
    await Promise.all([...this.children.keys()].map(id => {
      const record = this.records.get(id);
      return record ? this.refreshUsage(record) : undefined;
    }));
  }
  private finishAssignment(record: AgentRecord, last: Update | undefined) {
    const kind = record.error ? "failure" : record.aborted ? "aborted" : "completed";
    if (record.assignment?.status === "running") record.assignment.status = record.error ? "failed" : record.aborted ? "cancelled" : "completed";
    const text = record.error || last?.text || (record.aborted ? "Work cancelled; child remains available for instructions." : "Run settled without a text response.");
    if (!last) last = this.inbox.appendUpdate(record, record.error ? "error" : kind, text);
    if (record.assignment && !record.assignment.finishedAt) {
      record.assignment.finishedAt = new Date().toISOString();
      record.assignment.resultCursor = last.cursor;
      record.resultReview = { assignmentId: record.assignment.id, status: this.inbox.wasReviewed(record, last) ? "reviewed" : "unreviewed" };
    }
    if (!this.inbox.announce(record, kind, text, last.cursor)) this.persist(record);
  }
  private deliveredInput(record: AgentRecord, delivery: InputDelivery, text: string) {
    const removed = delivery.removed, first = delivery.firstUser;
    delivery.removed = undefined;
    delivery.firstUser = false;
    if (record.status === "stopping") return;
    const queued = record.queuedAssignments ?? [];
    const match = removed ? queued.findIndex(q => removed.queue === "followUp" && removed.text === text && q.id === removed.queuedId)
      : delivery.followUp === undefined ? queued.findIndex(q => q.task === text) : -1;
    if (match >= 0) {
      const next = queued.splice(match, 1)[0];
      if (delivery.batch && record.assignment?.status === "running") {
        record.assignment.task += `\n\n${text}`;
        this.persist(record);
      } else {
        if (record.assignment && !record.assignment.finishedAt) {
          record.error = delivery.error; record.aborted = !!delivery.cancelled;
          this.finishAssignment(record, delivery.lastResult);
        }
        delivery.lastResult = undefined; delivery.error = undefined; delivery.cancelled = false;
        record.error = undefined; record.aborted = false;
        this.beginAssignment(record, text, next.id, next.at);
        delivery.batch = true;
      }
    } else if (first && !removed && !delivery.lastResult) {
      if (record.assignment?.status !== "running") this.beginAssignment(record, text);
      else if (record.assignment.task !== text) { record.assignment.task = text; this.persist(record); }
    }
  }
  private event(record: AgentRecord, packet: Packet, delivery: InputDelivery) {
    this.log(record.logFile, JSON.stringify(packet) + "\n");
    switch (packet.type) {
      case "queue_update":
        delivery.removed = undefined;
        for (const queue of ["steering", "followUp"] as const) {
          const before = delivery[queue], after: string[] = packet[queue] ?? [];
          if (before?.length === after.length + 1) {
            const index = before.findIndex((text, i) => text !== after[i]);
            const text = before[index], pending = record.queuedAssignments;
            delivery.removed = { queue, text, queuedId: (pending?.find(q => q.task === text) ?? pending?.[0])?.id };
          }
          delivery[queue] = after;
        }
        break;
      case "turn_start":
        delivery.batch = false; break;
      case "agent_start":
        delivery.firstUser = true;
        record.runRevision = (record.runRevision ?? 0) + 1;
        this.activeRuns.add(record.id);
        const intent = this.abortIntents.get(record.id);
        if (intent?.awaitingStart) { intent.revision = record.runRevision; intent.awaitingStart = false; }
        else this.abortIntents.delete(record.id);
        delivery.removed = undefined;
        if (!delivery.lastResult) { record.aborted = false; record.error = undefined; }
        if (record.status === "stopping") { this.persist(record); break; }
        record.status = "working"; record.activity = "Working";
        this.persist(record); break;
      case "tool_execution_start":
        record.activity = `Tool: ${packet.toolName}`; this.changed(); break;
      case "message_start": {
        const message = packet.message;
        if (message?.role === "user") {
          const text = typeof message.content === "string" ? message.content : (message.content ?? []).filter((c: Packet) => c.type === "text").map((c: Packet) => c.text).join("\n");
          this.deliveredInput(record, delivery, text);
        }
        delivery.removed = undefined;
        break;
      }
      case "message_end": {
        const message = packet.message;
        if (message?.role === "assistant") {
          record.usage = noteAssistantCacheHit(record.usage, message);
          this.reportUsage(record, message.provider, message.model, message.usage, `msg:${message.responseId ?? message.timestamp ?? ""}`);
        }
        if (message?.role === "assistant" || message?.role === "toolResult") void this.refreshUsage(record);
        if (message?.role !== "assistant") break;
        delivery.firstUser = false; delivery.batch = false;
        const text = (message.content ?? []).filter((c: Packet) => c.type === "text").map((c: Packet) => c.text).join("\n");
        const terminal = !["toolUse", "error", "aborted"].includes(message.stopReason) && !message.content?.some((c: Packet) => c.type === "toolCall");
        const intent = this.abortIntents.get(record.id);
        const requestedAbort = intent && !intent.awaitingStart && intent.revision === (record.runRevision ?? 0);
        const cancelled = message.stopReason === "aborted" ||
          (message.stopReason === "error" && requestedAbort && isCancellationError(message.errorMessage));
        if (cancelled && record.status === "stopping" && delivery.error) record.lastError = delivery.error;
        delivery.cancelled = cancelled;
        delivery.error = !cancelled && message.stopReason === "error" ? message.errorMessage || "Assistant request failed" : undefined;
        if (delivery.error) this.update(record, "provider_error", delivery.error);
        const update = text && !cancelled && !delivery.error ? this.update(record, "assistant", text, terminal) : undefined;
        delivery.lastResult = terminal ? update : undefined;
        break;
      }
      case "entry_appended": {
        const entry = packet.entry;
        if (entry?.customType === "child-policy-check" && Array.isArray(entry.data?.tools) && !entry.data?.errors?.length) {
          this.verifiedTools.set(record.id, {
            tools: entry.data.tools,
            ...(Array.isArray(entry.data?.active) ? { active: entry.data.active } : {}),
          });
        }
        if (entry?.type === "usage" && entry.usage) {
          this.reportUsage(record, entry.provider, entry.model, entry.usage, `entry:${entry.id ?? entry.timestamp ?? ""}`);
        }
        if (["usage", "compaction", "branch_summary"].includes(entry?.type)) void this.refreshUsage(record);
        break;
      }
      case "turn_end":
      case "compaction_end":
        void this.refreshUsage(record); break;
      case "agent_settled": {
        this.activeRuns.delete(record.id);
        this.abortIntents.delete(record.id);
        record.error = delivery.error; record.aborted = !record.error && (!!delivery.cancelled || packet.aborted === true);
        delivery.error = undefined; delivery.cancelled = false;
        if (record.status === "stopping") break;
        record.runRevision = (record.runRevision ?? 0) + 1;
        record.status = record.error ? "failed" : "idle";
        record.activity = record.error ? "Run failed; process remains available" : record.aborted ? "Work aborted; waiting for instructions" : "Waiting for instructions";
        record.uiRequests = [];
        this.inbox.expireInputNotices(record);
        this.finishAssignment(record, delivery.lastResult);
        delivery.lastResult = undefined; delivery.removed = undefined;
        void this.refreshUsage(record);
        break;
      }
      case "extension_error":
        this.update(record, "extension_error", packet.error || JSON.stringify(packet)); break;
      case "extension_ui_request":
        if (record.status === "stopping") break;
        if (["confirm", "select", "input", "editor"].includes(packet.method)) {
          record.uiRequests.push(packet);
          record.status = "waiting_input";
          this.inbox.report(record, "input_requested", JSON.stringify(packet), "input_requested", packet.id);
        }
        break;
    }
  }
  summary(id: string) { return this.list(true).find(record => record.id === id)!; }
  async send(id: string, message: string, behavior?: "steer" | "followUp") {
    if (!message.trim()) throw new Error("message must not be empty");
    if (this.aborting.has(id)) throw new Error("Abort is still in progress; wait for its acknowledgement before sending another task.");
    const record = this.get(id);
    if (this.shuttingDown || record.unconfirmedStop) throw new Error("Child is shutting down or stop is unconfirmed");
    if (record.uncertainSubmission) throw new Error(`${id} has uncertain prompt acceptance; close or kill its process before sending more work.`);
    const child = this.child(id);
    const previous = record.status;
    const revision = record.runRevision;
    if (previous !== "waiting_input") {
      record.status = "working";
      record.activity = "Submitting prompt / awaiting agent events";
    }
    const priorAssignment = record.assignment;
    const priorReview = record.resultReview;
    const queued = behavior === "followUp" && (previous === "working" || previous === "waiting_input")
      ? { id: randomUUID(), task: message, at: new Date().toISOString() } : undefined;
    if (!queued && !message.startsWith("/") && record.assignment?.status !== "running") this.beginAssignment(record, message);
    else {
      if (queued) (record.queuedAssignments ??= []).push(queued);
      this.persist(record);
    }
    this.submitting.set(id, (this.submitting.get(id) ?? 0) + 1);
    let disposition: InputDisposition = "unknown";
    let noWork = false;
    try {
      try {
        const response = await child.request({ type: "prompt", message, ...(behavior ? { streamingBehavior: behavior } : {}) });
        if (["started", "queued", "handled"].includes(response?.disposition)) disposition = response.disposition;
        record.lastSubmission = { disposition, at: new Date().toISOString() };
        if (disposition === "handled") {
          if (queued) record.queuedAssignments = record.queuedAssignments?.filter(item => item !== queued);
          else if (record.runRevision === revision && record.assignment !== priorAssignment) {
            record.assignment = priorAssignment; record.resultReview = priorReview;
          }
        }
        if ((disposition === "handled" || message.startsWith("/")) && record.runRevision === revision) {
          const state = await child.request({ type: "get_state" });
          if (record.runRevision === revision) {
            record.usage = noteAutoCompaction(record.usage, state.autoCompactionEnabled);
            record.status = record.uiRequests.length ? "waiting_input" : state.isStreaming ? "working" : "idle";
            noWork = disposition === "handled" && previous === "idle" && state.isStreaming === false && state.pendingMessageCount === 0;
            if (noWork) record.lastSubmission.workStarted = false;
            if (record.status === "idle") record.activity = noWork ? "Input handled; no task run scheduled" : "Waiting for instructions";
          }
        }
      } catch (error) {
        if (!(error instanceof RpcRejectedError) && /^Error: RPC prompt timed out;/.test(String(error)) && this.children.get(id) === child) {
          record.uncertainSubmission ??= { at: new Date().toISOString(), reason: "Prompt acceptance timed out; a late run may still start." };
        }
        if (error instanceof RpcRejectedError) {
          if (queued) record.queuedAssignments = record.queuedAssignments?.filter(item => item !== queued);
          else if (record.assignment !== priorAssignment) { record.assignment = priorAssignment; record.resultReview = priorReview; }
        }
        if (record.runRevision === revision && this.children.has(id)) {
          if (String(error).includes("timed out")) record.activity = "Prompt acceptance unknown after timeout; inspect before retrying.";
          else record.status = previous;
        }
        this.persist(record);
        throw error;
      }
      this.update(record, "sent", message);
      return { ...this.summary(id), disposition, ...(noWork ? { workStarted: false as const } : {}) };
    } finally {
      const remaining = (this.submitting.get(id) ?? 1) - 1;
      if (remaining) this.submitting.set(id, remaining);
      else this.submitting.delete(id);
    }
  }
  private markAbortIntent(record: AgentRecord) {
    if (this.activeRuns.has(record.id) || record.status === "working" || record.status === "waiting_input") {
      this.abortIntents.set(record.id, { revision: record.runRevision ?? 0, awaitingStart: !this.activeRuns.has(record.id) });
    }
  }
  /** Human command only, after independent inspection; never signal a recovered PID. */
  confirmDetachedStop(id: string) {
    const record = this.get(id);
    if (this.children.has(id) || !record.unconfirmedStop) throw new Error("Only a detached, unconfirmed stop can be cleared.");
    delete record.unconfirmedStop; delete record.uncertainSubmission; delete record.pid;
    record.status = "stopped";
    record.activity = "Stop confirmed by operator; no process attached.";
    this.update(record, "lifecycle", record.activity);
  }
  private checkDetached(record: AgentRecord) {
    if (record.unconfirmedStop || record.uncertainSubmission) throw new Error("Process stop unconfirmed; inspect for orphaned work.");
  }
  async abort(id: string) {
    const record = this.get(id);
    const child = this.child(id);
    if (this.aborting.has(id)) throw new Error("Abort is already in progress");
    this.aborting.add(id);
    record.queuedAssignments = [];
    this.persist(record);
    this.markAbortIntent(record);
    try {
      await child.request({ type: "clear_queue" });
      this.markAbortIntent(record);
      await child.request({ type: "abort" });
      const state = await child.request({ type: "get_state" });
      if (state.isStreaming !== false) throw new Error("Abort acknowledged but child still reports streaming or unknown state; cancellation unconfirmed");
      if (this.submitting.has(id)) throw new Error("Prompt submission is still in flight; a late run may still start. Cancellation unconfirmed.");
      if (record.uncertainSubmission) throw new Error("Prompt acceptance remains unknown; cancellation unconfirmed. Close or kill the process.");
      return this.summary(id);
    } finally {
      this.aborting.delete(id);
      if (!this.activeRuns.has(id) && record.status !== "working") this.abortIntents.delete(id);
    }
  }
  /** Force-stop a child process with SIGKILL while retaining saved conversation history. */
  async kill(id: string) {
    const record = this.get(id);
    const child = this.children.get(id);
    if (!child) throw new Error("No managed process attached; inspect for orphaned work.");
    record.queuedAssignments = [];
    record.status = "stopping";
    record.unconfirmedStop = "Awaiting process kill confirmation";
    this.persist(record);
    try {
      await child.kill();
    } catch (error) {
      if (this.children.get(id) === child) {
        record.activity = record.unconfirmedStop = String(error);
        this.persist(record);
      }
      throw error;
    }
    return this.summary(id);
  }
  async close(id: string, preserveNotices = false) {
    const record = this.get(id);
    try {
      await this.closeOne(record, preserveNotices);
      return { ...this.summary(id), outcome: "confirmed" as const };
    } catch (error) {
      return { ...this.summary(id), outcome: "unconfirmed" as const, detail: String(error) };
    }
  }
  private async closeOne(record: AgentRecord, preserveNotices: boolean) {
    const id = record.id;
    record.queuedAssignments = [];
    if (!preserveNotices) this.inbox.dismissRoutine(record);
    const child = this.children.get(id);
    if (!child) {
      this.checkDetached(record);
      if (record.error) { record.lastError = record.error; delete record.error; }
      record.status = "stopped";
      record.activity = "Stopped; retained history available";
      this.persist(record);
      return this.summary(id);
    }
    this.markAbortIntent(record);
    record.status = "stopping";
    record.unconfirmedStop = "Awaiting process close confirmation";
    this.persist(record);
    await child.request({ type: "clear_queue" }, 1000).catch(() => {});
    await child.request({ type: "abort" }, 2000).catch(() => {});
    await this.refreshUsage(record);
    try { await child.stop(); }
    catch (error) {
      record.activity = record.unconfirmedStop = `Process close unconfirmed: ${String(error)}`;
      this.persist(record);
      throw error;
    }
    return this.summary(id);
  }
  async resume(id: string, message?: string, env?: Record<string, string>) {
    const record = this.get(id);
    if (record.archiveError) throw new Error(record.archiveError);
    this.checkDetached(record);
    if (this.children.has(id)) throw new Error(`${id} already has a process`);
    if (!existsSync(record.sessionFile)) throw new Error("No saved child session exists");
    if (!this.authorize && record.hadEnvOverrides && !env) throw new Error("This child used environment overrides. Supply them again; they are not stored.");
    this.preflight(record.config, env);
    try {
      await this.start(record, env);
      if (message) await this.send(id, message);
      return this.summary(id);
    } catch (error) {
      return this.failedLaunch(record, error);
    }
  }
  async respond(id: string, requestId: string, response: { value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const record = this.get(id);
    if (record.uncertainSubmission) throw new Error(`${id} has uncertain prompt acceptance; close or kill its process before responding.`);
    const key = `${id}:${requestId}`;
    if (this.responding.has(key)) throw new Error("A response to this UI request is already being submitted");
    if (!record.uiRequests.some(r => r.id === requestId)) throw new Error("Unknown or expired UI request");
    const child = this.child(id);
    this.responding.add(key);
    try {
      await child.respond({ type: "extension_ui_response", id: requestId, ...response });
      record.uiRequests = record.uiRequests.filter(r => r.id !== requestId);
      this.inbox.expireInputNotices(record);
      if (record.uiRequests.length) record.status = "waiting_input";
      else if (record.status === "waiting_input") {
        record.status = "working";
        record.activity = "UI response queued; awaiting child continuation";
      }
      this.persist(record);
      return { ...this.summary(id), responseDelivery: { transport: "queued" as const, receipt: "unconfirmed" as const } };
    } finally {
      this.responding.delete(key);
    }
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
  async shutdown() {
    this.shuttingDown = true;
    const failures: string[] = [];
    await Promise.all([...this.children.keys()].map(id => this.closeOne(this.get(id), true)
      .catch(error => { failures.push(`${id}: ${String(error)}`); })));
    if (this.current) SubagentManager.owners.delete(this.store.path);
    if (failures.length) throw new Error(`Shutdown unconfirmed: ${failures.join("; ")}`);
  }
}
