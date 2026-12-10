---
name: pareto
description: Refresh the model frontier end to end. Upgrade Pi and dependencies to latest stable, run the Pareto frontier analysis, and update and land subagent menus and scoped models.
disable-model-invocation: true
---

# Pareto: model frontier refresh

Measure which model and thinking-effort configurations give the most intelligence for their cost, and turn that evidence into the owner's subagent menu and scoped models. Run every step in order: upgrade, measure, decide, apply, record, land.

Resolve relative paths from this skill directory (`.pi/skills/pareto`). All commands run from the `pi-packages` repository root (`../../..`) using `uv` (if PATH resolves an older `uv`, use `UV="$(mise which uv)"`).

## Supporting files

- **Configuration:** [`model-selection.json`](model-selection.json) (realm, subscription pools, parent-only models, ladders, tolerances, budgets).
- **References:** [frontier analysis](references/frontier-analysis.md), [model research](references/model-research.md), [menu descriptions](references/descriptions.md), [glossary](references/glossary.md).
- **Scripts:** [`scripts/make_mappings.py`](scripts/make_mappings.py), [`scripts/aa-names.json`](scripts/aa-names.json), [`scripts/refresh_claude_catalog.py`](scripts/refresh_claude_catalog.py), [`scripts/describe_models.py`](scripts/describe_models.py).
- **History:** frozen baselines ([decisions](history/decisions.md), [experience](history/experience.md)) and dated refresh records ([2026-10-27](history/2026-10-27-refresh.md), [2026-11-10](history/2026-11-10-refresh.md), [2026-11-13](history/2026-11-13-refresh.md), [2026-11-25](history/2026-11-25-refresh.md), [2026-12-09](history/2026-12-09-refresh.md), [2026-12-10](history/2026-12-10-refresh.md)).

## Standing policy

