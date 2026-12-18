import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { REMINDER_TYPE, STATUS_KEY } from "../extensions/t3-agent/src/index.ts";
import { ENTRY_TYPE } from "../extensions/t3-agent/src/ledger.ts";
import { T3, fixture, startTurn, toolResult } from "./support/extension.ts";

test("the ledger persists only bounded handle data, never URL credentials, prompts or arbitrary links", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  const webhook = "https://example.invalid/hooks/PRIVATE";
  await toolResult(f, "schedule_task", { prompt: "PRIVATE instructions" }, { scheduledTaskId: "s", webhookUrl: webhook });
  await toolResult(f, "preview_open", { url: webhook }, { tabId: "p", url: "https://user:PRIVATE@host/path?PRIVATE#PRIVATE" });
  await toolResult(f, "delegate_task", { title: `Deployment ${webhook}`, task: "PRIVATE instructions" }, { taskId: "d", model: "PRIVATE model", status: webhook, link: webhook });
  await toolResult(f, "t3_thread_send", { message: "PRIVATE child brief" }, { taskId: "d2" });
  await toolResult(f, "watch_pull_request", {}, { url: "https://user:PRIVATE@github.com/o/r/pull/7?PRIVATE#PRIVATE", watching: true });
  await toolResult(f, "watch_pull_request", {}, { url: webhook, watching: true });
  // A terminal pull/number alone does not make an arbitrary URL a canonical PR link.
  await toolResult(f, "watch_pull_request", {}, { url: "https://example.invalid/hooks/PRIVATE/redirect/pull/7", watching: true });
  await toolResult(f, "t3_thread_launch", { title: "Build `nightly`\nPRIVATE" }, { threadId: "t", link: "[PRIVATE](t3-thread://v2/e/t?PRIVATE#PRIVATE)" });
  await toolResult(f, "t3_thread_launch", { title: "a".repeat(1000) }, { threadId: "t2" });
  await toolResult(f, "t3_thread_launch", {}, { threadId: "x".repeat(1000) });
  const { entries } = await f.emit("turn_end", { entries: [] });
  const data = entries.map((e: any) => e.data);
  const prompt = (await startTurn(f)).t3_agent!;
  for (const receipt of [JSON.stringify(data), prompt]) {
    assert.doesNotMatch(receipt, /PRIVATE|hooks\/|user:|detail|`nightly`|[ax]{256}/);
    assert.match(receipt, /https:\/\/github\.com\/o\/r\/pull\/7/);
    assert.match(receipt, /<t3-thread:\/\/v2\/e\/t>/);
  }
});

test("old branch entries pass the same privacy and type checks when replayed", async () => {
  const data = [
    { kind: "schedule", id: "s", open: true, detail: "webhook https://example.invalid/PRIVATE" },
    { kind: "preview", id: "p", open: true, detail: "https://u:PRIVATE@example.invalid/#PRIVATE" },
    { kind: "delegate", id: "d", open: true, status: "PRIVATE detail", link: "https://example.invalid/PRIVATE", title: "Go to https://example.invalid/PRIVATE" },
    { kind: "pr", id: "https://u:PRIVATE@github.com/o/r/pull/7?PRIVATE#PRIVATE", open: true },
    { kind: "thread", id: "t", link: "<t3-thread://v2/e/t?PRIVATE#PRIVATE>", open: true },
    { kind: "thread", id: "https://example.invalid/PRIVATE", open: true },
    { kind: "thread", id: "t-bad", open: "PRIVATE" },
    { kind: "PRIVATETYPE", id: "t", open: true },
  ];
  const f = fixture(T3, { branch: data.map(data => ({ type: "custom", customType: ENTRY_TYPE, data })) });
  await f.emit("session_start");
  await f.commands.get("t3-agent").handler("ledger", f.ctx);
  for (const receipt of [String(f.notices.at(-1)![0]), (await startTurn(f)).t3_agent!]) {
    assert.doesNotMatch(receipt, /PRIVATE|t-bad/);
    assert.match(receipt, /scheduledTaskId=s/);
    assert.match(receipt, /https:\/\/github\.com\/o\/r\/pull\/7/);
    assert.match(receipt, /<t3-thread:\/\/v2\/e\/t>/);
  }
});

