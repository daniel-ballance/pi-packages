import assert from "node:assert/strict";
import { test } from "node:test";
import { isContextOverflow, normalizeContext } from "@earendil-works/pi-ai";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";
import { fakeQuery, textOf, type Script } from "./support/claude.js";
import { SYSTEM, TOOLS, harness, said } from "./support/bridge.js";

const REJECTION = "API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.";

test("a turn that calls tools pauses on Pi and resumes in the same Claude Code session", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.toolUse("msg_1", [
      { id: "toolu_1", name: "mcp__pi__read", input: { path: "a.txt" } },
      { id: "toolu_2", name: "mcp__pi__bash", input: { command: "ls" } },
    ], [first.uuid]);
    // Claude Code runs these one after the other; each waits for Pi.
    const one = await claude.call("toolu_1", "read", { path: "a.txt" });
    const two = await claude.call("toolu_2", "bash", { command: "ls" });
    claude.text("msg_2", `saw ${said(one)} and ${said(two)}`);
    claude.result([first.uuid]);
    const second = await claude.user();
    claude.text("msg_3", "again", { uuids: [second.uuid] });
    claude.result([second.uuid]);
  });

  h.user("Read a.txt and list the files.");
  const called = await h.ask();
  assert.equal(called.message.stopReason, "toolUse");
  assert.deepEqual(called.message.content, [
    { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
    { type: "toolCall", id: "toolu_2", name: "bash", arguments: { command: "ls" } },
  ]);
  assert.deepEqual(called.events.map(event => event.type), [
    "start", "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end",
    "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end", "done",
  ]);
  assert.equal(called.message.responseId, "msg_1");
  assert.equal(called.message.provider, "claude");

  h.answer(called.message, { toolu_1: "alpha", toolu_2: "a.txt b.txt" });
  const finished = await h.ask();
  assert.equal(finished.message.stopReason, "stop");
  assert.equal(finished.text, "saw alpha and a.txt b.txt");

  h.user("And again?");
  assert.equal((await h.ask()).text, "again");

  assert.equal(h.spawned.length, 1, "one Claude Code process served the whole conversation");
  const [claude] = h.spawned;
  assert.deepEqual(claude.failures, []);
  assert.deepEqual(claude.received.map(textOf), ["Read a.txt and list the files.", "And again?"]);
});

test("Claude Code is given the transcript prompt and Pi's tools, and none of its own", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("/help @README.md is ordinary text to Pi");
  await h.ask();
  const [claude] = h.spawned;
  const { options } = claude;
  assert.equal(options.systemPrompt, SYSTEM);
  assert.equal(options.model, "claude-opus-5-5");
  assert.deepEqual(options.tools, [], "no built-in Claude Code tools");
  assert.deepEqual(options.settingSources, [], "no user or project Claude Code settings");
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.persistSession, false);
  assert.equal(options.verbatimPrompts, true, "slash commands and @mentions are not Claude Code's to expand");
  assert.deepEqual(options.settings, { autoCompactEnabled: false, idleCompaction: false, autoMemoryEnabled: false },
    "Claude Code neither compacts nor keeps its own memory of a conversation Pi owns");
  assert.equal(options.permissionPrompts, "none");
  assert.deepEqual(options.allowedTools, ["mcp__pi"]);
  assert.deepEqual(options.toolAliases, { read: "mcp__pi__read", bash: "mcp__pi__bash" });
  assert.equal(options.cwd, "/work");
  assert.equal(textOf(claude.received[0]), "/help @README.md is ordinary text to Pi");
  assert.deepEqual(await claude.tools(), [
    { name: "read", description: "Read a file", _meta: { "anthropic/alwaysLoad": true },
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "bash", description: "Run a command", _meta: { "anthropic/alwaysLoad": true },
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  ]);
});

test("the Claude Code process keeps its login but loses per-token API routing", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok");
    claude.result([first.uuid]);
  });
  h.user("hi");
  await h.ask();
  const env = h.spawned[0].options.env ?? {};
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "kept");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, "pi-claude-subscription/0.0.0-test");
});

test("a login that is not a subscription is refused before anything is sent", async t => {
  const h = harness(t, async claude => {
    claude.account = { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
  });
  h.user("hi");
  const { message, events } = await h.ask();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /not signed in with a Claude subscription \(it is using an API key from ANTHROPIC_API_KEY\)/);
  assert.match(message.errorMessage ?? "", /claude auth login/);
  assert.deepEqual(events.map(event => event.type), ["error"]);
  assert.deepEqual(h.spawned[0].received, []);
  assert.equal(h.spawned[0].closed, true);
});

test("Anthropic's rejection reaches Pi verbatim and the failed session is not reused", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.apiError(REJECTION, "invalid_request", [first.uuid]);
  }, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "fine now", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("hi");
  const rejected = await h.ask();
  assert.equal(rejected.message.stopReason, "error");
  assert.equal(rejected.message.errorMessage, REJECTION);
  assert.deepEqual(rejected.message.content, [], "Claude Code's synthetic error message is not model output");
  assert.equal(h.spawned[0].closed, true);

  assert.equal((await h.ask()).text, "fine now");
  assert.equal(h.spawned.length, 2);
  assert.equal(textOf(h.spawned[1].received[0]), "hi", "the failed turn is not replayed as history");
});