- **Latest GA.** Every tool and dependency follows its latest stable release: no release-age quarantine, no exact pins.
- **Realm.** The `realm` in [`model-selection.json`](model-selection.json) defines the configurations the owner accepts (see [glossary](references/glossary.md)); `pareto analyze` ranks only inside it, and `global/tests/test_model_policy.py` validates `global/subagents.json` and `global/settings.json` directly against it. Change the realm only on the owner's word. The parent's thinking effort is the owner's own choice.
- **Private benchmarks only.** Disregard open-source/public benchmarks (benchmaxxing risk). Use the AA Free v5.x composite for intra-pool subagent ladders, and check the private-only slice (60% private v5.x components and private `FrontierCode-AA 2.0`, not the 67%-public Coding Agent Index composite) for cross-family and parent-model decisions.
- **Private evidence.** Store raw AA snapshots, source snapshots, inventories, mappings, and analysis outputs in a private directory outside the repository. Data attribution: [Artificial Analysis](https://artificialanalysis.ai/).
- **Land it.** Work in a worktree branch from `origin/main`. Verify with `./scripts/check.sh` (which runs both the Node/TS package checks and Pareto's Python ruff/ty/pytest gate), then merge the PR with `gh pr merge --merge --admin`.

## 1. Upgrade to latest stable

- Pi and Claude Code: `mise upgrade`. The running shell keeps the old tool paths, so read versions with `mise current`. Pi's release notes (`gh release view -R earendil-works/pi`) name the models each release adds.
- Pi Packages (Node/TS): `node scripts/update-dependencies.mjs`. The Claude Agent SDK it updates decides which Claude models `claude-subscription` can list.
- Pareto (Python): inside `scripts/pareto`, run `uv lock --upgrade && uv sync --locked`, raise lower bounds in `pyproject.toml` to what resolved, and verify with `./scripts/check.sh`. Then run `uv run --locked playwright install --only-shell chromium`: each Playwright release needs its own browser build, which step 5 uses to read AA's model pages.

**Done when** `pi --version` is the newest release on `gh release list -R earendil-works/pi`, `node scripts/update-dependencies.mjs --check` reports every spec at npm latest, and `./scripts/check.sh` passes.

## 2. Refresh model catalogs

Run `pi update --models`. It does not reach extension providers, so start Pi interactively once: `claude-subscription` fetches its account's model list again whenever the installed Agent SDK changed, otherwise once a day. When the account offers a new model with no SDK change, create the run directory (step 3) and force the fetch with [`scripts/refresh_claude_catalog.py`](scripts/refresh_claude_catalog.py):

```sh
uv run --project scripts/pareto --locked python .pi/skills/pareto/scripts/refresh_claude_catalog.py "$RUN"
```

It backs up `~/.pi/agent/models-store.json` into the run directory and prints the account's models. A model the release notes name but the account does not list needs a newer Agent SDK (step 1).

**Done when** `pi --list-models` shows every model the release notes and the account add.

## 3. Freeze evidence

Follow the commands in [frontier analysis](references/frontier-analysis.md): a new private run directory, `pareto inventory` with `--extension packages/claude-subscription/extensions/claude-subscription/index.ts`, `pareto sources` for the AA methodology, Data API docs, Coding Agents (`FrontierCode-AA 2.0`), coding-agents methodology, and models leaderboard pages (read the methodology version there), `pareto aa`, and `pareto aa-check`. The AA key comes only from `ARTIFICIAL_ANALYSIS_API_KEY`; when it is unset, request it with `request_secret` (file delivery) and set it for the one `pareto aa` command. Interpret AA evidence under the private-benchmarks-only policy in [model research](references/model-research.md).

If the inventory is not runtime-verified or a snapshot is incomplete, collect evidence only, report the blocker, and stop before changing any menu.

## 4. Map and analyze

Map each eligible configuration to the single AA row with the same model name and effort; every other configuration stays a documented gap. Run [`scripts/make_mappings.py`](scripts/make_mappings.py) `INVENTORY AA_MODELS DATE OUT` with `uv run --project scripts/pareto --locked python` using the reviewed table [`scripts/aa-names.json`](scripts/aa-names.json): add each new model's AA display name there first, from `aa/models.json`. When a model supersedes another, update its ladder in [`model-selection.json`](model-selection.json).

Run `pareto analyze` with `--policy` set to the live `~/.pi/agent/subagents.json`, and `--previous` when a compatible earlier report survives. Read gaps first, then the per-pool subagent frontiers, dominance, and current-policy alternatives. Each pool's subagent frontier is its ladder. For cross-family and parent-model calls, check private `FrontierCode-AA 2.0` (disregarding the 67%-public Coding Agent Index composite) and the 60% private slice of Intelligence Index v5.x; where private coding behavior conflicts with the composite frontier, keep the existing entry and name the conflict. Pi outcomes in [experience](history/experience.md) outweigh benchmark frontiers.

**Done when** every menu entry and every new model is measured or has a named gap.

## 5. Apply and record in one PR

- `global/subagents.json`: update the `models` array. The menu is each pool's ladder. Follow [menu descriptions](references/descriptions.md): read AA's per-evaluation scores with `describe_models.py read`, draft the menu with `describe_models.py draft`, rewrite the roles under its contract, and confirm a second `draft` run reproduces the file.
- Built-in menu: `packages/subagents/extensions/subagents/src/policy.ts`, its `README.md` copy, and `packages/subagents/test/policy.test.ts` offer the newest model of each family, inside the realm and never a parent-only model.
- Scoped models: in `global/settings.json` `enabledModels`, replace each superseded model with its successor, and list only realm families, parent-only models included. Pi writes this file while running, so commit only your lines and keep the live file's other edits.
- Refresh record: write a dated record under `history/` (e.g. `history/YYYY-MM-DD-refresh.md`) beside the frozen [decisions](history/decisions.md) and [experience](history/experience.md) files. Name the run directory, copy every number from `analysis/report.json` and `descriptions/aa-evals.json` (never from memory), and link the new record from this `SKILL.md`. Add any new lesson to the list below.

Run `./scripts/check.sh`, push, open the PR, and merge with `gh pr merge --merge --admin`. Then sync the main checkout (`~/Code/pi-packages`), preserving Pi's live edits in `global/settings.json` per `AGENTS.md`, run `npm install --ignore-scripts`, `bash global/link.sh`, `python3 -B -m unittest discover -s global/tests`, and `pi update git:github.com/daniel-ballance/pi-packages` if installed from GitHub.

**Done when** the PR is merged, local `main` equals `origin/main`, and `pi --list-models` shows the new state.

**Reply:** the changes made, PR link, run directory, contrary evidence, and open decisions.

## Lessons learned

Add a line here whenever a refresh teaches something the next run needs.

- **Descriptions need evidence and a contract.** A one-line rule produced roles that repeated analysis words and gave no cost or pool guidance. Use [menu descriptions](references/descriptions.md); its test fails a role that breaks the contract.
- **Per-evaluation scores come from AA's model pages, not the Free API.** The Free API returns only the composite and capability indexes. `describe_models.py read` uses Playwright on `/models/<aaSlug>`; the leaderboard page drops superseded releases. Details are under the lessons in [menu descriptions](references/descriptions.md).
- **Use the `uv` that mise manages.** PATH can hold an older `uv` than `scripts/pareto` requires; use `UV="$(mise which uv)"`.
- **Pi writes the live settings.** Commit only your lines of `global/settings.json`, and restore Pi's edits when syncing `main` (see `AGENTS.md`).
- **The Claude catalog is cached.** `pi update --models` does not refresh extension providers; use `refresh_claude_catalog.py` (step 2) when the account gains a model without an Agent SDK change.