test("scoped handles replay as unconfirmed until observed; foreign watches, rewinds and forks stay separate", async () => {
  const session = SessionManager.inMemory();
  const f = fixture(T3, { sessionId: session.getSessionId() });
  await f.emit("session_start");
  await toolResult(f, "orchestrator_capabilities", {}, { parentThreadId: "thread:here", runtimeMode: "auto", providers: [] });
  await toolResult(f, "t3_environment_links", {}, { environmentId: "env-here", links: [], notListed: "" });
  const before = session.appendCustomEntry("before-handles", {});
  await toolResult(f, "delegate_task", { task: "check" }, { taskId: "d", status: "running", workState: "working" });
  await toolResult(f, "schedule_task", { prompt: "check" }, { scheduledTaskId: "s", enabled: true });
  const pr = { host: "github.com", repository: "o/r", number: 7, url: "https://github.com/o/r/pull/7", watching: true, wasWatching: false };
  await toolResult(f, "watch_pull_request", { url: pr.url }, pr);
  for (const input of [{ threadId: "elsewhere" }, { threadId: "thread:here", environmentId: "env-remote" }]) {
    await toolResult(f, "unwatch_pull_request", { url: pr.url, ...input }, { ...pr, watching: false, wasWatching: true });
  }
  assert.match((await startTurn(f)).t3_agent!, /watching PR .*\/pull\/7/);
  const { entries } = await f.emit("turn_end", { entries: [] });
  assert.deepEqual(entries.map((e: any) => e.data.target), [undefined, undefined, undefined, { threadId: "elsewhere" }, { environmentId: "env-remote", threadId: "thread:here" }]);
  for (const { data } of entries) assert.deepEqual(data.scope, { sessionId: session.getSessionId(), threadId: "thread:here", environmentId: "env-here" });
  for (const entry of entries) session.appendCustomEntry(entry.customType, entry.data);
  const branch = session.getBranch();
  const resumed = fixture(T3, { sessionId: session.getSessionId(), branch });
  await resumed.emit("session_start");
  const open = (await startTurn(resumed)).t3_agent!;
  for (const key of ["taskId=d", "scheduledTaskId=s", "watching PR"]) {
    const line = open.split("\n").find(line => line.includes(key)) ?? "";
    assert.match(line, /recorded in thread thread:here.*not yet confirmed/i, key);
  }
  await toolResult(resumed, "t3_thread_list", {}, { currentThreadId: "thread:other", threads: [], nextCursor: null, total: 0 });
  assert.doesNotMatch((await startTurn(resumed)).t3_agent!, /watching PR|taskId=d|scheduledTaskId=s/);
  await toolResult(resumed, "t3_thread_list", {}, { currentThreadId: "thread:here", threads: [], nextCursor: null, total: 0 });
  assert.match((await startTurn(resumed)).t3_agent!, /watching PR .*not yet confirmed/i);
  await toolResult(resumed, "t3_environment_read", {}, { environmentId: "env-remote", label: "Other", preferences: {} });
  assert.doesNotMatch((await startTurn(resumed)).t3_agent!, /watching PR/);
  await toolResult(resumed, "t3_environment_read", {}, { environmentId: "env-here", label: "Local", preferences: {} });
  const confirmed = (await startTurn(resumed)).t3_agent!;
  assert.match(confirmed, /watching PR/);
  assert.doesNotMatch(confirmed, /not yet confirmed/i);
  branch.splice(0, branch.length, ...session.getBranch(before));
  await resumed.emit("session_tree", { oldLeafId: session.getLeafId(), newLeafId: before });
  assert.doesNotMatch((await startTurn(resumed)).t3_agent!, /watching PR|taskId=d|scheduledTaskId=s/);
  session.appendCustomEntry(ENTRY_TYPE, { kind: "preview", id: "legacy-tab", open: true });
  session.createBranchedSession(session.getLeafId()!);
  const fork = fixture(T3, { branch: session.getBranch(), sessionId: session.getSessionId(), parentSession: "/parent.jsonl" });
  await fork.emit("session_start", { reason: "fork", previousSessionFile: "/parent.jsonl" });
  assert.doesNotMatch((await startTurn(fork)).t3_agent!, /watching PR|taskId=d|scheduledTaskId=s|legacy-tab/);
});

