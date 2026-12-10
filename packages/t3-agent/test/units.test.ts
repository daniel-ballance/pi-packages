import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, mergeConfig, readConfig } from "../extensions/t3-agent/src/config.ts";
import { Ledger, observe, rebuild, resultPayload, ENTRY_TYPE } from "../extensions/t3-agent/src/ledger.ts";
import { contextualTools, desiredTools, nextActive, type ToolInfo } from "../extensions/t3-agent/src/loadout.ts";
import { buildSection } from "../extensions/t3-agent/src/prompt.ts";
import { modeLabel, runtimeMode, t3ToolName } from "../extensions/t3-agent/src/runtime.ts";
import { workspaceReader, type Exec } from "../extensions/t3-agent/src/workspace.ts";

// Recorded from real T3 sessions: results arrive as JSON text with no structured content.
const delegateResult = [{ type: "text", text: JSON.stringify({
  taskId: "node:delegated-task:abc", link: "<t3-thread://v2/env/thread:delegated-task:abc>", status: "running", workState: "working",
  model: "openai-codex/gpt-6.1-sol", next: "Completion wakes this thread, so end your turn.",
}) }];

test("runtime facts mirror the bridge", () => {
  assert.equal(t3ToolName("mcp__t3-code__delegate_task"), "delegate_task");
  assert.equal(t3ToolName("mcp__t3_code__task_status"), "task_status");
  assert.equal(t3ToolName("mcp__context7__query_docs"), undefined);
  assert.equal(runtimeMode({}), "full-access");
  assert.equal(runtimeMode({ T3_PI_RUNTIME_MODE: "bogus" }), "full-access");
  assert.equal(runtimeMode({ T3_PI_RUNTIME_MODE: "approval-required" }), "approval-required");
  assert.equal(modeLabel("auto"), "supervised");
  assert.equal(modeLabel("auto-accept-edits"), "auto-accept edits");
});

test("config merges user then trusted project files and reports bad values", () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-agent-config-"));
  try {
    const agent = join(dir, "agent"), project = join(dir, "project");
    mkdirSync(agent);
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(agent, "t3-agent.json"), JSON.stringify({ loadout: "full", tools: ["t3_worktree_status"], bogus: 1 }));
    writeFileSync(join(project, ".pi", "t3-agent.json"), JSON.stringify({ loadout: "lean", tools: ["Bad Name"] }));
    const env = { PI_CODING_AGENT_DIR: agent };
    const untrusted = readConfig(project, false, env);
    assert.deepEqual(untrusted.config, { loadout: "full", tools: ["t3_worktree_status"] });
    assert.equal(untrusted.problems.length, 1);
    const trusted = readConfig(project, true, env);
    assert.equal(trusted.config.loadout, "lean");
    assert.deepEqual(trusted.config.tools, ["t3_worktree_status"]);
    assert.equal(trusted.problems.length, 2);
    const problems: string[] = [];
    assert.deepEqual(mergeConfig(DEFAULT_CONFIG, [], "x", problems), DEFAULT_CONFIG);
    assert.match(problems[0]!, /expected a JSON object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the ledger records T3 handles from JSON text and closes them", () => {
  const ledger = new Ledger();
  const apply = (tool: string, input: Record<string, unknown>, content: { type: string; text?: string }[]) =>
    observe(tool, input, resultPayload(content)).forEach(update => ledger.apply(update));

  apply("delegate_task", { task: "Review the diff\nin detail", title: "Review the diff" }, delegateResult);
  apply("schedule_task", { title: "nightly", schedule: { type: "interval", everyMs: 1 } }, [{ type: "text", text: JSON.stringify({ scheduledTaskId: "scheduled-task:1", title: "nightly", nextRunAt: "2026-11-24T08:00:00.000Z" }) }]);
  apply("watch_pull_request", { url: "https://github.com/o/r/pull/7" }, [{ type: "text", text: '{"watching":true}' }]);
  apply("preview_open", { url: "http://localhost:3000" }, [{ type: "text", text: JSON.stringify({ tabId: "tab-1" }) }]);
  apply("t3_thread_launch", { title: "Nightly", message: "go" }, [{ type: "text", text: JSON.stringify({ threadId: "t-1", link: "<t3-thread://v2/e/t-1>" }) }]);
  apply("html_render", { path: "/x.html" }, [{ type: "text", text: "{}" }]);

  const text = ledger.render()!;
  assert.match(text, /delegate "Review the diff" taskId=node:delegated-task:abc, status working link <t3-thread:/);
  assert.match(text, /schedule "nightly" scheduledTaskId=scheduled-task:1, status enabled/);
  assert.match(text, /watching PR https:\/\/github\.com\/o\/r\/pull\/7/);
  assert.match(text, /preview tab tabId=tab-1/);
  assert.match(text, /thread "Nightly" <t3-thread:\/\/v2\/e\/t-1>/);
  assert.deepEqual(contextualTools(ledger).sort(), ["delete_scheduled_task", "t3_preview_close", "task_cancel", "unwatch_pull_request"]);

  apply("task_status", { taskId: "node:delegated-task:abc" }, [{ type: "text", text: JSON.stringify({ taskId: "node:delegated-task:abc", status: "completed", workState: "result_available", summary: "done" }) }]);
  apply("delete_scheduled_task", { scheduledTaskId: "scheduled-task:1" }, [{ type: "text", text: '{"deleted":true}' }]);
  apply("unwatch_pull_request", { repository: "o/r", number: 7 }, [{ type: "text", text: '{"host":"github.com","repository":"o/r","number":7,"watching":false}' }]);
  apply("t3_preview_close", { tabId: "tab-1" }, [{ type: "text", text: "{}" }]);
  assert.deepEqual(ledger.open().map(handle => handle.kind), ["thread"]);
  assert.deepEqual(ledger.forget("all"), [{ kind: "thread", id: "t-1", open: false }]);
  assert.equal(ledger.render(), undefined);
});

