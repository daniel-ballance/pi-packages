import { Type, type Static } from "typebox";
import {
  keyHint,
  truncateToVisualLines,
  type AgentToolResult,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { ACCESS, inline, plain, type Access } from "./delegate-approvals.js";

export const TOOL_NAME = "claude_code";
export const DEFAULT_MAX_TURNS = 50;

/** `{ type: "string", enum }`, the enum form every provider accepts, typed as its values. */
function stringEnum<const T extends readonly string[]>(values: T, options: { description: string; default?: T[number] }) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

export const TaskParameters = Type.Object({
  task: Type.String({
    minLength: 1,
    description: "The whole task, self-contained: goal, constraints, relevant paths, and what the report should contain. Claude Code sees none of this conversation.",
  }),
  access: Type.Optional(stringEnum(ACCESS, {
    description: "What Claude Code may do: read (read and search files, web lookups), edit (also edit files), full (also run shell commands). Default: read.",
    default: "read",
  })),
  model: Type.Optional(Type.String({ description: 'Claude model id or alias ("haiku", "sonnet", "opus"). Default: Claude Code\'s own default model.' })),
  effort: Type.Optional(stringEnum(["low", "medium", "high", "xhigh", "max"], { description: "Reasoning effort. Default: Claude Code's own." })),
  cwd: Type.Optional(Type.String({ description: "Working directory for the task. Default: Pi's working directory." })),
  resume: Type.Optional(Type.String({
    description: "Claude Code session id from an earlier claude_code result (result.sessionId in codemode, or the final line of text). Continues that session with its history; task is the next instruction.",
  })),
  maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: `Model round trips before Claude Code is stopped. Default: ${DEFAULT_MAX_TURNS}.` })),
});
export type Params = Static<typeof TaskParameters>;

export type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** One tool call Claude Code made, as a line of the card. */
export interface ToolLine {
  id: string;
  name: string;
  /** The path, command, pattern or URL the call was about. */
  summary: string;
  status: "running" | "done" | "failed" | "denied";
  /** Why a denied call did not run. */
  note?: string;
}

/** A delegated run as the card and the session entry record it. */
export interface ClaudeCodeDetails {
  status: "running" | "done" | "failed" | "aborted";
  /** Claude Code's id for the session; `resume` takes it. */
  sessionId?: string;
  model?: string;
  access: Access;
  cwd: string;
  /** Whether the project's own Claude Code settings and CLAUDE.md were loaded. */
  projectSettings: boolean;
  turns: number;
  toolCount: number;
  /** The most recent tool calls, oldest first. */
  tools: ToolLine[];
  /** Calls that did not run because the user, or a rule, refused them. */
  denials: { id: string; tool: string; target: string; reason: string }[];
  /** Tokens of every model request in this run. */
  usage: Counts;
  /** The latest text Claude Code wrote, while it is running. */
  text: string;
  error?: string;
}

export type Result = AgentToolResult<ClaudeCodeDetails> & { structuredContent?: Record<string, unknown> };

export const TaskOutputSchema = Type.Object({
  status: stringEnum(["done", "failed", "aborted"] as const, { description: "Final status of the delegated Claude Code run." }),
  report: Type.String({ description: "Final report or error message from Claude Code." }),
  sessionId: Type.Optional(Type.String({ description: "Claude Code session id to pass as resume on follow-up." })),
  model: Type.Optional(Type.String()),
  access: stringEnum(ACCESS, { description: "Effective access level of the run." }),
  cwd: Type.String(),
  turns: Type.Integer(),
  toolCount: Type.Integer(),
  denials: Type.Array(Type.Object({
    id: Type.String(),
    tool: Type.String(),
    target: Type.String(),
    reason: Type.String(),
  })),
  error: Type.Optional(Type.String()),
});

type Color = Parameters<Theme["fg"]>[0];

/** Pi's own Text wrapping, reached through its public export so the card needs no package of its own. */
function wrap(text: string, width: number, lines = Infinity): string[] {
  return [...truncateToVisualLines(text, lines, width, 0, "start").visualLines];
}

/** Stateless layout: theme and width are read again on every render. */
function component(layout: (width: number) => string[]) {
  return { render: (width: number) => width < 1 ? [] : layout(width), invalidate() {} };
}

