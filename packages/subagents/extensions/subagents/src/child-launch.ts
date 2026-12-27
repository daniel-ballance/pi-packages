import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { AgentRecord } from "./agent-registry.js";
import type { RpcSessionState } from "@earendil-works/pi-coding-agent";
import { noteAutoCompaction } from "./usage.js";
import { gitEnv } from "./worktree.js";

const RESERVED = new Set(["--mode", "-p", "--print", "--session", "--session-dir", "--no-session", "--fork", "-c", "--continue", "-r", "--resume", "--export", "--"]);

/** Resolve the parent's own Pi executable when running under Pi, falling back to "pi" on PATH. */
export function defaultPiInvocation(
  execPath = process.execPath,
  argv1 = process.argv[1],
): { executable: string; executableArgs: string[] } {
  const isBunVirtual = argv1 !== undefined && (argv1.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(argv1));
  if (argv1 && !isBunVirtual && /(?:^|[\\/])(?:pi|cli\.[cm]?[jt]s)$/.test(argv1) && existsSync(argv1)) {
    return { executable: execPath, executableArgs: [argv1] };
  }
  const execName = basename(execPath).toLowerCase();
  if (!/^(node|bun|tsx)(\.exe)?$/.test(execName)) {
    return { executable: execPath, executableArgs: [] };
  }
  return { executable: "pi", executableArgs: [] };
}

export function validateInvocation(checked: AgentRecord["config"]) {
  if (!isAbsolute(checked.cwd) || !statSync(checked.cwd).isDirectory()) throw new Error("cwd must be an existing absolute directory");
  if ((checked.cliArgs ?? []).some(arg => RESERVED.has(arg.split("=")[0]))) throw new Error("cliArgs cannot override manager-owned RPC mode/session flags, print/export modes, or contain --");
}

/** Managed children rely on child-guard to activate the exact tool set, including extension tools such as todo. */
export function childInvocation(record: AgentRecord, overrides?: Record<string, string>) {
  const { config } = record;
  const extra = config.cliArgs ?? [];
  const fallback = config.executable ? undefined : defaultPiInvocation();
  const args = [...(config.executableArgs ?? fallback?.executableArgs ?? [])];
  if (!config.inheritExtensions) args.push("--no-extensions");
  if (config.model) args.push("--model", config.model, "--models", config.model);
  if (config.thinking) args.push("--thinking", config.thinking);
  if (!config.selection) {
    if (config.tools?.length) args.push("--tools", config.tools.join(","));
    else if (config.tools) args.push("--no-tools");
  }
  args.push(...extra, "--mode", "rpc", "--session", record.sessionFile);
  const env: NodeJS.ProcessEnv = { ...gitEnv(), PI_SUBAGENT: "1" };
  for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "PI_SUBAGENT_TOOL_SOURCES", "PI_SUBAGENT_MODEL"]) delete env[key];
  Object.assign(env, overrides);
  env.PI_SUBAGENT = "1";
  if (config.selection) {
    env.PI_SUBAGENT_ALLOWED_TOOLS = JSON.stringify(config.tools ?? []);
    env.PI_SUBAGENT_MODEL = config.selection.model;
    if (config.toolSources && Object.keys(config.toolSources).length) {
      env.PI_SUBAGENT_TOOL_SOURCES = JSON.stringify(config.toolSources);
    }
  }
  return { executable: config.executable || fallback?.executable || "pi", args, cwd: resolve(config.cwd), env };
}

export interface VerifiedTools {
  tools: string[];
  active?: string[];
}

export function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name => typeof name === "string");
}

export function verifiedTools(data: unknown): VerifiedTools | undefined {
  if (!data || typeof data !== "object" || !("tools" in data) || !stringList(data.tools)) return;
  if ("errors" in data && data.errors) {
    const errors = data.errors;
    if (typeof errors === "string" || (typeof errors === "object" && "length" in errors && errors.length)) return;
  }
  if ("active" in data && Array.isArray(data.active)) {
    if (!stringList(data.active)) return;
    return { tools: data.tools, active: data.active };
  }
  return { tools: data.tools };
}

export function verifySession(record: AgentRecord, state: RpcSessionState) {
  const { config } = record;
  if (!state.sessionFile || resolve(state.sessionFile) !== resolve(record.sessionFile)) {
    throw new Error("Child did not use the managed persistent session file");
  }
  if (config.selection) {
    const expected = config.selection.model;
    const actual = state.model ? `${state.model.provider}/${state.model.id}:${state.thinkingLevel}` : "no-model";
    if (actual !== expected) throw new Error(`Child resolved ${actual}, expected exactly ${expected}; refusing fallback.`);
  }
}

export function verifyToolSelection(required: string[], verified?: VerifiedTools) {
  const allowed = (tools: string[]) => !tools.some(name => name.startsWith("subagent_"))
    && required.every(name => tools.includes(name));
  if (!verified || !allowed(verified.tools) || (verified.active && !allowed(verified.active))) {
    throw new Error("Child tool policy check failed: selected tools unavailable, or mandatory guard did not load.");
  }
}

export function recordSession(record: AgentRecord, state: RpcSessionState) {
  record.sessionId = state.sessionId;
  record.model = state.model ? `${state.model.provider}/${state.model.id}` : undefined;
  record.thinking = state.thinkingLevel;
  record.usage = noteAutoCompaction(record.usage, state.autoCompactionEnabled);
  record.status = state.isStreaming ? "working" : "idle";
}