test("only titles supplied by the caller survive live observation and replay", () => {
  const prompt = "Unpublished payroll plan for Project Sample";
  const updates = [
    ...observe("schedule_task", { prompt }, { scheduledTaskId: "s", title: prompt }),
    ...observe("update_scheduled_task", { scheduledTaskId: "s", enabled: false }, { scheduledTaskId: "s", title: prompt }),
    ...observe("create_threads", { threads: [{ prompt }, { prompt, title: "Second review" }] },
      { threads: [{ threadId: "t1", title: prompt }, { threadId: "t2", title: prompt }] }),
  ];
  assert.doesNotMatch(JSON.stringify(updates), /Unpublished/);
  const ledger = new Ledger();
  rebuild(ledger, [{ kind: "schedule", id: "old", title: prompt, open: true }, ...updates]
    .map(data => ({ type: "custom", customType: ENTRY_TYPE, data })));
  assert.match(ledger.render()!, /Second review.*t2/);
  assert.match(ledger.render()!, /scheduledTaskId=old/);
  assert.doesNotMatch(ledger.render()!, /Unpublished/);
});

test("closing a handle discards its details before an id is reused", () => {
  const ledger = new Ledger();
  ledger.apply({ kind: "schedule", id: "s", open: true, explicitTitle: "Obsolete title" });
  ledger.apply({ kind: "schedule", id: "s", open: false });
  ledger.apply({ kind: "schedule", id: "s", open: true });
  assert.doesNotMatch(ledger.render()!, /Obsolete/);
});

test("a running delegate stays open until its result is read or it is cancelled", () => {
  const ledger = new Ledger();
  observe("delegate_task", { task: "x" }, resultPayload(delegateResult)).forEach(update => ledger.apply(update));
  observe("task_status", { taskId: "node:delegated-task:abc" }, { taskId: "node:delegated-task:abc", status: "running", workState: "waiting_for_children" }).forEach(update => ledger.apply(update));
  assert.equal(ledger.open("delegate")[0]!.status, "waiting_for_children");
  observe("task_cancel", { taskId: "node:delegated-task:abc" }, { status: "completed" }).forEach(update => ledger.apply(update));
  assert.equal(ledger.open("delegate").length, 0);
  // A send to a finished child thread starts a new task; a send to a live thread does not.
  assert.deepEqual(observe("t3_thread_send", { message: "Fix the review findings" }, { threadId: "t", link: "<l>", status: "starting" }), []);
  observe("t3_thread_send", { message: "Fix the review findings" }, { taskId: "node:task-2", link: "<l>", status: "running" }).forEach(update => ledger.apply(update));
  assert.deepEqual(ledger.open("delegate").map(handle => [handle.id, handle.explicitTitle]), [["node:task-2", undefined]]);
});

