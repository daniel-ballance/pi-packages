# subagents

Persistent Pi RPC children, composed by the parent from a user-controlled allowlist. No agent profiles: independently choose an allowed model/thinking combination, tools, resources and system-prompt instructions for each task.

## Install

```bash
# From the repository root:
npm ci --ignore-scripts
pi install "$PWD"
```

The root package includes subagents. `pi install ./packages/subagents` loads subagents alone.

Reload the parent manually or with `self_reload`. Requires Pi 1.3.0 or newer; tested with its Node CLI and the installed bundled executable on Linux (Node 22+ for development). Direct TUI and RPC parents are supported; print and JSON mode contribute no native tools, commands or skills.

## Disable native startup for one launch

`--disable-native-subagents` opts out of this package for that Pi launch,
including reloads. Pi parses extension flags after loading factories, so native
registration/startup is deferred until `session_start`. With the flag, no
`subagent_*` tools, `/subagents` command, manager, footer decoration or
notification scheduler is initialized. Unrelated extensions and skill discovery
are unchanged. Normal unflagged TUI/RPC launches retain the existing behavior;
marked native children (`PI_SUBAGENT=1`) still register nothing.

The flag does not edit `subagents.json`.

## Inside T3 Code

When T3 Code launches Pi with its MCP bridge, it sets `T3_MCP_URL`, and this
package registers only its CLI flag: no session hooks, tools, commands or skills.
T3's own `delegate_task`, `task_status` and `task_cancel` tools are the
subagent system there: T3's model configuration decides which providers and
models children can use, and T3 owns execution, permissions, completion
wake-ups and the subagent UI. This package is for running Pi directly.

## Bundled setup and execution skill

In terminal TUI and RPC modes, this extension contributes `/skill:subagents` during resource discovery. Use it to choose policy scope, configure exact providers/models/tools/resources, diagnose unavailable compositions, and operate persistent children. The [skill](skills/subagents/SKILL.md) includes [complete example policies](skills/subagents/reference/configuration.md).

This is parent-side guidance, not automatic configuration or child resource inheritance. It does not overwrite user policies or grant permissions. Example model IDs are placeholders and must be replaced with exact available Pi identities. Model-selection research and frontier analysis tooling are not shipped or required by this execution package; in this repository they live in the project-local `pareto` skill.

## Allowlist: `subagents.json`

The highest-priority existing configuration wins, as a **whole-file replacement**:

1. `<launch cwd>/.pi/subagents.json`, only for a trusted project.
2. `<Pi agent directory>/subagents.json` (normally `~/.pi/agent/subagents.json`).
3. Built-in configuration shipped in `extensions/subagents/src/policy.ts`.

No merging or upward directory search. Reload Pi to pick up configuration edits. Resource/model availability is rechecked on catalog requests, spawn and resume. An invalid selected file disables new spawning/resumption instead of falling back to broader defaults. Listing, reading, aborting and closing tracked children remain available. Untrusted project configuration is ignored with a user-facing diagnostic.

The built-in policy applies only when no `subagents.json` exists. It is a menu across common providers so cross-family delegation works with no setup; entries you cannot reach are dropped without a diagnostic. It uses the same groups as this repository's `global/subagents.json`: Light, Everyday, Strong and Top, each with a main pick and alternates. When this parent loaded `claude-subscription` from exactly one file, it also offers that provider's Claude models with `"extensions": ["loaded:claude-subscription"]` and `"providerExtensions": {"claude": "loaded:claude-subscription"}`. That map selects the extension for those children so a spawn can omit it from `extensions`. Likewise, when exactly one `todo` extension is loaded, the built-in policy offers `loaded:todo` as a selectable extension. Without those extensions the fallback is:

```json
{
  "version": 1,
  "models": [
    {"id": "openai/gpt-6.1-terra:low", "description": "Light work, main: babysitting runs, watching logs, lookups, triage and other tasks with an obvious right answer. Avoid judgement calls, research and long deliverables."},
    {"id": "openai-codex/gpt-6.1-terra:low", "description": "Light work, main: babysitting runs, watching logs, lookups, triage and other tasks with an obvious right answer. Avoid judgement calls, research and long deliverables."},
    {"id": "google-ai-ultra/gemini-helium:low", "description": "Light work, alternate: pick it for simple API and tool workflows, or when speed matters most. Avoid code changes."},
    {"id": "anthropic/claude-haiku-5-5:medium", "description": "Light work, alternate: pick it for simple document checks, or when other capacity runs low. Avoid code changes and tool workflows; weak factual recall, so give it sources."},
    {"id": "xai/grok-4.7:low", "description": "Light work, alternate: pick it to draft documents from material you supply when nobody is waiting. Avoid code changes and maths; very slow."},
    {"id": "openai/gpt-6.2-sol:low", "description": "Everyday work, main: research over supplied sources, code reading and small scoped edits. Avoid long deliverables. Guesses when unsure; ask for file references."},
    {"id": "openai-codex/gpt-6.2-sol:low", "description": "Everyday work, main: research over supplied sources, code reading and small scoped edits. Avoid long deliverables. Guesses when unsure; ask for file references."},
    {"id": "google-ai-ultra/gemini-helium:medium", "description": "Everyday work, alternate: pick it for fact-finding and document research where an invented answer is costly; says when it does not know. Avoid code changes."},
    {"id": "anthropic/claude-sonnet-5-6:low", "description": "Everyday work, alternate: pick it when a small code change needs more care than the main gives, or to save ChatGPT capacity; strong factual recall."},
    {"id": "xai/grok-4.7:medium", "description": "Everyday work, alternate: pick it to write reports from supplied sources when nobody is waiting. Avoid code changes and maths; very slow."},
    {"id": "anthropic/claude-sonnet-5-6:medium", "description": "Strong work, main: repository code changes, debugging, tests and code review with a clear scope; strong factual recall."},
    {"id": "openai/gpt-6.2-sol:medium", "description": "Strong work, alternate: pick it for maths, to save Claude capacity, or to review Claude's work. Guesses when unsure; ask for evidence and file references."},
    {"id": "openai-codex/gpt-6.2-sol:medium", "description": "Strong work, alternate: pick it for maths, to save Claude capacity, or to review Claude's work. Guesses when unsure; ask for evidence and file references."},
    {"id": "google-ai-ultra/gemini-4-neon:medium", "description": "Strong work, alternate: pick it for multi-step API and tool workflows and evidence gathering; rarely guesses. Slower, and weaker at code changes."},
    {"id": "xai/grok-4.7:high", "description": "Strong work, alternate: pick it only for long document deliverables when nobody is waiting; admits when it does not know. Avoid code changes, maths and research from memory; very slow."},
    {"id": "anthropic/claude-opus-5-6:low", "description": "Top work, main: large features, multi-file code changes, hard debugging, design and long deliverables; strong factual recall."},
    {"id": "openai/gpt-6.3-astra:medium", "description": "Top work, alternate: pick it when turnaround matters, to save Claude capacity, or to review Claude's work. Weaker at long deliverables."},
    {"id": "openai-codex/gpt-6.3-astra:medium", "description": "Top work, alternate: pick it when turnaround matters, to save Claude capacity, or to review Claude's work. Weaker at long deliverables."},
    {"id": "google-ai-ultra/gemini-4-neon:high", "description": "Top work, alternate: pick it for the hardest API and tool workflows, or long research where an invented answer is costly; rarely guesses. Slow."}
  ],
  "tools": ["read", "bash", "edit", "write", "grep", "find", "ls", "todo", "codemode"],
  "extensions": [],
  "skills": [],
  "promptTemplates": [],
  "themes": [],
  "alwaysExtensions": [],
  "alwaysTools": [],
  "systemPrompt": true,
  "appendSystemPrompt": true,
  "contextFiles": true,
  "maxChildren": 6,
  "workingDirectories": ["."]
}
```

### Field semantics