test("a prompt past the context window fails the way Pi recognises as overflow", async t => {
  // What Claude Code 2.1.323 reported for an oversized prompt, recorded 2026-11-24.
  const h = harness(t, async claude => {
    const user = await claude.user();
    claude.emit({ type: "assistant", error: "invalid_request", parent_tool_use_id: null, message: { id: "synthetic", role: "assistant", content: [{ type: "text", text: "Prompt is too long" }] } });
    claude.result([user.uuid], { is_error: true, result: "Prompt is too long", terminal_reason: "blocking_limit" });
  });
  h.user("far too much");
  const { message } = await h.ask();
  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "Prompt is too long");
  assert.ok(isContextOverflow(message), "Pi compacts and retries on this message");
});

test("thinking levels become effort, and a change of effort keeps the session", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "answer", {
      uuids: [first.uuid], thinking: "let me think",
      usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 8, output_tokens: 7 },
    });
    claude.result([first.uuid]);
    const second = await claude.user();
    claude.text("msg_2", "quick", { uuids: [second.uuid] });
    claude.result([second.uuid]);
  });
  h.user("Think about it");
  const { message, events } = await h.ask({ reasoning: "high" });
  assert.deepEqual(h.spawned[0].options.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(h.spawned[0].options.effort, "high");
  assert.deepEqual(message.content, [
    { type: "thinking", thinking: "let me think", thinkingSignature: "sig" },
    { type: "text", text: "answer" },
  ]);
  assert.deepEqual(events.map(event => event.type).filter(type => type.startsWith("thinking")), ["thinking_start", "thinking_delta", "thinking_end"]);
  const { cost, ...tokens } = message.usage;
  assert.deepEqual(tokens, { input: 100, output: 7, cacheRead: 40, cacheWrite: 8, totalTokens: 155 });
  // Priced at Opus 5.5's API list prices, as Pi's own anthropic provider would bill the same tokens.
  assert.ok(Math.abs(cost.total - 0.000588) < 1e-12, `cost ${cost.total}`);

  h.user("Now quickly");
  await h.ask({ reasoning: "low" });
  assert.deepEqual(h.spawned[0].efforts, ["low"]);
  assert.equal(h.spawned.length, 1);
});

test("older models take a thinking budget, and turning thinking off starts over", async t => {
  const reply: Script = async claude => {
    const first = await claude.user();
    claude.text("msg", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  };
  const h = harness(t, reply, reply);
  h.user("one");
  await h.ask({ reasoning: "medium" }, "claude-haiku-4-5");
  assert.deepEqual(h.spawned[0].options.thinking, { type: "enabled", budgetTokens: 8192, display: "summarized" });
  assert.equal(h.spawned[0].options.effort, undefined);
  h.user("two");
  await h.ask({}, "claude-haiku-4-5");
  assert.deepEqual(h.spawned[1].options.thinking, { type: "disabled" });
});

test("request hooks see the turn input, may replace it, and observe every SDK message", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  h.user("original");
  const payloads: unknown[] = [];
  const seen: unknown[] = [];
  await h.ask({
    onPayload: payload => {
      payloads.push(payload);
      return { input: [{ type: "text", text: "replaced" }] };
    },
    onProviderStreamEvent: message => {
      seen.push(message);
    },
  });
  assert.deepEqual(payloads, [{
    model: "claude-opus-5-5", session: "new", thinking: { type: "adaptive", display: "summarized" }, effort: "high",
    toolResults: {}, input: [{ type: "text", text: "original" }],
  }]);
  assert.equal(textOf(h.spawned[0].received[0]), "replaced");
  assert.ok(seen.length > 3);
});

test("a Claude Code that goes silent fails the request after Pi's idle limit", async t => {
  const h = harness(t, async claude => {
    await claude.user();
    claude.partial("msg_1", "starting");
  });
  h.user("hi");
  const { message } = await h.ask({ timeoutMs: 30 });
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /timed out: Claude Code sent nothing/);
  assert.equal(h.spawned[0].closed, true);
});

test("the process gets Pi's provider-scoped environment, and not another Claude Code session's identity", async t => {
  const { query, spawned } = fakeQuery(async claude => {
    const first = await claude.user();
    claude.text("msg_1", "ok", { uuids: [first.uuid] });
    claude.result([first.uuid]);
  });
  const subscription = new ClaudeSubscription({
    version: "0.0.0-test", query, cwd: () => "/work",
    env: { PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_CODE_MESSAGING_SOCKET: "/run/parent.sock", CLAUDE_CONFIG_DIR: "/home/me/.claude" },
  });
  t.after(() => subscription.closeSessions());
  const model = subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-5-5")!;
  await subscription.provider.streamSimple(
    model, normalizeContext({ systemPrompt: SYSTEM, messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: TOOLS }),
    { env: { CLAUDE_CODE_OAUTH_TOKEN: "from-pi-login", ANTHROPIC_API_KEY: "sk-scoped" } },
  ).result();
  const env = spawned[0].options.env ?? {};
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "from-pi-login");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/home/me/.claude");
  assert.equal(env.ANTHROPIC_API_KEY, undefined, "a scoped value cannot bring per-token routing back");
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(env.CLAUDE_CODE_MESSAGING_SOCKET, undefined);
});

