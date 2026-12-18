import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isContextOverflow, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { thinkingFor } from "../extensions/claude-subscription/src/models.js";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";
import { SessionStore } from "../extensions/claude-subscription/src/resume.js";
import { readTranscript } from "../extensions/claude-subscription/src/transcript.js";
import { fakeQuery, type Script } from "./support/claude.js";

const context = normalizeContext({
  systemPrompt: "Test",
  messages: [{ role: "user", content: "hello", timestamp: 1 }, { role: "user", content: "continue", timestamp: 2 }],
  tools: [{ name: "read", description: "Read", parameters: Type.Object({}) }],
});

function afterMicrotasks(count: number, callback: () => void): void {
  if (count === 0) callback();
  else queueMicrotask(() => afterMicrotasks(count - 1, callback));
}

function resumeRequest(t: TestContext, match: boolean) {
  const trace: string[] = [];
  const store = new SessionStore("unused");
  const { query, spawned } = fakeQuery(async claude => {
    trace.push("start");
    const close = claude.close.bind(claude);
    claude.close = () => { trace.push("close"); close(); };
    if (match) afterMicrotasks(6, shutdown);
    const user = await claude.user();
    trace.push("prompt");
    claude.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [] } });
    claude.result([user.uuid]);
  });
  const sub = new ClaudeSubscription({
    query, env: {}, version: "test",
    resume: { store, read: async () => async () => [{
      uuid: "last", type: "assistant", session_id: "saved", parent_tool_use_id: null, parent_agent_id: null, message: { content: "ok" },
    }] },
  });
  t.after(() => sub.closeSessions());
  function shutdown() {
    trace.push("shutdown");
    sub.closeSessions();
  }
  const model = sub.provider.getModels()[0];
  const transcript = readTranscript(context);
  store.candidates = async function* () {
    if (!match) afterMicrotasks(4, shutdown);
    else yield {
      sessionId: "saved", keys: [transcript.entries[0].key], lastUuid: "last", cwd: process.cwd(), paused: false,
      leadingKey: transcript.leadingKey, toolsKey: transcript.toolsKey, thinkingKey: JSON.stringify(thinkingFor(model, {}).thinking),
    };
  };
  store.save = async () => { trace.push("save"); return true; };
  const stream = sub.provider.streamSimple(model, context, { onPayload() { trace.push("payload"); } });
  return { sub, spawned, trace, stream };
}

test("shutdown after an empty resume lookup closes the new session", async t => {
  const { sub, spawned, trace, stream } = resumeRequest(t, false);
  assert.equal((await stream.result()).stopReason, "error");
  assert.deepEqual(trace, ["start", "payload", "shutdown", "close"]);
  assert.equal(sub.openSessions, 0);
  assert.equal(spawned[0].closed, true);
});

test("shutdown after resume startup closes the query once", async t => {
  const { sub, spawned, trace, stream } = resumeRequest(t, true);
  assert.equal((await stream.result()).stopReason, "error");
  assert.equal(spawned[0].options.resume, "saved");
  assert.deepEqual(trace, ["start", "payload", "shutdown", "close"]);
  assert.equal(sub.openSessions, 0);
});

async function turn(t: TestContext, script: Script, options: SimpleStreamOptions) {
  const { query, spawned } = fakeQuery(script);
  const sub = new ClaudeSubscription({ query, env: {}, version: "test" });
  t.after(() => sub.closeSessions());
  const message = await sub.provider.streamSimple(sub.provider.getModels()[0], context, options).result();
  return { message, claude: spawned[0], sub };
}

function lateAbort(t: TestContext, outcome: "overflow" | "failure" | "success") {
  const controller = new AbortController();
  return turn(t, async claude => {
    const { uuid } = await claude.user();
    claude.text("message", "hello", { uuids: [uuid], stop: outcome === "overflow" ? "model_context_window_exceeded" : "end_turn" });
    claude.result([uuid], outcome === "failure" ? { is_error: true, result: "API failure" } : {});
  }, {
    signal: controller.signal,
    onProviderStreamEvent(frame) {
      if ((frame as { type: string }).type === "result") afterMicrotasks(2, () => controller.abort());
    },
  });
}

test("a late abort preserves context overflow", async t => {
  const { message } = await lateAbort(t, "overflow");
  assert.equal(message.stopReason, "error");
  assert.equal(isContextOverflow(message), true);
});

test("a late abort preserves API errors", async t => {
  const { message } = await lateAbort(t, "failure");
  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "API failure");
});

test("a late abort does not interrupt a finished turn", async t => {
  const { message, claude } = await lateAbort(t, "success");
  assert.equal(message.stopReason, "stop");
  assert.equal(claude.interrupts, 0);
});

test("a synchronous payload error precedes a queued abort", async t => {
  const controller = new AbortController();
  const { message } = await turn(t, async () => {}, {
    signal: controller.signal,
    onPayload() {
      queueMicrotask(() => controller.abort());
      throw new Error("payload failed");
    },
  });
  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "payload failed");
});

test("an abort just after readiness interrupts delivered input", async t => {
  const controller = new AbortController();
  const { message, claude, sub } = await turn(t, async claude => {
    const user = await claude.user();
    claude.result([user.uuid]);
  }, {
    signal: controller.signal,
    onPayload() { afterMicrotasks(5, () => controller.abort()); },
  });
  assert.equal(message.stopReason, "aborted");
  assert.equal(claude.received.length, 1);
  assert.equal(claude.interrupts, 1);
  assert.equal(sub.openSessions, 1);
});

test("shutdown during setup also stops requests without resume", async t => {
  const { query, spawned } = fakeQuery(async claude => {
    const user = await claude.user();
    claude.result([user.uuid]);
  });
  const sub = new ClaudeSubscription({
    version: "test", env: {}, query,
    get knownTools() {
      sub.closeSessions();
      return undefined;
    },
  });
  t.after(() => sub.closeSessions());
  const message = await sub.provider.streamSimple(sub.provider.getModels()[0], context, {}).result();
  assert.equal(message.stopReason, "error");
  assert.equal(spawned.length, 0);
  assert.equal(sub.openSessions, 0);
});