test("unwatch by URL closes a replayed hostless PR on the same target only", async () => {
  const session = SessionManager.inMemory();
  for (const id of ["https://gitlab.com/org/repo/-/merge_requests/7", "Org/Repo#7", "org/repo#8"]) {
    session.appendCustomEntry(ENTRY_TYPE, { kind: "pr", id, open: true, status: "watching" });
  }
  const f = fixture(T3, { sessionId: session.getSessionId(), branch: session.getBranch() });
  await f.emit("session_start");
  const url = "https://github.com/org/repo/pull/7";
  const result = { host: "github.com", repository: "Org/Repo", number: 7, url, watching: false, wasWatching: true };
  await toolResult(f, "unwatch_pull_request", { url, threadId: "other" }, result);
  assert.match((await startTurn(f)).t3_agent!, /watching PR org\/repo#7/);
  await toolResult(f, "unwatch_pull_request", { url }, result);
  for (const e of (await f.emit("turn_end", { entries: [] })).entries) session.appendCustomEntry(e.customType, e.data);
  const restart = fixture(T3, { sessionId: session.getSessionId(), branch: session.getBranch() });
  await restart.emit("session_start");
  for (const caller of [f, restart]) {
    const text = (await startTurn(caller)).t3_agent!;
    assert.doesNotMatch(text, /watching PR org\/repo#7/);
    assert.match(text, /watching PR org\/repo#8/);
    assert.match(text, /watching PR https:\/\/gitlab\.com\/org\/repo\/-\/merge_requests\/7/);
  }
});

test("same schedule id on a linked environment is retained but never treated as the local schedule", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  const here = { scheduledTaskId: "s", enabled: true, projectId: "project", boundThreadId: null };
  await toolResult(f, "schedule_task", { prompt: "deploy", title: "Here" }, here);
  await toolResult(f, "schedule_task", { environmentId: "linked", prompt: "deploy", title: "There" }, { ...here, enabled: false });
  const branch = (await f.emit("turn_end", { entries: [] })).entries;
  const restart = fixture(T3, { branch });
  await restart.emit("session_start");
  const listing = async () => {
    await restart.commands.get("t3-agent").handler("ledger", restart.ctx);
    return String(restart.notices.at(-1)![0]);
  };
  const both = await listing();
  assert.match(both, /Here.*status enabled/);
  assert.match(both, /There.*status paused.*env=linked\/s/);
  assert.doesNotMatch((await startTurn(restart)).t3_agent!, /There/);
  await restart.commands.get("t3-agent").handler("forget env=linked/s", restart.ctx);
  assert.match(await listing(), /Here/);
  assert.doesNotMatch(await listing(), /There/);
});

test("requested PR and schedule lists reconcile recorded observations, not unrelated or filtered-out IDs", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  const pr = { host: "gitlab.example", repository: "team/p", number: 4, url: "https://gitlab.example/team/p/-/merge_requests/4" };
  await toolResult(f, "watch_pull_request", { url: pr.url }, { ...pr, watching: true, wasWatching: false });
  await toolResult(f, "schedule_task", { prompt: "Check" }, { scheduledTaskId: "s", projectId: "p", boundThreadId: null, enabled: true });
  const empty = { pullRequests: [], chains: [], nextCursor: null };
  await toolResult(f, "list_thread_pull_requests", { states: ["closed"] }, empty);
  await toolResult(f, "list_thread_pull_requests", {}, { ...empty, nextCursor: "page2" });
  await toolResult(f, "list_thread_pull_requests", { environmentId: "remote" }, empty);
  await toolResult(f, "list_scheduled_tasks", { scheduledTaskId: "s", projectId: "other" }, { tasks: [] });
  const partial = (await startTurn(f)).t3_agent!;
  assert.match(partial, /watching PR team\/p#4@gitlab\.example/);
  assert.match(partial, /scheduledTaskId=s, status enabled/);
  await toolResult(f, "list_thread_pull_requests", {}, { ...empty, pullRequests: [{ ...pr, state: "open", watching: false, source: "manual", stack: null }] });
  await toolResult(f, "list_scheduled_tasks", { scheduledTaskId: "s" }, { tasks: [{ scheduledTaskId: "s", enabled: false, prompt: "PRIVATE" }] });
  const checked = (await startTurn(f)).t3_agent!;
  assert.doesNotMatch(checked, /watching PR|PRIVATE/);
  assert.match(checked, /scheduledTaskId=s, status paused/);
});

test("rewinding replays a tab observation, not T3 undo; a requested complete tab list reconciles it", async () => {
  const branch: unknown[] = [];
  const f = fixture(T3, { branch });
  await f.emit("session_start");
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "gone", available: true, control: { owner: "agent", ownedByCaller: true } });
  branch.push(...(await f.emit("turn_end", { entries: [] })).entries);
  const beforeClose = branch.length;
  await toolResult(f, "t3_preview_close", { tabId: "gone" }, {});
  branch.push(...(await f.emit("turn_end", { entries: [] })).entries);
  branch.splice(beforeClose);
  await f.emit("session_tree", { oldLeafId: "close", newLeafId: "open" });
  assert.match((await startTurn(f)).t3_agent!, /tabId=gone/);
  const list = { sessions: [], serverEpoch: "server-1", revision: 10, nextCursor: null };
  await toolResult(f, "t3_preview_list", { cursor: 3 }, list);
  assert.match((await startTurn(f)).t3_agent!, /tabId=gone/, "one page is not a full observation");
  await toolResult(f, "t3_preview_list", {}, list);
  assert.doesNotMatch((await startTurn(f)).t3_agent!, /tabId=gone/);
  branch.push(...(await f.emit("turn_end", { entries: [] })).entries);
  const restart = fixture(T3, { branch });
  await restart.emit("session_start");
  assert.doesNotMatch((await startTurn(restart)).t3_agent!, /tabId=gone/);
});

