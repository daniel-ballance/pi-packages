import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";
import { fakeQuery, textOf, type Script } from "./support/claude.js";
import { SYSTEM, TOOLS, harness } from "./support/bridge.js";

/** A restart: a second provider over the same record store, and Claude Code's own copy of each session. */
async function restartable(t: TestContext) {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SessionStore } = await import("../extensions/claude-subscription/src/resume.js");
  const directory = mkdtempSync(join(tmpdir(), "claude-subscription-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  /** What Claude Code would have on disk, by session id: the chain of messages it reported. */
  const disk = new Map<string, { type: string; uuid: string; message: unknown }[]>();
  const start = (...scripts: (Script | undefined)[]) => {
    const { query, spawned } = fakeQuery(...scripts);
    const store = new SessionStore(directory);
    const save = store.save.bind(store);
    let saved = Promise.resolve(true);
    store.save = record => saved = save(record);
    const subscription = new ClaudeSubscription({
      version: "0.0.0-test", query, env: {}, cwd: () => "/work",
      resume: {
        store,
        read: async () => async sessionId => (disk.get(sessionId) ?? []) as never,
      },
    });
    t.after(() => subscription.closeSessions());
    const ask = async (messages: Message[]) => {
      const model = subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
      const message = await subscription.provider.streamSimple(model, normalizeContext({ systemPrompt: SYSTEM, messages, tools: TOOLS }), { reasoning: "high" }).result();
      messages.push(message);
      // Responses settle before the background hint write. A restart fixture needs
      // the record on disk, including on CI filesystems where fsync takes longer.
      assert.equal(await saved, true, "the resume hint was saved before restarting Pi");
      return message;
    };
    return { subscription, spawned, ask };
  };
  return { disk, start };
}

test("with sessions kept, a restarted Pi continues the conversation in Claude Code's own session", async t => {
  const { disk, start } = await restartable(t);
  const messages: Message[] = [{ role: "user", content: "remember 42", timestamp: 1 }];
  const first = start(async claude => {
    const user = await claude.user();
    claude.text("msg_1", "noted", { uuids: [user.uuid] });
    claude.emit({ type: "assistant", uuid: "uuid-a1", parent_tool_use_id: null, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "noted" }] } });
    claude.result([user.uuid]);
  });
  await first.ask(messages);
  const [original] = first.spawned;
  assert.equal(original.options.persistSession, true);
  assert.equal(typeof original.options.sessionId, "string");
  assert.equal(original.options.resume, undefined);
  disk.set(original.options.sessionId!, [
    { type: "user", uuid: "uuid-u1", message: { role: "user", content: "remember 42" } },
    { type: "assistant", uuid: "uuid-a1", message: { role: "assistant", content: [{ type: "text", text: "noted" }] } },
  ]);
  first.subscription.closeSessions();

  const second = start(async claude => {
    const user = await claude.user();
    claude.text("msg_2", "42", { uuids: [user.uuid] });
    claude.result([user.uuid]);
  });
  messages.push({ role: "user", content: "what was it?", timestamp: 2 });
  assert.equal((await second.ask(messages)).stopReason, "stop");
  const [resumed] = second.spawned;
  assert.equal(resumed.options.resume, original.options.sessionId);
  assert.equal(resumed.options.sessionId, undefined);
  assert.deepEqual(resumed.received.map(textOf), ["what was it?"], "only the new input is sent; the history is Claude Code's own");
});

