import { keyText, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { cardLines, cardsFromDetails, inline, paint, plain, STATES } from "./card.js";
import { limitLabel } from "./child-limit.js";
import { reportedCost } from "./usage.js";
import { DEFAULT_WAIT_MODE, isWakeReason, type WakeReason } from "./wait.js";

type Data = Record<string, unknown>;
type Action = "catalog" | "spawn" | "list" | "send" | "read" | "wait" | "abort" | "close" | "resume" | "respond";
type Color = Parameters<Theme["fg"]>[0];
export type NameLookup = (id: string) => string | undefined;
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Stateless layout: re-evaluate theme and terminal width on every render. */
function component(layout: (width: number) => string[]): Component {
  return {
    invalidate() {},
    render(width) {
      if (width < 1) return [];
      return layout(width).map(line => truncateToWidth(line, width));
    },
  };
}

function preview(text: string, width: number, theme: Theme, color: Color = "toolOutput", limit = 4): string[] {
  const lines = wrapTextWithAnsi(plain(text), width);
  const shown = lines.slice(0, limit).map(line => theme.fg(color, line));
  if (lines.length > limit) shown.push(theme.fg("dim", "… more in details"));
  return shown;
}

function catalogLines(data: Data, theme: Theme): string[] {
  const models = array(data.models);
  const tools = array(data.tools);
  const enabled = data.spawnEnabled === true;
  const childLimit = limitLabel(data.maxChildren);
  const lines = [theme.fg(enabled ? "success" : "warning", enabled ? "✓ ready to spawn" : "○ spawning disabled") +
    theme.fg("muted", ` · ${models.length} model options · ${tools.length} tools${childLimit ? ` · ${childLimit}` : ""}`)];
  if (data.error) lines.push(theme.fg("error", inline(data.error)));
  for (const model of models.slice(0, 5)) lines.push(theme.fg("accent", `  ${inline(object(model)?.id)}`));
  if (models.length > 5) lines.push(theme.fg("dim", `  … ${models.length - 5} more model options`));
  if (tools.length) lines.push(theme.fg("dim", `tools: ${tools.slice(0, 8).map(inline).join(", ")}${tools.length > 8 ? ", …" : ""}`));
  const always = [...array(data.alwaysExtensions), ...array(data.alwaysTools)].map(inline);
  if (always.length) lines.push(theme.fg("dim", `always loaded: ${always.slice(0, 6).join(", ")}${always.length > 6 ? ", …" : ""}`));
  if (count(data.omittedEntries)) lines.push(theme.fg("warning", `${data.omittedEntries} policy diagnostic(s) · /subagents diagnostics`));
  return lines;
}

function childCards(items: unknown[], width: number, theme: Theme): string[] {
  const children = cardsFromDetails(items, "summary");
  if (!children.length) return [theme.fg("dim", "no subagents tracked.")];
  const lines = children.slice(0, 4).flatMap(child => cardLines(child, width).map(line => paint(theme, line.spans)));
  if (children.length > 4) {
    const hidden = children.slice(4);
    const attention = hidden.filter(child => STATES[child.state].group === "attention").length;
    lines.push(theme.fg(attention ? "warning" : "dim", `… ${hidden.length} more children${attention ? ` (${attention} need attention)` : ""}`));
  }
  return lines;
}

function groupLines(data: Data, width: number, theme: Theme): string[] {
  const lines: string[] = [];
  const totals = object(data.totals);
  if (totals) {
    const totalCost = reportedCost({ cost: totals.reportedCost });
    lines.push(theme.fg("muted", `${count(totals.active) ?? "?"} active / ${count(totals.tracked) ?? array(data.agents).length} tracked` +
      ` · ${totalCost === undefined ? "cost unknown" : `$${totalCost.toFixed(3)}`}` +
      (count(totals.missingCost) ? ` · ${totals.missingCost} cost unknown` : "")));
  }
  return [...lines, ...childCards(array(data.agents), width, theme)];
}

const WAKE_LINES: { readonly [W in WakeReason]: readonly [Color, string] | undefined } = {
  input: ["warning", "input required · waiting stopped"],
  settled: undefined,
  message: ["accent", "message queued · waiting stopped"],
  timeout: ["warning", "wait timed out · children may still be working"],
};

function waitLines(wake: WakeReason, data: Data, width: number, theme: Theme): string[] {
  const banner = WAKE_LINES[wake];
  const agents = array(data.agents).map(object).filter((agent): agent is Data => !!agent);
  const lines = [...banner ? [theme.fg(...banner)] : [], ...childCards(agents, width, theme)];
  const unread = agents.reduce((sum, agent) => sum + (count(agent.unread) ?? 0), 0);
  if (unread) lines.push(theme.fg("warning", `${unread} report(s) not shown · subagent_read`));
  const replies = agents.flatMap(agent => {
    const reports = array(agent.reports).map(object);
    const reply = reports.findLast(report => report?.kind === "assistant");
    return reply ? [`${inline(agent.name).toLowerCase()}: ${plain(reply.text)}`] : [];
  });
  for (const reply of replies.slice(0, 2)) lines.push(...preview(reply, width, theme, "toolOutput", 2));
  return lines;
}

function readLines(data: Data, width: number, theme: Theme): string[] {
  if (typeof data.text === "string" && typeof data.offset === "number" && typeof data.fullLength === "number") {
    const review = inline(object(data.resultReview)?.status);
    return [theme.fg("muted", `report characters ${data.offset + 1}–${data.offset + data.text.length} of ${data.fullLength}${review ? " · " + review : ""}`), ...preview(data.text, width, theme)];
  }
  const [card] = cardsFromDetails([data], "read");
  const lines = card ? cardLines(card, width).map(line => paint(theme, line.spans)) : [];
  if (data.gap === true) lines.push(theme.fg("warning", "history gap · some older updates are no longer retained"));
  if (data.hasMore === true) lines.push(theme.fg("warning", "more unread updates available · read again"));
  const updates = array(data.updates).map(object).filter((update): update is Data => !!update);
  const errors = updates.filter(update => ["error", "extension_error", "failure"].includes(String(update.kind)));
  if (errors.length) lines.push(...preview(inline(errors.at(-1)?.kind) + ": " + plain(errors.at(-1)?.text), width, theme, "error", 2));
  const reply = updates.findLast(update => update.kind === "assistant" && plain(update.text).trim());
  if (reply) lines.push(...preview(plain(reply.text), width, theme));
  else {
    const report = updates.findLast(update => ["aborted", "completed", "input_requested"].includes(String(update.kind)));
    if (report) lines.push(...preview(plain(report.text), width, theme, "muted", 2));
    else if (!errors.length) lines.push(theme.fg("dim", updates.length ? "no new assistant reply." : "no new updates."));
  }
  if (updates.length > 1) lines.push(theme.fg("dim", `${updates.length} updates · latest reply shown when available`));
  return lines;
}

function words(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}
function clip(value: string, limit = 80): string {
  const text = inline(value);
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}
function named(value: unknown, names?: NameLookup): string {
  const raw = inline(value);
  if (!raw) return "";
  const name = names?.(raw);
  return clip(name ? name.toLowerCase() : raw, 120);
}
function command(theme: Theme, action: string, thing?: string): string {
  return theme.fg("toolTitle", theme.bold(thing ? `${thing} • ${action}` : action));
}

function callStyle(theme: Theme) {
  const accent = (value: string) => value ? " " + theme.fg("accent", clip(value)) : "";
  const output = (value: string) => value ? " " + theme.fg("toolOutput", clip(value)) : "";
  const muted = (value: string) => theme.fg("muted", ` (${value})`);
  const pending = " " + theme.fg("toolOutput", "...");
  const invalid = " " + theme.fg("error", "[invalid arg]");
  const bad = (value: unknown) => value != null && typeof value !== "string";
  return { accent, output, muted, pending, invalid, bad };
}

type CallStyle = ReturnType<typeof callStyle>;

function spawnCall(data: Data, theme: Theme, complete: boolean, style: CallStyle) {
  const { accent, output, pending, invalid, bad } = style;
  if (bad(data.name)) return command(theme, "spawn") + invalid;
  const name = inline(data.name).toLowerCase();
  let text = command(theme, "spawn", name || undefined);
  if (!name && !complete) text += pending;
  if (bad(data.task)) text += invalid;
  else {
    const task = inline(data.task);
    if (task) text += accent(task);
    else if (name && !complete) text += pending;
  }
  const model = inline(data.model);
  if (model) text += output(`${model}${data.thinking ? `:${inline(data.thinking)}` : ""}`);
  return text;
}

function waitCall(data: Data, theme: Theme, complete: boolean, style: CallStyle, names?: NameLookup) {
  const { accent, output, pending, invalid, bad } = style;
  const ids = array(data.ids);
  if (ids.some(bad)) return command(theme, "wait") + invalid;
  const labels = ids.map(id => named(id, names)).filter(Boolean);
  const mode = inline(data.mode);
  const timeout = count(data.timeoutSeconds);
  const tail = (mode && mode !== DEFAULT_WAIT_MODE ? output(mode) : "") +
    (timeout !== undefined ? output(`${timeout}s`) : complete ? output("until news") : "");
  if (labels.length === 1) return command(theme, "wait", labels[0]) + tail;
  let text = command(theme, "wait");
  for (const label of labels) text += accent(label);
  if (!labels.length && !mode && timeout === undefined && !complete) text += pending;
  return text + tail;
}

/** Call row only. Result dashboards stay as they are. */
function formatCall(action: Action, data: Data, theme: Theme, complete: boolean, names?: NameLookup): string {
  const style = callStyle(theme);
  const { accent, output, muted, pending, invalid, bad } = style;
  const childCall = (verb: string, key: string, messageKey?: string) => {
    if (bad(data[key])) return command(theme, verb) + invalid;
    const id = named(data[key], names);
    let text = command(theme, verb, id || undefined);
    if (!id && !complete) text += pending;
    if (messageKey) {
      if (bad(data[messageKey])) text += invalid;
      else {
        const message = inline(data[messageKey]);
        if (message) text += accent(message);
        else if (verb === "send" && !complete) text += pending;
      }
    }
    return text;
  };
  switch (action) {
    case "catalog":
      return command(theme, "catalog");
    case "list":
      return command(theme, "list") + (data.includeRejected === true ? output("rejected") : "");
    case "spawn":
      return spawnCall(data, theme, complete, style);
    case "send": {
      let text = childCall("send", "id", "message");
      if (typeof data.behavior === "string" && data.behavior) text += muted(words(data.behavior));
      return text;
    }
    case "resume":
      return childCall("resume", "id", "message");
    case "read": {
      let text = childCall("read", "id");
      if (count(data.since) !== undefined) text += muted(`since ${data.since}`);
      return text;
    }
    case "abort":
      return childCall("abort", "id");
    case "close":
      return childCall("close", "id");
    case "respond": {
      if (bad(data.id)) return command(theme, "respond") + invalid;
      const id = named(data.id, names);
      let text = command(theme, "respond", id || undefined);
      if (!id && !complete) text += pending;
      if (typeof data.value === "string" && inline(data.value)) text += accent(data.value);
      else if (data.confirmed === true) text += accent("confirmed");
      else if (data.cancelled === true) text += accent("cancelled");
      else if (!complete) text += pending;
      return text;
    }
    case "wait":
      return waitCall(data, theme, complete, style, names);
  }
}

/** UI-only adapters. Never mutate results, read files, or acknowledge child updates. */
export function subagentRenderers(action: Action, names?: NameLookup): Required<Pick<ToolDefinition, "renderCall" | "renderResult">> {
  return {
    renderCall(args, theme, context) {
      return component(() => [command(theme, "subagents • ") +
        formatCall(action, object(args) ?? {}, theme, context?.argsComplete === true, names)]);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      return component(width => {
        const raw = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
        const data = object(result.details);
        let lines: string[];
        if (context?.isError) lines = preview(raw || "tool failed", width, theme, "error");
        else if (isPartial) lines = [theme.fg("warning", "updating…")];
        else if (typeof data?.fullResult === "string") {
          lines = [theme.fg("warning", "result truncated · full output saved to file"), ...preview(data.fullResult, width, theme, "dim", 3)];
        } else if (!data) lines = preview(raw || "no result data.", width, theme);
        else if (action === "catalog") lines = catalogLines(data, theme);
        else if (action === "wait" && isWakeReason(data.wake)) lines = waitLines(data.wake, data, width, theme);
        else if (action === "list" || action === "wait") lines = groupLines(data, width, theme);
        else if (action === "read") lines = readLines(data, width, theme);
        else {
          const [card] = cardsFromDetails([data], "summary");
          lines = card ? cardLines(card, width).map(line => paint(theme, line.spans)) : preview(raw, width, theme);
          if (action === "spawn") {
            const task = clip(inline(object(context?.args)?.task));
            if (task) lines.push(theme.fg("dim", `task: ${task}`));
          }
        }
        if (expanded && raw) {
          lines.push("", theme.fg("dim", "full result"));
          lines.push(...wrapTextWithAnsi(plain(raw), width).map(line => theme.fg("dim", line)));
        } else if (!isPartial) {
          const key = typeof context?.keyText === "function" ? context.keyText("app.tools.expand") : keyText("app.tools.expand");
          lines.push(theme.fg("dim", `↳ ${key ? `${key} · ` : ""}expand for details`));
        }
        return lines;
      });
    },
  };
}
