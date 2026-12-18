import assert from "node:assert/strict";
import { access, chmod, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parseChildLimit } from "../extensions/subagents/src/child-limit.js";
import { SubagentManager } from "../extensions/subagents/src/manager.js";
import type { RpcChild } from "../extensions/subagents/src/rpc.js";
import { fixture, requireRegistry, setup } from "./support/manager.js";

test("close bounds the wait after SIGKILL without freeing an unconfirmed slot, even on reopen", async () => {
  const s = await setup(parseChildLimit(1));
  const { id } = await s.spawn("until-abort");
  const child = (s.manager as any).children.get(id) as RpcChild;
  const signals: string[] = [];
  const intercept = child as any, signal = intercept.signal.bind(child);
  intercept.signal = (sig: string) => { signals.push(sig); };
  let watchdog: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      s.manager.close(id),
      new Promise<never>((_, reject) => { watchdog = setTimeout(() => reject(new Error("unbounded close")), 6500); }),
    ]);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(result.outcome, "unconfirmed");
    assert.equal(s.manager.capacity().available, 0);
    const recovered = new SubagentManager(s.dir, undefined, undefined, parseChildLimit(1));
    assert.equal(recovered.capacity().available, 0);
    assert.equal((await recovered.close(id)).outcome, "unconfirmed");
    await assert.rejects(recovered.resume(id), /unconfirmed/);
    await assert.rejects(recovered.spawn({ name: "another", task: "no", cwd: s.dir }), /limit/);
  } finally {
    clearTimeout(watchdog);
    intercept.signal = signal;
    await child.kill();
    assert.equal(s.manager.capacity().available, 1);
    await s.cleanup();
  }
});

for (const stop of ["close", "kill"] as const) test(`restart during ${stop} retains only a process whose death is unconfirmed`, async () => {
  const s = await setup(parseChildLimit(1));
  const { id } = await s.spawn("until-abort");
  const child = (s.manager as any).children.get(id) as RpcChild;
  const method = stop === "kill" ? "kill" : "stop";
  const original = child[method].bind(child);
  let entered!: () => void;
  const signalling = new Promise<void>(resolve => { entered = resolve; });
  let pending: string | undefined;
  child[method] = async () => { pending = requireRegistry(s.dir).agents[0].unconfirmedStop; entered(); throw new Error("no close receipt"); };
  try {
    if (stop === "kill") {
      const stopping = s.manager.kill(id);
      await signalling;
      await assert.rejects(stopping, /no close receipt/);
    } else {
      const stopping = s.manager.close(id);
      await signalling;
      assert.equal((await stopping).outcome, "unconfirmed");
    }
    assert.ok(pending, "durable before signalling");
    const restored = new SubagentManager(s.dir, undefined, undefined, parseChildLimit(1));
    assert.equal(restored.capacity().available, 0);
    await original();
    const gone = new SubagentManager(s.dir, undefined, undefined, parseChildLimit(1));
    assert.equal(gone.capacity().available, 1);
    assert.equal(gone.get(id).status, "stopped");
    assert.equal(requireRegistry(s.dir).agents[0].unconfirmedStop, undefined);
    await gone.shutdown();
  } finally { child[method] = original; await s.cleanup(); }
});

for (const shutdown of [true, false]) test(`late process events cannot write a successor's registry (shutdown=${shutdown})`, async () => {
  const s = await setup();
  const { id } = await s.spawn("until-abort");
  const child = (s.manager as any).children.get(id) as RpcChild;
  const stop = child.stop.bind(child);
  let successor: SubagentManager | undefined;
  try {
    if (shutdown) {
      child.stop = async () => { throw new Error("no close receipt"); };
      await assert.rejects(s.manager.shutdown(), /unconfirmed/);
    }
    successor = new SubagentManager(s.dir);
    const next = await successor.spawn({ name: "new", task: "new", cwd: s.dir, executable: process.execPath, executableArgs: [fixture] });
    await successor.wait([next.id], "all", 2000);
    const before = requireRegistry(s.dir);
    await child.kill();
    assert.deepEqual(requireRegistry(s.dir), before);
  } finally { child.stop = stop; await successor?.shutdown(); await s.cleanup(); }
});

test("timed-out prompt submission records uncertainSubmission and blocks reuse until close", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("initial");
    await s.manager.wait([a.id], "all", 2000);
    const child = (s.manager as unknown as { children: Map<string, RpcChild> }).children.get(a.id)!;
    const request = child.request.bind(child);
    child.request = async (packet, timeout) => packet.type === "prompt"
      ? Promise.reject(new Error("RPC prompt timed out; acceptance may be unknown. Inspect state before retrying."))
      : request(packet, timeout);
    await assert.rejects(s.manager.send(a.id, "maybe accepted"), /RPC prompt timed out/);
    assert.ok(s.manager.get(a.id).uncertainSubmission);
    assert.deepEqual(requireRegistry(s.dir).agents[0].uncertainSubmission, s.manager.get(a.id).uncertainSubmission);
    await assert.rejects(s.manager.send(a.id, "unsafe"), /uncertain prompt acceptance/);
    await assert.rejects(s.manager.abort(a.id), /acceptance remains unknown/);
    child.request = request;
    await s.manager.close(a.id);
    assert.equal(s.manager.get(a.id).uncertainSubmission, undefined);
  } finally { await s.cleanup(); }
});

