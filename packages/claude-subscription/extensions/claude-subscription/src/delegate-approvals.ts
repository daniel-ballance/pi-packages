import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
  CanUseTool,
  PermissionDecisionClassification,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const ACCESS = ["read", "edit", "full"] as const;
export type Access = (typeof ACCESS)[number];

export const READ_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "Skill"];
export const EDIT_TOOLS = ["Edit", "Write", "NotebookEdit"];
export const SHELL_TOOLS = ["Bash"];
/**
 * Tools that start work outliving or multiplying the run. The tool list above already
 * leaves them out; naming them here keeps a setting, plugin or skill from bringing one back.
 */
export const NEVER_TOOLS = ["Agent", "Task", "Workflow", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"];
/** Tools whose every call is put to the Pi user, whatever Claude Code's own rules would allow. */
export const ALWAYS_ASK = new Set([...EDIT_TOOLS, ...SHELL_TOOLS, "WebSearch", "WebFetch"]);

export const REFUSED_BY_RULE = "refused by Claude Code's own rules";
const ALLOW_ONCE = "Allow once";
const DENY = "Deny";

export type Caller = Pick<ExtensionContext, "ui" | "hasUI" | "cwd" | "isProjectTrusted" | "sessionManager"> & {
  modelRegistry?: Partial<Pick<ExtensionContext["modelRegistry"], "getProviderAuth">>;
};

/** A request for approval, in the terms the user is asked about and may answer "always" to. */
export interface Ask {
  tool: string;
  /** The access level a call like this belongs to. */
  needs: Access;
  /** What an "always" answer is remembered under. */
  kind: string;
  /** The command, path, URL or query in question. */
  target: string;
  /** What the call would do there, where a path or a command alone does not say. */
  detail?: string;
  path?: string;
  /** What "always" would cover; absent when nothing narrower than the single call can be named. */
  always?: { dir?: string; label: string };
}

/**
 * Strip terminal control sequences and non-printable characters.
 * Everything Claude Code reports is untrusted text on its way to a terminal or a dialog.
 */
export function plain(value: unknown): string {
  return typeof value === "string"
    ? stripVTControlCharacters(value).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "") : "";
}

export function inline(value: unknown): string {
  return plain(value).replace(/\s+/g, " ").trim();
}

export function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The path with symlinks resolved as far as it exists, so a link inside a directory cannot stand for a place outside it. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : resolve(canonical(parent), basename(path));
  }
}