test("T3 results feed the ledger, persist at the turn boundary and reach the prompt", async () => {
  const f = fixture(T3);
  await f.emit("session_start", { reason: "startup" });
  await startTurn(f);
  await f.emit("tool_result", {
    toolName: "mcp__t3-code__delegate_task", toolCallId: "c1", isError: false, input: { title: "Review the branch", task: "Check the patch" },
    content: [{ type: "text", text: JSON.stringify({ taskId: "node:task-1", status: "running", workState: "working", link: "<t3-thread://v2/e/t1>" }) }],
  });
  await f.emit("tool_result", { toolName: "mcp__t3-code__html_render", toolCallId: "c2", isError: true, input: {}, content: [{ type: "text", text: "{\"taskId\":\"x\"}" }] });
  assert.deepEqual(f.statuses.at(-1), [STATUS_KEY, "t3-agent: full access · standard loadout · 1 delegate"]);
  const boundary = await f.emit("turn_end", { entries: [], continue: false });
  assert.deepEqual(boundary.entries, [{ type: "custom", customType: ENTRY_TYPE, data: { version: 1, scope: { sessionId: "pi-session" }, kind: "delegate", id: "node:task-1", open: true, explicitTitle: "Review the branch", link: "<t3-thread://v2/e/t1>", status: "working" } }]);
  assert.equal(await f.emit("turn_end", { entries: [], continue: false }), undefined);
  assert.match((await startTurn(f)).t3_agent!, /### Open T3 handles[\s\S]*delegate "Review the branch" taskId=node:task-1, status working/);
});

test("the ledger command lists every handle, including threads omitted by the bounded prompt", async () => {
  const data = [
    ...Array.from({ length: 27 }, (_, i) => ({ kind: "delegate", id: `d-${i}`, open: true })),
    ...Array.from({ length: 8 }, (_, i) => ({ kind: "thread", id: `t-${i}`, open: true })),
  ];
  const f = fixture(T3, { branch: data.map(data => ({ type: "custom", customType: ENTRY_TYPE, data })) });
  await f.emit("session_start");
  await f.commands.get("t3-agent").handler("ledger", f.ctx);
  const listing = f.notices.map(([message]) => message).join("\n");
  for (const { id } of data) assert.match(listing, new RegExp(`\\b${id}\\b`));
  assert.doesNotMatch(listing, /run \/t3-agent ledger/);
  assert.match((await startTurn(f)).t3_agent!, /11 more; run \/t3-agent ledger/);

  const threads = fixture(T3, { branch: data.slice(27).map(data => ({ type: "custom", customType: ENTRY_TYPE, data })) });
  await threads.emit("session_start");
  const section = (await startTurn(threads)).t3_agent!;
  assert.match(section, /3 more; run \/t3-agent ledger/);
  assert.doesNotMatch(section, /thread t-2\b/);
  assert.match(section, /thread t-7\b/);
});

test("both boundaries append to earlier entries and preserve an earlier continuation", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  const earlier = { type: "custom", customType: "another-extension" };
  for (const boundary of ["turn_end", "agent_before_settle"]) {
    await toolResult(f, "schedule_task", {}, { scheduledTaskId: "s", enabled: false });
    const prior = { entries: [earlier], continue: true, outcome: "completed" };
    // Pi replaces only the fields supplied by the handler.
    const proposal = { ...prior, ...await f.emit(boundary, prior) };
    assert.deepEqual(proposal.entries.map((e: any) => e.customType), [earlier.customType, ENTRY_TYPE]);
    assert.equal(proposal.continue, true);
  }
  await toolResult(f, "preview_open", { reuseExistingTab: false }, { tabId: "p", control: { ownedByCaller: true } });
  const reminder = await f.emit("agent_before_settle", { entries: [earlier], continue: true, outcome: "completed" });
  assert.deepEqual(reminder.entries.map((e: any) => e.customType), [earlier.customType, ENTRY_TYPE, REMINDER_TYPE]);
  assert.equal(reminder.continue, true);
});

