# Subagent menu descriptions

The parent model reads each `models[].description` in `subagent_catalog` when it
picks a child's model. A description is the only guidance it gets, so it must
say what to send to the entry, what not to send, and what the entry costs.

## Shape

```text
<role> (AA <score>, $<cost>/task, ~<minutes> min/task) Next: <next id>.
<role> (AA <score>, $<cost>/task, ~<minutes> min/task) Highest <Pool> entry; if still blocked, return evidence to the parent.
```

[`scripts/describe_models.py`](scripts/describe_models.py) writes the facts in
brackets and the step after them. Never edit those by hand. The agent writes
only the role. `global/tests/test_model_policy.py` checks the shape, the next
step, the role length, and the banned words.

## Procedure

Run after `pareto analyze` (step 4), from the repository root, with `$RUN` the
run directory and `UV="$(mise which uv)"`:

```sh
"$UV" run --project scripts/pareto --locked python .pi/skills/pareto/scripts/describe_models.py \
  read "$RUN/analysis/report.json" "$RUN/descriptions/aa-evals.json"
"$UV" run --project scripts/pareto --locked python .pi/skills/pareto/scripts/describe_models.py \
  draft "$RUN/analysis/report.json" "$RUN/descriptions/aa-evals.json" global/subagents.json \
  "$RUN/descriptions/draft.json" | tee "$RUN/descriptions/profile.txt"
```

Create `$RUN/descriptions` with mode 700 first. Both commands refuse to
overwrite. `read` opens each menu model's public AA page with Playwright and
keeps only allowlisted numbers. `draft` replaces `models` with each pool's
subagent ladder from the report. It keeps a role that already follows the
shape, drafts a role for every new entry, and prints each entry's profile with
a suggested role.

Copy the draft into `global/subagents.json`, then rewrite each role that is
new, that disagrees with its suggestion, or that the new profile contradicts.
Then run `draft` again on the edited file into a new output and `cmp` it with
`global/subagents.json`: identical bytes mean the facts and steps are current.
Name both files in the refresh record.

## Role contract

1. **Short.** One to three sentences and at most 220 characters.
2. **Task first.** Name the work to send, using words the parent uses: lookups,
   triage, code reading, scoped edits, repository code changes, debugging,
   review, writing, long deliverables, API and tool workflows, maths. Then name
   the work to avoid or to step up for. Add at most one trait: whether it
   guesses or says it does not know, or whether its recall is weak or strong.
3. **Pool choice.** Each pool's first entry says when to pick that pool over
   the others (for example, the default pool, a second family for independent
   review, or backup capacity).
4. **Evidence.** A use-for or avoid claim needs a `task` row in the profile:
   one of AA's private evaluations. A trait needs a `trait` row. A `context` row
   (an open-source part of the index, or an evaluation outside it) may only
   support a claim a private row already makes. A latency word ("slow") needs
   the time per task. Pi outcomes in [experience](history/experience.md)
   outrank AA. Name them as Pi-tested.
5. **No duplicates.** No numbers, model ids, or analysis words (dominates,
   frontier, Pareto, realm, ladder, percentile). The script adds the numbers and
   the next step.
6. **Distinct neighbours.** Adjacent entries of one model share their task
   words and differ in depth. Entries of different models say why to pick one
   over the other.
7. **Stable.** Keep a carried role unless the new profile contradicts it. The
   profile prints the suggestion next to each carried role.

## Reading the profile

Each row gives the evaluation's kind and name, the entry's value, its percentile
`p` among all menu entries, its gap to the entry's composite percentile, and
`model`, that gap averaged over the model's menu efforts. The suggestion uses:

- **Use for** a `task` row whose model gap is at least +25 points, or whose
  entry is in the top 20%. The entry must also be at or above p40.
- **Avoid** a `task` row whose model gap is at most −25 points with the entry at
  or below p60, or whose entry is in the bottom 20%.
- **Traits** on the entry's own percentile: top or bottom 25%.

The averaged gap keeps a model's strengths the same across its efforts. The
floor and ceiling stop "use for" on a weak entry and "avoid" on a good one.
Ranks compare menu entries only, so a new menu can move every suggestion.

| Profile row | AA evaluation (Intelligence Index v5.0.2 weight) | Measures | Role words |
|---|---|---|---|
| `task` | FrontierCode-AA 2.0 (15%, private) | Code changes to open-source repositories | repository code changes |
| `task` | AA-Briefcase v1.1 (15%, private) | Multi-week knowledge-work projects with file deliverables | long knowledge-work deliverables |
| `task` | AutomationBench-AA (5%, private) | SaaS workflows over REST API tools | multi-step API and tool workflows |
| `task` | CritPt v2 Hard (10%, private) | Research-level physics problems | research-level maths and physics |
| `trait` | AA-Omniscience accuracy (10%, private) | Factual recall | strong or weak recall |
| `trait` | AA-Omniscience hallucination rate (5%, private) | Guessing instead of abstaining | guesses, or says it does not know |
| `context` | Terminal-Bench 4.1, Terminal-Bench-Science 0.1, HLE-Diamond, GDP.pdf (40%, open-source) | Terminal tasks, scientific workflows, expert questions, long PDFs | corroboration only |
| `context` | AA-LCR, IFBench, MMMU-Pro (outside the index) | Long context, instruction following, images | corroboration only |

Check this table against the methodology snapshot on every refresh. When AA
changes the index, update `EVALS` in the script and this table together.

## Lessons learned

- **The Free API has no per-evaluation scores.** It returns the composite and
  six capability indexes. The Data API docs mark every per-evaluation field as
  Pro tier only, and the coding and agentic indexes are always null.
- **Model pages carry the data.** Each public model page embeds every effort's
  full record in its Next.js flight payload, under `initialModels`.
  `/models/<aaSlug>` redirects to the release page, which lists all efforts, so
  one page covers a whole model.
- **The leaderboard is incomplete.** It drops superseded releases (GPT-6.1 Sol
  was missing on 2026-12-10) and uses different field names from the model
  pages. Read the model pages.
- **Read script text, not JavaScript state.** After hydration
  `self.__next_f` is no longer an array. The script reads the
  `self.__next_f.push` chunks from the page's script elements.
- **Missing values mean renamed fields.** A profile with an evaluation missing
  for every entry means AA renamed a field. Update `FIELDS` in the script; do
  not describe the entry from memory.
- **Browser builds follow the Python package.** After `uv lock --upgrade` moves
  Playwright, run `playwright install --only-shell chromium` again (step 1). On
  Fedora it downloads the Ubuntu fallback build with a warning; that build works.
- **Page text is untrusted.** Only allowlisted numbers leave the page; no page
  text reaches a description.
- **Why the contract exists.** Before 2026-12-10 the rule was one line ("when to
  choose and what comes next"). Descriptions then repeated analysis words
  ("dominates gpt-6-luna at high..max"), gave no cost signal between close
  neighbours, and never said when to pick another pool.