export function inside(dir: string, path: string): boolean {
  const offset = relative(canonical(dir), canonical(path));
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function shown(path: string, cwd: string): string {
  return inside(cwd, path) ? relative(cwd, path) || "." : path;
}

/** One line for a tool call: the argument a reader would ask about first. */
export function summarize(name: string, input: Record<string, unknown>, cwd: string): string {
  const text = (key: string): string | undefined => typeof input[key] === "string" && input[key] ? input[key] : undefined;
  const path = text("file_path") ?? text("notebook_path") ?? text("path");
  const where = path === undefined ? "" : shown(resolve(cwd, path), cwd);
  if (name === "Bash") return `$ ${inline(text("command"))}`;
  if (name === "Grep" || name === "Glob") return [inline(text("pattern")), where && `in ${where}`].filter(Boolean).join(" ");
  if (name === "WebFetch") return inline(text("url"));
  if (name === "WebSearch") return inline(text("query"));
  if (name === "Skill") return inline(text("skill"));
  return where || clip(inline(JSON.stringify(input)), 120);
}

/**
 * Translate a Claude Code tool call into an approval request.
 * A prefix of a shell command says little about the whole of it, so "always" for the shell
 * is all or nothing.
 */
export function classify(tool: string, input: Record<string, unknown>, cwd: string): Ask {
  const text = (key: string): string | undefined => typeof input[key] === "string" && input[key] ? input[key] : undefined;
  const fallback = clip(inline(JSON.stringify(input)), 300);
  if (tool === "Read" || tool === "Glob" || tool === "Grep") {
    const path = resolve(cwd, text("file_path") ?? text("path") ?? ".");
    const dir = tool === "Read" ? dirname(path) : path;
    return { tool, needs: "read", kind: "read", target: path, path, always: { dir, label: `Always allow reading under ${dir}` } };
  }
  if (EDIT_TOOLS.includes(tool)) {
    const file = text("file_path") ?? text("notebook_path");
    if (file === undefined) return { tool, needs: "edit", kind: "edit", target: fallback };
    const path = resolve(cwd, file);
    const dir = inside(cwd, path) ? cwd : dirname(path);
    const before = text("old_string"), after = text("new_string"), written = text("content");
    const detail = before !== undefined || after !== undefined ? `- ${clip(inline(before), 160)}\n+ ${clip(inline(after), 160)}`
      : written !== undefined ? `writes ${written.split("\n").length} line${written.includes("\n") ? "s" : ""}` : undefined;
    return { tool, needs: "edit", kind: "edit", target: path, detail, path, always: { dir, label: `Always allow edits under ${dir}` } };
  }
  if (tool === "Bash") {
    return { tool, needs: "full", kind: "shell", target: text("command") ?? fallback, detail: text("description"), always: { label: "Always allow shell commands" } };
  }
  if (tool === "WebSearch") return { tool, needs: "read", kind: "search", target: text("query") ?? fallback, always: { label: "Always allow web searches" } };
  if (tool === "WebFetch") {
    const url = text("url") ?? fallback;
    let host: string | undefined;
    try {
      host = new URL(url).hostname;
    } catch {}
    return { tool, needs: "read", kind: `fetch ${host}`, target: url, always: host ? { label: `Always allow fetching from ${host}` } : undefined };
  }
  if (tool === "Skill") {
    const skill = text("skill") ?? fallback;
    return { tool, needs: "read", kind: `skill ${skill}`, target: skill, always: { label: `Always allow the ${clip(inline(skill), 60)} skill` } };
  }
  return { tool, needs: "read", kind: `tool ${tool}`, target: fallback, always: { label: `Always allow ${tool}` } };
}

/**
 * What the user has answered "always" to in one Pi session. It lives here and not in
 * Claude Code because every delegated run is a new process, and because the rules that
 * force the question (see `startOptions`) outrank any allow rule Claude Code could be given.
 */
export class Approvals {
  private readonly grants: { kind: string; dir?: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  private covers(ask: Ask): boolean {
    return this.grants.some(grant => grant.kind === ask.kind
      && (grant.dir === undefined || (ask.path !== undefined && inside(grant.dir, ask.path))));
  }

  /**
   * Put one request to the user. Claude Code may ask about several calls at once; they are
   * shown one at a time, so an "always" answer settles the ones waiting behind it.
   * When `cautious` is true, Deny is placed first so a stray Enter cannot approve the call.
   */
  decide(ask: Ask, caller: Caller, title: string, cautious: boolean, signal: AbortSignal): Promise<"allow_cached" | "allow_once" | "allow_always" | "deny" | "nobody"> {
    if (this.covers(ask)) return Promise.resolve("allow_cached");
    if (!caller.hasUI) return Promise.resolve("nobody");
    const answer = this.queue.then(async () => {
      if (this.covers(ask)) return "allow_cached" as const;
      if (signal.aborted) return "deny" as const;
      const always = ask.always ? `${ask.always.label} for this session` : undefined;
      const allow = always ? [ALLOW_ONCE, always] : [ALLOW_ONCE];
      const choice = await caller.ui.select(title, cautious ? [DENY, ...allow] : [...allow, DENY], { signal, blockedKind: "permission" });
      if (choice === always && ask.always) {
        this.grants.push({ kind: ask.kind, dir: ask.always.dir });
        return "allow_always" as const;
      }
      if (choice === ALLOW_ONCE) return "allow_once" as const;
      return "deny" as const;
    });
    this.queue = answer.catch(() => {});
    return answer.catch(() => "deny" as const);
  }
}

/**
 * Build the `canUseTool` callback for a delegated run.
 * The offered tool list already matches `access`, and this callback also holds the line if
 * a skill or plugin offers a tool of its own.
 */
export function createCanUseTool(
  approvals: Approvals,
  access: Access,
  cwd: string,
  caller: Caller,
  signal: AbortSignal | undefined,
  onDenied: (id: string, tool: string, target: string, reason: string) => void,
): CanUseTool {
  const deny = (
    id: string, ask: Ask, reason: string, message: string, decisionClassification: PermissionDecisionClassification,
  ): PermissionResult => {
    onDenied(id, ask.tool, ask.target, reason);
    return { behavior: "deny", message, decisionClassification };
  };
  return async (tool, input, request) => {
    const ask = classify(tool, input, cwd);
    if (ACCESS.indexOf(ask.needs) > ACCESS.indexOf(access)) {
      return deny(request.toolUseID, ask, `needs ${ask.needs} access`,
        `This task was delegated with ${access} access, which does not include ${tool}. Do not retry; report what you would have done.`, "config");
    }
    const title = [
      `Claude Code asks to use ${tool}:`, "", `  ${clip(plain(ask.target), 600)}`,
      ...plain(ask.detail).split("\n").filter(Boolean).map(line => `  ${clip(line, 200)}`), "",
      `${request.decisionReason ? `${inline(request.decisionReason)}. ` : ""}Working directory: ${cwd}`,
    ].join("\n");
    const dismissed = signal ? AbortSignal.any([signal, request.signal]) : request.signal;
    const answer = await approvals.decide(
      request.suppressAlwaysAllowRule ? { ...ask, always: undefined } : ask, caller, title, request.defaultToNo === true, dismissed);
    if (answer === "allow_once") return { behavior: "allow", updatedInput: input, decisionClassification: "user_temporary" };
    if (answer === "allow_always" || answer === "allow_cached") return { behavior: "allow", updatedInput: input, decisionClassification: "user_permanent" };
    if (answer === "nobody") {
      return deny(request.toolUseID, ask, "no UI to approve it",
        `${tool} needs the user's approval, and Pi is running without an interactive UI (print or JSON mode), so nobody can give it. The same goes for every other edit, shell command and web lookup in this run. Do not retry or try another tool; finish with what you can do without it and say what was left undone.`, "config");
    }
    return deny(request.toolUseID, ask, "declined by the user",
      `The user declined this ${tool} call. Do not retry it or work around it; continue without it, or report what you needed and why.`, "user_reject");
  };
}
