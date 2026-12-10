# pareto

Read-only Python evidence and frontier analysis engine backing the repository's
project-local [`pareto` skill](../../.pi/skills/pareto/SKILL.md). It belongs to
no Pi package and is not installed for external users.

## Commands

Run from the repository root with `uv` (requires `uv >= 0.13.6`; if PATH has an
older copy, use `UV="$(mise which uv)"`):

```sh
uv run --project scripts/pareto --locked pareto --help
```

Subcommands: `aa`, `aa-check`, `sources`, `inventory`, `analyze`. The skill's
`describe_models.py` also uses this environment's Playwright to read AA model
pages; install its browser once per Playwright release:

```sh
uv run --project scripts/pareto --locked playwright install --only-shell chromium
```

See
[`.pi/skills/pareto/references/frontier-analysis.md`](../../.pi/skills/pareto/references/frontier-analysis.md)
for schemas, limits, and private-artifact rules.

## Verification

`./scripts/check.sh` runs formatting, lint, type checking, and the full pytest
suite (with 90% branch coverage):

```sh
cd scripts/pareto
uv run --locked ruff format --check .
uv run --locked ruff check .
uv run --locked ty check
uv run --locked python -m pytest
```
