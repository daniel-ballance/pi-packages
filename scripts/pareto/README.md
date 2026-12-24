# pareto

Read-only Python evidence and frontier analysis engine used with `.pi/skills/pareto/`. It belongs to
no Pi package and is not installed for external users.

## Commands

Run from the repository root with `uv` (requires `uv >= 0.13.6`; if PATH has an
older copy, use `UV="$(mise which uv)"`):

```sh
uv run --project scripts/pareto --locked pareto --help
```

Subcommands: `aa`, `aa-check`, `sources`, `inventory`, `analyze`. The whole
process, from collecting data to landing a menu, is in
[`SKILL.md`](../../.pi/skills/pareto/SKILL.md). Its `describe_models.py` uses this
environment's Playwright to read AA model pages, with the system Chromium when
Playwright's own browser is missing. To install that browser:

```sh
uv run --project scripts/pareto --locked playwright install --only-shell chromium
```

See `pareto --help` and `.pi/skills/pareto/scripts/describe_models.py` for schemas and CLI flags.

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
