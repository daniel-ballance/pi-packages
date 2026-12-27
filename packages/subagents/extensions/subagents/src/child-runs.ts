import type { AgentRecord } from "./agent-registry.js";
import { stringList, verifiedTools, type VerifiedTools } from "./child-launch.js";
import { beginAssignment } from "./prompt-submission.js";
import type { ReportInbox, Update } from "./report-inbox.js";
import type { Packet } from "./rpc.js";
import { noteAssistantCacheHit, recordOf, type ChildUsage } from "./usage.js";

export interface InputDelivery {
  followUp?: readonly string[];
  steering?: readonly string[];
  removed?: { queue: "followUp" | "steering"; text: string; queuedId?: string };
  firstUser?: boolean;
  batch?: boolean;
  lastResult?: Update;
  error?: string;
  cancelled?: boolean;
  verified?: VerifiedTools;
}

/** A generic failure mentioning cancellation is still a failure. */
export function isCancellationError(message: unknown): boolean {
  return typeof message === "string" && /^(?:AbortError:\s*)?(?:(?:(?:the|this) )?operation (?:was )?aborted|request (?:was )?aborted|aborted|cancelled|canceled)[.!]?$/i.test(message.trim());
}

const CONTINUES: readonly unknown[] = ["toolUse", "error", "aborted"];
const DIALOGS: readonly unknown[] = ["confirm", "select", "input", "editor"];

const blocksOf = (content: unknown) => Array.isArray(content) ? content.map(recordOf) : [];
const joinedText = (content: unknown) =>
  blocksOf(content).flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");

interface RunEvents {
  inbox: ReportInbox;
  usage: ChildUsage;
  persist(record: AgentRecord): void;
  changed(): void;
  update(record: AgentRecord, kind: string, text: string, finalAnswer?: boolean): Update;
}

export class ChildRuns {
  private activeRuns = new Set<string>();
  private abortIntents = new Map<string, { revision: number; awaitingStart: boolean }>();

  constructor(private readonly events: RunEvents) {}

  reset(id: string) {
    this.activeRuns.delete(id);
    this.abortIntents.delete(id);
  }

  markAbortIntent(record: AgentRecord) {
    if (this.activeRuns.has(record.id) || record.status === "working" || record.status === "waiting_input") {
      this.abortIntents.set(record.id, { revision: record.runRevision ?? 0, awaitingStart: !this.activeRuns.has(record.id) });
    }
  }

  abortAcknowledged(record: AgentRecord) {
    if (!this.activeRuns.has(record.id) && record.status !== "working") this.abortIntents.delete(record.id);
  }

  private beginAssignment(record: AgentRecord, task: string, id?: string, at?: string) {
    beginAssignment(record, task, id, at);
    this.events.persist(record);
  }

