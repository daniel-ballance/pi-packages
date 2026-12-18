import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import t3Agent, { REMINDER_TYPE, STATUS_KEY } from "../extensions/t3-agent/src/index.ts";
import { ENTRY_TYPE } from "../extensions/t3-agent/src/ledger.ts";
import { T3, T3_TOOLS, fixture, startTurn, toolResult } from "./support/extension.ts";

test("outside T3 the package registers nothing", () => {
  const f = fixture({});
  assert.deepEqual(f.calls, []);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.commands.size, 0);
});

test("T3's command-discovery launch gets only the shortcuts, the skill and the status command name", async () => {
  const handlers = new Map<string, Function>(), commands = new Map<string, unknown>(), calls: string[] = [];
  const pi = new Proxy({ on: (name: string, h: Function) => handlers.set(name, h), registerCommand: (name: string, c: unknown) => commands.set(name, c) },
    { get(target, key: string) { calls.push(key); return (target as Record<string, unknown>)[key] ?? (() => { throw new Error(`unexpected pi.${key}`); }); } });
  const probe = ["pi", "--mode", "rpc", "--no-session", "--offline"];
  t3Agent(pi as never, { T3CODE_HOME: "/home/u/.t3" }, probe);
  assert.deepEqual([...handlers.keys()], ["resources_discover"]);
  assert.deepEqual([...commands.keys()], ["t3-agent"]);
  const discovered = handlers.get("resources_discover")!();
  assert.match(discovered.promptPaths[0], /packages\/t3-agent\/resources\/prompts$/);
  assert.match(discovered.skillPaths[0], /packages\/t3-agent\/resources\/skills$/);
  for (const [env, argv] of [[{}, probe], [{ T3CODE_HOME: "" }, probe], [{ T3CODE_HOME: "/x" }, ["pi", "--mode", "rpc", "--no-session"]], [{ T3CODE_HOME: "/x" }, ["pi", "--no-session", "--offline"]]] as const) {
    handlers.clear(); commands.clear();
    t3Agent(pi as never, env, argv);
    assert.equal(handlers.size + commands.size, 0, JSON.stringify([env, argv]));
  }
});

test("the default environment follows the process host", () => {
  const f = fixture(process.env);
  assert.equal(f.commands.has("t3-agent"), Boolean(process.env.T3_MCP_URL));
});

test("under T3 it contributes its skill and prompts and declares the standard loadout", async () => {
  const f = fixture(T3);
  const discovered = await f.emit("resources_discover", { cwd: "/tmp/project", reason: "startup" });
  assert.match(discovered.skillPaths[0], /packages\/t3-agent\/resources\/skills$/);
  assert.match(discovered.promptPaths[0], /packages\/t3-agent\/resources\/prompts$/);
  await f.emit("session_start", { reason: "startup" });
  assert.deepEqual(f.active().slice(7), ["task_cancel", "t3_thread_read", "request_secret", "html_preview", "html_render", "watch_pull_request", "schedule_task"].map(name => `mcp__t3-code__${name}`));
  assert.deepEqual(f.statuses.at(-1), [STATUS_KEY, "t3-agent: full access · standard loadout"]);
  const sections = await startTurn(f);
  assert.match(sections.t3_agent!, /Permission mode: full access/);
  assert.match(sections.t3_agent!, /Active T3 tools: 10\b/);
});

test("headless T3 sessions never call ctx.ui, including for command feedback or config warnings", async t => {
  const f = fixture(T3);
  f.ctx.hasUI = false;
  f.ctx.cwd = mkdtempSync(join(tmpdir(), "t3-agent-headless-"));
  t.after(() => rmSync(f.ctx.cwd, { recursive: true, force: true }));
  f.ctx.isProjectTrusted = () => true;
  mkdirSync(join(f.ctx.cwd, ".pi"));
  writeFileSync(join(f.ctx.cwd, ".pi", "t3-agent.json"), '{"loadout":"invalid"}');
  await f.emit("session_start");
  await startTurn(f);
  await toolResult(f, "schedule_task", {}, { scheduledTaskId: "s" });
  for (const command of ["status", "ledger", "loadout lean", "loadout bogus", "forget s", "forget missing", "unknown"]) {
    await f.commands.get("t3-agent").handler(command, f.ctx);
  }
  await f.emit("agent_settled");
  assert.deepEqual([f.statuses, f.notices], [[], []]);
  assert.match(f.messages[0]!.content, /Configuration problems:/);
  f.ctx.hasUI = true;
  await startTurn(f);
  assert.equal(f.notices.length, 1, "an unsent config warning was not marked delivered");
});