function tokenText(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

const STATUS: Record<ClaudeCodeDetails["status"], [icon: string, word: string, color: Color]> = {
  running: ["●", "working", "accent"],
  done: ["✓", "done", "success"],
  failed: ["✗", "failed", "error"],
  aborted: ["○", "aborted", "warning"],
};

function headline(details: ClaudeCodeDetails, theme: Theme): string {
  const [icon, word, color] = STATUS[details.status];
  const { usage } = details;
  const sent = usage.input + usage.cacheRead + usage.cacheWrite;
  const facts = [
    `${details.turns} turn${details.turns === 1 ? "" : "s"}`,
    `${details.toolCount} tool call${details.toolCount === 1 ? "" : "s"}`,
    sent || usage.output ? `↑${tokenText(sent)} ↓${tokenText(usage.output)}` : "",
    details.denials.length ? `${details.denials.length} not run` : "",
  ].filter(Boolean);
  return theme.fg(color, `${icon} ${word}`) + theme.fg("muted", ` · ${facts.join(" · ")}`);
}

function toolText(line: ToolLine, theme: Theme): string {
  const mark = line.status === "failed" ? theme.fg("error", "✗ ") : line.status === "denied" ? theme.fg("warning", "⊘ ") : theme.fg("muted", "→ ");
  return mark + theme.fg(line.status === "running" ? "accent" : "toolOutput", line.name) + theme.fg("dim", ` ${line.summary}`)
    + (line.status === "denied" ? theme.fg("warning", ` (${line.note ?? "not run"})`) : "");
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

function isDetails(value: unknown): value is ClaudeCodeDetails {
  return typeof value === "object" && value !== null && "status" in value && "tools" in value && Array.isArray(value.tools) && "usage" in value;
}

/** The key that expands a tool row, as the user has bound it. Outside the interactive UI there is no binding to name. */
function expandHint(): string {
  try {
    return keyHint("app.tools.expand", "for the tool list and the full report");
  } catch {
    return "expand for the tool list and the full report";
  }
}

const COLLAPSED_TOOLS = 3;
const COLLAPSED_TEXT_LINES = 4;

export const renderCall: NonNullable<ToolDefinition<typeof TaskParameters, ClaudeCodeDetails>["renderCall"]> = (args, theme, context) => component(width => {
  const facts = [args.access ?? "read", args.model, args.effort, args.resume ? `resumes ${args.resume.slice(0, 8)}` : "", args.cwd].filter(Boolean);
  const title = theme.fg("toolTitle", theme.bold(`${TOOL_NAME} `)) + theme.fg("accent", facts.join(" · "));
  return [...wrap(title, width, 1), ...wrap(theme.fg("dim", plain(args.task)), width, context.expanded ? Infinity : 2)];
});

/**
 * Render the expanded tool list and full report. A refusal whose call is not among the
 * kept tool lines still belongs on the card.
 */
function renderExpandedCard(
  details: ClaudeCodeDetails,
  text: string,
  isPartial: boolean,
  theme: Theme,
  width: number,
  lines: string[],
): string[] {
  const facts = [details.sessionId ? `session ${details.sessionId}` : "", details.model, `${details.access} access`, details.cwd,
    details.projectSettings ? "user and project settings" : "user settings"].filter(Boolean);
  lines.push(...wrap(theme.fg("dim", facts.join(" · ")), width));
  if (details.toolCount > details.tools.length) lines.push(...wrap(theme.fg("muted", `… ${details.toolCount - details.tools.length} earlier tool calls`), width, 1));
  for (const line of details.tools) lines.push(...wrap(toolText(line, theme), width));
  for (const denial of details.denials) {
    if (details.tools.some(line => line.id === denial.id)) continue;
    lines.push(...wrap(theme.fg("warning", `⊘ ${denial.tool}`) + theme.fg("dim", ` ${inline(denial.target)}`) + theme.fg("warning", ` (${denial.reason})`), width));
  }
  lines.push("", ...wrap(theme.fg(details.status === "done" || isPartial ? "toolOutput" : "error", isPartial ? details.text : text), width));
  return lines;
}

/**
 * Render the result card. A result without the run's record (such as a blocked call or an
 * entry written by another version) falls back to wrapped plain text.
 */
export const renderResult: NonNullable<ToolDefinition<typeof TaskParameters, ClaudeCodeDetails>["renderResult"]> = (result, { expanded, isPartial }, theme, context) => component(width => {
  const details = result.details;
  const text = plain(resultText(result));
  if (!isDetails(details)) return wrap(theme.fg("toolOutput", text), width, expanded ? Infinity : COLLAPSED_TEXT_LINES);
  const lines = wrap(headline(details, theme), width, 1);
  if (expanded) return renderExpandedCard(details, text, isPartial, theme, width, lines);
  const earlier = details.toolCount - Math.min(details.tools.length, COLLAPSED_TOOLS);
  if (earlier > 0) lines.push(...wrap(theme.fg("muted", `… ${earlier} earlier tool call${earlier === 1 ? "" : "s"}`), width, 1));
  for (const line of details.tools.slice(-COLLAPSED_TOOLS)) lines.push(...wrap(toolText(line, theme), width, 1));
  const body = isPartial ? details.text : details.status === "done" ? text : details.error ?? text;
  const preview = truncateToVisualLines(theme.fg(details.status === "done" || isPartial ? "toolOutput" : "error", body), COLLAPSED_TEXT_LINES, width, 0, "start");
  lines.push(...preview.visualLines);
  const hint = typeof context?.keyHint === "function" ? context.keyHint("app.tools.expand", "for the tool list and the full report") : expandHint();
  if (!isPartial) lines.push(...wrap(theme.fg("dim", `${preview.skippedCount > 0 ? "… " : ""}(${hint})`), width, 1));
  return lines;
});
