import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { cardsFromDetails, listingLine } from "../extensions/subagents/src/card.js";
import type { SubagentManager } from "../extensions/subagents/src/manager.js";
import { setup } from "./support/manager.js";

/**
 * A child is a separate process and may run another Pi version, so its packets only claim to have
 * the types in rpc.ts. A packet with a wrong field must be ignored. If a handler throws instead,
 * the parent stops a healthy child. One valid packet for every type child-runs.ts handles:
 */
const usage = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } };
const assistant = {
  role: "assistant", content: [{ type: "text", text: "progress" }, { type: "toolCall", id: "call", name: "read", arguments: {} }],
  provider: "test", model: "fake", usage, stopReason: "toolUse", responseId: "response", timestamp: 1,
};
const VALID: readonly { type: string; [field: string]: unknown }[] = [
  { type: "queue_update", steering: ["steer"], followUp: ["follow"] },
  { type: "turn_start" },
  { type: "agent_start" },
  { type: "tool_execution_start", toolCallId: "call", toolName: "read", args: { path: "a" } },
  { type: "message_start", message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } },
  { type: "message_end", message: assistant },
  { type: "message_end", message: { ...assistant, content: [{ type: "text", text: "failed" }], stopReason: "error", errorMessage: "provider failed" } },
  { type: "entry_appended", entry: { type: "custom", id: "entry", customType: "child-policy-check", data: { tools: ["read"], active: ["read"], errors: [] } } },
  { type: "entry_appended", entry: { type: "usage", id: "entry", provider: "test", model: "fake", usage } },
  { type: "turn_end" },
  { type: "compaction_end" },
  { type: "agent_settled", aborted: false },
  { type: "extension_error", error: "extension failed" },
  { type: "extension_ui_request", id: "dialog", method: "select", title: "Choose", options: ["a", "b"] },
];
const WRONG: readonly unknown[] = [undefined, null, true, 7, "text", [], [null], ["text"], {}];

/** `value` with one part, at any depth, replaced by each wrong value. Undefined drops the field. */
function* variants(value: unknown): Generator<unknown> {
  yield* WRONG;
  if (typeof value !== "object" || value === null) return;
  for (const [key, part] of Object.entries(value)) {
    for (const wrong of variants(part)) yield Array.isArray(value) ? value.with(Number(key), wrong) : { ...value, [key]: wrong };
  }
}

function* wrongPackets(): Generator<string> {
  for (const wrong of WRONG) if (wrong !== undefined) yield JSON.stringify(wrong);
  for (const { type, ...fields } of VALID) {
    for (const [field, value] of Object.entries(fields)) {
      for (const wrong of variants(value)) yield JSON.stringify({ type, ...fields, [field]: wrong });
    }
  }
}

const isText = (value: unknown) => value === undefined || typeof value === "string";

/** Read what the parent model and the user are shown about a child, and check that text is text. */
function brokenView(manager: SubagentManager, id: string): string | undefined {
  try {
    manager.overview();
    manager.inbox.news(id);
    const { updates } = manager.inbox.read(id, 0, false);
    const summary = manager.summary(id);
    const shown = [summary.activity, summary.error, summary.lastError, summary.assignment?.task, ...updates.map(u => u.text),
      ...summary.uiRequests.flatMap(request => [request.id, request.method, request.title])];
    if (!shown.every(isText)) return "saved a value that is not text";
    cardsFromDetails([summary], "summary").forEach(card => listingLine(card));
  } catch (error) { return `broke a listing: ${String(error)}`; }
}

test("the wrong-packet samples cover every packet type child-runs.ts handles", () => {
  const source = readFileSync(new URL("../extensions/subagents/src/child-runs.ts", import.meta.url), "utf8");
  const handled = [...source.matchAll(/^\s*case "(\w+)":/gm)].map(match => match[1]);
  assert.deepEqual([...new Set(VALID.map(packet => packet.type))].sort(), [...new Set(handled)].sort(), "add a valid sample to VALID");
});

test("a wrong field in any child packet is ignored and the child keeps working", { timeout: 60_000 }, async () => {
  const { manager, spawn, cleanup } = await setup();
  try {
    const attach = async () => {
      const { id } = await spawn("hello");
      const child = manager["children"].get(id);
      assert.ok(child);
      return { id, child };
    };
    let { id, child } = await attach();
    const send = (packet: string) => {
      child.child.stdout.emit("data", `${packet}\n`);
      return child["failure"] ? `stopped the child: ${child["failure"].message}` : brokenView(manager, id);
    };
    for (const packet of VALID) assert.equal(send(JSON.stringify(packet)), undefined, `valid ${packet.type}`);
    const problems = new Map<string, string>();
    for (const packet of wrongPackets()) {
      const problem = send(packet);
      if (!problem) continue;
      problems.set(problem, packet);
      await child.stop();
      ({ id, child } = await attach());
    }
    assert.deepEqual([...problems].map(([problem, packet]) => `${problem} <- ${packet}`), [],
      "A child packet's fields are unknown until checked. Check the type in child-runs.ts before using the field");
    await manager.send(id, "still there?");
    while (!manager.finalAnswer(id)?.endsWith(":still there?")) await setTimeout(5);
  } finally { await cleanup(); }
});
