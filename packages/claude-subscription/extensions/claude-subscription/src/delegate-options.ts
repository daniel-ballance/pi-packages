import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CanUseTool,
  Options,
  SDKRateLimitInfo,
  SDKResultMessage,
  SettingSource,
} from "@anthropic-ai/claude-agent-sdk";
import { getAgentDir, hasTrustRequiringProjectResources, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import {
  ALWAYS_ASK,
  clip,
  EDIT_TOOLS,
  inline,
  inside,
  NEVER_TOOLS,
  READ_TOOLS,
  SHELL_TOOLS,
  type Access,
  type Caller,
} from "./delegate-approvals.js";
import { DEFAULT_MAX_TURNS, type Params } from "./delegate-card.js";
import type { QueryFunction } from "./sdk.js";

/** What the `claude_code` tool needs from its surroundings; the extension supplies it, tests script it. */
export interface ClaudeCodeHost {
  /** The Agent SDK's `query()`, loaded on first use. */
  loadQuery(): Promise<QueryFunction>;
  /** Environment for the Claude Code process: the Claude login, without per-token API routing. */
  env: Record<string, string | undefined> | ((caller: Caller) => Record<string, string | undefined> | Promise<Record<string, string | undefined>>);
  /** Plan-limit news from a delegated run, for the meter the provider also feeds. */
  onRateLimit?(info: SDKRateLimitInfo): void;
  /**
   * The result that ended a delegated run, for spend totals. Its `usage` covers this run;
   * its `modelUsage` and `total_cost_usd` are running totals of the whole Claude Code
   * session, so a resumed session repeats what earlier runs already reported.
   */
  onResult?(result: SDKResultMessage): void;
  /** How long an interrupted run may take to wind down before it is closed regardless. Default: five seconds. */
  interruptGraceMs?: number;
}

const APPENDED_PROMPT = [
  "You were started by Pi, another coding agent, which handed you the task in the user message.",
  "Nobody reads your intermediate messages. Your final message is returned to the calling agent as the result of the task,",
  "so end with a self-contained report: what you found or changed, the files and commands involved, and anything left undone.",
  "You cannot ask questions. Where the task is ambiguous, choose the most reasonable reading and state the assumption in the report.",
  "Edits, shell commands and reads outside the working directory are confirmed by the Pi user. If one is declined, do not retry it; work without it or report what you needed.",
].join(" ");

/**
 * The options one delegated run starts Claude Code with.
 *
 * Permissions. Claude Code runs its own tools here, so none of this passes through Pi's
 * `tool_call` event or the permission extensions that listen to it; Pi gates the delegation
 * as a whole, and the four options below gate what happens inside it.
 *
 * - `permissionMode: "default"`, stated explicitly. Left out, Claude Code takes the mode from
 *   the user's settings or starts in `auto`, where a classifier approves calls instead of the
 *   user. `acceptEdits` and `bypassPermissions` would skip the question this tool exists to ask.
 * - `permissionPrompts: "host"` with `canUseTool`: whatever Claude Code would prompt for
 *   in its own terminal arrives at `canUseTool`, which asks the Pi user through `ctx.ui`.
 *   Without a UI the same callback refuses, with a reason written for the model. (`"none"`
 *   would refuse too, but in Claude Code's words and without a record on the card.)
 * - No `allowedTools`. An entry there approves a tool before `canUseTool` is consulted; the
 *   SDK warns (`CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`) that a bare entry shadows the callback
 *   entirely. What is offered is narrowed with `tools` instead, which removes a tool from
 *   the model's view, and `disallowedTools` names the ones that must never come back.
 * - `settings.permissions.ask` for every edit, shell and web tool. In default mode Claude Code
 *   decides alone that a shell command is read-only (`ls` ran unprompted in a probe), and
 *   allow rules in the user's or the project's Claude Code settings approve calls silently.
 *   A whole-tool ask rule outranks both, so each such call reaches `canUseTool` (probed: with
 *   the rule, `ls` was asked about even beside a bare `allowedTools: ["Bash"]`). Reads are
 *   left to Claude Code's own check: inside the working directory they run, outside it asks.
 *
 * "Always" answers are therefore kept on this side (`Approvals`), not handed back as
 * `updatedPermissions`: an allow rule cannot override the ask rule, and it would die with
 * the process anyway.
 *
 * Additional flags: background shells are disabled so none outlive the result; any Pi
 * provider prefix is stripped from `model`; Pi's own MCP client stays isolated (`mcpServers: {}`);
 * user CLAUDE.md/skills/settings always load while project settings load only on trust;
 * `persistSession: true` lets a follow-up resume by id; and `includePartialMessages: true`
 * delivers stream events carrying token counts even if the run is cut short.
 */
export function startOptions(
  params: Params, access: Access, cwd: string, projectSettings: boolean, env: Record<string, string | undefined>,
  canUseTool: CanUseTool, onStderr: (data: string) => void,
): Options {
  const tools = [...READ_TOOLS, ...(access === "read" ? [] : EDIT_TOOLS), ...(access === "full" ? SHELL_TOOLS : [])];
  const settingSources: SettingSource[] = projectSettings ? ["user", "project"] : ["user"];
  return {
    cwd,
    env: { ...env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    model: params.model?.slice(params.model.lastIndexOf("/") + 1) || undefined,
    effort: params.effort,
    systemPrompt: { type: "preset", preset: "claude_code", append: APPENDED_PROMPT },
    tools,
    disallowedTools: NEVER_TOOLS,
    mcpServers: {},
    strictMcpConfig: true,
    permissionMode: "default",
    permissionPrompts: "host",
    canUseTool,
    settings: { permissions: { ask: tools.filter(tool => ALWAYS_ASK.has(tool)) } },
    settingSources,
    persistSession: true,
    ...(params.resume ? { resume: params.resume } : { sessionId: randomUUID(), title: `Pi: ${clip(inline(params.task), 60)}` }),
    maxTurns: params.maxTurns ?? DEFAULT_MAX_TURNS,
    includePartialMessages: true,
    stderr: onStderr,
  };
}

/**
 * Whether someone has decided to trust the project Pi runs in. Claude Code's project settings
 * can run hooks and set its environment, and a Claude Code started this way does not ask about
 * them as its terminal would, so they load only on a decision.
 *
 * `isProjectTrusted()` alone is not one: Pi answers true for a folder that holds nothing Pi
 * protects, without anyone having been asked. A decision exists when Pi had resources to ask
 * about, or when the user saved one with `/trust`. A Pi without project trust cannot say, and
 * then only the user's own settings load.
 */
function vouchedFor(caller: Caller): boolean {
  if (typeof caller.isProjectTrusted !== "function" || !caller.isProjectTrusted()) return false;
  try {
    return hasTrustRequiringProjectResources(caller.cwd) || new ProjectTrustStore(getAgentDir()).get(caller.cwd) === true;
  } catch {
    return false;
  }
}

/**
 * Validate run parameters and compute project trust. Pi's trust applies only to the project
 * it was started in; a directory outside it has not been vouched for.
 */
export function resolveRunTarget(params: Params, caller: Caller): { access: Access; cwd: string; projectSettings: boolean } {
  const access: Access = params.access ?? "read";
  const cwd = resolve(caller.cwd, params.cwd ?? ".");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
  if (params.resume !== undefined && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(params.resume)) {
    throw new Error("resume must be a Claude Code session id, as printed at the end of an earlier claude_code result.");
  }
  return { access, cwd, projectSettings: vouchedFor(caller) && inside(caller.cwd, cwd) };
}
