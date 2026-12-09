import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import subagents from "../extensions/subagents/index.js";
import { asHost } from "./host-env.js";
import { tempRoot } from "./support/temp-root.js";

test("a spawn at the live cap fails cleanly with recovery guidance", { timeout: 20000, skip: process.platform === "win32" }, async () => {
  const root = tempRoot("capacity-guidance-");
  const repo = join(root, "repo"), agentDir = join(root, "agent"), bin = join(root, "bin");
  mkdirSync(repo); mkdirSync(agentDir); mkdirSync(bin);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, "pi.mjs"))} "$@"\n`, { mode: 0o700 });
  writeFileSync(join(root, "pi.mjs"), readFileSync(new URL("./fixtures/compact-spawn-pi.mjs", import.meta.url)));
  writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({
    version: 1, models: [{ id: "p/m:off" }], tools: [], maxChildren: 1, workingDirectories: ["."],
  }));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousPath = process.env.PATH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ details: { id: string } }> }>();
  const handlers = new Map<string, Function[]>();
  const ctx = {
    cwd: repo, mode: "rpc", hasUI: false, isIdle: () => true, isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => [{ provider: "p", id: "m", input: ["text"], contextWindow: 1000, maxTokens: 100, cost: {}, reasoning: false }] },
    ui: { notify() {}, setStatus() {} }, sessionManager: { getEntries: () => [], getSessionId: () => "s", getSessionFile: () => join(root, "s.jsonl") },
  };
  const messageOf = (thrown: unknown) => thrown instanceof Error ? thrown.message : String(thrown);
  try {
    asHost("cli", () => {
      subagents({
        registerFlag() {}, getFlag() { return false; },
        on(name: string, handler: Function) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
        registerTool(tool: { name: string }) { tools.set(tool.name, tool as never); }, registerCommand() {}, sendMessage() {},
        getAllTools: () => [], getCommands: () => [], events: createEventBus(),
      } as unknown as ExtensionAPI);
      for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
    });
    const spawn = (name: string, task: string) => tools.get("subagent_spawn")!.execute("c", {
      name, task, cwd: repo, model: "p/m:off", tools: [],
    }, undefined, undefined, ctx);
    await spawn("worker", "stay");
    await assert.rejects(spawn("extra", "again"), (thrown: unknown) => {
      const message = messageOf(thrown);
      assert.match(message, /Live-child limit \(1\) reached \(1 live\); close an idle child first\. Recovery:/);
      return true;
    });
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});