test("T3's encoded task id survives create, status, cancel and branch replay verbatim", () => {
  const taskId = "node:delegated-task:command%3Amcp%3Asession%3Adelegate-task%3Areview-1";
  const branch: { type: string; customType: string; data: unknown }[] = [];
  const ledger = new Ledger();
  function step(tool: string, input: Record<string, unknown>, result: Record<string, unknown>) {
    const updates = observe(tool, input, resultPayload([{ type: "text", text: JSON.stringify(result) }]));
    assert.deepEqual(updates.map(row => row.id), [taskId]);
    for (const data of updates) branch.push({ type: "custom", customType: ENTRY_TYPE, data });
    rebuild(ledger, branch);
    return ledger.open("delegate").map(row => [row.id, row.status]);
  }
  assert.deepEqual(step("delegate_task", { task: "Review the diff" }, { taskId, workState: "working", status: "running" }), [[taskId, "working"]]);
  assert.deepEqual(step("task_status", { taskId }, { taskId, workState: "waiting_for_children" }), [[taskId, "waiting_for_children"]]);
  assert.deepEqual(step("task_cancel", { taskId }, { status: "cancel_requested" }), [[taskId, "cancelling"]]);
  assert.deepEqual(step("task_cancel", { taskId }, { status: "cancelled" }), []);
  for (const tail of ["%", "%XZ", "/private", "x".repeat(1000)]) {
    assert.deepEqual(observe("delegate_task", {}, { taskId: taskId + tail }), []);
  }
});

test("a cancel receipt preserves the reported task state, including a pending cancel", () => {
  assert.deepEqual(observe("task_cancel", { taskId: "d" }, { status: "cancel_requested" }), [
    { kind: "delegate", id: "d", open: true, status: "cancelling" },
  ]);
  assert.deepEqual(observe("task_cancel", { taskId: "d" }, { status: "completed" }), [
    { kind: "delegate", id: "d", open: false, status: "completed" },
  ]);
  assert.deepEqual(observe("task_cancel", { taskId: "d" }, {}), []);
});

test("a wait that delivered the terminal result leaves no open task", () => {
  const ledger = new Ledger();
  observe("delegate_task", { mode: "wait", task: "check" }, { taskId: "d", status: "completed", workState: "result_available", summary: "done" })
    .forEach(update => ledger.apply(update));
  assert.deepEqual(ledger.open(), []);
});

test("a paused schedule exists until T3 reports deletion", () => {
  const ledger = new Ledger();
  const apply = (tool: string, result: Record<string, unknown>) =>
    observe(tool, { scheduledTaskId: "s" }, { scheduledTaskId: "s", ...result }).forEach(update => ledger.apply(update));
  rebuild(ledger, [{ type: "custom", customType: ENTRY_TYPE, data: { kind: "schedule", id: "legacy", open: false, status: "paused" } }]);
  assert.match(ledger.render() ?? "", /scheduledTaskId=legacy, status paused/);
  ledger.clear();
  apply("schedule_task", { enabled: false });
  assert.match(ledger.render() ?? "", /scheduledTaskId=s, status paused/);
  apply("update_scheduled_task", { enabled: true });
  assert.match(ledger.render() ?? "", /scheduledTaskId=s, status enabled/);
  apply("update_scheduled_task", { enabled: false });
  apply("delete_scheduled_task", { deleted: false });
  assert.match(ledger.render() ?? "", /scheduledTaskId=s, status paused/);
  apply("delete_scheduled_task", { deleted: true });
  assert.deepEqual(ledger.open(), []);
});