- `version: 1` and `models` are required. Model entries contain an exact `provider/model:thinking` ID and optional descriptive guidance. No fuzzy matches, implicit thinking-level changes or fallback models. Model IDs containing slashes or colons work; the final colon separates the thinking level.
- `loaded:<name>` names the extension file this parent loaded, in `extensions`, `alwaysExtensions` and `providerExtensions` values. The name is the directory of an `index.*` entry, otherwise the file stem, so `loaded:claude-subscription` names `.../claude-subscription/index.ts`. It resolves through Pi's record of which file registered each command and tool, so one policy works for a checkout, a Git install and a T3 launch. An extension that registers no command or tool cannot be named this way. A name that is not loaded, or that loaded from two files, is a catalog diagnostic. Other fields reject `loaded:`.
- `tools` permits tool names, not shell commands. `subagent_*` tools are never permitted in children. Selecting `codemode` automatically loads Pi's built-in `builtin:codemode` extension for the child while keeping `--no-extensions` and child-guard tool enforcement (so `codemode.mode: "only"` applies inside children too). For other tools supplied by an extension, allowlist both the tool and the extension. The catalog's `toolExtensions` maps tool names to the required selectable resources. The child checks availability before receiving its task.
- `extensions`, `skills`, `promptTemplates`, `themes` permit **explicit local resource files**, using Pi's CLI resource categories. Relative paths resolve against the configuration file's directory; `~/` is supported. For a skill, specify its `SKILL.md`. Directories, wildcards, remote package URLs and implicit resource discovery are not accepted. Installed package resource files can be named explicitly.
- `alwaysExtensions` and `alwaysTools` name entries that every child receives without a parent selection, on spawn and resume. Each entry must also appear in `extensions` or `tools`, so the allowlists remain the complete permission set. An always-loaded extension's tools still require `tools` permission; list them in `alwaysTools` to activate them in every child, or leave them for per-spawn selection. If any always-on entry is unavailable, spawning is disabled and the reason appears in `/subagents diagnostics`.
- `providerExtensions` maps a provider ID to an allowlisted extension file or `loaded:<name>`, automatically adding that extension when spawning a model on that provider.
- `systemPrompt` and `appendSystemPrompt` permit freely composed text for the corresponding CLI flags. Omit both spawn fields to use Pi's normal default/`SYSTEM.md`; supply `appendSystemPrompt` to augment it, or `systemPrompt` to replace it.
- `contextFiles` permits normal `AGENTS.md`/`CLAUDE.md` context discovery. Children can opt out even when permitted. The resolved choice is saved for resume validation.
- `workingDirectories` permits directory roots and their descendants. Relative roots resolve against the parent launch cwd, **not** the configuration directory. The child must start inside an allowed real path. This does not confine subsequent file access. The default is `["."]`.
- `maxChildren` is the live-process cap, idle children included. `0` turns spawning off. `-1` removes the cap. A positive safe integer is the cap, up to `Number.MAX_SAFE_INTEGER`. An omitted field means 4 (the built-in fallback uses 6). Any other value makes the policy invalid.
- In user files, omitted tools/resources mean empty allowlists and omitted permission booleans mean `false`. Unknown fields and wrong types are errors, including `null`.

No user configuration files are generated or overwritten automatically.

### Effective catalog and diagnostics

`subagent_catalog` returns the usable composition menu for a new child: allowed exact models with configured authentication and supported thinking levels (plus guidance, modalities, context/output limits and registry pricing), locally known tools, existing resource files, prompt permissions, and allowed directories.

Unavailable models (unregistered models, missing authentication, or unsupported thinking levels) are ignored silently without diagnostics or startup warnings, and are never substituted with another model. Other disallowed or misconfigured entries—virtual models, broken `providerExtensions` on available models, unknown tools, and missing resources or directories (including unloaded `loaded:<name>` entries explicitly listed in `extensions`)—are omitted and reported to the **user** through `/subagents diagnostics`; the model-facing catalog contains only an `omittedEntries` count for those diagnostics. Running `/subagents diagnostics` on demand also lists ignored unavailable models as informational output. If no model is usable, spawning is disabled until configuration/availability is fixed.

Children start with `--no-extensions`. A `providerExtensions` mapping automatically selects the allowlisted provider file; for an unmapped extension provider, select its file in `extensions` yourself. The child must resolve the exact model and thinking level before its task starts. See the [configuration reference](skills/subagents/reference/configuration.md) for setup and diagnostics.

## Tools

All ten tools are registered directly in TUI and RPC parents:

| Tool | Purpose |
|---|---|
| `subagent_catalog` | Discover allowed, currently usable models, tools, extensions, resources, directories and live-child cap |
| `subagent_spawn` | Compose and start a child. Returns acceptance (not completion) with ID, model, thinking, and any created worktree |
| `subagent_list` | `{ totals, agents, recovery }`: aggregate reported cost/live counts plus child status, unread counts, usage and paths |
| `subagent_send` | Prompt an idle child, or explicitly steer/queue a follow-up for a working child; returns the observed input `disposition` |
| `subagent_read` | Read new updates and dialogs, replay updates with `since`, or fetch a full report with `page` |
| `subagent_wait` | Block until selected children have news (no time limit unless `timeoutSeconds` is set). Returns `{ wake, agents }` with inline reports and acknowledges them unless `collect: false` |
| `subagent_abort` | Clear queues and cancel active work on a live child, keeping its process available for redirection |
| `subagent_close` | Stop a child, dismissing ordinary notices while retaining saved conversations, results and worktrees |
| `subagent_resume` | Revalidate a stopped child's saved composition, restart its saved conversation, and optionally prompt it |
| `subagent_respond` | Queue an answer to a pending extension dialog. Ask the user for human-required decisions |

