import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import t3Agent from "../../extensions/t3-agent/src/index.ts";
import type { Exec } from "../../extensions/t3-agent/src/workspace.ts";

// Never read the developer's own t3-agent.json.
const agentHome = mkdtempSync(join(tmpdir(), "t3-agent-home-"));
process.env.PI_CODING_AGENT_DIR = agentHome;
after(() => rmSync(agentHome, { recursive: true, force: true }));

export const T3 = { T3_MCP_URL: "http://t3.invalid/mcp" };
export const T3_TOOLS = ["orchestrator_capabilities", "delegate_task", "task_status", "task_cancel", "t3_thread_read", "request_secret",
  "html_preview", "html_render", "watch_pull_request", "schedule_task", "t3_preview_close", "preview_open"];

type Handler = (event: any, ctx: any) => any;

export function fixture(env: Record<string, string | undefined>, options: { branch?: unknown[]; sessionId?: string; parentSession?: string; exec?: Exec; active?: string[]; t3Tools?: string[]; direct?: Set<string>; excluded?: Set<string>; settings?: Record<string, unknown> } = {}) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, any>();
  const appended: unknown[][] = [];
  const branch = options.branch ?? [];
  const direct = options.direct ?? new Set(T3_TOOLS.slice(0, 3));
  const statuses: unknown[][] = [];
  const messages: { content: string }[] = [];
  const notices: unknown[][] = [];
  let active = options.active ?? ["read", "bash", "edit", "write", "mcp__t3-code__orchestrator_capabilities", "mcp__t3-code__delegate_task", "mcp__t3-code__task_status"];
  const calls: string[] = [];
  const pi = new Proxy({
    on: (name: string, handler: Handler) => { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
    registerCommand: (name: string, command: unknown) => commands.set(name, command),
    getAllTools: () => [
      ...(options.t3Tools ?? T3_TOOLS).map(name => ({ name: `mcp__t3-code__${name}`, exposure: direct.has(name) ? "direct" : "deferred" })),
      ...["read", "bash", "edit", "write", "grep", "find", "ls"].map(name => ({ name, exposure: "direct", sourceInfo: { source: "builtin", path: `builtin:${name}` } })),
    ],
    getActiveTools: () => [...active],
    getSettings: () => options.settings ?? {},
    setActiveTools: (names: string[]) => { active = names.filter(name => !options.excluded?.has(name)); },
    appendEntry: (customType: string, data: unknown) => {
      appended.push([customType, data]);
      branch.push({ type: "custom", customType, data });
    },
    sendMessage: (message: { content: string }) => messages.push(message),
    exec: options.exec ?? (async () => ({ stdout: "", stderr: "", code: 128, killed: false, truncated: false })),
  }, {
    get(target, key: string) {
      calls.push(key);
      return (target as Record<string, unknown>)[key] ?? (() => { throw new Error(`unexpected pi.${key}`); });
    },
  }) as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/tmp/project",
    hasUI: true,
    isProjectTrusted: () => false,
    model: { api: "openai-responses" },
    sessionManager: { getBranch: () => branch, getSessionId: () => options.sessionId ?? "pi-session", getHeader: () => ({ parentSession: options.parentSession }) },
    ui: { setStatus: (...args: unknown[]) => statuses.push(args), notify: (...args: unknown[]) => notices.push(args) },
  };
  t3Agent(pi, env);
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) result = await handler({ type: name, ...event }, ctx);
    return result as any;
  };
  return { handlers, commands, appended, statuses, notices, messages, calls, ctx, emit, active: () => active, reset: (names: string[]) => { active = [...names]; } };
}

export const startTurn = async (f: ReturnType<typeof fixture>) => {
  const sections: Record<string, string> = {};
  await f.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: { sections } });
  return sections;
};

export const toolResult = (f: ReturnType<typeof fixture>, name: string, input: Record<string, unknown>, result: Record<string, unknown>) =>
  f.emit("tool_result", { toolName: `mcp__t3-code__${name}`, input, isError: false, content: [], structuredContent: { content: [], structuredContent: result } });
