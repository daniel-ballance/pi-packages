import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseChildLimit } from "../extensions/subagents/src/child-limit.js";
import { SubagentManager } from "../extensions/subagents/src/manager.js";
import { SubagentPolicy } from "../extensions/subagents/src/policy.js";
import { tempRoot } from "./support/temp-root.js";
const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const provider = fileURLToPath(new URL("./fixtures/provider.mjs", import.meta.url));
const guard = fileURLToPath(new URL("../extensions/subagents/src/child-guard.ts", import.meta.url));

test("real RPC policy enforcement, mandatory guard, revalidated resume, and cleanup with invalid policy", { timeout: 30000 }, async () => {
  const root = tempRoot("policy-rpc-");
  const agentDir = join(root, "agent"); mkdirSync(agentDir);
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_OFFLINE = "1";
  let available: "all" | "other-only" | "none" = "all";
  let policy: SubagentPolicy;
  const stubModel = { provider: "subagent-test", id: "stub", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: {}, thinkingLevels: ["off"] };
  const otherModel = { provider: "other", id: "backup", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: {}, thinkingLevels: ["off"] };
  const environment = {
    cwd: root, agentDir, projectTrusted: true, guardPath: guard,
    models: () => available === "all" ? [stubModel, otherModel] : available === "other-only" ? [otherModel] : [],
    tools: () => ["read"],
  };
  writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({
    version: 1,
    models: [{ id: "subagent-test/stub:off" }, { id: "other/backup:off" }],
    tools: ["read"],
    extensions: [provider],
    providerExtensions: { "subagent-test": provider },
  }));
  policy = new SubagentPolicy(environment);
  const manager = new SubagentManager(join(root, "manager"), undefined, undefined, parseChildLimit(4), config => {
    if (!config.selection) throw new Error("Legacy configuration refused");
    return { ...policy.compile(config.cwd, config.selection), executable: process.execPath, executableArgs: [cli] };
  });
  try {
    const a = await manager.spawn({ name: "allowed", task: "Remember kiwi.", ...policy.compile(root, { model: "subagent-test/stub:off", tools: ["read"], extensions: [provider] }) });
    await manager.wait([a.id], "all", 5000);
    assert.equal(manager.get(a.id).status, "idle");
    await manager.close(a.id);
    available = "other-only";
    await assert.rejects(manager.resume(a.id), /configured in policy but not currently available/);
    assert.equal(manager.get(a.id).pid, undefined);
    available = "none";
    await assert.rejects(manager.resume(a.id), /No spawnable configuration: none of the configured models are currently available/);
    assert.equal(manager.get(a.id).pid, undefined);
    available = "all";
    await manager.resume(a.id, "Recall it.");
    await manager.wait([a.id], "all", 5000);
    assert.ok(manager.read(a.id).updates.some(u => u.kind === "assistant" && u.text.includes("Recall it.") && u.text.includes("kiwi")));
    writeFileSync(join(agentDir, "subagents.json"), "broken");
    policy = new SubagentPolicy(environment);
    assert.ok(manager.list().length);
    assert.ok(manager.read(a.id));
    await manager.close(a.id);
    await assert.rejects(manager.resume(a.id), /No spawnable/);
    // Existing unrestricted records never bypass the new policy on resume.
    await assert.rejects(manager.spawn({ name: "legacy", task: "x", cwd: root }), /Legacy/);
  } finally {
    await manager.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("real RPC child loads alwaysExtensions without a parent selection", { timeout: 30000 }, async () => {
  const root = tempRoot("policy-rpc-always-");
  const agentDir = join(root, "agent"); mkdirSync(agentDir);
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_OFFLINE = "1";
  // The stub model exists only through the provider extension, so a successful turn proves it loaded.
  writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ version: 1, models: [{ id: "subagent-test/stub:off" }], tools: ["read"], extensions: [provider], alwaysExtensions: [provider] }));
  const policy = new SubagentPolicy({
    cwd: root, agentDir, projectTrusted: true, guardPath: guard, tools: () => ["read"],
    models: () => [{ provider: "subagent-test", id: "stub", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: {}, thinkingLevels: ["off"] }],
  });
  const manager = new SubagentManager(join(root, "manager"), undefined, undefined, parseChildLimit(4));
  try {
    const compiled = policy.compile(root, { model: "subagent-test/stub:off", tools: [] });
    const a = await manager.spawn({ name: "always", task: "Remember fig.", ...compiled, executable: process.execPath, executableArgs: [cli] });
    await manager.wait([a.id], "all", 5000);
    assert.equal(manager.get(a.id).status, "idle");
    assert.ok(manager.read(a.id).updates.some(u => u.kind === "assistant" && u.text.includes("fig")));
  } finally {
    await manager.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("real RPC child with codemode honors codemode.mode only and enforces allowed tools inside scripts", { timeout: 30000 }, async () => {
  const root = tempRoot("policy-rpc-codemode-");
  const agentDir = join(root, "agent"); mkdirSync(agentDir);
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_OFFLINE = "1";
  const secretFile = join(root, "note.txt");
  writeFileSync(secretFile, "CODEMODE_CHILD_PROOF\n");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ codemode: { mode: "only" } }));
  const codemodeProvider = join(root, "codemode-provider.mjs");
  writeFileSync(codemodeProvider, `
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
export default function (pi) {
  pi.registerProvider("subagent-codemode", {
    baseUrl: "http://unused.invalid", apiKey: "test-only", api: "openai-completions",
    models: [{ id: "stub", name: "Stub", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const declared = getCurrentTools(context.messages).map(t => t.name);
      const results = context.messages.filter(m => m.role === "toolResult");
      const content = results.length === 0
        ? [{ type: "toolCall", id: "call-1", name: "codemode", arguments: {
            code: \`const text = await tools.read({ path: ${JSON.stringify(secretFile)} });
let blocked = "not-blocked";
try { await tools.bash({ command: "echo nope" }); } catch (e) { blocked = String(e.message ?? e); }
return { declared: \${JSON.stringify(declared)}, text: text.trim(), blocked };\`
          } }]
        : [{ type: "text", text: JSON.stringify({ declared, toolResult: results[0].content.map(c => c.type === "text" ? c.text : "").join("") }) }];
      const output = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content, stopReason: results.length === 0 ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: output });
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
      });
      return stream;
    },
  });
}
`);
  writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({
    version: 1,
    models: [{ id: "subagent-codemode/stub:off" }],
    tools: ["read", "codemode"],
    alwaysTools: ["codemode"],
    extensions: [codemodeProvider],
    providerExtensions: { "subagent-codemode": codemodeProvider },
  }));
  const policy = new SubagentPolicy({
    cwd: root, agentDir, projectTrusted: true, guardPath: guard,
    tools: () => ["read", "bash", "codemode"],
    toolSources: () => ({ read: "builtin:read", bash: "builtin:bash", codemode: "builtin:codemode" }),
    models: () => [{ provider: "subagent-codemode", id: "stub", input: ["text"], contextWindow: 32000, maxTokens: 1000, cost: {}, thinkingLevels: ["off"] }],
  });
  const manager = new SubagentManager(join(root, "manager"), undefined, undefined, parseChildLimit(4));
  try {
    const compiled = policy.compile(root, { model: "subagent-codemode/stub:off", tools: ["read"] });
    const child = await manager.spawn({ name: "codemode-child", task: "Run script.", ...compiled, executable: process.execPath, executableArgs: [cli] });
    await manager.wait([child.id], "all", 15000);
    assert.equal(manager.get(child.id).status, "idle");
    const reply = manager.read(child.id).updates.filter(u => u.kind === "assistant").map(u => u.text).join("\n");
    const parsed = JSON.parse(reply);
    assert.deepEqual(parsed.declared, ["codemode"], "read is hidden from direct declarations in codemode.mode: only");
    assert.match(parsed.toolResult, /CODEMODE_CHILD_PROOF/);
    assert.match(parsed.toolResult, /tools\.bash does not exist\. Available: read\./);
  } finally {
    await manager.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