test("uncertain acceptance survives crash-style reload and cannot be dismissed by closing a detached record", async () => {
  const s = await setup();
  let restored: SubagentManager | undefined;
  try {
    const a = await s.spawn("initial");
    await s.manager.wait([a.id], "all", 2000);
    await s.manager.shutdown();
    const registry = join(s.dir, "registry.json");
    const stored = JSON.parse(await readFile(registry, "utf8"));
    stored.agents[0].uncertainSubmission = { at: new Date().toISOString(), reason: "Prompt acceptance timed out" };
    await writeFile(registry, JSON.stringify(stored));
    restored = new SubagentManager(s.dir);
    assert.ok(restored.get(a.id).uncertainSubmission);
    assert.equal((await restored.close(a.id)).outcome, "unconfirmed");
    assert.equal(restored.capacity().live, 1, "a detached unconfirmed process still occupies a slot");
    await assert.rejects(restored.resume(a.id), /unconfirmed/);
  } finally { await restored?.shutdown(); await s.cleanup(); }
});

test("existing manager state permissions are repaired on reopen", { skip: process.platform === "win32" }, async () => {
  const s = await setup();
  let restored: SubagentManager | undefined;
  try {
    const a = await s.spawn("privacy");
    await s.manager.wait([a.id], "all", 2000);
    await s.manager.shutdown();
    const registry = join(s.dir, "registry.json");
    await chmod(s.dir, 0o777); await chmod(registry, 0o666);
    restored = new SubagentManager(s.dir);
    assert.equal((await stat(s.dir)).mode & 0o777, 0o700);
    assert.equal((await stat(registry)).mode & 0o777, 0o600);
  } finally { await restored?.shutdown(); await s.cleanup(); }
});

test("legacy records do not invent successful assignments; active saved assignments recover conservatively", async () => {
  const s = await setup();
  let restored: SubagentManager | undefined;
  try {
    const a = await s.spawn("slow-native");
    await s.manager.shutdown();
    const registry = join(s.dir, "registry.json");
    const stored = JSON.parse(await readFile(registry, "utf8"));
    delete stored.agents[0].assignment;
    delete stored.agents[0].resultReview;
    await writeFile(registry, JSON.stringify(stored));
    restored = new SubagentManager(s.dir);
    assert.equal(restored.get(a.id).assignment, undefined);
    await restored.shutdown();
    restored = undefined;
    stored.agents[0].assignment = { id: "prior", task: "unknown", status: "running", at: a.createdAt };
    stored.agents[0].queuedAssignments = [{ id: "stale", task: "do not replay", at: a.createdAt, startAt: 5 }];
    stored.agents[0].status = "working";
    await writeFile(registry, JSON.stringify(stored));
    restored = new SubagentManager(s.dir);
    assert.equal(restored.get(a.id).assignment?.status, "cancelled");
    assert.deepEqual(restored.get(a.id).queuedAssignments, []);
    assert.deepEqual(requireRegistry(s.dir).agents[0].queuedAssignments, []);
    assert.equal(restored.get(a.id).resultReview?.status, "unreviewed");
  } finally { await restored?.shutdown(); await s.cleanup(); }
});

test("dangling registry temp and log symlinks are rejected before creating their targets", { skip: process.platform === "win32" }, async () => {
  const s = await setup();
  const registryTarget = `${s.dir}-registry-target`, logTarget = `${s.dir}-log-target`;
  try {
    await symlink(registryTarget, join(s.dir, "registry.json.tmp"));
    assert.throws(() => s.manager.markNoticesDelivered([]), /Unsafe subagent state path/);
    await assert.rejects(access(registryTarget), error => (error as NodeJS.ErrnoException).code === "ENOENT");
    await rm(join(s.dir, "registry.json.tmp"), { force: true });

    const child = await s.spawn("privacy-log");
    await s.manager.wait([child.id], "all", 2000);
    await s.manager.shutdown();
    await rm(s.manager.get(child.id).logFile, { force: true });
    await symlink(logTarget, s.manager.get(child.id).logFile);
    assert.throws(() => new SubagentManager(s.dir), /Unsafe subagent state path/);
    await assert.rejects(access(logTarget), error => (error as NodeJS.ErrnoException).code === "ENOENT");
  } finally {
    await rm(registryTarget, { force: true }); await rm(logTarget, { force: true }); await s.cleanup();
  }
});

test("shutdown restores stopped metadata and resumes the saved conversation", async () => {
  const s = await setup();
  let restored: SubagentManager | undefined;
  try {
    const a = await s.spawn("alpha");
    await s.manager.wait([a.id], "all", 2000);
    await s.manager.shutdown();
    restored = new SubagentManager(s.dir);
    assert.equal(restored.get(a.id).status, "stopped");
    assert.equal(restored.get(a.id).pid, undefined);
    await restored.resume(a.id, "remember");
    await restored.wait([a.id], "all", 2000);
    assert.ok(restored.read(a.id).updates.some(u => u.text === "2:remember"));
  } finally { await restored?.shutdown(); await s.cleanup(); }
});

test("crash recovery preserves slot for a saved working child whose PID is still alive", async () => {
  const s = await setup(parseChildLimit(1));
  let restored: SubagentManager | undefined;
  try {
    const a = await s.spawn("until-abort");
    const child = (s.manager as any).children.get(a.id) as RpcChild;
    // Reopen without prior close(): the old child process is still running.
    restored = new SubagentManager(s.dir, undefined, undefined, parseChildLimit(1));
    assert.equal(restored.capacity().available, 0, "live recovered PID keeps its slot reserved");
    assert.ok(restored.get(a.id).unconfirmedStop);
    await assert.rejects(restored.resume(a.id), /unconfirmed/i);
    await child.kill();
    const afterExit = new SubagentManager(s.dir, undefined, undefined, parseChildLimit(1));
    assert.equal(afterExit.capacity().available, 1, "once PID exits, slot is freed");
    assert.equal(afterExit.get(a.id).status, "stopped");
    await afterExit.shutdown();
  } finally { await restored?.shutdown(); await s.cleanup(); }
});
