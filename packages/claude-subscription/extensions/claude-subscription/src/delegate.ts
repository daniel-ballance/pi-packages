import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Approvals, type Caller } from "./delegate-approvals.js";
import {
  renderCall,
  renderResult,
  TaskOutputSchema,
  TaskParameters,
  TOOL_NAME,
  type ClaudeCodeDetails,
} from "./delegate-card.js";
import type { ClaudeCodeHost } from "./delegate-options.js";
import { runDelegation } from "./delegate-run.js";

export { TOOL_NAME, type ClaudeCodeDetails, type ToolLine } from "./delegate-card.js";
export type { ClaudeCodeHost } from "./delegate-options.js";

/** Register `claude_code`: a task handed to Claude Code, which works on it with its own tools and loop and reports back. */
export function registerClaudeCode(pi: ExtensionAPI, host: ClaudeCodeHost): void {
  // "Always" answers last as long as the Pi session they were given in.
  const sessions = new Map<string, Approvals>();
  const approvalsFor = (caller: Caller): Approvals => {
    let key = "";
    try {
      key = caller.sessionManager.getSessionId();
    } catch {}
    let approvals = sessions.get(key);
    if (!approvals) sessions.set(key, approvals = new Approvals());
    return approvals;
  };

  pi.registerTool<typeof TaskParameters, ClaudeCodeDetails>({
    name: TOOL_NAME,
    label: "Claude Code",
    description: [
      "Hand a whole task to Claude Code, which works on it in a session of its own, with its own tools, context window and loop, and returns a report.",
      "It runs on the user's Claude subscription whichever model Pi is using.",
      "The result is Claude Code's final report, not a transcript of what it did: say in the task what you need back.",
      "access sets what it may do: read (the default: read and search files, look things up on the web), edit (also edit files), full (also run shell commands).",
      "The user is asked to confirm edits, shell commands, web lookups and reads outside the working directory; without an interactive UI those are refused.",
      "Every result carries the Claude Code session id of that run (result.sessionId in codemode scripts, or the final line in text output). Pass that id as resume to continue the same session, with its history, on a follow-up task.",
    ].join(" "),
    promptSnippet: "Delegate a self-contained task to Claude Code on the user's Claude plan; returns its final report and a session id to resume",
    promptGuidelines: [
      "Use claude_code for self-contained work that would otherwise fill this conversation with file contents or tool output: surveying unfamiliar code, a multi-file change with a clear specification, an independent second look. Do quick, small steps yourself.",
      "claude_code starts with none of this conversation. Put the goal, the constraints, the relevant paths and what the report must contain in task, and ask for the least access that does the job.",
      "claude_code returns a report, not a transcript. Check the claims that matter (read the diff, run the tests) before relying on them.",
      "To continue delegated work, pass the earlier claude_code result's session id (result.sessionId in codemode, or the final text line) as resume instead of explaining the task again.",
    ],
    parameters: TaskParameters,
    outputSchema: TaskOutputSchema,
    // It can edit files and run commands, and reaches the web; a permission extension may want to confirm the delegation itself.
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    execute: (_toolCallId, params, signal, onUpdate, ctx) => runDelegation(host, approvalsFor(ctx), params, signal, onUpdate, ctx),
    renderCall,
    renderResult,
  });
}
