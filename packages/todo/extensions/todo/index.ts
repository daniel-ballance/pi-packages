import { truncateHead, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { registerHostAware, type Host } from "./src/host.js";
import { apply, counts, emptyList, formatList, isOpen, isTodoList, parseOperation, STATES, type Item, type Operation, type TodoList } from "./src/list.js";
import { resultLines, widgetLines } from "./src/render.js";

const ENTRY = "todo";

const parameters = Type.Object({
  op: Type.Union(["set", "add", "update", "remove", "get"].map(op => Type.Literal(op)), {
    description: "set replaces the list; add appends items; update changes one item (id) or several (ids); remove deletes pending items added by mistake; get returns the list",
  }),
  items: Type.Optional(Type.Array(Type.String(), { description: "set, add: the steps, in order. Copy a playbook's steps verbatim." })),
  id: Type.Optional(Type.Integer({ minimum: 1, description: "update, remove: the item number" })),
  ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, description: "update, remove: several item numbers, instead of id" })),
  state: Type.Optional(Type.Union(STATES.map(state => Type.Literal(state)), { description: "update: the new state" })),
  text: Type.Optional(Type.String({ description: "update: new wording for one item (id)" })),
  note: Type.Optional(Type.String({ description: "update: a short note. Required when state is skipped: the reason." })),
});

const itemSchema = Type.Object({
  id: Type.Integer(), text: Type.String(), state: Type.Union(STATES.map(state => Type.Literal(state))), note: Type.Optional(Type.String()),
});
const outputSchema = Type.Object({
  items: Type.Array(itemSchema),
  counts: Type.Object({ pending: Type.Integer(), in_progress: Type.Integer(), done: Type.Integer(), skipped: Type.Integer() }),
  error: Type.Optional(Type.String({ description: "Present when the operation was rejected; items and counts remain unchanged." })),
});

/** Turns without a todo call, while items are open, before a reminder. */
const REMIND_AFTER_TURNS = 4;
const SET_HINT = "Update items as you finish them: update with id, or ids for several at once; add appends new steps; codemode scripts can call tools.todo. Nothing marks them for you.";

/**
 * Render the list as a status line outside CLI TUI, or as a widget component in TUI.
 * Uses a component rather than raw lines because Pi cuts a widget's lines at ten,
 * and this one decides what to leave out.
 */
function displayList(list: TodoList, host: Host, lastStatus: string | undefined, ctx: ExtensionContext, restored: boolean): string | undefined {
  if (!ctx.hasUI) return lastStatus;
  if (host !== "cli" || ctx.mode !== "tui") {
    const open = list.items.filter(isOpen), size = list.items.length;
    const next = open[0]?.text.trim().replace(/\s+/g, " ");
    const status = next && `todo ${size - open.length}/${size} · next: ${[...next].slice(0, 60).join("")}`;
    if (restored || status !== lastStatus) ctx.ui.setStatus(ENTRY, status);
    return status;
  }
  const shown = list;
  ctx.ui.setWidget(ENTRY, shown.items.some(isOpen) ? (_tui, theme) => ({ render: width => widgetLines(shown, width, theme), invalidate() {} }) : undefined);
  return lastStatus;
}

function formatToolResult(list: TodoList, op: Operation["op"] | "error", change: string) {
  const rawText = [change, formatList(list, op === "add" || op === "update" || op === "remove")].filter(Boolean).join("\n");
  const bounded = truncateHead(rawText, { maxBytes: 30_000, maxLines: 500 });
  const text = bounded.truncated ? `${bounded.content}\n[Truncated; structuredContent holds all ${list.items.length} items.]` : rawText;
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      items: list.items.map(item => ({ ...item })),
      counts: counts(list),
      ...(op === "error" ? { error: change } : {}),
    },
    details: { items: list.items },
    ...(op === "error" ? { isError: true } : {}),
  };
}

const renderTodoCall: NonNullable<ToolDefinition<typeof parameters>["renderCall"]> = (args, theme) => {
  const ids = args.ids?.join(", ") ?? args.id ?? "?";
  const change = [args.state, args.text === undefined ? undefined : "reworded", args.note === undefined || args.state ? undefined : "note"].filter(Boolean).join(", ");
  const detail = args.op === "update" ? ` ${ids} → ${change || "?"}` : args.op === "remove" ? ` ${ids}` : args.op === "set" || args.op === "add" ? ` ${args.items?.length ?? 0} items` : "";
  return new Text(theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", `${args.op}${detail}`), 0, 0);
};

/**
 * In the TUI a call is one line, like other tools; the widget shows the list and
 * expanding the call shows all items, including resolved rows omitted from the text.
 */
const renderTodoResult: NonNullable<ToolDefinition<typeof parameters>["renderResult"]> = (output, { expanded, isPartial }, theme, context) => {
  if (isPartial) return new Text(theme.fg("muted", "updating…"), 0, 0);
  const isError = context?.isError ?? output.isError;
  const text = output.content.map(part => part.type === "text" ? part.text : "").join("\n");
  const [change = ""] = text.split("\n");
  const items = (output.details as { items?: Item[] } | undefined)?.items ?? [];
  if (expanded) {
    const first = isError ? theme.fg("error", change) : theme.fg("muted", change);
    return { render: (width: number) => [...wrapTextWithAnsi(first, width), ...items.length ? resultLines({ items }, width, theme) : []], invalidate() {} };
  }
  const resolved = items.filter(item => item.state === "done" || item.state === "skipped").length;
  const summary = items.length ? ` · ${resolved}/${items.length} resolved` : "";
  return new Text(isError ? theme.fg("error", change) : theme.fg("muted", `${change}${summary}`), 0, 0);
};

/**
 * Snapshots are stored with appendEntry only to rebuild state per branch. They have no
 * transcript renderer, so the feed shows each change once, as its tool call.
 * State follows the active branch: rebuild it from the last snapshot on it.
 */
function restoreList(branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>): TodoList {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "custom" && entry.customType === ENTRY && isTodoList(entry.data)) {
      return entry.data;
    }
  }
  return emptyList;
}

