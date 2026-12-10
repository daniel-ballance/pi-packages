import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import childGuard from "../extensions/subagents/src/child-guard.js";
import subagents from "../extensions/subagents/index.js";
import { nativeTools } from "./native-tools.js";

test("child guard hides recursive and unselected tools and blocks later reactivation", () => {
  const old = process.env.PI_SUBAGENT_ALLOWED_TOOLS;
  process.env.PI_SUBAGENT_ALLOWED_TOOLS = JSON.stringify(["read", "subagent_spawn"]);
  let active = ["read", "bash", "subagent_spawn", "subagent_other"];
  const hooks = new Map<string, Function>();
  try {
    childGuard({
      on: (name: string, fn: Function) => hooks.set(name, fn),
      registerCommand: () => {},
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => { active = names; },
    } as unknown as ExtensionAPI);
    hooks.get("session_start")!();
    assert.deepEqual(active, ["read"]);
    assert.equal(hooks.get("tool_call")!({ toolName: "subagent_spawn" }).block, true);
    assert.equal(hooks.get("tool_call")!({ toolName: "bash" }).block, true);
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }), undefined);
    active.push("subagent_spawn");
    hooks.get("before_agent_start")!();
    assert.deepEqual(active, ["read"]);
  } finally {
    if (old === undefined) delete process.env.PI_SUBAGENT_ALLOWED_TOOLS;
    else process.env.PI_SUBAGENT_ALLOWED_TOOLS = old;
  }
});

test("managed source checks reject replacement tools, virtual/mismatched models, and register ambient MCP guard", () => {
  const saved = {
    sources: process.env.PI_SUBAGENT_TOOL_SOURCES,
    model: process.env.PI_SUBAGENT_MODEL,
    tools: process.env.PI_SUBAGENT_ALLOWED_TOOLS,
  };
  process.env.PI_SUBAGENT_ALLOWED_TOOLS = JSON.stringify(["read"]);
  process.env.PI_SUBAGENT_TOOL_SOURCES = JSON.stringify({ read: "builtin:read" });
  process.env.PI_SUBAGENT_MODEL = "test/stub:off";
  const hooks = new Map<string, Function>();
  let source = "builtin:read";
  try {
    childGuard({
      on: (name: string, fn: Function) => hooks.set(name, fn), registerCommand() {},
      getActiveTools: () => ["read"], setActiveTools() {},
      getAllTools: () => [{ name: "read", exposure: "direct", sourceInfo: { path: source } }],
    } as unknown as ExtensionAPI);
    assert.equal(typeof hooks.get("mcp_servers_change"), "function");
    const ctx = { model: { provider: "test", id: "stub", api: "test" } };
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }, ctx), undefined);
    source = "/unselected/override.ts";
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }, ctx).block, true);
    source = "builtin:read";
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }, { model: { ...ctx.model, api: "pi-virtual" } }).block, true);
    assert.equal(hooks.get("tool_call")!({ toolName: "read" }, { model: { ...ctx.model, id: "different" } }).block, true);
  } finally {
    if (saved.sources === undefined) delete process.env.PI_SUBAGENT_TOOL_SOURCES; else process.env.PI_SUBAGENT_TOOL_SOURCES = saved.sources;
    if (saved.model === undefined) delete process.env.PI_SUBAGENT_MODEL; else process.env.PI_SUBAGENT_MODEL = saved.model;
    if (saved.tools === undefined) delete process.env.PI_SUBAGENT_ALLOWED_TOOLS; else process.env.PI_SUBAGENT_ALLOWED_TOOLS = saved.tools;
  }
});

test("management extension registers nothing inside a marked child", () => {
  const old = process.env.PI_SUBAGENT;
  process.env.PI_SUBAGENT = "1";
  try { subagents(new Proxy({}, { get() { throw new Error("Child attempted to register manager API"); } }) as ExtensionAPI); }
  finally { if (old === undefined) delete process.env.PI_SUBAGENT; else process.env.PI_SUBAGENT = old; }
});

test("all ten subagent tools are registered directly", async () => {
  const tools = await nativeTools();
  assert.deepEqual(tools.filter(t => (t.exposure ?? "direct") === "direct").map(t => t.name).sort(), [
    "subagent_abort",
    "subagent_catalog",
    "subagent_close",
    "subagent_list",
    "subagent_read",
    "subagent_respond",
    "subagent_resume",
    "subagent_send",
    "subagent_spawn",
    "subagent_wait",
  ]);
  assert.equal(tools.length, 10);
  for (const tool of tools) {
    assert.ok((tool as { outputSchema?: unknown }).outputSchema, `${tool.name} declares outputSchema for codemode`);
  }
});

test("agent-facing spawn schema has no raw argument, executable or environment escape hatch", async () => {
  const tools: any[] = await nativeTools();
  const schema = tools.find(t => t.name === "subagent_spawn").parameters;
  for (const key of ["cliArgs", "executable", "executableArgs", "env", "inheritExtensions", "thinking"]) assert.equal(schema.properties[key], undefined);
  assert.ok(schema.required.includes("model"));
  assert.ok(schema.required.includes("tools"));
  assert.match(schema.properties.tools.description, /alwaysTools/);
  const wait = tools.find(t => t.name === "subagent_wait");
  assert.match(wait.description, /end your turn.*reports wake you/i);
  assert.match(wait.description, /ids.*mode.*all/i);
  assert.match(wait.parameters.properties.final.description, /last report/i);
});