Example composition, after consulting the catalog:

```json
{
  "name": "reviewer",
  "task": "Review src/auth.ts for correctness. Do not edit. Report file/line references.",
  "cwd": "/absolute/path/to/project",
  "model": "openai/gpt-6.2-sol:medium",
  "tools": ["read", "grep", "find", "ls"],
  "appendSystemPrompt": "Concentrate on authentication correctness and regression risks."
}
```

`tools` is required: `[]` selects no optional tools; policy `alwaysTools` still apply. Omitting optional resources does not suppress `alwaysExtensions` or a mapped provider extension.

Optional `worktree: true` (or `{ base, branch }`) starts the child in a separate git checkout under `<repository of cwd>/.pi/worktrees/`. Defaults: base `HEAD`, new branch `subagent/<directory>`. The manager resolves the base to a commit and checks the planned destination against `workingDirectories` before creating it; it rechecks the actual cwd before spawn. A failed spawn rolls back its new checkout and branch only if no process started or its stop was confirmed. Merging and removing an accepted child's worktree are the parent's responsibility, not part of close.

There are **no executable, raw CLI argument, environment, separate thinking-level or resource-discovery overrides** in `subagent_spawn`. The manager compiles validated selections into CLI arguments and always loads its own child guard (`src/child-guard.ts`), which enforces the selected tools, blocks `subagent_*`, and blocks ambient MCP server additions. Managed children receive `PI_SUBAGENT=1`, so this extension registers nothing inside a child.

A completed child remains idle and counts toward the live cap. Use `subagent_send` for follow-up discussion or another assignment. On a working child, specify `behavior: "steer"` or `"followUp"`. Cancelling `subagent_wait` stops the wait, not the children. `subagent_respond` removes a pending dialog only after the child stdin write callback succeeds; its result reports transport `queued` and receipt `unconfirmed`.

Abort intent is scoped to the current run and recorded before cancellation requests are sent. Native `stopReason: "aborted"` and cancellation-shaped `stopReason: "error"` responses to an explicit abort produce an idle, reusable child with `aborted: true`, not a failure. Unrelated provider errors remain failures even when racing an abort. During provider retry, `subagent_read` shows the diagnostic as a `provider_error` update without waking the parent or marking the assignment failed. Closing archives a current error as `lastError`.

### Listing, unread counts and cost

`subagent_list` returns `{ totals, agents, recovery }`:

- `totals` covers tracked children (excluding legacy cap-rejection records unless `includeRejected: true`): `tracked`, `live` (attached processes and detached records with unconfirmed stops), `active` (starting/working/waiting for input), `unreadReports`, `reportedCost` (summed latest cumulative Pi-reported USD costs), and `missingCost`.
- Each child has `unread` (report/error/input/cancellation updates), `unreadAssistant` (assistant output only), and `unreadUpdates` (all updates, including lifecycle/sent echoes).
- Process `status` is separate from `assignment` (`running`/`completed`/`failed`/`cancelled`) and `resultReview` (`unreviewed`/`reviewed`). Reading the final result updates review state.

### Waiting for news

With nothing else to do, end your turn: finished children's reports wake you automatically. When you need results before the next step, call `subagent_wait`. It blocks until one of these holds, and `wake` names the first in this order:

- `input`: a selected child waits on an extension dialog, even when a sibling has settled in mode `any`.
- `settled`: any selected child has settled (`mode: "any"`, the default) or every selected child has settled (`mode: "all"`). A child that already settled counts in mode `any`, so pass only the IDs still working on a subsequent wait.
- `message`: a message for the parent is queued. One queued batch ends one wait.
- `timeout`: `timeoutSeconds` elapsed. Without `timeoutSeconds` there is no deadline; `0` checks once.

By default `subagent_wait` returns each child's new reports inline as `reports`, oldest first, and acknowledges them so they do not arrive again as a wake message. Reports share a 24 KB / 750-line budget after status entries; overflow stays unread for `subagent_read`. If a wait output still spills past 30 KB to a file, nothing is acknowledged. `collect: false` returns status only and acknowledges nothing. `final: true` returns a settled child's last report when it fits and acknowledges earlier progress.