test("PR watches and unwatches share a verified forge key across spellings and restart", () => {
  const canonical = "https://github.com/org/repo/pull/7";
  const deep = `${canonical}/files#diff-file`;
  const callback = "https://webhook.site/00000000-0000-4000-8000-000000000000/hook/pull/3";
  const pr = { host: "github.com", repository: "Org/Repo", number: 7 };
  const ledger = new Ledger();
  const branch = [callback, "org/repo#7"].map(id => ({ kind: "pr", id, open: true }));
  const step = (tool: string, input: Record<string, unknown>, result: Record<string, unknown>) => {
    const rows = observe(tool, input, result);
    assert.doesNotMatch(JSON.stringify(rows), /diff-file|webhook\.site/);
    branch.push(...rows);
    rebuild(ledger, branch.map(data => ({ type: "custom", customType: ENTRY_TYPE, data })));
  };
  step("watch_pull_request", { url: deep }, { ...pr, url: deep, watching: true });
  assert.deepEqual(ledger.open().map(h => h.id), [canonical]);
  step("watch_pull_request", { url: canonical }, { ...pr, watching: false });
  assert.deepEqual(ledger.open(), []);
  step("unwatch_pull_request", { repository: pr.repository, number: 7 }, { ...pr, url: callback, watching: true });
  const other = { ...pr, host: "git.example.org" };
  step("watch_pull_request", other, { ...other, watching: true });
  assert.equal(ledger.open().length, 2);
  step("unwatch_pull_request", { url: deep }, { ...pr, watching: false });
  assert.equal(ledger.open().length, 1);
  step("unwatch_pull_request", other, { ...other, watching: false });
  step("watch_pull_request", { url: `${canonical}/files#3` }, { watching: true });
  assert.deepEqual(ledger.open().map(h => h.id), [canonical]);
  step("unwatch_pull_request", { repository: pr.repository, number: 7 }, { ...pr, watching: false });
  step("watch_pull_request", { url: callback }, { url: callback, watching: true });
  assert.deepEqual(ledger.open(), []);
});

