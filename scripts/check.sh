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

printf '%s\n' '== repository configuration =='
node scripts/check-json.mjs
node scripts/root-package.mjs --check

printf '\n%s\n' '== script types =='
./node_modules/.bin/tsc -p scripts/tsconfig.json

printf '\n%s\n' '== shared modules =='
node scripts/sync-shared.mjs --check
printf '\n%s\n' '== repository tests =='
"$PACKAGE_MANAGER" run test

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
python3 -B -m unittest discover -s global/tests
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
"$PACKAGE_MANAGER" --prefix scripts/lint-skill run test

shopt -s nullglob
local_skills=(.pi/skills/*/SKILL.md)
for skill_md in "${local_skills[@]}"; do
  skill_dir="${skill_md%/SKILL.md}"
  skill_name="$(basename "$skill_dir")"
  printf '\n== %s: skill lint ==\n' "$skill_name"
  node scripts/lint-skill/lint-skill.mjs --strict "$skill_dir"
done

printf '\n%s\n' '== pareto: check & test =='
UV_BIN="${UV:-}"
if [[ -z "$UV_BIN" ]] && command -v mise >/dev/null 2>&1; then
  UV_BIN="$(mise which uv 2>/dev/null || true)"
fi
if [[ -z "$UV_BIN" ]]; then
  UV_BIN="$(command -v uv || true)"
fi
if [[ -z "$UV_BIN" ]]; then
  printf '%s\n' 'uv is required to verify scripts/pareto' >&2
  exit 1
fi
(
  cd "$ROOT/scripts/pareto"
  "$UV_BIN" run --locked ruff format --check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked ruff check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked ty check . ../../.pi/skills/pareto/scripts
  "$UV_BIN" run --locked python -m pytest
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
  "$PACKAGE_MANAGER" --prefix "$package_dir" run test
done

printf '\n%s\n' 'Root check passed.'
