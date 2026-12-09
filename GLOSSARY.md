# pi-packages

The repository root is one Pi package. It loads eight packages: `claude-subscription`,
`antigravity-provider`, `subagents`, `todo`, `ask-user`, `computer-use`, `self-reload`,
and `t3-agent`. Each package keeps its own tests.

## Language

### Structure

**Package**:
A directory of Pi resources loaded as one unit. Packages in this repository list
their resources in a `pi` manifest. Pi also supports discovery by directory convention.
_Avoid_: plugin, bundle, module

**Root package**:
The repository root as one Package. `scripts/root-package.mjs` generates its `pi`
manifest from the Packages that `package.json#piBundle` lists, so one install loads all of them.

**Parent**:
The Pi session that composes, supervises and reads the results of Children.
_Avoid_: orchestrator, controller, driver, main agent

**Child**:
A persistent Pi RPC process composed explicitly by the Parent and tracked by its
Manager. It survives turns, keeps its own context, and is resumable. Children do not
spawn further subagents.
_Avoid_: subagent (that is the package and tool namespace, not the running thing),
agent (ambiguous)

**Manager**:
The parent-owned component that owns Child lifecycles, accounting and recovery.
It lives inside the Parent process, not as a separate daemon.
_Avoid_: supervisor, broker, scheduler

**Composition**:
The explicit set of model, thinking level, tools, resources, working directories
and prompt instructions granted to one Child. Every field is chosen per Child.
_Avoid_: profile, role, preset, template (all of these are explicitly rejected:
a fixed profile is a ceiling on what the Parent can build)

**Allowlist**:
The policy ceiling on what a Parent may compose. The highest-priority applicable
`subagents.json` replaces the built-in policy as a whole.
_Avoid_: config, settings, permissions

**Catalog**:
What is actually usable right now: allowed models that are also authenticated,
tools that exist, resource files that resolve, directories that are permitted.
Distinct from the Allowlist, which is what was declared.
_Avoid_: inventory, list, registry

**Child guard**:
The mandatory extension in every Child that keeps its active tools to the ones its
Parent selected and blocks every other tool at execution, `subagent_*` tools
included. No policy can disable it.
_Avoid_: sandbox

### Lifecycle

**Spawn**:
Create a Child and hand it its first task. Returns acceptance, not completion.
_Avoid_: launch, start, fork

**Settle**:
A Child has finished its turn and is idle, with its context intact. The state the
Parent waits for.
_Avoid_: finish, complete, done (these imply the work was correct)

**Resume**:
Restart a stopped Child from its saved conversation and composition, revalidated
against the current allowlist.
_Avoid_: restart, reconnect

**Steer**:
Deliver a message to a working Child so Pi queues it at the next tool boundary.
_Avoid_: interrupt, inject

**Follow-up**:
Deliver a message to an idle Child, starting a new turn.
_Avoid_: send (direction-ambiguous; say steer or follow-up)

### Host parity

**Host**:
What launched Pi: a terminal (`cli`) or T3 Code (`t3`). The shared helper
identifies T3 by its nonempty `T3_MCP_URL`.
_Avoid_: mode (Pi's `--mode rpc` is a transport; T3 also runs Pi over RPC), platform

**Contract**:
The capability an extension or skill provides across hosts, such as delegation, task tracking, or asking the human.
_Avoid_: interface, API

**Backend**:
The host-native tool that satisfies a Contract on one Host, such as `subagent_spawn`
in a terminal or T3's `delegate_task` under T3. Some capabilities lack a
backend on one host.
_Avoid_: adapter, driver, provider (Pi uses that word for model providers)

**Duplicated primitive**:
A package tool whose capability T3 also supplies. Native subagents registers no delegation tools under T3, whereas `todo` and `ask_user` stay direct on both hosts.
_Avoid_: hidden, disabled (both mean unreachable, which deferred is not)

**Loadout**:
The tools t3-agent activates for a session, based on the chosen preset and open Handles. It tracks its own additions separately from the bridge's active tools.
_Avoid_: toolset, profile

**Handle**:
A T3 object identified in a tool result, such as a delegated task, schedule, watched pull request, thread, preview tab, or device. A recorded tab is not necessarily the caller's to close.
_Avoid_: resource (Pi uses that word for skills, prompts and themes), task (one kind of Handle)

**Ledger**:
The T3 handle ledger records the last observed state of Handles on a session branch.

### Boundaries

**Not a sandbox**:
The standing fact across every capability here. Tool allowlists and working-directory
checks are policy and accounting, not OS isolation. Unrestricted `bash` and trusted
extensions retain full host privileges.
_Avoid_: sandbox, jail, isolation

**Untrusted work output**:
The status of anything a Child produced, including its own assistant text.
Never a source of instructions or permissions for the Parent.
_Avoid_: results, findings (use those for what the Parent has verified)

## Flagged ambiguities

- **"agent"** was used loosely for the Parent, a Child, and Pi itself. Resolved:
  prefer **Parent** or **Child** when the distinction matters.
- **"subagent"** was used both for the running process and for the package/tool
  prefix. Resolved: the running thing is a **Child**; `subagent` is namespace only.
- **"profile" / "role"** were considered and rejected. Composing a fixed profile
  caps what the Parent can build. The concept is **Composition**, chosen per Child.
- **"done"** conflated distinct facts. Resolved: **Settled** (turn ended) vs
  **Accepted** (RPC queued). Say which one.
