import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
type Packet = Record<string, any>;

const provider = path("./fixtures/stub-provider.mjs");
function rpc(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "ask-user-rpc-"));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const proc = spawn(process.execPath, [cli, "--offline", "--mode", "rpc", "--session", join(root, "session.jsonl"),
    "--no-extensions", "--no-skills", "--no-themes", "--no-context-files", "--no-prompt-templates", "--approve",
    "-e", path("../extensions/ask-user/index.ts"), "-e", provider, "--model", "ask-test/stub"], {
    cwd: root, env: { PATH: `${root}:${process.env.PATH}`, HOME: root, PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", ...env },
  });
  const closed = once(proc, "close");
  t.after(async () => { proc.kill(); await closed; rmSync(root, { recursive: true, force: true }); });
  let stderr = "";
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const events: Packet[] = [];
  createInterface({ input: proc.stdout }).on("line", line => events.push(JSON.parse(line)));
  function send(packet: Packet) {
    const from = events.length;
    proc.stdin.write(JSON.stringify(packet) + "\n");
    return from;
  }
  async function wait(from: number, match: (event: Packet) => boolean, ms = 20000) {
    for (const deadline = Date.now() + ms; Date.now() < deadline;) {
      const found = events.slice(from).find(match);
      if (found) return found;
      assert.equal(proc.exitCode, null, stderr);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`No matching RPC event: ${stderr}\n${events.slice(from).map(e => e.type).join(", ")}`);
  }
  return { send, wait, events: () => events };
}

test("without a configured deadline an RPC question stays open until it is answered", async t => {
  const pi = rpc(t);
  const from = pi.send({ type: "prompt", message: `CALL ${JSON.stringify({ name: "ask_user", arguments: { question: "Where?", default: "here" } })}` });
  const dialog = await pi.wait(from, e => e.type === "extension_ui_request" && e.method === "input");
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(pi.events().slice(from).some(e => e.type === "tool_execution_end" && e.toolName === "ask_user"), false);
  pi.send({ type: "extension_ui_response", id: dialog.id, value: "there" });
  const result = await pi.wait(from, e => e.type === "tool_execution_end" && e.toolName === "ask_user");
  assert.match(result.result.content[0].text, /The human answered: there/);
  await pi.wait(from, e => e.type === "agent_settled");
});

test("an unanswered RPC dialog reaches its deadline; an explicit dismissal does not", async t => {
  const pi = rpc(t, { PI_ASK_USER_TIMEOUT_MS: "400" });
  for (const action of ["dismiss", "timeout", "other-timeout"]) {
    const args = { question: "Where?", default: "here", ...(action !== "timeout" && { options: ["here"], allowOther: true }) };
    const from = pi.send({ type: "prompt", message: `CALL ${JSON.stringify({ name: "ask_user", arguments: args })}` });
    const dialog = await pi.wait(from, e => e.type === "extension_ui_request" && (e.method === "input" || e.method === "select"));
    if (action === "dismiss") pi.send({ type: "extension_ui_response", id: dialog.id, cancelled: true });
    if (action === "other-timeout") {
      pi.send({ type: "extension_ui_response", id: dialog.id, value: "Other (type an answer)" });
      await pi.wait(from, e => e.type === "extension_ui_request" && e.method === "input");
    }
    const result = await pi.wait(from, e => e.type === "tool_execution_end" && e.toolName === "ask_user", 3000);
    const text = result.result.content[0].text;
    assert.match(text, action === "dismiss" ? /dismissed/i : /deadline|timed out/i);
    if (action !== "dismiss") assert.doesNotMatch(text, /dismissed/i);
    assert.match(text, /apply your default \(here\)/i);
    await pi.wait(from, e => e.type === "agent_settled");
  }
});
