import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import claudeSubscription from "../extensions/claude-subscription/index.js";
import { ClaudeSubscription } from "../extensions/claude-subscription/src/provider.js";

test("overlapping status commands use the latest session and settings", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-status-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const status = t.mock.method(ClaudeSubscription.prototype, "status", async () => ({
    account: { subscriptionType: "Claude Max" }, plan: undefined,
  }));
  const notices: string[] = [];
  const registry: Partial<ExtensionCommandContext["modelRegistry"]> = { getProviderAuth: async () => undefined };
  const ctx = {
    hasUI: true, ui: { notify(message: string) { notices.push(message); } } as ExtensionCommandContext["ui"],
    modelRegistry: registry as ExtensionCommandContext["modelRegistry"],
  };
  type Handler = (args: string, context: ExtensionCommandContext) => Promise<void>;
  const commands: Handler[] = [];
  const events = new EventEmitter();
  const pi: Partial<ExtensionAPI> = {
    registerProvider() {},
    registerCommand(_name: string, command: { handler: Handler }) { commands.push(command.handler); },
    on<E, C>(event: string, handler: (event: E, ctx: C) => unknown) {
      events.on(event, handler);
      return () => events.off(event, handler);
    },
  };
  claudeSubscription(pi as ExtensionAPI);
  const request = (name: string) => {
    events.emit("session_start", {}, { cwd: "/" + name });
    writeFileSync(join(dir, "claude-subscription.json"), JSON.stringify({ [name]: 0 }));
    return commands[0]("", ctx as ExtensionCommandContext);
  };
  const first = request("first");
  events.emit("session_shutdown", {}, { cwd: "/first" });
  await Promise.all([first, request("second")]);
  assert.deepEqual(status.mock.calls.map(call => call.arguments[2]), ["/second", "/second"]);
  assert.equal(notices.length, 2);
  for (const notice of notices) assert.match(notice, /unknown setting "second"/);
});
