#!/usr/bin/env bash
# slop-guard gate for this repository: both engines, built from one pinned
# commit in a cache outside the checkout, so a change under review cannot
# alter the scanner that judges it.
#
#   scripts/slop-guard.sh                 run the gate (what check.sh calls)
#   scripts/slop-guard.sh approve         owner only, at a terminal: record approval of this
#                                         diff's policy and protected-file changes
#   scripts/slop-guard.sh py <args...>    Python engine, e.g. `py doctor .`
#   scripts/slop-guard.sh ts <args...>    TypeScript engine, e.g. `ts explain no-comments`
#
# Environment:
#   SLOP_GUARD_BASE                  commit to compare against (default: merge base with origin/main)
#   JUNIT_REPORT_DIR                 directory of JUnit reports from check.sh; enables the report gates
#   MUTATION_REPORT_DIR              directory of mutation reports from mutation.sh; enables the mutation gates
#   SLOP_GUARD_CACHE                 where the pinned tool is built (default: ~/.cache/slop-guard)
set -euo pipefail

SLOP_GUARD_REPOSITORY="https://github.com/daniel-ballance/slop-guard.git"
SLOP_GUARD_COMMIT="6c44032c1f8290c0865945dc67326a8162163e92"
SLOP_GUARD_PYTHON="3.15"

# Report name and the least number of executed tests it must contain. Lowering a
# floor is a protected change, like every other edit to this file.
PYTHON_REPORTS=(
  "pareto.xml 308"
  "global.xml 14"
)
TYPESCRIPT_REPORTS=(
  "root.cli.xml 48"
  "lint-skill.cli.xml 47"
  "ask-user.cli.xml 6"
  "claude-subscription.cli.xml 195"
  "computer-use.cli.xml 26"
  "self-reload.cli.xml 12"
  "subagents.cli.xml 266"
  "subagents.t3.xml 266"
  "t3-agent.cli.xml 68"
  "t3-agent.t3.xml 68"
  "todo.cli.xml 36"
  "todo.t3.xml 36"
)

# Least fraction of mutants the tests must kill, per mutated domain module:
# pareto boundaries.py (mutmut) and todo list.ts (Stryker).
PYTHON_MUTATION_FLOOR="0.84"
TYPESCRIPT_MUTATION_FLOOR="0.88"

fail() {
  printf 'slop-guard.sh: %s\n' "$*" >&2
  exit 2
}

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "run inside the repository"
# Git hooks export GIT_DIR and friends; left set, the clone below would act on this repository.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

CACHE="${SLOP_GUARD_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/slop-guard}"
TOOL="$CACHE/$SLOP_GUARD_COMMIT"

find_uv() {
  local uv="${UV:-}"
  if [[ -z "$uv" ]] && command -v mise >/dev/null 2>&1; then
    uv="$(mise which uv 2>/dev/null || true)"
  fi
  [[ -n "$uv" ]] || uv="$(command -v uv || true)"
  [[ -n "$uv" ]] || fail "uv is required for the Python engine"
  printf '%s\n' "$uv"
}

# Frozen install without lifecycle scripts or the caller's npm configuration.
build_tool() {
  command -v pnpm >/dev/null 2>&1 || fail "pnpm is required to build the pinned TypeScript engine"
  mkdir -p "$CACHE"
  local staging
  staging="$(mktemp -d "$CACHE/.staging.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$staging'" EXIT
  git init -q "$staging/tool"
  git -C "$staging/tool" fetch -q --depth 1 "$SLOP_GUARD_REPOSITORY" "$SLOP_GUARD_COMMIT"
  git -C "$staging/tool" -c advice.detachedHead=false checkout -q FETCH_HEAD
  [[ "$(git -C "$staging/tool" rev-parse HEAD)" == "$SLOP_GUARD_COMMIT" ]] ||
    fail "fetched commit is not $SLOP_GUARD_COMMIT"
  (
    cd "$staging/tool/ts"
    export NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null
    pnpm install --frozen-lockfile --ignore-scripts >/dev/null
    pnpm --silent run build
  )
  rm -rf "$TOOL"
  mv "$staging/tool" "$TOOL"
  # The virtual environment records its own path, so create it in place.
  "$UV_BIN" sync --quiet --project "$TOOL" --locked --no-dev --python "$SLOP_GUARD_PYTHON"
  touch "$TOOL/.built"
  rm -rf "$staging"
  trap - EXIT
}

py() {
  "$UV_BIN" run --quiet --project "$TOOL" --locked --no-dev --python "$SLOP_GUARD_PYTHON" slop-guard "$@"
}

ts() {
  node "$TOOL/ts/dist/cli.js" "$@"
}

report_arguments() {
  local entry name floor
  for entry in "$@"; do
    read -r name floor <<<"$entry"
    printf '%s\n' --junit "$JUNIT_REPORT_DIR/$name" --min-tests "$floor"
  done
}

base_commit() {
  local base="${SLOP_GUARD_BASE:-}"
  if [[ -z "$base" ]]; then
    base="$(git -C "$ROOT" merge-base HEAD origin/main 2>/dev/null)" ||
      fail "no merge base with origin/main; fetch it or set SLOP_GUARD_BASE"
  fi
  printf '%s\n' "$base"
}

# Each engine lists the protected changes it sees, asks for a typed confirmation and
# writes its own table in slop-guard.approval. Commit that file with the change.
approve() {
  local base
  base="$(base_commit)"
  py approve "$ROOT" --base "$base"
  ts approve "$ROOT" --base "$base"
}

gate() {
  local base
  base="$(base_commit)"
  local -a arguments=(check "$ROOT" --base "$base" --protect-configs)
  local -a python_reports=() typescript_reports=()
  if [[ -n "${JUNIT_REPORT_DIR:-}" ]]; then
    mapfile -t python_reports < <(report_arguments "${PYTHON_REPORTS[@]}")
    mapfile -t typescript_reports < <(report_arguments "${TYPESCRIPT_REPORTS[@]}")
  fi
  if [[ -n "${MUTATION_REPORT_DIR:-}" ]]; then
    python_reports+=(--mutmut-results "$MUTATION_REPORT_DIR/mutmut.txt" --mutmut-min-score "$PYTHON_MUTATION_FLOOR")
    typescript_reports+=(--stryker-report "$MUTATION_REPORT_DIR/stryker.json" --stryker-min-score "$TYPESCRIPT_MUTATION_FLOOR")
  fi
  printf 'slop-guard %s against %s\n' "${SLOP_GUARD_COMMIT:0:12}" "${base:0:12}"
  # Run both engines so one report shows every finding; the worse status wins.
  local python_status=0 typescript_status=0
  py "${arguments[@]}" "${python_reports[@]}" || python_status=$?
  ts "${arguments[@]}" "${typescript_reports[@]}" || typescript_status=$?
  return $((python_status > typescript_status ? python_status : typescript_status))
}

UV_BIN="$(find_uv)"
[[ -f "$TOOL/.built" ]] || build_tool

case "${1:-gate}" in
  gate) gate ;;
  approve) approve ;;
  py) shift; py "$@" ;;
  ts) shift; ts "$@" ;;
  *) fail "usage: scripts/slop-guard.sh [gate | approve | py <args...> | ts <args...>]" ;;
esac
