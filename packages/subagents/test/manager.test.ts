import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parseChildLimit } from "../extensions/subagents/src/child-limit.js";
import { SubagentManager } from "../extensions/subagents/src/manager.js";
import { cardsFromDetails, listingLine } from "../extensions/subagents/src/card.js";
import { JsonlDecoder, RpcChild } from "../extensions/subagents/src/rpc.js";
import { tempRoot } from "./support/temp-root.js";
import { fixture, requireRegistry, setup } from "./support/manager.js";

test("JSONL framing preserves Unicode separators and split records", () => {
  const packets: unknown[] = [];
  const decoder = new JsonlDecoder(packet => packets.push(packet));
  decoder.push('{"text":"a\u2028b\u2029');
  decoder.push('c"}\r\n\n{"n":2}\n');
  assert.deepEqual(packets, [{ text: "a\u2028b\u2029c" }, { n: 2 }]);
  assert.throws(() => new JsonlDecoder(() => {}, 8).push("123456789"), /exceeded/);
});

test("UI response transport awaits stdin write callback errors", async () => {
  const dir = tempRoot("subagent-rpc-write-");
  const rpc = new RpcChild({
    executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: dir, env: process.env,
    event() {}, stderr() {}, exit() {},
  });
  const stdin = rpc.child.stdin as typeof rpc.child.stdin & { write: (...args: any[]) => boolean };
  const originalWrite = stdin.write;
  try {
    stdin.write = ((_chunk: string, callback: (error?: Error | null) => void) => {
      setImmediate(() => callback(new Error("simulated stdin failure")));
      return true;
    }) as typeof stdin.write;
    await assert.rejects(rpc.respond({ type: "extension_ui_response", id: "ui-1", confirmed: false }), /simulated stdin failure/);
  } finally {
    stdin.write = originalWrite;
    await rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// The child closes its input and exits only on SIGTERM, so the failed write always comes first.
for (const [code, reason] of [
  [2, /^Child exited: code=2, signal=null; write E/],
  [0, /^Child closed its input: write E/],
] as const) test(`a failed write reports why the child ended: exit code ${code}`, async () => {
  const dir = tempRoot("subagent-rpc-exit-");
  const script = `process.on("SIGTERM", () => process.exit(${code})); require("node:fs").closeSync(0);
    console.log(JSON.stringify({ type: "extension_error" })); setInterval(() => {}, 1000)`;
  let inputClosed = () => {};
  const ready = new Promise<void>(resolve => { inputClosed = resolve; });
  const exits: (Error | undefined)[] = [];
  const rpc = new RpcChild({
    executable: process.execPath, args: ["-e", script], cwd: dir, env: process.env,
    event: () => inputClosed(), stderr() {}, exit: error => exits.push(error),
  });
  try {
    await ready;
    await assert.rejects(rpc.state(), { message: reason });
    await rpc.closed;
    assert.equal(exits.length, 1);
    assert.match(exits[0]?.message ?? "", reason);
  } finally {
    await rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("human SIGKILL rejects signal failure and unconfirmed close, then permits retry", async () => {
  const dir = tempRoot("subagent-rpc-kill-");
  const rpc = new RpcChild({
    executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: dir, env: process.env,
    event() {}, stderr() {}, exit() {},
  });
  const target = rpc as unknown as { signal: (signal: NodeJS.Signals, strict?: boolean) => Error | undefined };
  const originalSignal = target.signal.bind(rpc);
  try {
    target.signal = () => new Error("EPERM: signal rejected");
    await assert.rejects(rpc.kill(20), /EPERM/);
    assert.equal(rpc.child.exitCode, null);
    target.signal = () => undefined; // Simulate accepted signal with a wedged process that never closes.
    await assert.rejects(rpc.kill(25), /process close was not confirmed/);
    assert.equal(rpc.child.exitCode, null);
    target.signal = originalSignal;
    await rpc.kill();
    assert.equal(rpc.child.signalCode, "SIGKILL");
  } finally {
    target.signal = originalSignal;
    await rpc.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("parallel children, incremental read, follow-up and usage", async () => {
  const s = await setup();
  try {
    const [a, b] = await Promise.all([s.spawn("alpha"), s.spawn("beta")]);
    assert.notEqual(a.id, b.id);
    const settled = await s.manager.wait([a.id, b.id], "all", 2000);
    assert.equal(settled.wake, "settled");
    assert.equal(settled.ids.every(id => s.manager.get(id).status === "idle"), true);
    const first = s.manager.read(a.id);
    assert.ok(first.updates.some(u => u.text === "1:alpha"));
    assert.equal(s.manager.read(a.id).updates.length, 0);
    await s.manager.send(a.id, "follow-up");
    await s.manager.wait([a.id], "all", 2000);
    assert.ok(s.manager.read(a.id).updates.some(u => u.text === "2:follow-up"));
    assert.equal(s.notices.filter(n => n.kind === "completed").length, 3);
    assert.equal(s.manager.read(a.id, 0).gap, false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((s.manager.get(a.id).usage as { userMessages: number }).userMessages, 2);
  } finally { await s.cleanup(); }
});

test("idle usage entries refresh authoritative costs without an assistant event", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("CONSUME");
    await s.manager.send(a.id, "IDLE USAGE");
    const deadline = Date.now() + 2000;
    while ((s.manager.get(a.id).usage as { cost?: number })?.cost !== 0.25 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(s.manager.get(a.id).status, "idle");
    assert.equal((s.manager.get(a.id).usage as { cost: number }).cost, 0.25);
    assert.equal(s.manager.overview().totals.reportedCost, 0.25);
    assert.equal(s.manager.read(a.id).updates.some(update => update.kind === "assistant"), false);
  } finally { await s.cleanup(); }
});

test("listing keeps footer cache-hit and auto-compaction across usage refresh", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("footer-stats");
    await s.manager.wait([a.id], "all", 2000);
    await s.manager.refreshUsageSnapshots();
    const usage = s.manager.get(a.id).usage as { cacheHitRate?: number; autoCompaction?: boolean };
    assert.equal(usage.autoCompaction, true);
    assert.equal(usage.cacheHitRate, (300 / 420) * 100);
    const [card] = cardsFromDetails(s.manager.list().filter(agent => agent.id === a.id), "summary");
    assert.match(listingLine(card).text, new RegExp(`^\\* footer-stats \\(${a.id}\\) · unread · test/fake:medium · completed · \\d+s · 1 turn · ↑1\\.2k ↓340 R12k W800 CH71\\.4% 12\\.4%/272k \\(auto\\)$`));
  } finally { await s.cleanup(); }
});

test("usage and footer refresh before a multi-turn child settles, without double counting", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("live-usage");
    const deadline = Date.now() + 2000;
    while ((s.manager.get(a.id).usage as { cost?: number })?.cost !== 0.125 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(s.manager.get(a.id).status, "working");
    assert.equal((s.manager.get(a.id).usage as { assistantMessages: number }).assistantMessages, 1);
    assert.equal(s.manager.overview().totals.reportedCost, 0.125);
    assert.ok(s.costs.includes(0.125), "UI change callback receives mid-run cost");
    await s.manager.close(a.id);
    assert.equal(s.manager.overview().totals.reportedCost, 0.25);
  } finally { await s.cleanup(); }
});

test("acceptance before agent_start cannot cause a premature idle result", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("accept-before-start");
    assert.equal(a.status, "working");
    assert.equal((await s.manager.wait([a.id], "all", 0)).wake, "timeout");
    await s.manager.wait([a.id], "all", 2000);
    assert.ok(s.manager.read(a.id).updates.some(u => u.text === "late start finished"));
  } finally { await s.cleanup(); }
});

test("spawn, list, overview, summary and read return detached model-facing snapshots", async () => {
  const s = await setup();
  try {
    const spawned = await s.manager.spawn({ name: "snapshot", task: "split-settle", cwd: s.dir, executable: process.execPath, executableArgs: [fixture] });
    const id = spawned.id;
    const listed = s.manager.list()[0];
    const overview = s.manager.overview().agents[0];
    const summary = s.manager.summary(id);
    const read = s.manager.read(id, 0, false);
    for (const view of [spawned, listed, overview, summary]) {
      assert.equal(view.status, "working");
      assert.equal(view.assignment?.status, "running");
    }
    await s.manager.wait([id], "all", 2000);
    assert.equal(spawned.status, "working");
    for (const view of [spawned, listed, overview, summary, read]) {
      assert.equal(view.assignment?.status, "running", "earlier tool result must not change after completion");
    }
    assert.equal(s.manager.get(id).assignment?.status, "completed");

    // Mutating a returned DTO must not write back into the live manager or its registry.
    spawned.assignment!.task = "tampered";
    (overview.usage as { cost: number }).cost = 999;
    summary.resultReview = { assignmentId: "tampered", status: "reviewed" };
    read.updates[0].text = "tampered";
    read.assignment!.task = "tampered";
    assert.equal(s.manager.get(id).assignment?.task, "split-settle");
    assert.notEqual((s.manager.get(id).usage as { cost: number }).cost, 999);
    assert.notEqual(s.manager.get(id).updates[0].text, "tampered");
    assert.equal(s.manager.get(id).resultReview?.assignmentId, s.manager.get(id).assignment?.id);
    const stored = requireRegistry(s.dir).agents[0];
    assert.equal(stored.assignment.task, "split-settle");
  } finally { await s.cleanup(); }
});

test("read detaches UI packets without changing acknowledgement semantics", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("ui");
    assert.equal((await s.manager.wait([a.id], "all", 2000)).wake, "input");
    const peek = s.manager.read(a.id, undefined, false);
    assert.equal(s.manager.get(a.id).readCursor, 0);
    peek.uiRequests[0].title = "tampered";
    peek.updates[0].text = "tampered";
    assert.equal(s.manager.get(a.id).uiRequests[0].title, "Confirm test action?");
    assert.notEqual(s.manager.get(a.id).updates[0].text, "tampered");
    const receipt = s.manager.read(a.id);
    assert.ok(s.manager.get(a.id).readCursor > 0);
    assert.equal(s.manager.pendingNotices().some(n => n.id === a.id && n.kind === "input_requested"), false);
    assert.equal(receipt.uiRequests[0].title, "Confirm test action?");
  } finally { await s.cleanup(); }
});

test("dialog responses mutate pending UI only after transport queues the write", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("ui");
    const state = await s.manager.wait([a.id], "all", 2000);
    assert.equal(state.wake, "input");
    assert.equal(s.manager.read(a.id).uiRequests[0].id, "ui-1");
    const child = (s.manager as unknown as { children: Map<string, { respond(packet: Record<string, unknown>): Promise<void> }> }).children.get(a.id)!;
    const originalRespond = child.respond.bind(child);
    let rejectWrite: ((error: Error) => void) | undefined;
    child.respond = () => new Promise((_resolve, reject) => { rejectWrite = reject; });
    const pending = s.manager.respond(a.id, "ui-1", { confirmed: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(s.manager.get(a.id).status, "waiting_input");
    assert.equal(s.manager.get(a.id).uiRequests[0].id, "ui-1");
    await assert.rejects(s.manager.respond(a.id, "ui-1", { cancelled: true }), /already being submitted/);
    rejectWrite!(new Error("simulated write failure"));
    await assert.rejects(pending, /simulated write failure/);
    assert.equal(s.manager.get(a.id).status, "waiting_input");
    assert.equal(s.manager.get(a.id).uiRequests[0].id, "ui-1");
    child.respond = originalRespond;
    const delivered = await s.manager.respond(a.id, "ui-1", { confirmed: false });
    assert.deepEqual(delivered.responseDelivery, { transport: "queued", receipt: "unconfirmed" });
    await s.manager.wait([a.id], "all", 2000);
    assert.ok(s.manager.read(a.id).updates.some(u => u.text === "confirmed=false"));
    await assert.rejects(s.manager.respond(a.id, "ui-1", { cancelled: true }), /Unknown/);
  } finally { await s.cleanup(); }
});

test("a wait without a timeout holds until the child settles, and aborting it leaves the child working", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-unbounded");
    let outcome: string | undefined;
    const waiting = s.manager.wait([a.id], "all").then(end => { outcome = end.wake; return end; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(outcome, undefined, "still waiting after 300 ms");
    await s.manager.abort(a.id);
    assert.deepEqual(await waiting, { wake: "settled", ids: [a.id] });

    await s.manager.send(a.id, "slow-again");
    const stop = new AbortController();
    const cancelled = s.manager.wait([a.id], "all", undefined, stop.signal);
    await new Promise(resolve => setTimeout(resolve, 150));
    stop.abort();
    await assert.rejects(cancelled, /abort/i);
    assert.equal(s.manager.get(a.id).status, "working");
  } finally { await s.cleanup(); }
});

test("a queued message ends a wait without touching the child", async () => {
  const s = await setup();
  try {
    const a = await s.spawn("slow-message");
    let polls = 0;
    assert.equal((await s.manager.wait([a.id], "all", undefined, undefined, () => ++polls >= 3)).wake, "message");
    assert.equal(s.manager.get(a.id).status, "working");
  } finally { await s.cleanup(); }
});

test("in mode any, a child that needs input is the reason even when a sibling settled", async () => {
  const s = await setup();
  try {
    const [asking, done] = await Promise.all([s.spawn("ui"), s.spawn("alpha")]);
    await s.manager.wait([done.id], "all", 2000);
    assert.equal((await s.manager.wait([asking.id], "all", 2000)).wake, "input");
    assert.equal(s.manager.get(done.id).status, "idle");
    assert.equal((await s.manager.wait([asking.id, done.id], "any", 0)).wake, "input");
  } finally { await s.cleanup(); }
});

test("concurrency, reserved flags, env persistence, and cancelled waits", async () => {
  const s = await setup(parseChildLimit(1));
  try {
    const a = await s.manager.spawn({ name: "slow", task: "slow", cwd: s.dir, executable: process.execPath, executableArgs: [fixture], env: { TEST_SECRET: "never-persist-me" } });
    await assert.rejects(s.spawn("over limit"), /limit/);
    const signal = AbortSignal.abort();
    await assert.rejects(s.manager.wait([a.id], "all", 1000, signal), /abort/i);
    assert.equal(s.manager.get(a.id).status, "working");
    const registry = await readFile(join(s.dir, "registry.json"), "utf8");
    assert.equal(registry.includes("never-persist-me"), false);
    await s.manager.close(a.id);
    await assert.rejects(s.manager.resume(a.id), /environment overrides/);
    await assert.rejects(s.manager.spawn({ name: "bad", task: "x", cwd: s.dir, cliArgs: ["--no-session"] }), /manager-owned/);
  } finally { await s.cleanup(); }
});

test("onUsage reports each model-attributed usage entry once and defaultPiInvocation resolves binaries", async () => {
  const { defaultPiInvocation } = await import("../extensions/subagents/src/manager.js");
  assert.deepEqual(defaultPiInvocation("/usr/local/bin/pi", "/$bunfs/root/pi"), { executable: "/usr/local/bin/pi", executableArgs: [] });
  assert.deepEqual(defaultPiInvocation("/usr/bin/node", "/tmp/some-test-file.ts"), { executable: "pi", executableArgs: [] });

  const reported: unknown[] = [];
  const dir = tempRoot("subagent-usage-");
  const manager = new SubagentManager(dir, undefined, undefined, parseChildLimit(2), undefined, report => reported.push(report));
  try {
    const record: any = { id: "c1", name: "worker", status: "working", updates: [], cursor: 0, readCursor: 0, uiRequests: [], config: { cwd: dir }, sessionFile: join(dir, "s.jsonl"), logFile: join(dir, "l.log"), stderrFile: join(dir, "e.log"), createdAt: "", updatedAt: "", task: "t", hadEnvOverrides: false };
    (manager as any).records.set("c1", record);
    const msg = { role: "assistant", provider: "openai", model: "gpt-6.2-sol", responseId: "resp-1", content: [], stopReason: "stop", usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 130, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } } };
    (manager as any).event(record, { type: "message_end", message: msg }, {});
    (manager as any).event(record, { type: "message_end", message: msg }, {});
    assert.equal(reported.length, 1, "duplicate responseId is only reported once");
    assert.equal((reported[0] as any).provider, "openai");
    assert.equal((reported[0] as any).usage.cost.total, 0.003);
  } finally { await manager.shutdown(); await rm(dir, { recursive: true, force: true }); }
});

test("only shortened display copies write report files; a child retains at most its latest 100 saved reports", async () => {
  const s = await setup();
  try {
    const { id } = await s.spawn("short");
    await s.manager.wait([id], "all", 2000);
    const files = () => readdirSync(s.dir).filter(f => f.endsWith(".report"));
    assert.deepEqual(files(), []);
    const r = s.manager.get(id);
    for (let i = 0; i < 102; i++) s.manager.inbox.appendUpdate(r, "assistant", "x".repeat(12001), true);
    assert.equal(files().length, 100);
    assert.equal(r.savedReports!.length, 100);
  } finally { await s.cleanup(); }
});