test("/t3-agent forget closes ledger entries without touching T3", async () => {
  const id = "https://github.com/o/r/pull/1";
  const f = fixture(T3, { branch: [{ type: "custom", customType: ENTRY_TYPE, data: { kind: "pr", id, status: "watching", open: true } }] });
  await f.emit("session_start", { reason: "startup" });
  const command = f.commands.get("t3-agent");
  await command.handler("ledger", f.ctx);
  assert.ok(String(f.notices.at(-1)![0]).includes(`watching PR ${id}`));
  await command.handler(`forget ${id}`, f.ctx);
  assert.deepEqual(f.appended.at(-1), [ENTRY_TYPE, { version: 1, scope: { sessionId: "pi-session" }, kind: "pr", id, open: false }]);
  await command.handler(`forget ${id}`, f.ctx);
  assert.match(String(f.notices.at(-1)![0]), /Nothing open matched/);
});

test("forget before turn_end stays forgotten on replay", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  await toolResult(f, "schedule_task", { prompt: "Check" }, { scheduledTaskId: "s", enabled: true });
  await f.commands.get("t3-agent").handler("forget s", f.ctx);
  const boundary = await f.emit("turn_end", { entries: [] });
  const restart = fixture(T3, { branch: [...f.ctx.sessionManager.getBranch(), ...boundary?.entries ?? []] });
  await restart.emit("session_start");
  await restart.commands.get("t3-agent").handler("ledger", restart.ctx);
  assert.match(String(restart.notices.at(-1)![0]), /No open T3 handles/);
});

test("device_close with T3's empty result closes every and only matching host/id pair on replay", async () => {
  const f = fixture(T3);
  await f.emit("session_start");
  for (const [hostId, id] of [["local", "A"], ["local", "B"], ["remote", "A"], ["remote", "C"]]) {
    await toolResult(f, "device_open", { deviceId: id, hostId }, { device: { id, hostId } });
  }
  const branch = f.ctx.sessionManager.getBranch();
  async function close(input: Record<string, string>) {
    await toolResult(f, "device_close", input, {});
    const boundary = await f.emit("turn_end", { entries: [] });
    branch.push(...boundary?.entries ?? []);
    const restart = fixture(T3, { branch });
    await restart.emit("session_start");
    await restart.commands.get("t3-agent").handler("ledger", restart.ctx);
    return String(restart.notices.at(-1)![0]);
  }
  assert.equal(await close({ deviceId: "A" }), "- device deviceId=B on hostId=local\n- device deviceId=C on hostId=remote");
  assert.equal(await close({ hostId: "local" }), "- device deviceId=C on hostId=remote");
  assert.match(await close({}), /No open T3 handles/);
});

test("forget can address a device by host/id and its close survives replay", async () => {
  const branch = ["one", "two"].map(hostId => ({ type: "custom", customType: ENTRY_TYPE, data: { kind: "device", id: "sim", hostId, open: true } }));
  const f = fixture(T3, { branch });
  await f.emit("session_start");
  await f.commands.get("t3-agent").handler("forget one/sim", f.ctx);
  const closed = f.appended.find(([type]) => type === ENTRY_TYPE);
  assert.ok(closed);
  const restart = fixture(T3, { branch: [...branch, { type: "custom", customType: closed[0], data: closed[1] }] });
  await restart.emit("session_start");
  const prompt = (await startTurn(restart)).t3_agent!;
  assert.match(prompt, /deviceId=sim.*hostId=two/);
  assert.doesNotMatch(prompt, /hostId=one/);
});