### Reading updates and full reports

`subagent_read({ id })` returns child status, pending dialogs (`uiRequests`), error and a page of updates, acknowledging what it shows. `subagent_read({ id, since: nextCursor })` replays updates without advancing the cursor. `gap` means older updates fell outside the last 100.

A report preview is at most 12,000 characters. When shortened, it has `truncated: true`, `fullLength`, and `readFull`. If combined updates exceed the ~30 KB reply budget, `omittedReports` gives a cursor, length and `readFull` for each omitted report. Pass the **whole `readFull` object** to `subagent_read`, append `text`, and follow `nextRead` until absent. The last page consumes that report. Don't combine `since` and `page`.

## Reports and UI

Tool calls render compact, themed TUI summaries instead of raw JSON by default. Expand tool output (Ctrl+O by default) to inspect the full JSON payload.

Completion, failure and extension input requests become durable **pending notifications in the manager**. While the parent is working, notices wait; when it settles (or when a notice arrives while already idle), a short 100ms batching window delivers up to eight summaries in one `subagent-report` custom message. Reading a report through `subagent_read` or `subagent_wait` acknowledges it and suppresses its notice. Explicit `subagent_close` dismisses ordinary pending notices without deleting readable history; orderly shutdown preserves unread notices for recovery.

Human commands:

```text
/subagents
/subagents list
/subagents diagnostics
/subagents abort <id>
/subagents kill <id>
/subagents confirm-stopped <id>
```

- `/subagents` and `/subagents list` refresh live usage snapshots and display each child's state, model, activity, elapsed time, turns, and footer-style token/context/cost stats.
- `/subagents diagnostics` shows active policy source, any policy diagnostics (invalid entries, disallowed models, missing tools/resources/directories), and an informational list of ignored unavailable models.
- `/subagents abort <id>` cancels active work and clears queued prompts while keeping the child process alive.
- `/subagents kill <id>` asks for confirmation and force-stops the child process with `SIGKILL` while retaining saved history.
- `/subagents confirm-stopped <id>` asks for confirmation before releasing a detached, unconfirmed stop slot after you have independently verified the old process is gone.

The TUI footer summary is `subagents: active(+idle)/cap of total • $cost`, right-aligned above the model via `extensions/subagents/src/footer.ts` (restored cleanly on shutdown). RPC clients receive a normal status entry.

### Status legend

Every surface shows a child's state as one glyph and one word from a single table; colour repeats what the glyph says.

| Glyph | State | Meaning |
|---|---|---|
| `○` | starting | The process is starting |
| `●` | working | Running a task |
| `?` | waiting | Waiting for input or a human approval |
| `!` | failed | The process or its last run failed |
| `*` | unread | Settled, with a result the parent has not read |
| `✓` | reviewed | Settled, and the parent has read its result |
| `·` | stopped | Settled or closed with nothing to review |

## Persistence, reload, and recovery

State lives in `<Pi agent directory>/subagents/<parent-session-id>/`: the registry, saved Pi sessions, full report files and per-child event/stderr logs. Directories are `0700` and manager-written files `0600`; logs are capped at 20 MiB each.

The manager reads v1 registries and writes v2 on the next change, archiving unchanged stopped records to private `archived-*.json` files beside `registry.json`. Each child retains its latest 100 saved reports (only reports longer than 12,000 characters write separate `.report` files).

Orderly reload and shutdown clear queues, request abort, and wait up to 2 seconds after SIGTERM and 2 seconds after SIGKILL. Close and kill persist `unconfirmedStop` before signalling. On recovery, a nonexistent PID (`ESRCH`) automatically confirms the stop and frees the slot; an inconclusive or live PID keeps the slot reserved until the human confirms with `/subagents confirm-stopped <id>`.

Resume is explicit, rechecks current policy and availability, and never replays interrupted tasks. v1 records without a validated composition remain readable and closable but cannot be resumed.

## Development

```bash
cd packages/subagents
npm ci --ignore-scripts
npm run check
npm test
```

Tests cover policy precedence/trust, fail-closed parsing, model/resource filtering, prompt compilation, symlink boundaries, non-recursion, T3 Code deactivation, `--disable-native-subagents` opt-out, lifecycle/cancellation/recovery, notification batching/acknowledgements, worktree isolation and rollback, usage/footer rendering, and real Pi RPC policy enforcement using deterministic local providers. No real credentials or provider calls are needed.
