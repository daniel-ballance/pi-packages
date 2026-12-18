import assert from "node:assert/strict";
import { test } from "node:test";
import { SubagentManager, type Notice } from "../extensions/subagents/src/manager.js";
import type { RpcChild } from "../extensions/subagents/src/rpc.js";
import { requireRegistry, setup } from "./support/manager.js";

test("consumed input restores assignment state and does not leave phantom work", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("CONSUME");
    assert.equal(a.lastSubmission?.disposition, "handled");
    assert.equal(a.assignment, undefined);
    assert.equal(a.status, "idle");
    assert.equal((await s.manager.wait([a.id], "all", 0)).wake, "settled");
    await s.manager.send(a.id, "complete");
    await s.manager.wait([a.id], "all", 2000);
    const assignment = structuredClone(s.manager.get(a.id).assignment);
    assert.equal((await s.manager.send(a.id, "CONSUME")).disposition, "handled");
    assert.deepEqual(s.manager.get(a.id).assignment, assignment);
    await s.manager.send(a.id, "slow-native");
    const running = structuredClone(s.manager.get(a.id).assignment);
    for (const behavior of ["steer", "followUp"] as const) {
      assert.equal((await s.manager.send(a.id, "CONSUME", behavior)).disposition, "handled");
      assert.deepEqual(s.manager.get(a.id).assignment, running);
      assert.deepEqual(s.manager.get(a.id).queuedAssignments ?? [], []);
      assert.equal(s.manager.get(a.id).status, "working");
    }
  } finally { await s.cleanup(); }
});

for (const task of ["HANDLED STREAMING", "HANDLED PENDING"]) test(`${task}: a handled prompt with outstanding work is not a no-run receipt`, async () => {
  const s = await setup();
  try {
    const { id } = await s.spawn("CONSUME");
    const receipt = await s.manager.send(id, task);
    assert.equal(receipt.disposition, "handled");
    assert.equal(receipt.workStarted, undefined);
    assert.equal(receipt.lastSubmission?.workStarted, undefined);
  } finally { await s.cleanup(); }
});

test("abort retains process, redirection works; resuming a live child must not close it", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow initial");
    const pid = a.pid;
    await assert.rejects(s.manager.resume(a.id), /already has a process/);
    assert.equal(s.manager.get(a.id).pid, pid);
    assert.equal((await s.manager.wait([a.id], "all", 0)).wake, "timeout");
    await assert.rejects(s.manager.send(a.id, "unqualified"), /Already working/);
    await s.manager.abort(a.id);
    assert.equal(s.manager.get(a.id).status, "idle");
    assert.equal(s.manager.get(a.id).pid, pid);
    await s.manager.send(a.id, "redirect");
    await s.manager.wait([a.id], "all", 2000);
    assert.ok(s.manager.read(a.id).updates.some(u => u.text === "2:redirect"));
    await s.manager.close(a.id);
    await s.manager.close(a.id);
    assert.equal(s.manager.get(a.id).status, "stopped");
    assert.throws(() => process.kill(pid!, 0), /ESRCH/);
  } finally { await s.cleanup(); }
});

test("kill uses immediate SIGKILL without calling graceful stop, rejects on failure, and permits retry", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-native");
    const child = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(a.id)!;
    const stop = child.stop.bind(child);
    child.stop = () => { throw new Error("graceful stop must never be called"); };
    const killed = await s.manager.kill(a.id);
    child.stop = stop;
    assert.equal(killed.status, "stopped");
    assert.equal(s.manager.get(a.id).pid, undefined);
    assert.equal(s.manager.get(a.id).assignment?.status, "cancelled");

    const b = await s.spawn("slow-native");
    const failing = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(b.id)!;
    const original = failing.kill.bind(failing);
    failing.kill = () => Promise.reject(new Error("simulated kill failure"));
    await assert.rejects(s.manager.kill(b.id), /simulated kill failure/);
    assert.ok(s.manager.get(b.id).unconfirmedStop);
    failing.kill = original;
    await s.manager.kill(b.id);
    assert.equal(s.manager.get(b.id).status, "stopped");
    assert.equal(s.manager.get(b.id).pid, undefined);
    assert.equal(s.manager.get(b.id).unconfirmedStop, undefined);
  } finally { await s.cleanup(); }
});

