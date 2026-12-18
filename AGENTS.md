# Repository notes

- GitHub Actions fails at the account level; local `./scripts/check.sh` is the merge gate, and verified PRs merge with `gh pr merge --merge --admin`.
- `global/` is symlinked into `~/.pi/agent` from the main checkout; read `git diff global/` there before editing.
- `./scripts/check.sh` ends with slop-guard, which reads `slop-guard.toml` from the merge base. Editing the policy, a lockfile, a tool configuration or a gate script fails the gate until the owner runs `./scripts/slop-guard.sh approve` at a terminal and `slop-guard.approval` is committed with the change; ask the owner for that, and never run `approve` or create or edit `slop-guard.approval` yourself.