test("/t3-agent status separates unavailable tool names from invalid config and checks the live catalog", async t => {
  const t3Tools = [...T3_TOOLS];
  const f = fixture(T3, { t3Tools });
  f.ctx.cwd = mkdtempSync(join(tmpdir(), "t3-agent-catalog-"));
  t.after(() => rmSync(f.ctx.cwd, { recursive: true, force: true }));
  f.ctx.isProjectTrusted = () => true;
  mkdirSync(join(f.ctx.cwd, ".pi"));
  writeFileSync(join(f.ctx.cwd, ".pi", "t3-agent.json"), JSON.stringify({ tools: ["preview_open", "missing_tool", "Bad Name"] }));
  await f.emit("session_start");
  const status = async () => {
    await f.commands.get("t3-agent").handler("status", f.ctx);
    return String(f.notices.at(-1)![0]);
  };
  const report = await status();
  assert.match(report, /^Configured tools not in the current catalog: missing_tool\.$/m);
  assert.match(report, /Configuration problems:\n.*invalid tool name/i);
  assert.ok(f.active().includes("mcp__t3-code__preview_open"));
  t3Tools.push("missing_tool");
  assert.doesNotMatch(await status(), /not in the current catalog/);
});

test("composer status updates only when its displayed text changes", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  await f.emit("session_tree");
  await toolResult(f, "t3_thread_launch", {}, { threadId: "t" });
  await f.emit("agent_settled");
  await toolResult(f, "delegate_task", {}, { taskId: "d", status: "running" });
  await toolResult(f, "task_status", { taskId: "d" }, { status: "running", workState: "working" });
  await toolResult(f, "task_cancel", { taskId: "d" }, { status: "cancelled" });
  await f.emit("agent_settled");
  assert.deepEqual(f.statuses, [
    [STATUS_KEY, "t3-agent: full access · standard loadout"],
    [STATUS_KEY, "t3-agent: full access · standard loadout · 1 delegate"],
    [STATUS_KEY, "t3-agent: full access · standard loadout"],
  ]);
});