  private finishAssignment(record: AgentRecord, last: Update | undefined) {
    const kind = record.error ? "failure" : record.aborted ? "aborted" : "completed";
    if (record.assignment?.status === "running") record.assignment.status = record.error ? "failed" : record.aborted ? "cancelled" : "completed";
    const text = record.error || last?.text || (record.aborted ? "Work cancelled; child remains available for instructions." : "Run settled without a text response.");
    if (!last) last = this.events.inbox.appendUpdate(record, record.error ? "error" : kind, text);
    if (record.assignment && !record.assignment.finishedAt) {
      record.assignment.finishedAt = new Date().toISOString();
      record.assignment.resultCursor = last.cursor;
      record.resultReview = { assignmentId: record.assignment.id, status: this.events.inbox.wasReviewed(record, last) ? "reviewed" : "unreviewed" };
    }
    if (!this.events.inbox.announce(record, kind, text, last.cursor)) this.events.persist(record);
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
        this.events.persist(record);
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
      else if (record.assignment.task !== text) { record.assignment.task = text; this.events.persist(record); }
    }
  }

  private queueUpdate(record: AgentRecord, packet: Extract<Packet, { type: "queue_update" }>, delivery: InputDelivery) {
    const { steering = [], followUp = [] } = packet;
    if (!stringList(steering) || !stringList(followUp)) return;
    const queues = { steering, followUp };
    delivery.removed = undefined;
    for (const queue of ["steering", "followUp"] as const) {
      const before = delivery[queue], after = queues[queue];
      if (before?.length === after.length + 1) {
        const index = before.findIndex((text, i) => text !== after[i]);
        const text = before[index], pending = record.queuedAssignments;
        delivery.removed = { queue, text, queuedId: (pending?.find(q => q.task === text) ?? pending?.[0])?.id };
      }
      delivery[queue] = after;
    }
  }

  private started(record: AgentRecord, delivery: InputDelivery) {
    delivery.firstUser = true;
    record.runRevision = (record.runRevision ?? 0) + 1;
    this.activeRuns.add(record.id);
    const intent = this.abortIntents.get(record.id);
    if (intent?.awaitingStart) { intent.revision = record.runRevision; intent.awaitingStart = false; }
    else this.abortIntents.delete(record.id);
    delivery.removed = undefined;
    if (!delivery.lastResult) { record.aborted = false; record.error = undefined; }
    if (record.status === "stopping") { this.events.persist(record); return; }
    record.status = "working"; record.activity = "Working";
    this.events.persist(record);
  }

  private messageEnd(record: AgentRecord, packet: Extract<Packet, { type: "message_end" }>, delivery: InputDelivery) {
    const message = recordOf(packet.message);
    if (message?.role === "assistant") {
      record.usage = noteAssistantCacheHit(record.usage, message);
      this.events.usage.report(record, message.provider, message.model, message.usage, `msg:${message.responseId ?? message.timestamp ?? ""}`);
    }
    if (message?.role === "assistant" || message?.role === "toolResult") void this.events.usage.refresh(record);
    if (message?.role !== "assistant") return;
    delivery.firstUser = false; delivery.batch = false;
    const text = joinedText(message.content);
    const terminal = !CONTINUES.includes(message.stopReason) && !blocksOf(message.content).some(block => block?.type === "toolCall");
    const intent = this.abortIntents.get(record.id);
    const requestedAbort = intent && !intent.awaitingStart && intent.revision === (record.runRevision ?? 0);
    const cancelled = message.stopReason === "aborted" ||
      (message.stopReason === "error" && requestedAbort && isCancellationError(message.errorMessage));
    if (cancelled && record.status === "stopping" && delivery.error) record.lastError = delivery.error;
    delivery.cancelled = cancelled;
    delivery.error = !cancelled && message.stopReason === "error"
      ? typeof message.errorMessage === "string" && message.errorMessage || "Assistant request failed" : undefined;
    if (delivery.error) this.events.update(record, "provider_error", delivery.error);
    const update = text && !cancelled && !delivery.error ? this.events.update(record, "assistant", text, terminal) : undefined;
    delivery.lastResult = terminal ? update : undefined;
  }

  private entryAppended(record: AgentRecord, packet: Extract<Packet, { type: "entry_appended" }>, delivery: InputDelivery) {
    const entry = recordOf(packet.entry);
    if (!entry) return;
    if (entry.customType === "child-policy-check") {
      const verified = verifiedTools(entry.data);
      if (verified) delivery.verified = verified;
    }
    if (entry.type === "usage" && entry.usage) {
      this.events.usage.report(record, entry.provider, entry.model, entry.usage, `entry:${entry.id ?? entry.timestamp ?? ""}`);
    }
    if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") void this.events.usage.refresh(record);
  }

  private settled(record: AgentRecord, delivery: InputDelivery, aborted: unknown) {
    this.reset(record.id);
    record.error = delivery.error; record.aborted = !record.error && (!!delivery.cancelled || aborted === true);
    delivery.error = undefined; delivery.cancelled = false;
    if (record.status === "stopping") return;
    record.runRevision = (record.runRevision ?? 0) + 1;
    record.status = record.error ? "failed" : "idle";
    record.activity = record.error ? "Run failed; process remains available" : record.aborted ? "Work aborted; waiting for instructions" : "Waiting for instructions";
    record.uiRequests = [];
    this.events.inbox.expireInputNotices(record);
    this.finishAssignment(record, delivery.lastResult);
    delivery.lastResult = undefined; delivery.removed = undefined;
    void this.events.usage.refresh(record);
  }

  handle(record: AgentRecord, packet: Packet, delivery: InputDelivery) {
    switch (packet.type) {
      case "queue_update":
        return this.queueUpdate(record, packet, delivery);
      case "turn_start":
        delivery.batch = false;
        break;
      case "agent_start":
        return this.started(record, delivery);
      case "tool_execution_start":
        if (typeof packet.toolName !== "string") break;
        record.activity = `Tool: ${packet.toolName}`; this.events.changed(); break;
      case "message_start": {
        const { role, content = [] } = recordOf(packet.message) ?? {};
        if (role === "user" && (typeof content === "string" || Array.isArray(content))) {
          this.deliveredInput(record, delivery, typeof content === "string" ? content : joinedText(content));
        }
        delivery.removed = undefined;
        break;
      }
      case "message_end":
        return this.messageEnd(record, packet, delivery);
      case "entry_appended":
        return this.entryAppended(record, packet, delivery);
      case "turn_end":
      case "compaction_end":
        void this.events.usage.refresh(record); break;
      case "agent_settled":
        return this.settled(record, delivery, packet.aborted);
      case "extension_error":
        this.events.update(record, "extension_error", typeof packet.error === "string" && packet.error || JSON.stringify(packet)); break;
      case "extension_ui_request":
        return this.dialog(record, packet);
    }
  }

  /** Nobody can answer a dialog without a usable id, so report it instead of waiting for input. */
  private dialog(record: AgentRecord, packet: Extract<Packet, { type: "extension_ui_request" }>) {
    const { id, method } = packet;
    if (record.status === "stopping" || typeof method !== "string" || !DIALOGS.includes(method)) return;
    if (typeof id !== "string") { this.events.update(record, "extension_error", JSON.stringify(packet)); return; }
    record.uiRequests.push({ ...packet, id, method, title: "title" in packet && typeof packet.title === "string" ? packet.title : undefined });
    record.status = "waiting_input";
    this.events.inbox.report(record, "input_requested", JSON.stringify(packet), "input_requested", id);
  }
}