test("a kept session that no longer matches is not trusted: the conversation is replayed from Pi's transcript", async t => {
  const { disk, start } = await restartable(t);
  const reply: Script = async claude => {
    const user = await claude.user();
    claude.text(`msg_${claude.options.sessionId ?? "resumed"}`, "ok", { uuids: [user.uuid] });
    claude.emit({ type: "assistant", uuid: "uuid-a1", parent_tool_use_id: null, message: { id: "m", role: "assistant", content: [{ type: "text", text: "ok" }] } });
    claude.result([user.uuid]);
  };
  const messages: Message[] = [{ role: "user", content: "one", timestamp: 1 }];
  const first = start(reply);
  await first.ask(messages);
  const sessionId = first.spawned[0].options.sessionId!;
  first.subscription.closeSessions();

  // Claude Code's copy went on after the record was written (another process, an interruption): its end is elsewhere.
  disk.set(sessionId, [
    { type: "user", uuid: "uuid-u1", message: { role: "user", content: "one" } },
    { type: "assistant", uuid: "uuid-a1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
    { type: "user", uuid: "uuid-u2", message: { role: "user", content: "something Pi never saw" } },
  ]);
  const second = start(reply);
  messages.push({ role: "user", content: "two", timestamp: 2 });
  await second.ask(messages);
  assert.equal(second.spawned[0].options.resume, undefined);
  assert.match(textOf(second.spawned[0].received[0]), /<history:[0-9a-f]{8}>[\s\S]*one[\s\S]*two$/);

  // Its copy is as recorded, but Claude Code refuses the session when asked to resume it.
  disk.set(sessionId, disk.get(sessionId)!.slice(0, 2));
  const third = start(async claude => {
    claude.initializationResult = async () => { throw new Error("No conversation found with session ID"); };
  }, reply);
  const again: Message[] = [messages[0], messages[1], { role: "user", content: "three", timestamp: 3 }];
  assert.equal((await third.ask(again)).stopReason, "stop");
  assert.equal(third.spawned[0].options.resume, sessionId);
  assert.equal(third.spawned[0].closed, true);
  assert.equal(third.spawned[1].options.resume, undefined, "a refusal falls back without the user seeing an error");
});

test("nothing is kept on disk unless the user asked for it, and one-off requests are never kept", async t => {
  const reply: Script = async claude => {
    const user = await claude.user();
    claude.text("msg", "ok", { uuids: [user.uuid] });
    claude.result([user.uuid]);
  };
  const h = harness(t, reply);
  h.user("hi");
  await h.ask();
  assert.equal(h.spawned[0].options.persistSession, false);
  assert.equal(h.spawned[0].options.sessionId, undefined);

  const { start } = await restartable(t);
  const kept = start(reply);
  const model = kept.subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
  await kept.subscription.provider.streamSimple(model, normalizeContext({ systemPrompt: "Summarise.", messages: [{ role: "user", content: "text", timestamp: 1 }], tools: [] }), { reasoning: "high" }).result();
  assert.equal(kept.spawned[0].options.persistSession, false, "a summary is not a conversation to come back to");
});

test("a kept session that is slow to start does not hold up an abort or outlive Pi's session", async t => {
  const { disk, start } = await restartable(t);
  const messages: Message[] = [{ role: "user", content: "one", timestamp: 1 }];
  const first = start(async claude => {
    const user = await claude.user();
    claude.text("msg_1", "ok", { uuids: [user.uuid] });
    claude.emit({ type: "assistant", uuid: "uuid-a1", parent_tool_use_id: null, message: { id: "m", role: "assistant", content: [{ type: "text", text: "ok" }] } });
    claude.result([user.uuid]);
  });
  await first.ask(messages);
  disk.set(first.spawned[0].options.sessionId!, [
    { type: "user", uuid: "uuid-u1", message: { role: "user", content: "one" } },
    { type: "assistant", uuid: "uuid-a1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ]);
  first.subscription.closeSessions();
  messages.push({ role: "user", content: "two", timestamp: 2 });
  const stalled = () => {
    let initialized!: () => void;
    const started = new Promise<void>(resolve => { initialized = resolve; });
    const script: Script = async claude => {
      claude.initializationResult = () => {
        initialized();
        return new Promise(() => {});
      };
    };
    return { script, started };
  };

  const aborting = stalled();
  const aborted = start(aborting.script);
  const model = aborted.subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
  const context = normalizeContext({ systemPrompt: SYSTEM, messages, tools: TOOLS });
  const controller = new AbortController();
  const stream = aborted.subscription.provider.streamSimple(model, context, { reasoning: "high", signal: controller.signal });
  await aborting.started;
  assert.equal(aborted.spawned.length, 1);
  controller.abort();
  assert.equal((await stream.result()).stopReason, "aborted");
  assert.equal(aborted.spawned[0].closed, true);
  assert.equal(aborted.subscription.openSessions, 0);

  const closing = stalled();
  const closed = start(closing.script);
  const late = closed.subscription.provider.streamSimple(model, context, { reasoning: "high" });
  await closing.started;
  closed.subscription.closeSessions();
  assert.match((await late.result()).errorMessage ?? "", /session ended/);
  assert.equal(closed.spawned[0].closed, true);
  assert.equal(closed.subscription.openSessions, 0);
});

test("a resumed session counts on from the totals kept with it, and takes the model's limits from its first turn", async t => {
  const { disk, start } = await restartable(t);
  const usage = (input: number, cost: number) => ({
    inputTokens: input, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
    costUSD: cost, contextWindow: 200_000, maxOutputTokens: 32_000,
  });
  const messages: Message[] = [{ role: "user", content: "one", timestamp: 1 }];
  const first = start(async claude => {
    const user = await claude.user();
    claude.text("msg_1", "ok", { uuids: [user.uuid] });
    claude.emit({ type: "assistant", uuid: "uuid-a1", parent_tool_use_id: null, message: { id: "m", role: "assistant", content: [{ type: "text", text: "ok" }] } });
    claude.result([user.uuid], { modelUsage: { "claude-opus-5-5": usage(100, 1) } });
  });
  await first.ask(messages);
  disk.set(first.spawned[0].options.sessionId!, [
    { type: "user", uuid: "uuid-u1", message: { role: "user", content: "one" } },
    { type: "assistant", uuid: "uuid-a1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ]);
  first.subscription.closeSessions();

  const second = start(async claude => {
    const user = await claude.user();
    claude.text("msg_2", "ok", { uuids: [user.uuid] });
    // Claude Code reports totals for the whole session, the first Pi process's turn included.
    claude.result([user.uuid], { modelUsage: { "claude-opus-5-5": usage(250, 2.5) } });
  });
  messages.push({ role: "user", content: "two", timestamp: 2 });
  await second.ask(messages);
  assert.equal(second.spawned[0].options.resume, first.spawned[0].options.sessionId);
  assert.deepEqual(second.subscription.spend, {
    costUsd: 1.5, turns: 1, models: { "claude-opus-5-5": { input: 150, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1.5 } },
  }, "only this process's turn is counted");
  const model = second.subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
  assert.deepEqual([model.contextWindow, model.maxTokens], [200_000, 32_000]);
});
