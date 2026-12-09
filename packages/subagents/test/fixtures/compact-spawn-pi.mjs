#!/usr/bin/env node
const sessionIndex = process.argv.indexOf("--session");
const sessionFile = sessionIndex >= 0 ? process.argv[sessionIndex + 1] : "";
const modelId = process.env.PI_SUBAGENT_MODEL ?? "p/m:off";
const colon = modelId.lastIndexOf(":");
const spec = modelId.slice(0, colon);
const slash = spec.indexOf("/");
const toolSources = process.env.PI_SUBAGENT_TOOL_SOURCES ? JSON.parse(process.env.PI_SUBAGENT_TOOL_SOURCES) : {};
const state = {
  sessionFile,
  sessionId: "compact-spawn",
  model: { provider: spec.slice(0, slash), id: spec.slice(slash + 1) },
  thinkingLevel: modelId.slice(colon + 1),
  isStreaming: false, pendingMessageCount: 0,
};

function emit(packet) {
  process.stdout.write(`${JSON.stringify(packet)}\n`);
}

function respond(cmd, data) {
  emit({ type: "response", id: cmd.id, success: true, data });
}

function fail(cmd, error) {
  process.stderr.write(`${error}\n`);
  emit({ type: "response", id: cmd.id, success: false, error: String(error) });
}

async function handle(cmd) {
  try {
    if (cmd.type === "get_state") return respond(cmd, state);
    if (cmd.type === "get_session_stats") return respond(cmd, {});
    if (cmd.type === "prompt" && cmd.message === "/_child-policy-check") {
      emit({ type: "entry_appended", entry: { customType: "child-policy-check", data: { tools: Object.keys(toolSources) } } });
      return respond(cmd, { disposition: "handled" });
    }
    if (cmd.type === "prompt") {
      if (cmd.message === "/handled-work") {
        emit({ type: "agent_start" });
        emit({ type: "message_start", message: { role: "user", content: "extension task" } });
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
        emit({ type: "agent_settled" });
        return respond(cmd, { disposition: "handled" });
      }
      if (cmd.message === "CONSUME") return respond(cmd, { disposition: "handled" });
      return respond(cmd, { disposition: "started" });
    }
    fail(cmd, `unhandled ${cmd.type}`);
  } catch (error) {
    fail(cmd, error);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});
