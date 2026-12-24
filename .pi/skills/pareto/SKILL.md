---
name: pareto
description: Rebuild the subagent menu from current model data. Overlay each lab's cost and score frontier, let the owner pick groups, a main and alternates, then write, test and land the menu.
disable-model-invocation: true
---

# Pareto: rebuild the subagent menu

The scripts gather evidence and do the arithmetic. You propose groups and prune. The owner decides, so stop at step 4 and show the overlay before writing a menu.

The menu is `global/subagents.json`: groups from least to most capable, each with one main pick followed by alternates. It covers subagents only. The owner's own session models are in `global/settings.json` and are not part of this.

Run everything from the repository root:

```sh
umask 077
BASE=~/.local/state/pi-subagents/model-selection; mkdir -p "$BASE"
RUN="$(mktemp -d "$BASE/$(date -u +%Y%m%d)-XXXXXX")"
UV="$(mise which uv)"
PARETO="$UV run --project scripts/pareto --locked pareto"
SCRIPT="$UV run --project scripts/pareto --locked python .pi/skills/pareto/scripts"
```

- [`make_mappings.py`](scripts/make_mappings.py) matches Pi models to AA rows, using the names in [`aa-names.json`](scripts/aa-names.json).
- [`describe_models.py`](scripts/describe_models.py) reads AA's per-skill scores, builds the overlay and finishes the menu.
- [`refresh_claude_catalog.py`](scripts/refresh_claude_catalog.py) refetches the Claude model list.
- [`model-selection.json`](model-selection.json) maps providers to subscriptions and lists models kept for the owner's own session.

Raw data stays in `$RUN`, never in the repository. Credit [Artificial Analysis](https://artificialanalysis.ai/) wherever its numbers appear.

## 1. Check each lab's lineup

Read the current models page of OpenAI, Anthropic, Google DeepMind and SpaceXSI (formerly xAI). Do not rely on memory: a model released last week is the one you will miss. Compare the pages with `pi --list-models`.

- A model missing from Pi may need a newer Pi or a fresh login. `pi update --models` refreshes built-in providers. `$SCRIPT/refresh_claude_catalog.py "$RUN"` refreshes the Claude list.
- Use the provider the owner is signed in to. Pi ignores menu entries for any other provider without a warning.

## 2. Collect

```sh
$PARETO inventory --pi "$(mise which pi)" --extension packages/claude-subscription/extensions/claude-subscription/index.ts --out "$RUN/inventory.json"
$PARETO aa --out "$RUN/aa" --methodology-version vX.Y.Z
$PARETO aa-check --snapshot "$RUN/aa/models.json"
$SCRIPT/make_mappings.py "$RUN/inventory.json" "$RUN/aa/models.json" "$(date +%F)" "$RUN/mappings.json"
$PARETO analyze --inventory "$RUN/inventory.json" --aa "$RUN/aa/models.json" --mappings "$RUN/mappings.json" --config .pi/skills/pareto/model-selection.json --policy global/subagents.json --out "$RUN/analysis"
$SCRIPT/describe_models.py read "$RUN/analysis/report.json" "$RUN/evals.json"
```

`aa` needs `ARTIFICIAL_ANALYSIS_API_KEY`. Take the methodology version from AA's [methodology page](https://artificialanalysis.ai/methodology/intelligence-benchmarking).

Fix these before going on, then rerun into new output paths:

- `UNMAPPED` or `UNNAMED` from the mapping script: add the model to `scripts/aa-names.json` under its AA display name. Old models AA no longer scores can stay unnamed.
- `RENAMED?` from `read`: AA changed a field. Update `EVALS` in `scripts/pareto/src/pareto/evaluations.py`, and check the list against the private evaluations on the methodology page.

## 3. Overlay the labs

```sh
$SCRIPT/describe_models.py overlay "$RUN/analysis/report.json" "$RUN/evals.json" global/subagents.json "$RUN/overlay.md"
```

Each lab keeps its own frontier, because one combined frontier drops every lab another beats on API price, and the owner pays for all four subscriptions. The table marks entries that lose on score and price but win on time.

Work out a proposal from it:

1. **Group** where scores gap. Say which breaks are clear and which are your judgement. Leave the top cluster to the owner's own session.
2. **Prune** within a model family. Drop an effort that barely improves on its neighbour, or that a sibling beats at the same price. Give the reason.
3. **Pick a main** for each group: the best all-round value, weighing code first.
4. **Pick alternates** that are better at something specific: tool workflows, documents, speed, not inventing answers, or spare quota.
5. **Look for an entry from every lab** in every group. When a lab scores below a group but matches it on one skill, you can offer that entry for that skill alone, and tell the owner it is a stretch. When it adds nothing over its own cheaper effort, leave the lab out of that group and say so.

Judge skills on the Code, Tools, Docs, Science, Recall and Invents columns, not on score alone. If you are one of the models being compared, say so.

## 4. Show the owner and stop

Show the proposed groups with score, code, cost and time, what you pruned and why, and the closest calls. Ask for changes. Do not write the menu until the owner answers.

## 5. Write the menu

Work in a worktree from `origin/main`. In `global/subagents.json`, list the picks in menu order. Start every description with its group and part, and let `draft` add the rest:

```text
Strong work, main: repository code changes, debugging, tests and code review with a clear scope.
Strong work, alternate: pick it for maths, or to save Claude capacity. Guesses when unsure; ask for evidence.
```

```sh
$SCRIPT/describe_models.py draft "$RUN/analysis/report.json" "$RUN/evals.json" global/subagents.json "$RUN/menu.json"
```

Copy `menu.json` over `global/subagents.json`. `draft` adds the AA facts and a next step to the following group's main, and lists any lab missing from a group. Drafting the result again must change nothing.

The description is all the parent agent sees when it picks a model:

- A main names the tasks to send. An alternate says when to choose it over the main.
- Say what to avoid, and whether the model guesses or admits it does not know.
- Keep it under 220 characters, without digits, model ids or words such as "frontier". `global/tests/test_model_policy.py` checks this, the group names and their order.

Then update the built-in menu, which serves machines without a `subagents.json`. It holds the same models, groups and roles, without the AA facts and next steps:

- `MENU` in `packages/subagents/extensions/subagents/src/policy-config.ts`. Each entry names a lab, and the code adds that lab's providers.
- The copy in `packages/subagents/README.md`, and the entry in that package's `CHANGELOG.md`.
- Any retired model named in `packages/subagents/test/policy.test.ts`.

The tests fail when the built-in menu, its README copy and `global/subagents.json` disagree.

## 6. Test the choices

Write about 15 short tasks and the pick you expect for each, covering every group and alternate, before asking any model. Then give the `models` array and the tasks to two models from different labs:

```sh
pi -p --no-session --no-tools --no-context-files --no-skills --model claude/claude-opus-5-6:high "$(cat "$RUN/tasks.txt")"
```

Reword a description that sends a task to the wrong entry. This is a weak test, since you wrote both sides. Tell the owner that.

## 7. Land it

1. Run `./scripts/check.sh`, open a pull request, and merge once the owner agrees.
2. In the main checkout, save `git diff`, run `git fetch` and `git merge --ff-only origin/main`, then confirm the diff is unchanged. Pi writes to `global/settings.json` while it runs.
3. Reload, then compare `subagent_catalog` with the menu.
4. Spawn every entry once with a tiny read-only task that has a known answer. An entry can be listed while its login has expired.
5. Remove the worktree and both copies of the branch.
