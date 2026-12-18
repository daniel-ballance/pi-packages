import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";
import { fakeQuery, textOf } from "./support/claude.js";
import { SYSTEM, TOOLS, harness, said } from "./support/bridge.js";

test("input sent with tool results is folded into the running turn, however Claude Code schedules it", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.toolUse("msg_1", [{ id: "toolu_1", name: "mcp__pi__bash", input: { command: "make" } }], [first.uuid]);
    const [result, steer] = await Promise.all([claude.call("toolu_1", "bash", { command: "make" }), claude.user()]);
    claude.text("msg_2", `built: ${said(result)}. `);
    // The steering message was not taken up by this turn, so another follows.
    claude.result([first.uuid], { queued_turn_count: 1 });
    claude.text("msg_3", `steered: ${textOf(steer)}`, { uuids: [steer.uuid] });
    claude.result([steer.uuid]);
  });
  h.user("Run make");
  h.answer((await h.ask()).message, { toolu_1: "ok" });
  h.user("Also run the tests");
  const { message, text } = await h.ask();
  assert.equal(text, "built: ok. steered: Also run the tests");
  assert.equal(message.stopReason, "stop");
  assert.equal(message.responseId, "msg_3");
  assert.equal(h.spawned.length, 1);
});

test("tool calls Pi never answered are closed out when the conversation moves on", async t => {
  let unanswered: CallToolResult | undefined;
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.toolUse("msg_1", [{ id: "toolu_1", name: "mcp__pi__bash", input: { command: "sleep 99" } }], [first.uuid]);
    const [result, next] = await Promise.all([claude.call("toolu_1", "bash", { command: "sleep 99" }), claude.user()]);
    unanswered = result;
    claude.text("msg_2", "moving on", { uuids: [next.uuid] });
    claude.result([first.uuid, next.uuid]);
  });
  h.user("Run it");
  await h.ask();
  h.user("Forget that.");
  assert.equal((await h.ask()).text, "moving on");
  assert.deepEqual(unanswered, { content: [{ type: "text", text: "No result provided" }], isError: true });
  assert.equal(h.spawned.length, 1);
});

test("a request that forbids tool calls presents no tools", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "summary", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("Summarise");
  await h.ask({ toolChoice: "none" });
  assert.deepEqual(await h.spawned[0].tools(), [], "the tool server is attached, and empty");
  assert.deepEqual(h.spawned[0].options.toolAliases, {});
});

test("a tool call Claude Code does not identify fails instead of hanging", async t => {
  let outcome: CallToolResult | undefined;
  const h = harness(t, async claude => {
    const first = await claude.user();
    outcome = await claude.call(undefined, "read", { path: "a" });
    claude.text("msg_1", "done", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("go");
  await h.ask();
  assert.equal(outcome?.isError, true);
  assert.match(said(outcome!), /could not match this call to a tool_use block/);
});

test("a tool Pi activates mid-conversation is added to the running session", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
    const second = await claude.user();
    claude.toolUse("msg_2", [{ id: "toolu_1", name: "mcp__pi__grep", input: { pattern: "x" } }], [second.uuid]);
    const found = await claude.call("toolu_1", "grep", { pattern: "x" });
    claude.text("msg_3", said(found));
    claude.result([second.uuid]);
  });
  h.user("hello");
  await h.ask();
  assert.deepEqual((await h.spawned[0].tools()).map(tool => tool.name), ["read", "bash"]);

  h.setTools([...TOOLS, { name: "grep", description: "Search files", parameters: Type.Object({ pattern: Type.String() }) }]);
  h.user("search for x");
  const called = await h.ask();
  assert.deepEqual(called.message.content, [{ type: "toolCall", id: "toolu_1", name: "grep", arguments: { pattern: "x" } }]);
  h.answer(called.message, { toolu_1: "x.ts:1" });
  assert.equal((await h.ask()).text, "x.ts:1");
  assert.equal(h.spawned.length, 1);
  assert.deepEqual((await h.spawned[0].tools()).map(tool => tool.name), ["read", "bash", "grep"]);
});

