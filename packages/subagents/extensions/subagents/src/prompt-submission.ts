import { randomUUID } from "node:crypto";
import type { RpcSessionState } from "@earendil-works/pi-coding-agent";
import type { AgentRecord, InputDisposition } from "./agent-registry.js";
import { RpcRejectedError, type RpcChild } from "./rpc.js";
import { noteAutoCompaction } from "./usage.js";

export function beginAssignment(record: AgentRecord, task: string, id: string = randomUUID(), at = new Date().toISOString()) {
  record.assignment = { id, task, status: "running", at };
  record.resultReview = undefined;
}

export function preparePrompt(record: AgentRecord, message: string, behavior?: "steer" | "followUp") {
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
  if (!queued && !message.startsWith("/") && record.assignment?.status !== "running") beginAssignment(record, message);
  else if (queued) (record.queuedAssignments ??= []).push(queued);
  return { previous, revision, priorAssignment, priorReview, queued };
}

type Submission = ReturnType<typeof preparePrompt>;

function withdrawAssignment(record: AgentRecord, { queued, priorAssignment, priorReview }: Submission) {
  if (queued) record.queuedAssignments = record.queuedAssignments?.filter(item => item !== queued);
  else if (record.assignment !== priorAssignment) {
    record.assignment = priorAssignment;
    record.resultReview = priorReview;
  }
}

function dispositionOf(response: unknown): InputDisposition {
  if (!response || typeof response !== "object" || !("disposition" in response)) return "unknown";
  const { disposition } = response;
  return disposition === "handled" || disposition === "started" || disposition === "queued" ? disposition : "unknown";
}

export function acceptPrompt(record: AgentRecord, submission: Submission, response: unknown) {
  const disposition = dispositionOf(response);
  record.lastSubmission = { disposition, at: new Date().toISOString() };
  if (disposition === "handled" && (submission.queued || record.runRevision === submission.revision)) {
    withdrawAssignment(record, submission);
  }
  return disposition;
}

/** A run may start while the state request is in flight. Never overwrite that newer run. */
export function reconcilePrompt(record: AgentRecord, submission: Submission, disposition: InputDisposition, state: RpcSessionState) {
  if (record.runRevision !== submission.revision) return false;
  record.usage = noteAutoCompaction(record.usage, state.autoCompactionEnabled);
  record.status = record.uiRequests.length ? "waiting_input" : state.isStreaming ? "working" : "idle";
  const noWork = disposition === "handled" && submission.previous === "idle" && state.isStreaming === false && state.pendingMessageCount === 0;
  if (noWork) {
    if (!record.lastSubmission) throw new Error("Missing prompt receipt");
    record.lastSubmission.workStarted = false;
  }
  if (record.status === "idle") record.activity = noWork ? "Input handled; no task run scheduled" : "Waiting for instructions";
  return noWork;
}

export function promptFailed(record: AgentRecord, submission: Submission, error: unknown, child: RpcChild, attached?: RpcChild) {
  if (error instanceof RpcRejectedError) {
    withdrawAssignment(record, submission);
  } else if (/^Error: RPC prompt timed out;/.test(String(error)) && attached === child) {
    record.uncertainSubmission ??= { at: new Date().toISOString(), reason: "Prompt acceptance timed out; a late run may still start." };
  }
  if (record.runRevision === submission.revision && attached) {
    if (String(error).includes("timed out")) record.activity = "Prompt acceptance unknown after timeout; inspect before retrying.";
    else record.status = submission.previous;
  }
}
