import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import type { TSchema } from "typebox";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerClaudeCode, type ClaudeCodeDetails, type ClaudeCodeHost } from "../extensions/claude-subscription/src/delegate.js";
import { registerWebTools } from "../extensions/claude-subscription/src/webtools.js";
import { fakeQuery } from "./support/claude.js";
import { call, result, scriptedQuery, searchDetails, type WebScript } from "./support/webtools.js";

const ctx = { cwd: process.cwd(), hasUI: false } as ExtensionToolContext;

function registered<Details>(register: (pi: ExtensionAPI) => void) {
  const tools: ToolDefinition<TSchema, Details>[] = [];
  register({ registerTool(tool: ToolDefinition<TSchema, Details>) { tools.push(tool); } } as ExtensionAPI);
  return tools[0];
}

async function search(script: WebScript) {
  const { query, processes } = scriptedQuery(script);
  const tool = registered(pi => registerWebTools(pi, { env: {}, cwd: ctx.cwd, loadQuery: async () => query }));
  const signal = new AbortController().signal;
  const output = await tool.execute("call", { query: "example" }, signal, undefined, ctx);
  assert.ok(processes[0].closed);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  return { output, controller: processes[0].options.abortController };
}

test("SDK cancellation preserves the transport error", async () => {
  const { output } = await search(async function* (process) {
    await Promise.resolve();
    process.options.abortController?.abort(new Error("write failed"));
    throw new Error("SDK transport error");
  });
  assert.equal(output.isError, true);
  assert.deepEqual(output.content, [{ type: "text", text: "SDK transport error" }]);
});

test("successful web searches leave no abort listeners", async () => {
  const { output, controller } = await search(async function* (process) {
    yield* call(process, "WebSearch", { query: "example" });
    yield result(searchDetails);
  });
  assert.ok(controller);
  assert.equal(output.isError, undefined);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("delegation reads the grace period when interrupted", async () => {
  const controller = new AbortController();
  const reads: number[] = [];
  let grace = 1;
  let accounted = false;
  const { query, spawned } = fakeQuery(async claude => {
    const user = await claude.user();
    claude.emit({ type: "system", subtype: "init", model: "model" });
    await claude.interrupted();
    claude.result([user.uuid]);
  });
  const host: ClaudeCodeHost = {
    env: {},
    get interruptGraceMs() { reads.push(grace); return grace; },
    loadQuery: async () => { grace = 80; return query; },
    onResult() { accounted = true; },
  };
  const tool = registered<ClaudeCodeDetails>(pi => registerClaudeCode(pi, host));
  const output = await tool.execute("call", { task: "test" }, controller.signal, () => controller.abort(), ctx);
  assert.deepEqual(reads, [80]);
  assert.equal(output.details?.status, "aborted");
  assert.equal(spawned[0].interrupts, 1);
  assert.ok(accounted);
});

test("delegation invokes update callbacks without a receiver", async () => {
  const { query } = fakeQuery(async claude => {
    const user = await claude.user();
    claude.emit({ type: "system", subtype: "init", model: "model" });
    claude.result([user.uuid]);
  });
  const tool = registered(pi => registerClaudeCode(pi, { env: {}, loadQuery: async () => query }));
  const receivers: unknown[] = [];
  await tool.execute("call", { task: "test" }, undefined, function (this: unknown) { receivers.push(this); }, ctx);
  assert.equal(receivers.length, 1);
  assert.equal(receivers[0], undefined);
});
