#!/usr/bin/env bash
set -euo pipefail

# Canonical repository gate; it is also exposed as the root `npm run check` script.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/package-manager.sh"

# Under pnpm, the Git-install fixture uses npm whose cache pnpm does not fill.
if [[ "$PACKAGE_MANAGER" == pnpm && -z "${PI_PACKAGING_NPM_OFFLINE+x}" ]]; then
  export PI_PACKAGING_NPM_OFFLINE=false
fi

# Keep the root gate reproducible and independent of a caller's Pi session or
# an optional installed Pi executable. Package tests use their local fixtures
# and the Pi runtime installed in their own package node_modules.
export CI=1
export PI_OFFLINE=1
export PI_TELEMETRY=0
export PI_SKIP_VERSION_CHECK=1
unset PEER_TEST_EXECUTABLE PEER_TEST_CLI
unset PI_CODING_AGENT_DIR PI_CODING_AGENT_SESSION_DIR PI_PACKAGE_DIR
unset PI_SUBAGENT PI_SUBAGENT_ALLOWED_TOOLS PI_SUBAGENT_MODEL PI_SUBAGENT_TOOL_SOURCES
unset T3_MCP_URL T3_MCP_BEARER_TOKEN T3_PI_RUNTIME_MODE T3_PI_MCP_EXTENSION_PATH
# Git hooks export repository variables such as GIT_DIR. Left set, every git
# command in a check (submodule pins, git apply) would act on this repository
# instead of the directory it names.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

UV_BIN="${UV:-}"
if [[ -z "$UV_BIN" ]] && command -v mise >/dev/null 2>&1; then
  UV_BIN="$(mise which uv 2>/dev/null || true)"
fi
if [[ -z "$UV_BIN" ]]; then
  UV_BIN="$(command -v uv || true)"
fi
if [[ -z "$UV_BIN" ]]; then
  printf '%s\n' 'uv is required to verify scripts/pareto and global/tests' >&2
  exit 1
fi
export UV="$UV_BIN"

# Every suite also writes a JUnit report: slop-guard checks that the tests ran,
# that none failed or was skipped, and that no suite shrank below its floor.
# Set JUNIT_REPORT_DIR to an empty directory to keep the reports.
if [[ -z "${JUNIT_REPORT_DIR:-}" ]]; then
  JUNIT_REPORT_DIR="$(mktemp -d -t pi-packages-junit.XXXXXX)"
  trap 'rm -rf "$JUNIT_REPORT_DIR"' EXIT
fi
export JUNIT_REPORT_DIR
JUNIT_NODE_OPTIONS="--test-reporter=\"$ROOT/test/support/junit-reporter.mjs\" --test-reporter-destination=stdout --test-reporter=spec --test-reporter-destination=stdout"

# run_node_tests <suite> <command...>: the reporter names its file <suite>.<cli|t3>.xml.
run_node_tests() {
  local suite="$1"
  shift
  JUNIT_REPORT_SUITE="$suite" NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }$JUNIT_NODE_OPTIONS" "$@"
}

printf '%s\n' '== repository configuration =='
node scripts/check-json.mjs
node scripts/root-package.mjs --check

printf '\n%s\n' '== script types =='
./node_modules/.bin/tsc -p scripts/tsconfig.json

printf '\n%s\n' '== shared modules =='
node scripts/sync-shared.mjs --check
printf '\n%s\n' '== repository tests =='
run_node_tests root "$PACKAGE_MANAGER" run test

if [[ -f "$ROOT/.pi/subagents.json" ]]; then
  printf '%s\n' '== project subagent policy =='
  (
    cd "$ROOT/packages/subagents"
    POLICY_PATH="$ROOT/.pi/subagents.json" node --import tsx --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { parsePolicy } from "./extensions/subagents/src/policy.ts";
      const path = process.env.POLICY_PATH;
      parsePolicy(JSON.parse(readFileSync(path, "utf8")));
      console.log(`parsePolicy accepted ${path}`);
    '
  )
fi

printf '\n%s\n' '== global Pi configuration =='
PYTHONDONTWRITEBYTECODE=1 "$UV_BIN" run --quiet --project scripts/pareto --locked python -m pytest \
  -c /dev/null --rootdir global -p no:cacheprovider -q --junitxml="$JUNIT_REPORT_DIR/global.xml" global/tests
(
  cd "$ROOT/packages/subagents"
  POLICY_PATH="$ROOT/global/subagents.json" node --import tsx --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { parsePolicy } from "./extensions/subagents/src/policy.ts";
    parsePolicy(JSON.parse(readFileSync(process.env.POLICY_PATH, "utf8")));
    console.log(`parsePolicy accepted ${process.env.POLICY_PATH}`);
  '
)

# Packages lint their skills with this repository tool, so test it first.
printf '\n%s\n' '== lint-skill: test =='
run_node_tests lint-skill "$PACKAGE_MANAGER" --prefix scripts/lint-skill run test

shopt -s nullglob
local_skills=(.pi/skills/*/SKILL.md)
for skill_md in "${local_skills[@]}"; do
  skill_dir="${skill_md%/SKILL.md}"
  skill_name="$(basename "$skill_dir")"
  printf '\n== %s: skill lint ==\n' "$skill_name"
  node scripts/lint-skill/lint-skill.mjs --strict "$skill_dir"
done

printf '\n%s\n' '== pareto: check & test =='
(
  cd "$ROOT/scripts/pareto"
  "$UV_BIN" run --locked ruff format --check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked ruff check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked ty check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked python -m pytest --junitxml="$JUNIT_REPORT_DIR/pareto.xml"
)

shopt -s nullglob
package_jsons=(packages/*/package.json)
if ((${#package_jsons[@]} == 0)); then
  printf '%s\n' 'No packages found under packages/' >&2
  exit 1
fi

for package_json in "${package_jsons[@]}"; do
  package_dir="${package_json%/package.json}"
  package_name="$(basename "$package_dir")"
  printf '\n== %s: check ==\n' "$package_name"
  "$PACKAGE_MANAGER" --prefix "$package_dir" run check
  printf '\n== %s: test ==\n' "$package_name"
  run_node_tests "$package_name" "$PACKAGE_MANAGER" --prefix "$package_dir" run test
done

printf '\n%s\n' '== slop-guard =='
"$ROOT/scripts/slop-guard.sh"

printf '\n%s\n' 'Root check passed.'
