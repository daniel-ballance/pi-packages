# pi-packages

Core Pi packages for model providers (`claude-subscription`, `antigravity-provider`), child agents (`subagents`), task tracking (`todo`), interactive questions (`ask-user`), T3 Code integration (`t3-agent`), runtime reload (`self-reload`), and macOS computer use (`computer-use`).

The repository root is the Pi package. It loads all eight packages: [`claude-subscription`](packages/claude-subscription/README.md), [`antigravity-provider`](packages/antigravity-provider/README.md), [`subagents`](packages/subagents/README.md), [`todo`](packages/todo/README.md), [`ask-user`](packages/ask-user/README.md), [`computer-use`](packages/computer-use/README.md), [`self-reload`](packages/self-reload/README.md), and [`t3-agent`](packages/t3-agent/README.md).

## Install from GitHub

Use Node.js 22.19.0 or newer. The checks use the Pi SDK selected by the [lockfiles](package-lock.json), not a fresh copy of the latest Pi release.

```sh
pi install git:github.com/daniel-ballance/pi-packages
```

For a user install, Pi clones the repository under `git/github.com/daniel-ballance/pi-packages` in its agent directory (`PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`). One production `npm install` at the clone's root installs the runtime dependencies. Run `pi update git:github.com/daniel-ballance/pi-packages` to update this package. Bare `pi update` updates Pi itself.

## Install from a checkout

```sh
git clone https://github.com/daniel-ballance/pi-packages.git
cd pi-packages
npm ci --ignore-scripts
./scripts/check.sh
pi install "$PWD"
```

Pi references local paths without installing their dependencies. Complete the frozen workspace install before loading the package. Run `/reload` in an existing Pi session after changing resources. Reload stops that session's children, so finish or close them first.

Each package also installs alone. Do not configure two copies of the repository, such as the Git source and a checkout. Pi then loads each extension twice, and a tool registered twice stops Pi from starting.

Run `pi list` to inspect configured packages.

The owner's nonsecret preferences live in [`global/`](global/README.md). Those files are linked from the stable checkout into the live home, not from development worktrees. [Configure T3 on each machine](docs/t3-settings.md) covers the optional provider launch argument.

## Included packages

- [`claude-subscription`](packages/claude-subscription/README.md) provides Claude models through the Claude Agent SDK and Claude Code login. Read its billing note before use.
- [`antigravity-provider`](packages/antigravity-provider/README.md) provides Antigravity CLI models over ACP.
- [`subagents`](packages/subagents/README.md) owns persistent RPC children with policy-gated composition, optional git worktrees, live usage tracking, and crash recovery. T3 supplies its own delegation and loads neither the native Manager nor its skill.
- [`todo`](packages/todo/README.md) tracks steps per session branch in terminal Pi and under T3 Code.
- [`ask-user`](packages/ask-user/README.md) asks the human structured choice or free-text questions through Pi's UI with explicit fallback defaults.
- [`computer-use`](packages/computer-use/README.md) uses the installed macOS Computer Use Companion locally, or over SSH with `PI_COMPUTER_USE_SSH`. No MCP entry or bridge is required. Local mode stays inactive when the required applications are absent.
- [`self-reload`](packages/self-reload/README.md) reloads Pi with automatic continuation.
- [`t3-agent`](packages/t3-agent/README.md) tunes Pi for T3 Code: a host prompt section, a T3 tool loadout, a branch-local record of handles reported by T3 tools, and T3 workflow templates. It does nothing unless T3 launched Pi.

## Package structure

`package.json` lists the eight packages in `piBundle`, in load order, with providers first. Each package's own `pi` block lists its resources. [`scripts/root-package.mjs`](scripts/root-package.mjs) writes the root `pi` block from those blocks, and the root check fails when the root block is stale. To add or remove a package in the default install, update `piBundle`, run `node scripts/root-package.mjs`, and commit `package.json`.

Every package under `packages/` installs independently and keeps its manifest, tests, resource directories, and standalone npm lockfile. Each declares its own runtime dependencies. Pi-provided APIs remain peers. The root supports npm and pnpm workspaces.

`.npmrc` sets `ignore-scripts=true`, so Pi's production install of a Git clone runs no lifecycle scripts, as in CI. npm uses a hoisted workspace layout; tests resolve the installed Pi SDK rather than assume a physical package-local `node_modules` directory. pnpm retains its isolated dependency layout.

## Develop and verify

Choose one package manager per checkout. Both root lockfiles are committed.

```sh
npm ci --ignore-scripts
./scripts/check.sh
```

With pnpm, run `pnpm install --frozen-lockfile --ignore-scripts`, then `PI_PACKAGING_NPM_OFFLINE=false ./scripts/check.sh`. The Git-install fixture uses npm, whose cache a pnpm install does not fill. CI selects the latest Node.js 22 and 26 releases, the latest npm or pnpm, and the Pi SDK the lockfiles select. [`scripts/ci-install.sh locked`](scripts/ci-install.sh) implements that installation contract.

Dependencies follow the latest stable release. [`scripts/update-dependencies.mjs`](scripts/update-dependencies.mjs) sets every registry dependency to `^` its npm `latest` version and regenerates the npm, pnpm, and standalone locks; `--check` lists what is behind without writing. pnpm's release-age quarantine is off.

`npm run check` and `pnpm run check` wrap the root gate. The gate validates configuration JSON, generated shared copies, global link and model-policy tests, the skill linter tests, and every package's `check` and `test` scripts. It does not need a globally installed Pi, live credentials, or paid provider calls.

To check one package, run its package scripts:

```sh
npm --prefix packages/subagents run check
npm --prefix packages/subagents test
```

Root `npm test` runs the collection packaging and dependency-security fixtures once. Packaging tests use Pi's real loader on terminal and T3 launches and inspect tarball contents. They install `git:github.com/daniel-ballance/pi-packages` from a local bare repository of the tracked files, with production dependencies. npm fixtures use the cache primed by the initial install. pnpm CI also tests a frozen production install and allows npm fixture downloads because the caches are separate.

The explicit security step validates installed SDK dependencies and repairs reviewed vulnerable development copies. It does not change Pi versions, execute lifecycle scripts, patch the global runtime, or repair dependencies during checks. See [`docs/dependency-refresh-2026-10-18.md`](docs/dependency-refresh-2026-10-18.md) for refresh procedure and security floors.

Code shared by runtime components lives in [`shared/`](shared/). Edit the source, run `node scripts/sync-shared.mjs`, and commit the copies named in `shared/copies.json`. The gate fails on drift. Never edit a copy directly.

### Keep pushes gated

Enable the committed hook once per clone.

```sh
git config core.hooksPath scripts/git-hooks
```

Except for branch deletions, the hook requires the pushed commit to match `HEAD` and tracked files to match that commit. It runs `./scripts/check.sh` in the working tree. It does not check for untracked files. Fix a failed check rather than bypass the hook. The hook setting is shared by the clone's worktrees.

Model-selection research remains in the separate Pareto project at `~/Work/pareto`. It is not a runtime dependency and does not apply execution policy. The child policy is a whole-file allowlist, not an OS sandbox.
