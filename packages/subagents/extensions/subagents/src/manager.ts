import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { AgentRegistry, type AgentRecord, type InputDisposition, type SpawnOptions } from "./agent-registry.js";
import { allows, capacityReachedText, OMITTED_CHILD_LIMIT, permanentRefusal, type ChildLimit } from "./child-limit.js";
import { childInvocation, recordSession, validateInvocation, verifySession, verifyToolSelection } from "./child-launch.js";
import { ChildRuns, type InputDelivery } from "./child-runs.js";
import { acceptPrompt, preparePrompt, promptFailed, reconcilePrompt } from "./prompt-submission.js";
import { enforcePrivatePathIfPresent, ensurePrivateDirectory } from "./registry.js";
import type { Notice } from "./report-inbox.js";
import { RpcChild, type Packet } from "./rpc.js";
import { ChildUsage, type ChildUsageReport } from "./usage.js";

export type { AgentRecord, Assignment, InputDisposition, PendingDialog, ResultReview, SpawnOptions, Status } from "./agent-registry.js";
export { defaultPiInvocation } from "./child-launch.js";
export { isCancellationError } from "./child-runs.js";
export type { ChildUsageReport } from "./usage.js";
export type { Notice, ReadReceipt, Update } from "./report-inbox.js";
export { reportPage, REPORT_KINDS } from "./read-page.js";
export { BUSY } from "./wait.js";

/** The child's checkout may still be in use. */
export class StopUnconfirmedError extends Error {}

export class SubagentManager extends AgentRegistry {
  private readonly usage: ChildUsage;
  private readonly runs: ChildRuns;
  private aborting = new Set<string>();
  private responding = new Set<string>();
  private submitting = new Map<string, number>();

  constructor(
    directory: string,
    notice: (notice: Notice) => void = () => {},
    changed: () => void = () => {},
    limit: ChildLimit = OMITTED_CHILD_LIMIT,
    private authorize?: (config: AgentRecord["config"]) => AgentRecord["config"],
    onUsage?: (report: ChildUsageReport) => void,
  ) {
    super(directory, notice, changed, limit);
    this.usage = new ChildUsage(this.children, () => this.current, () => this.changed(), onUsage);
    this.runs = new ChildRuns({
      inbox: this.inbox, usage: this.usage,
      persist: record => this.persist(record), changed: () => this.changed(),
      update: (record, kind, text, finalAnswer) => this.update(record, kind, text, finalAnswer),
    });
  }

  private preflight(config: AgentRecord["config"], overrides?: Record<string, string>) {
    if (this.shuttingDown) throw new Error("Manager is shutting down");
    if (this.authorize && overrides) throw new Error("Environment overrides are disabled by managed spawn policy");
    const checked = this.authorize ? this.authorize(config) : config;
    if (!allows(this.limit, this.occupiedSlots() + 1)) {
      throw new Error(permanentRefusal(this.limit, 1) ?? capacityReachedText(this.capacity()));
    }
    validateInvocation(checked);
    return checked;
  }

  async spawn(options: SpawnOptions) {
    const id = `subagent-${randomUUID().slice(0, 8)}`;
    const { name, task, env, worktree, ...requested } = options;
    if (!name.trim() || !task.trim()) throw new Error("name and task must not be empty");
    const config = this.preflight(requested, env);
    const record = this.createRecord(id, { name, task, env, worktree }, config);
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
    const invocation = childInvocation(record, overrides);
    this.runs.reset(record.id);
    record.aborted = false;
    record.status = "starting";
    record.error = undefined;
    record.uiRequests = [];
    const delivery: InputDelivery = {};
    ensurePrivateDirectory(this.directory);
    const child = new RpcChild({
      ...invocation,
      event: packet => { if (this.current) this.event(record, packet, delivery); },
      stderr: text => { if (this.current) this.log(record.stderrFile, text); },
      exit: error => this.exited(record, delivery, error),
    });
    this.children.set(record.id, child);
    record.pid = child.child.pid;
    if (record.pid) record.startedAt ??= new Date().toISOString();
    this.persist(record);
    const state = await child.state();
    verifySession(record, state);
    if (config.selection) {
      await child.request({ type: "prompt", message: "/_child-policy-check" });
      verifyToolSelection(config.tools ?? [], delivery.verified);
    }
    recordSession(record, state);
    this.update(record, "lifecycle", `Child ready: ${record.model ?? "no model"}, thinking=${record.thinking}`);
    await this.usage.refresh(record);
  }

