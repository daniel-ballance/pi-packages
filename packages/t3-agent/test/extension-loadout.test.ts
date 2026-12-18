import assert from "node:assert/strict";
import { test } from "node:test";
import { LOADOUT_ENTRY } from "../extensions/t3-agent/src/index.ts";
import { T3, T3_TOOLS, fixture, startTurn, toolResult } from "./support/extension.ts";

test("supervised threads get Pi's read-only search tools", async () => {
  const f = fixture({ ...T3, T3_PI_RUNTIME_MODE: "approval-required" });
  await f.emit("session_start", { reason: "startup" });
  for (const name of ["grep", "find", "ls"]) assert.ok(f.active().includes(name), name);
  assert.match((await startTurn(f)).t3_agent!, /`read`, `grep`, `find`, `ls`, the built-in `tool_search` and the bridge's read-only T3 tools/);
});

test("/t3-agent loadout changes this session's tools and survives a restart", async () => {
  const f = fixture(T3);
  await f.emit("session_start", { reason: "startup" });
  const command = f.commands.get("t3-agent");
  await command.handler("loadout lean", f.ctx);
  assert.deepEqual(f.active(), ["read", "bash", "edit", "write", "mcp__t3-code__orchestrator_capabilities", "mcp__t3-code__delegate_task", "mcp__t3-code__task_status"]);
  assert.deepEqual(f.appended.findLast(([type]) => type === LOADOUT_ENTRY), [LOADOUT_ENTRY, { loadout: "lean" }]);
  await command.handler("loadout huge", f.ctx);
  assert.match(String(f.notices.at(-1)![0]), /Usage: \/t3-agent loadout lean\|standard\|full/);
  await command.handler("", f.ctx);
  assert.match(String(f.notices.at(-1)![0]), /Loadout: lean \(set for this session\)/);

  const restarted = fixture(T3, { branch: [{ type: "custom", customType: LOADOUT_ENTRY, data: { loadout: "full" } }] });
  await restarted.emit("session_start", { reason: "resume" });
  assert.equal(restarted.active().filter(name => name.startsWith("mcp__t3-code__")).length, T3_TOOLS.length);
  assert.match((await startTurn(restarted)).t3_agent!, /Active T3 tools: 12\b/);
});

test("a restarted loadout withdraws exactly this branch’s recorded additions", async () => {
  const prefix = "mcp__t3-code__";
  const baseline = ["read", "bash", ...T3_TOOLS.slice(0, 3).map(name => prefix + name), prefix + "html_render"];
  const first = fixture(T3, { active: baseline });
  await first.emit("session_start");
  await toolResult(first, "preview_open", { reuseExistingTab: false }, { tabId: "new", control: { ownedByCaller: true } });
  const branch = [...first.ctx.sessionManager.getBranch(), ...(await first.emit("turn_end", { entries: [] })).entries];
  const restart = fixture(T3, { branch, active: first.active() });
  await restart.emit("session_start");
  await restart.commands.get("t3-agent").handler("loadout lean", restart.ctx);
  await toolResult(restart, "t3_preview_close", { tabId: "new" }, {});
  assert.deepEqual(restart.active(), baseline);
});

test("an addition Pi refused does not confer ownership if another extension later activates it", async () => {
  const tool = "mcp__t3-code__html_preview";
  const excluded = new Set([tool]);
  const f = fixture(T3, { excluded });
  await f.emit("session_start");
  excluded.clear();
  f.reset([...f.active(), tool]);
  await f.commands.get("t3-agent").handler("loadout lean", f.ctx);
  assert.ok(f.active().includes(tool));
});

test("tree navigation does not use ownership from the branch just left", async () => {
  const branch: unknown[] = [];
  const f = fixture(T3, { branch });
  await f.emit("session_start");
  const restoredActive = ["read", "mcp__t3-code__html_preview"];
  f.reset(restoredActive);
  branch.splice(0, branch.length, { type: "custom", customType: LOADOUT_ENTRY, data: { loadout: "lean" } });
  await f.emit("session_tree");
  assert.deepEqual(f.active(), restoredActive);
});

test("switching to lean cannot withdraw tools now required by the bridge", async () => {
  const required = T3_TOOLS.map(name => "mcp__t3-code__" + name);
  for (const api of ["openai-completions", "openai-responses"]) {
    const direct = new Set(T3_TOOLS.slice(0, 3));
    const f = fixture(T3, { direct });
    await f.emit("session_start");
    f.ctx.model.api = api;
    // With no built-in search the bridge re-registers its optional tools direct.
    if (api === "openai-responses") for (const name of T3_TOOLS) direct.add(name);
    f.reset(["read", ...required]);
    await f.emit("model_select");
    await f.commands.get("t3-agent").handler("loadout lean", f.ctx);
    assert.deepEqual(f.active(), ["read", ...required], api);
  }
});

test("codemode-only reports T3 tools as active even though none are declared", async () => {
  const { createCodemodeToolDefinition } = await import(new URL("./extensions/codemode/tool.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
  const names = T3_TOOLS.slice(0, 3);
  const tools = names.map(n => ({ name: "mcp__t3-code__" + n, description: n, parameters: { type: "object", properties: {} } }));
  const { hiddenDeclarations } = createCodemodeToolDefinition({ getMode: () => "only" }).prepareLoadout({
    declared: tools, callable: tools, getExposure: () => "direct", getNamespace: () => undefined, getPromptGuidelines: () => [],
  });
  assert.deepEqual(hiddenDeclarations, tools.map(tool => tool.name));
  const f = fixture(T3, { t3Tools: names, active: ["codemode", ...hiddenDeclarations], settings: { codemode: { mode: "only" } } });
  await f.emit("session_start");
  const sections: Record<string, string> = {};
  await f.emit("before_agent_start", { systemPromptOptions: { sections, hiddenTools: hiddenDeclarations } });
  await f.commands.get("t3-agent").handler("status", f.ctx);
  for (const report of [sections.t3_agent!, String(f.notices.at(-1)![0])]) assert.match(report, /Active T3 tools: 3\b/);
  assert.doesNotMatch(sections.t3_agent!, /Use `tool_search` to declare deferred tools/);
  assert.match(sections.t3_agent!, /Look up deferred T3 tools with `await api\(\{ query, namespace: "t3-code" \}\)` inside codemode scripts/);
});

test("codemode-only leaves deferred T3 tools deferred while still activating supervised read-only built-ins and adapting reminders", async () => {
  const f = fixture(
    { ...T3, T3_PI_RUNTIME_MODE: "approval-required" },
    {
      active: ["codemode", "read", "bash", "mcp__t3-code__orchestrator_capabilities", "mcp__t3-code__delegate_task", "mcp__t3-code__task_status"],
      settings: { codemode: { mode: "only" } },
    },
  );
  await f.emit("session_start", { reason: "startup" });
  for (const name of ["grep", "find", "ls"]) assert.ok(f.active().includes(name), `${name} stays active for approval-free script calls`);
  for (const name of ["task_cancel", "html_render", "schedule_task"]) {
    assert.ok(!f.active().includes(`mcp__t3-code__${name}`), `${name} stays deferred so codemode.mode: only does not leak direct declarations`);
  }
  const sections = await startTurn(f);
  assert.doesNotMatch(sections.t3_agent!, /Use `tool_search` to declare deferred tools/);
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "tab-cm", available: true, control: { owner: "agent", ownedByCaller: true } });
  const settled = await f.emit("agent_before_settle", { outcome: "completed", entries: [] });
  assert.equal(settled?.continue, true);
  assert.match(settled.entries.at(-1).content, /tools\.mcp__t3_code__t3_preview_close` inside a codemode script/);
});

test("the prompt and status report actual active T3 counts for a partial or empty catalog", async () => {
  for (const count of [20, 0]) {
    const t3Tools = count ? Array.from({ length: 31 }, (_, i) => "tool_" + i) : [];
    const f = fixture(T3, { t3Tools, active: ["read", ...t3Tools.slice(0, count).map(name => "mcp__t3-code__" + name)] });
    await f.emit("session_start");
    await f.commands.get("t3-agent").handler("status", f.ctx);
    for (const report of [(await startTurn(f)).t3_agent!, String(f.notices.at(-1)![0])]) {
      assert.match(report, new RegExp(`Active T3 tools: ${count}\\b`));
      assert.doesNotMatch(report, /every T3 tool is declared|bridge's three/i);
    }
  }
});

test("the loadout is restored after another extension resets the active tools", async () => {
  const f = fixture(T3);
  await f.emit("session_start", { reason: "startup" });
  f.reset(["read", "bash"]);
  await f.emit("model_select");
  assert.deepEqual(f.active(), ["read", "bash", ...["task_cancel", "t3_thread_read", "request_secret", "html_preview", "html_render", "watch_pull_request", "schedule_task"].map(name => `mcp__t3-code__${name}`)]);
});