test("abort does not hide a genuine failure racing cancellation", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-genuine");
    await s.manager.abort(a.id);
    assert.equal(s.manager.get(a.id).status, "failed");
    assert.match(s.manager.pendingNotices().find(n => n.id === a.id && n.kind === "failure")!.text, /429 quota exceeded/);
  } finally { await s.cleanup(); }
});

for (const tasks of [["B original"], ["B original", "C original"]]) {
  test("Pi-delivered follow-ups without a new agent_start: " + tasks.join(", "), async () => {
    const s = await setup();
    try {
      const a = await s.spawn("queue-fixture-A");
      const original = s.manager.get(a.id).assignment!.id;
      for (const task of tasks) {
        assert.equal((await s.manager.send(a.id, task, "followUp")).disposition, "queued");
        assert.equal(s.manager.get(a.id).assignment!.id, original);
      }
      // The steer has the same text as a queued follow-up, but is not a new assignment.
      await s.manager.send(a.id, "B delivered", "steer");
      await s.manager.wait([a.id], "all", 2000);
      const record = s.manager.get(a.id), next = record.assignment!;
      assert.notEqual(next.id, original);
      assert.equal(next.task, tasks.map(t => t.replace("original", "delivered")).join("\n\n"));
      assert.deepEqual(record.queuedAssignments, []);
      assert.equal(next.status, "completed");
      assert.deepEqual(record.updates.filter(u => u.kind === "assistant").map(u => u.assignmentId), [original, next.id]);
      assert.deepEqual(s.manager.pendingNotices().map(n => n.text), ["answer A", "answer " + tasks.map(t => t.replace("original", "delivered")).join(" and ")]);
      await s.manager.send(a.id, "fresh");
      await s.manager.wait([a.id], "all", 2000);
      assert.equal(record.assignment!.task, "fresh");
      assert.notEqual(record.assignment!.id, next.id);
    } finally { await s.cleanup(); }
  });
}

test("a follow-up delivered by agent.continue before settlement preserves the earlier answer", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("queue-fixture-A");
    await s.manager.send(a.id, "B", "followUp");
    await s.manager.send(a.id, "between-runs", "steer");
    await s.manager.wait([a.id], "all", 2000);
    assert.deepEqual(s.notices.filter(n => n.kind === "completed").map(n => n.text), ["answer A", "answer B"]);
  } finally { await s.cleanup(); }
});

test("a cleared queue removal cannot bind to the next explicit send of identical text", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("queue-fixture-A");
    await s.manager.send(a.id, "B", "followUp");
    await s.manager.abort(a.id);
    await s.manager.send(a.id, "B");
    await s.manager.wait([a.id], "all", 2000);
    assert.deepEqual(s.notices.filter(n => n.kind === "completed").map(n => n.text), ["2:B"]);
  } finally { await s.cleanup(); }
});

test("assistant errors are provisional until settlement or exit commits the result and notice", async () => {
  const s = await setup(), incomplete: string[] = [];
  (s.manager as any).changed = () => {
    const { agents, pendingNotices } = requireRegistry(s.dir), a = agents[0];
    if (a?.assignment?.status === "running" && (a.error || a.updates.some((u: { kind: string }) => u.kind === "error"))) incomplete.push("premature failure report");
    if (a?.assignment && a.assignment.status !== "running" && (!a.resultReview || !a.assignment.finishedAt ||
        !pendingNotices.some((n: Notice) => n.cursor === a.assignment.resultCursor))) incomplete.push(a.assignment.status);
  };
  try {
    const a = await s.spawn("retry-success");
    await s.manager.wait([a.id], "all", 2000);
    assert.equal(s.manager.get(a.id).assignment?.status, "completed");
    assert.deepEqual(incomplete, []);
    assert.deepEqual(s.notices.map(n => [n.kind, n.text]), [["completed", "successful retry"]]);
  } finally { await s.cleanup(); }
});

test("a process exit during provider retry reports both the provider failure and exit reason", async () => {
  const s = await setup();
  try {
    const { id } = await s.spawn("exit-during-retry");
    await s.manager.wait([id], "all", 2000);
    const report = s.manager.read(id, undefined, false);
    assert.match(report.error!, /503 provider unavailable.*Child exited: code=2/i);
    assert.ok(report.updates.some(u => u.kind === "error" && u.text === report.error));
    assert.deepEqual(s.manager.pendingNotices().map(n => [n.kind, n.text]), [["failure", report.error]]);
    assert.equal(s.manager.get(id).assignment?.status, "failed");
  } finally { await s.cleanup(); }
});