  private exited(record: AgentRecord, delivery: InputDelivery, error?: Error) {
    this.children.delete(record.id);
    if (!this.current) { delete record.unconfirmedStop; return; }
    this.runs.reset(record.id);
    record.queuedAssignments = [];
    delete record.unconfirmedStop;
    delete record.uncertainSubmission;
    delete record.pid;
    const expected = record.status === "stopping" || this.shuttingDown;
    record.status = expected ? "stopped" : "failed";
    record.activity = expected ? "Stopped; saved conversation available" : "Process exited";
    record.uiRequests = [];
    this.inbox.expireInputNotices(record);
    let text = "Child stopped; conversation saved.";
    if (!expected) {
      const exitReason = error?.message || "Child exited unexpectedly";
      text = delivery.error ? `${delivery.error}; then ${exitReason}` : exitReason;
      record.error = text;
    } else if (delivery.error) record.error = delivery.error;
    const update = this.inbox.appendUpdate(record, expected ? "lifecycle" : "error", text);
    if (record.assignment?.status === "running") {
      record.assignment.status = expected ? "cancelled" : "failed";
      record.assignment.finishedAt = new Date().toISOString();
      record.assignment.resultCursor = update.cursor;
      record.resultReview = { assignmentId: record.assignment.id, status: "unreviewed" };
    }
    if (expected && record.error) { record.lastError = record.error; delete record.error; }
    if (expected || !this.inbox.announce(record, "failure", text, update.cursor)) this.persist(record);
  }

  /** Refresh live snapshots before a user listing. Stopped children keep their last stats. */
  async refreshUsageSnapshots() {
    await Promise.all([...this.children.keys()].map(id => {
      const record = this.records.get(id);
      return record ? this.usage.refresh(record) : undefined;
    }));
  }

  private event(record: AgentRecord, packet: Packet, delivery: InputDelivery) {
    this.log(record.logFile, JSON.stringify(packet) + "\n");
    this.runs.handle(record, packet, delivery);
  }

  summary(id: string) {
    const summary = this.list(true).find(record => record.id === id);
    if (!summary) throw new Error(`Unknown subagent: ${id}`);
    return summary;
  }

  async send(id: string, message: string, behavior?: "steer" | "followUp") {
    if (!message.trim()) throw new Error("message must not be empty");
    if (this.aborting.has(id)) throw new Error("Abort is still in progress; wait for its acknowledgement before sending another task.");
    const record = this.get(id);
    if (this.shuttingDown || record.unconfirmedStop) throw new Error("Child is shutting down or stop is unconfirmed");
    if (record.uncertainSubmission) throw new Error(`${id} has uncertain prompt acceptance; close or kill its process before sending more work.`);
    const child = this.child(id);
    const submission = preparePrompt(record, message, behavior);
    this.persist(record);
    this.submitting.set(id, (this.submitting.get(id) ?? 0) + 1);
    try {
      let disposition: InputDisposition;
      let noWork = false;
      try {
        const response = await child.request({ type: "prompt", message, ...(behavior ? { streamingBehavior: behavior } : {}) });
        disposition = acceptPrompt(record, submission, response);
        if ((disposition === "handled" || message.startsWith("/")) && record.runRevision === submission.revision) {
          const state = await child.state();
          noWork = reconcilePrompt(record, submission, disposition, state);
        }
      } catch (error) {
        promptFailed(record, submission, error, child, this.children.get(id));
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
    this.runs.markAbortIntent(record);
    try {
      await child.request({ type: "clear_queue" });
      this.runs.markAbortIntent(record);
      await child.request({ type: "abort" });
      const state = await child.state();
      if (state.isStreaming !== false) throw new Error("Abort acknowledged but child still reports streaming or unknown state; cancellation unconfirmed");
      if (this.submitting.has(id)) throw new Error("Prompt submission is still in flight; a late run may still start. Cancellation unconfirmed.");
      if (record.uncertainSubmission) throw new Error("Prompt acceptance remains unknown; cancellation unconfirmed. Close or kill the process.");
      return this.summary(id);
    } finally {
      this.aborting.delete(id);
      this.runs.abortAcknowledged(record);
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
    this.runs.markAbortIntent(record);
    record.status = "stopping";
    record.unconfirmedStop = "Awaiting process close confirmation";
    this.persist(record);
    await child.request({ type: "clear_queue" }, 1000).catch(() => {});
    await child.request({ type: "abort" }, 2000).catch(() => {});
    await this.usage.refresh(record);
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

  async shutdown() {
    this.shuttingDown = true;
    const failures: string[] = [];
    await Promise.all([...this.children.keys()].map(id => this.closeOne(this.get(id), true)
      .catch(error => { failures.push(`${id}: ${String(error)}`); })));
    this.releaseOwnership();
    if (failures.length) throw new Error(`Shutdown unconfirmed: ${failures.join("; ")}`);
  }
}