test("workspace refresh counts Git processes and follows changed refs and checkouts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, "main"), linked = join(dir, ".t3/worktrees/shared");
  mkdirSync(main);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git(main, "init", "-b", "main");
  git(main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
  git(main, "worktree", "add", "-b", "feature", linked);
  git(main, "tag", "feature"); // --abbrev-ref alone would report the branch as heads/feature.
  let processes = 0;
  const f = fixture(T3, { exec: async (cmd, args, { cwd }) => {
    assert.equal(cmd, "git");
    processes++;
    const { stdout, status } = spawnSync(cmd, args, { cwd, encoding: "utf8" });
    return { code: status ?? -1, stdout };
  } });
  const repeats = [];
  for (const cwd of [main, linked]) {
    f.ctx.cwd = cwd;
    await startTurn(f);
    for (let i = 0; i < 2; i++) {
      processes = 0;
      const section = (await startTurn(f)).t3_agent!;
      if (cwd === linked) assert.match(section, /other threads or delegates may be using it/i);
      repeats.push(processes);
    }
  }
  t.diagnostic(`Git processes per repeated prompt (main, main, linked, linked): ${repeats}`);
  assert.ok(repeats.every(n => n <= 2), String(repeats));
  git(linked, "branch", "--set-upstream-to=main");
  git(linked, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(linked, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const changed = (await startTurn(f)).t3_agent!;
  assert.match(changed, /branch `feature` \(upstream `main`\)/);
  assert.match(changed, /origin\/HEAD points to `origin\/main`/);
  git(linked, "checkout", "--detach");
  assert.match((await startTurn(f)).t3_agent!, /a detached HEAD/);
  git(linked, "checkout", "--orphan", "newborn");
  assert.match((await startTurn(f)).t3_agent!, /branch `newborn`/);
  f.ctx.cwd = dir;
  assert.doesNotMatch((await startTurn(f)).t3_agent!, /Workspace:/);
});

test("a forced system prompt gets the section appended instead", async () => {
  const f = fixture(T3);
  await f.emit("session_start", { reason: "startup" });
  const result = await f.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: { sections: {}, forceSystemPrompt: "forced" } });
  assert.match(result.systemPrompt, /^base\n\n## Pi under T3 Code/);
});

test("reused, human-owned, ambiguous and unavailable preview tabs do not trigger a close reminder", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  const owned = { owner: "agent", ownedByCaller: true };
  const human = { owner: "human", ownedByCaller: false };
  for (const [input, result] of [
    [{ tabId: "existing" }, { tabId: "existing", control: owned }],
    [{}, { tabId: "ambiguous", control: owned }],
    [{ reuseExistingTab: false }, { tabId: "reused", reused: true, control: owned }],
    [{ reuseExistingTab: false }, { tabId: "human", control: human }],
    [{ reuseExistingTab: false }, { tabId: "unknown" }],
    [{ tabId: "missing" }, { available: false, tabId: null }],
  ] as const) await toolResult(f, "preview_open", input, result);
  const settled = await f.emit("agent_before_settle", { entries: [], continue: false, outcome: "completed" });
  assert.ok(!settled?.continue);
  assert.ok(!settled?.entries.some((entry: any) => entry.customType === REMINDER_TYPE));
  assert.doesNotMatch((await startTurn(f)).t3_agent!, /tabId=missing|opened by you/);

  // A later observation that the user took over revokes an earlier ownership observation.
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "new", control: owned });
  await toolResult(f, "preview_status", {}, { tabId: "new", control: human });
  assert.ok(!(await f.emit("agent_before_settle", { entries: [], outcome: "completed" }))?.continue);

  // Server preview status also reports ownership of other tabs in the thread.
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "other", control: owned });
  await toolResult(f, "preview_status", {}, { tabId: "current", tabs: [{ tabId: "other", ...human }] });
  assert.ok(!(await f.emit("agent_before_settle", { entries: [], outcome: "completed" }))?.continue);
});

test("a new caller-owned preview tab left open gets one automated reminder before the reply", async () => {
  const f = fixture(T3);
  await f.emit("session_start", { reason: "startup" });
  await startTurn(f);
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "tab-9", control: { owner: "agent", ownedByCaller: true } });
  assert.ok(f.active().includes("mcp__t3-code__t3_preview_close"), "the close tool is declared while a tab is open");
  await toolResult(f, "preview_open", { tabId: "tab-9" }, { tabId: "tab-9", control: { owner: "agent", ownedByCaller: true } });
  const first = await f.emit("agent_before_settle", { entries: [], continue: false, outcome: "completed" });
  assert.equal(first.continue, true);
  assert.equal(first.entries[0].customType, ENTRY_TYPE);
  assert.equal(first.entries.at(-1).customType, REMINDER_TYPE);
  assert.match(first.entries.at(-1).content, /automated note from the t3-agent extension, not from the user/i);
  assert.match(first.entries.at(-1).content, /tab `tab-9`/);
  assert.equal(await f.emit("agent_before_settle", { entries: [], continue: false, outcome: "completed" }), undefined);

  // A tab closed in the same turn needs no reminder, and its close tool is withdrawn.
  await startTurn(f);
  await f.emit("tool_result", { toolName: "mcp__t3-code__t3_preview_close", toolCallId: "c2", isError: false, input: { tabId: "tab-9" }, content: [{ type: "text", text: "{}" }] });
  assert.ok(!f.active().includes("mcp__t3-code__t3_preview_close"));
  const settled = await f.emit("agent_before_settle", { entries: [], continue: false, outcome: "completed" });
  assert.equal(settled.continue, undefined);
});