test("each turn's usage is counted once, and the model's limits become Claude Code's", async t => {
  const usage = (input: number, output: number, cost: number) => ({
    inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
    costUSD: cost, contextWindow: 200_000, maxOutputTokens: 64_000,
  });
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.text("msg_1", "one", { uuids: [first.uuid] });
    claude.result([first.uuid], { modelUsage: { "claude-opus-4-6": usage(100, 10, 0.5) }, fast_mode_state: "off", fast_mode_disabled_reason: "sdk_opt_in_required" });
    const second = await claude.user();
    claude.text("msg_2", "two", { uuids: [second.uuid] });
    // Claude Code reports totals for the whole process.
    claude.result([second.uuid], { modelUsage: { "claude-opus-4-6": usage(250, 30, 1.25) } });
  });
  const model = h.subscription.provider.getModels().find(candidate => candidate.id === "claude-opus-4-6")!;
  assert.equal(model.contextWindow, 1_000_000, "Pi's catalog describes the API");
  h.user("one");
  await h.ask({ reasoning: "high" }, "claude-opus-4-6");
  h.user("two");
  await h.ask({ reasoning: "high" }, "claude-opus-4-6");
  assert.deepEqual(h.subscription.spend, {
    costUsd: 1.25, turns: 2,
    models: { "claude-opus-4-6": { input: 250, output: 30, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 } },
  });
  assert.equal(model.contextWindow, 200_000);
  assert.equal(model.maxTokens, 64_000);
  assert.deepEqual(h.subscription.fastMode, { state: "off", reason: "sdk_opt_in_required" });
});

test("a managed gateway or API key account is refused even when subscriptionType is populated", async t => {
  const h = harness(t, async claude => {
    claude.account = { subscriptionType: "enterprise", apiProvider: "gateway", email: "user@corp.invalid" };
  }, async claude => {
    claude.account = { subscriptionType: "max", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" };
  });
  h.user("hello");
  const gateway = await h.ask();
  assert.equal(gateway.message.stopReason, "error");
  assert.match(gateway.message.errorMessage ?? "", /using gateway/);
  assert.deepEqual(h.spawned[0].received, []);

  const apiKey = await h.ask();
  assert.equal(apiKey.message.stopReason, "error");
  assert.match(apiKey.message.errorMessage ?? "", /API key from ANTHROPIC_API_KEY/);
  assert.deepEqual(h.spawned[1].received, []);
});

test("model_context_window_exceeded stop reason surfaces as a Pi-recognized overflow error", async t => {
  const { isContextOverflow } = await import("@earendil-works/pi-ai");
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_ovf", model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 0 } } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "model_context_window_exceeded" }, usage: { output_tokens: 1 } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
    claude.result([first.uuid]);
  });
  h.user("too big");
  const { message } = await h.ask();
  assert.equal(message.stopReason, "error");
  assert.equal(isContextOverflow(message), true, message.errorMessage ?? "");
});

test("multi-message SDK continuations sum billable token fields while keeping totalTokens as latest context occupancy", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    // First API call inside Claude Code (e.g., unknown tool Claude Code answered itself).
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_1", model: "claude-opus-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 0 } } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } } });
    claude.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
    // Second API call in the same Pi turn.
    claude.text("msg_2", "done", { usage: { input_tokens: 120, cache_read_input_tokens: 50, cache_creation_input_tokens: 5, output_tokens: 30 } });
    claude.result([first.uuid]);
  });
  h.user("go");
  const { message } = await h.ask();
  assert.equal(message.usage.input, 220);
  assert.equal(message.usage.cacheRead, 90);
  assert.equal(message.usage.cacheWrite, 15);
  assert.equal(message.usage.output, 50);
  assert.equal(message.usage.totalTokens, 120 + 50 + 5 + 30, "totalTokens reflects latest context window occupancy");
});

test("structured startup_failure_reason and invalid_config_file surface clearly", async t => {
  const h = harness(t, async claude => {
    const first = await claude.user();
    claude.result([first.uuid], {
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Malformed settings"],
      startup_failure_reason: "config_file_invalid",
      invalid_config_file: { path: "/home/u/.claude.json", is_global: true, backup_searched: true, backup_path: "/home/u/.claude.json.bak" },
    });
  });
  h.user("hi");
  const { message } = await h.ask();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /config_file_invalid/);
  assert.match(message.errorMessage ?? "", /\/home\/u\/\.claude\.json/);
  assert.match(message.errorMessage ?? "", /backup: \/home\/u\/\.claude\.json\.bak/);
});
