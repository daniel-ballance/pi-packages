# Repository notes

- GitHub Actions fails at the account level; local `./scripts/check.sh` is the merge gate, and verified PRs merge with `gh pr merge --merge --admin`.
- `global/` is symlinked into `~/.pi/agent` from the main checkout; read `git diff global/` there before editing.
- `./scripts/check.sh` ends with slop-guard, which reads `slop-guard.toml` from the merge base. Editing the policy, a lockfile, a tool configuration or a gate script fails the gate until the owner reruns it with `SLOP_GUARD_ALLOW_CONFIG_CHANGES=1`; ask for that approval, never set it yourself.
