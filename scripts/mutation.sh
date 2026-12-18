#!/usr/bin/env bash
# Opt-in mutation gate: mutate the two declared domain modules, then let
# slop-guard judge the reports against the floors in scripts/slop-guard.sh.
# Slower than check.sh (about three minutes), so it is not part of it.
#
#   scripts/mutation.sh
#
# Environment:
#   MUTATION_REPORT_DIR  empty directory to keep the reports in (default: a temporary one)
set -euo pipefail

STRYKER_VERSION="10.1.1"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/package-manager.sh"

UV_BIN="${UV:-}"
if [[ -z "$UV_BIN" ]] && command -v mise >/dev/null 2>&1; then
  UV_BIN="$(mise which uv 2>/dev/null || true)"
fi
[[ -n "$UV_BIN" ]] || UV_BIN="$(command -v uv || true)"
[[ -n "$UV_BIN" ]] || { printf '%s\n' 'uv is required to mutate scripts/pareto' >&2; exit 2; }
export UV="$UV_BIN"

WORK="$(mktemp -d -t pi-packages-mutation.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
if [[ -z "${MUTATION_REPORT_DIR:-}" ]]; then
  MUTATION_REPORT_DIR="$WORK/reports"
  mkdir "$MUTATION_REPORT_DIR"
fi
export MUTATION_REPORT_DIR

printf '\n%s\n' '== mutation: scripts/pareto (mutmut) =='
# mutmut writes a mutants/ tree beside the project, so it runs on a copy.
git ls-files -z --cached --others --exclude-standard -- scripts/pareto |
  xargs -0 cp --parents -t "$WORK"
(
  cd "$WORK/scripts/pareto"
  "$UV_BIN" run --quiet --locked --group mutation mutmut run
  "$UV_BIN" run --quiet --locked --group mutation mutmut results --all true >"$MUTATION_REPORT_DIR/mutmut.txt"
)

printf '\n%s\n' '== mutation: packages/todo (Stryker) =='
export STRYKER_REPORT="$MUTATION_REPORT_DIR/stryker.json"
if [[ "$PACKAGE_MANAGER" == pnpm ]]; then
  pnpm dlx "@stryker-mutator/core@$STRYKER_VERSION" run
else
  npm exec --yes --package "@stryker-mutator/core@$STRYKER_VERSION" -- stryker run
fi

printf '\n%s\n' '== slop-guard: mutation floors =='
"$ROOT/scripts/slop-guard.sh"