test("a session that never takes up a changed tool list is not carried on with the old one", async t => {
  const h = harness(t, async claude => {
    claude.ignoresToolChanges = true;
    const first = await claude.user();
    await claude.tools();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("hello");
  await h.ask();
  h.setTools([TOOLS[0]]);
  h.user("now without bash");
  const { message } = await h.ask();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /did not take up the changed tool list/);
  assert.equal(h.spawned[0].closed, true, "the next request starts a process that has the right tools");
  assert.deepEqual(h.spawned[0].received.map(textOf), ["hello"], "nothing was sent to a session with the wrong tools");
});

test("a call is given to the Pi tool it names, and a call Claude Code will refuse is not given to Pi at all", async t => {
  const dotted: Tool = { name: "read.file", description: "Read (dotted)", parameters: Type.Object({}) };
  const plain: Tool = { name: "read_file", description: "Read (plain)", parameters: Type.Object({}) };
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
    const second = await claude.user();
    claude.toolUse("msg_2", [
      // A tool registered after the session started has no alias in Claude Code, which refuses its bare name.
      { id: "toolu_1", name: "read_file", input: {} },
      // The wire name the dotted tool was given at the start still means the dotted tool.
      { id: "toolu_2", name: "mcp__pi__read_file", input: {} },
      { id: "toolu_3", name: "mcp__pi__no_such_tool", input: {} },
    ], [second.uuid]);
  });
  h.setTools([dotted]);
  h.user("hello");
  await h.ask();
  assert.deepEqual(h.spawned[0].options.toolAliases, { "read.file": "mcp__pi__read_file" });
  h.setTools([dotted, plain]);
  h.user("read");
  const { message, events } = await h.ask();
  assert.deepEqual(message.content, [{ type: "toolCall", id: "toolu_2", name: "read.file", arguments: {} }]);
  assert.equal(events.filter(event => event.type === "toolcall_start").length, 1, "the refused calls never reach Pi's stream");
  const tools = await h.spawned[0].tools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["read_file", tools.find(tool => tool.name !== "read_file")!.name].sort());
  assert.deepEqual(await h.spawned[0].call("toolu_3", "no_such_tool", {}), { content: [{ type: "text", text: "The tool no_such_tool is not available now." }], isError: true });
});

test("a turn whose only tool call is one Claude Code refuses carries on to the model's next message", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.toolUse("msg_1", [{ id: "toolu_1", name: "mcp__pi__gone", input: {} }], [first.uuid]);
    // Claude Code tells the model there is no such tool, and the model answers in text.
    claude.text("msg_2", "I can't do that here.");
    claude.result([first.uuid]);
  });
  h.user("use the gone tool");
  const { message, text } = await h.ask();
  assert.equal(message.stopReason, "stop");
  assert.equal(text, "I can't do that here.");
  assert.deepEqual(message.content.map(block => block.type), ["text"]);
});

test("every tool Pi has registered gets its alias at the start, since Claude Code takes them only once", async t => {
  const { query, spawned } = fakeQuery(async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  const subscription = new ClaudeSubscription({ version: "0.0.0-test", query, env: {}, cwd: () => "/work", knownTools: () => ["read", "bash", "grep", "todo.add"] });
  t.after(() => subscription.closeSessions());
  const model = subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
  await subscription.provider.streamSimple(model, normalizeContext({ systemPrompt: SYSTEM, messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: TOOLS })).result();
  assert.deepEqual(spawned[0].options.toolAliases, {
    read: "mcp__pi__read", bash: "mcp__pi__bash", grep: "mcp__pi__grep", "todo.add": "mcp__pi__todo_add",
  });
  assert.deepEqual((await spawned[0].tools()).map(tool => tool.name), ["read", "bash"], "only the active tools are offered");
});

test("malformed final tool-call JSON produces argumentsError instead of silently succeeding", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_bad", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 0 } } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_bad", name: "mcp__pi__read", input: {} } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"' } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
  });
  h.user("read it");
  const { message } = await h.ask();
  const call = message.content.find(block => block.type === "toolCall");
  assert.ok(call && call.type === "toolCall");
  assert.ok(typeof call.argumentsError === "string" && call.argumentsError.length > 0, "truncated JSON must record argumentsError");
});