test("pre-upgrade PR receipts survive replay without turning an unknown origin into a trusted link", () => {
  const ledger = new Ledger();
  const urls = ["https://gitlab.example.com/g/p/-/merge_requests/3", "https://forge.example:4431/team/repo/pulls/4"];
  const branch = ["o/r#7", ...urls].map(id => ({ type: "custom", customType: ENTRY_TYPE, data: { kind: "pr", id, status: "watching", open: true } }));
  rebuild(ledger, branch);
  assert.equal(ledger.open("pr").length, 3);
  assert.match(ledger.render()!, /watching PR o\/r#7/);
  assert.ok(contextualTools(ledger).includes("unwatch_pull_request"));
  assert.match(ledger.render()!, /#3@gitlab\.example\.com/);
  assert.doesNotMatch(ledger.render()!, /https:|g\/p|team\/repo/);
  // Structured results identify the same self-hosted watches without trusting the old URL path.
  for (const [host, repository, number] of [["gitlab.example.com", "g/p", 3], ["forge.example:4431", "team/repo", 4]]) {
    for (const update of observe("unwatch_pull_request", {}, { host, repository, number, watching: false })) ledger.apply(update);
  }
  assert.deepEqual(ledger.open().map(h => h.id), ["o/r#7"]);
  rebuild(ledger, [...branch, ...branch.map(e => ({ ...e, data: { kind: "pr", id: e.data.id, open: false } }))]);
  assert.deepEqual(ledger.open(), []);
});

test("devices use the reported host and id, including on an argument-less close", () => {
  const ledger = new Ledger();
  const apply = (tool: string, input: Record<string, unknown>, result: Record<string, unknown>) =>
    observe(tool, input, result, ledger).forEach(update => ledger.apply(update));
  apply("device_open", { platform: "ios" }, { device: { id: "sim", hostId: "mac-1" } });
  apply("device_open", { hostId: "mac-2", deviceId: "sim" }, {});
  assert.equal(ledger.open("device").length, 2);
  apply("device_close", {}, { device: { id: "sim", hostId: "mac-1" } });
  assert.equal(ledger.open("device").length, 1);
  assert.match(ledger.render()!, /deviceId=sim.*hostId=mac-2/);
  apply("device_close", { hostId: "mac-2", deviceId: "sim" }, {});
  assert.deepEqual(ledger.open("device"), []);
});

test("structured content wins over text when a bridge supplies it", () => {
  assert.deepEqual(resultPayload([{ type: "text", text: "{\"a\":1}" }], { content: [], structuredContent: { b: 2 } }), { b: 2 });
  assert.deepEqual(resultPayload([{ type: "text", text: "{\"a\":1}" }], null), { a: 1 });
  assert.equal(resultPayload([{ type: "text", text: "not json" }]), undefined);
});

test("rebuild replays only this package's entries on the branch", () => {
  const ledger = new Ledger();
  rebuild(ledger, [
    { type: "custom", customType: ENTRY_TYPE, data: { kind: "preview", id: "tab-1", open: true } },
    { type: "custom", customType: "other", data: { kind: "preview", id: "tab-2", open: true } },
    { type: "message" },
    { type: "custom", customType: ENTRY_TYPE, data: { kind: "preview", id: "tab-1", open: false } },
    { type: "custom", customType: ENTRY_TYPE, data: { kind: "pr", id: "https://github.com/o/r/pull/1", status: "watching" } },
  ]);
  assert.deepEqual(ledger.open().map(handle => handle.id), ["https://github.com/o/r/pull/1"]);
});

const tools: ToolInfo[] = [
  ...["orchestrator_capabilities", "delegate_task", "task_status", "task_cancel", "t3_thread_read", "request_secret", "html_preview", "html_render", "watch_pull_request", "schedule_task", "t3_preview_close", "t3_worktree_status"]
    .map(name => ({ name: `mcp__t3-code__${name}`, exposure: name === "delegate_task" ? "direct" : "deferred" })),
  { name: "mcp__t3_code__task_cancel", exposure: "hidden" },
  ...["grep", "find", "ls"].map(name => ({ name, exposure: "direct", sourceInfo: { source: "builtin", path: `builtin:${name}` } })),
];

test("loadouts declare existing T3 tools and, under supervision, Pi's read-only search", () => {
  const ledger = new Ledger();
  const base = { extra: [], ledger, allTools: tools };
  assert.deepEqual(desiredTools({ ...base, loadout: "lean", mode: "full-access" }), []);
  const standard = desiredTools({ ...base, loadout: "standard", mode: "full-access" });
  assert.deepEqual(standard, ["task_cancel", "t3_thread_read", "request_secret", "html_preview", "html_render", "watch_pull_request", "schedule_task"].map(name => `mcp__t3-code__${name}`));
  assert.deepEqual(desiredTools({ ...base, loadout: "lean", mode: "approval-required", extra: ["t3_worktree_status", "missing_tool"] }),
    ["mcp__t3-code__t3_worktree_status", "grep", "find", "ls"]);
  const full = desiredTools({ ...base, loadout: "full", mode: "full-access" });
  assert.equal(full.length, 12);
  assert.ok(!full.includes("mcp__t3_code__task_cancel"));
  // A tool named grep from an extension is not Pi's read-only builtin.
  assert.deepEqual(desiredTools({ ...base, allTools: [{ name: "grep", sourceInfo: { path: "/ext/grep.ts" } }], loadout: "lean", mode: "auto" }), []);
});

test("nextActive adds what is wanted and removes only what it added", () => {
  const first = nextActive(["read", "bash", "mcp__t3-code__html_render"], ["mcp__t3-code__html_render", "grep"], new Set());
  assert.deepEqual(first.active, ["read", "bash", "mcp__t3-code__html_render", "grep"]);
  assert.deepEqual([...first.managed], ["grep"]);
  assert.equal(first.changed, true);
  const second = nextActive(first.active, [], first.managed);
  assert.deepEqual(second.active, ["read", "bash", "mcp__t3-code__html_render"]);
  assert.equal(second.changed, true);
  assert.equal(nextActive(second.active, [], second.managed).changed, false);
});

test("the prompt section states mode, workspace, loadout and open handles", () => {
  const supervised = buildSection({
    mode: "approval-required",
    workspace: { root: "/home/u/.t3/worktrees/p/t3-1", branch: "feat/x", linked: true, mainCheckout: "/home/u/Code/p", t3Managed: true, defaultBranch: "origin/main" },
    active: 1,
    ledger: "- watching PR o/r#1",
  });
  assert.match(supervised, /Permission mode: supervised.*bridge asks for approval before bash/i);
  assert.match(supervised, /Workspace: `\/home\/u\/\.t3\/worktrees\/p\/t3-1`, branch `feat\/x` \(no upstream configured\)/);
  assert.match(supervised, /Git reports a linked worktree under T3's worktree directory/);
  assert.match(supervised, /already off the main checkout.*other threads or delegates may be using it/i);
  assert.doesNotMatch(supervised, /this thread's isolated worktree/i);
  assert.match(supervised, /origin\/HEAD.*`origin\/main`/);
  assert.doesNotMatch(supervised, /created for this thread|satisfies any instruction|not pushed/);
  assert.match(supervised, /Active T3 tools: 1\b/);
  assert.match(supervised, /use `delegate_task`: it is your subagent tool/);
  assert.match(supervised, /### Open T3 handles[\s\S]*watching PR o\/r#1/);

  const full = buildSection({ mode: "full-access", active: 31 });
  assert.match(full, /batch tool calls with `Promise\.allSettled`, not `Promise\.all`/, "a failed batch has ended the Pi process");
  assert.match(full, /Permission mode: full access\. The bridge asks for no approval in this mode\./);
  assert.doesNotMatch(full, /no tool call asks the user|leave no background process/i);
  assert.match(full, /Active T3 tools: 31\b/);
  assert.doesNotMatch(full, /Workspace:|Open T3 handles/);
  assert.match(buildSection({ mode: "auto-accept-edits", active: 0 }), /auto-accept edits\. The bridge accepts edit and write without approval/);
  assert.match(buildSection({ mode: "full-access", active: 0, workspace: { root: "/r", branch: "main", upstream: "origin/main", linked: false, t3Managed: false } }),
    /the repository's main checkout\. Other T3 threads may share it/);
  const codemodeOnly = buildSection({ mode: "full-access", active: 3, codemodeOnly: true, toolSearch: false });
  assert.match(codemodeOnly, /Look up deferred T3 tools with `await api\(\{ query, namespace: "t3-code" \}\)` inside codemode scripts/);
  assert.doesNotMatch(codemodeOnly, /tool_search/);
  assert.deepEqual(desiredTools({ loadout: "standard", extra: ["t3_worktree_status"], mode: "approval-required", ledger: new Ledger(), allTools: tools, codemodeOnly: true }),
    ["grep", "find", "ls"]);
});

test("readWorkspace reports a T3 worktree from git", async () => {
  const replies: Record<string, string | undefined> = {
    "rev-parse": "/home/u/.t3/worktrees/p/t3-1\n/home/u/Code/p/.git/worktrees/t3-1\n/home/u/Code/p/.git\nrefs/heads/feat/x",
    "worktree": "worktree /home/u/Code/p\nHEAD abc\nbranch refs/heads/main\n",
    "symbolic-ref": "origin/main",
  };
  const exec: Exec = async (_command, args) => {
    const key = args[0]!;
    const stdout = replies[key];
    return stdout === undefined ? { stdout: "", code: 128 } : { stdout, code: 0 };
  };
  assert.deepEqual(await workspaceReader(exec)("/home/u/.t3/worktrees/p/t3-1"), {
    root: "/home/u/.t3/worktrees/p/t3-1", branch: "feat/x", linked: true, mainCheckout: "/home/u/Code/p", t3Managed: true, defaultBranch: "origin/main",
  });
  assert.equal(await workspaceReader(async () => ({ stdout: "", code: 128 }))("/tmp"), undefined);
  assert.equal(await workspaceReader(async () => { throw new Error("no git"); })("/tmp"), undefined);
});