test("closing during retry archives the provider error without a failure wake", async () => {
  const s = await setup();
  try {
    const { id } = await s.spawn("close-during-retry");
    const closed = await s.manager.close(id);
    assert.equal(closed.status, "stopped");
    assert.equal(closed.lastError, "503 provider unavailable");
    assert.ok(s.manager.read(id).updates.some(u => u.kind === "provider_error" && u.text === closed.lastError));
    assert.deepEqual(s.notices, []);
  } finally { await s.cleanup(); }
});

test("follow-up assignments remain queued until a new run and are not replayed after abort", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-native");
    const child = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(a.id)!;
    const request = child.request.bind(child);
    child.request = async (packet, timeout) => packet.type === "prompt" && packet.streamingBehavior === "followUp"
      ? undefined : request(packet, timeout);
    const original = s.manager.get(a.id).assignment?.id;
    await s.manager.send(a.id, "queued later", "followUp");
    assert.equal(s.manager.get(a.id).assignment?.id, original);
    assert.equal(s.manager.get(a.id).queuedAssignments?.length, 1);
    await s.manager.abort(a.id);
    assert.deepEqual(s.manager.get(a.id).queuedAssignments, []);
    child.request = request;
    await s.manager.send(a.id, "fresh task");
    await s.manager.wait([a.id], "all", 2000);
    assert.equal(s.manager.get(a.id).assignment?.task, "fresh task");
    assert.equal(s.manager.get(a.id).assignment?.status, "completed");
  } finally { await s.cleanup(); }
});

test("close and shutdown discard accepted follow-up metadata without reassigning active work", async () => {
  const s = await setup();
  let restored: SubagentManager | undefined;
  try {
    for (const ending of ["close", "shutdown"] as const) {
      const a = await s.spawn("slow-native");
      const child = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(a.id)!;
      const request = child.request.bind(child);
      child.request = async (packet, timeout) => packet.type === "prompt" && packet.streamingBehavior === "followUp"
        ? undefined : request(packet, timeout);
      await s.manager.send(a.id, `discard-${ending}`, "followUp");
      assert.equal(s.manager.get(a.id).queuedAssignments?.length, 1);
      assert.equal(s.manager.get(a.id).assignment?.task, "slow-native");
      if (ending === "close") await s.manager.close(a.id);
      else await s.manager.shutdown();
      assert.deepEqual(s.manager.get(a.id).queuedAssignments, []);
      assert.equal(s.manager.get(a.id).assignment?.task, "slow-native");
      if (ending === "shutdown") {
        restored = new SubagentManager(s.dir);
        assert.deepEqual(restored.get(a.id).queuedAssignments, []);
        assert.deepEqual(requireRegistry(s.dir).agents.find((r: { id: string }) => r.id === a.id).queuedAssignments, []);
      }
    }
  } finally { await restored?.shutdown(); await s.cleanup(); }
});

test("abort rejects if an acknowledged abort still reports streaming", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-native");
    const child = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(a.id)!;
    const request = child.request.bind(child);
    child.request = async (packet, timeout) => packet.type === "get_state" ? { isStreaming: true } : request(packet, timeout);
    await assert.rejects(s.manager.abort(a.id), /still reports streaming/);
    child.request = request;
  } finally { await s.cleanup(); }
});

test("failed runs stay addressable; crashes and bad protocol are reported", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("error");
    await s.manager.wait([a.id], "all", 2000);
    assert.equal(s.manager.get(a.id).status, "failed");
    await s.manager.send(a.id, "recover");
    await s.manager.wait([a.id], "all", 2000);
    assert.equal(s.manager.get(a.id).status, "idle");
    await assert.rejects(s.spawn("crash"), /Child exited/);
    await assert.rejects(s.spawn("malformed"), /JSON|Unexpected/);
  } finally { await s.cleanup(); }
});

test("agent_settled with aborted:true marks cancellation even without an aborted message_end", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("alpha");
    await s.manager.wait([a.id], "all", 2000);
    const record = (s.manager as any).records.get(a.id);
    record.assignment = { id: "a-cancel", task: "work", status: "running", at: new Date().toISOString() };
    (s.manager as any).event(record, { type: "agent_settled", aborted: true }, {});
    assert.equal(record.aborted, true);
    assert.equal(record.status, "idle");
    assert.equal(record.assignment.status, "cancelled");
  } finally { await s.cleanup(); }
});