function openSummary(list: TodoList) {
  const open = list.items.filter(isOpen);
  const resolved = list.items.length - open.length;
  return { open, line: `todo: ${resolved}/${list.items.length} resolved; next open: ${open[0] ? `${open[0].id}. ${open[0].text.slice(0, 120)}` : "none"}` };
}

/**
 * Pi hands a custom message to the model as a user message. Unlabelled, these were
 * answered as if the user had written them ("You asked for…"), so each says where it
 * comes from and that it gets no reply.
 */
function reminderNote(customType: string, content: string) {
  return {
    type: "custom_message" as const, customType, display: false,
    content: `<todo-extension-note>\nAutomated note from the todo tool's extension, not from the user, who does not see it. Do not mention it or reply to it.\n${content}\n</todo-extension-note>`,
  };
}

/** Pi records a script's calls on the outer tool result, in call order. */
function turnToolNames(toolResults: ReadonlyArray<{ toolName: string; nestedCalls?: { calls: ReadonlyArray<{ name: string }> } }>): string[] {
  return toolResults.flatMap(result => result.toolName === "codemode" && result.nestedCalls?.calls.length
    ? result.nestedCalls.calls.map(call => call.name) : [result.toolName]);
}

/**
 * Models set the list and then forget it while they work (seen with GPT and Claude
 * alike): nothing in their context mentions it again. So the extension does, once
 * after a few turns without a todo call. There is no end-of-run check: in real sessions
 * it mostly bought a visible "still waiting" reply for items left open on purpose.
 */
interface ReminderState {
  turnsSinceTodo: number;
  reminded: boolean;
  usedThisTurn: boolean;
}

/**
 * Evaluate whether the finished turn warrants a hidden todo reminder.
 * A bounded nested-call record can omit a todo that execute() saw, so check both.
 */
function maybeBuildReminder(
  reminder: ReminderState,
  list: TodoList,
  toolName: string,
  toolResults: ReadonlyArray<{ toolName: string; nestedCalls?: { calls: ReadonlyArray<{ name: string }> } }>,
) {
  const names = turnToolNames(toolResults);
  const ranTodo = reminder.usedThisTurn;
  reminder.usedThisTurn = false;
  if (!names.length || ranTodo || names.includes(toolName)) return undefined;
  reminder.turnsSinceTodo++;
  if (reminder.reminded || reminder.turnsSinceTodo < REMIND_AFTER_TURNS || !list.items.some(isOpen)) return undefined;
  reminder.reminded = true;
  return reminderNote("todo-reminder", `${openSummary(list).line}. Mark items done or skipped as you finish them (ids for several at once), and carry on with the task.`);
}

export default function todo(pi: ExtensionAPI) {
  let list: TodoList = emptyList;
  const reminder: ReminderState = { turnsSinceTodo: 0, reminded: false, usedThisTurn: false };
  let lastStatus: string | undefined;

  const showList = (ctx: ExtensionContext, restored = false) => {
    lastStatus = displayList(list, host, lastStatus, ctx, restored);
  };

  const tool: ToolDefinition<typeof parameters> = {
    name: "todo",
    label: "Todo",
    description: "Track the current task’s steps. Mark finished work done and intentionally omitted steps skipped.",
    promptSnippet: "track the current task's steps (set, add, update, remove, get); skip a step you won't do, with a reason",
    executionMode: "sequential",
    parameters,
    outputSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      reminder.turnsSinceTodo = 0; reminder.reminded = false; reminder.usedThisTurn = true;
      const operation = parseOperation(params);
      if ("error" in operation) return formatToolResult(list, "error", operation.error);
      const outcome = apply(list, operation);
      if ("error" in outcome) return formatToolResult(list, "error", outcome.error);
      if (operation.op !== "get") {
        list = outcome.list;
        pi.appendEntry(ENTRY, { items: list.items, nextId: list.nextId });
        showList(ctx);
      }
      return formatToolResult(list, operation.op, [outcome.change, operation.op === "set" ? SET_HINT : ""].filter(Boolean).join("\n"));
    },
    renderCall: renderTodoCall,
    renderResult: renderTodoResult,
  };
  const host = registerHostAware(pi, tool, { duplicatesT3: false });

  const rebuild = (_event: unknown, ctx: ExtensionContext) => {
    list = emptyList;
    list = restoreList(ctx.sessionManager.getBranch());
    showList(ctx, true);
  };
  pi.on("session_start", rebuild);
  pi.on("session_tree", rebuild);

  // Both user requests and idle custom wakes start here.
  pi.on("before_agent_start", () => { reminder.turnsSinceTodo = 0; reminder.reminded = false; reminder.usedThisTurn = false; });

  pi.on("turn_end", event => {
    const note = maybeBuildReminder(reminder, list, tool.name, event.toolResults);
    return note ? { entries: [...event.entries, note] } : undefined;
  });
}
