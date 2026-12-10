# Repository notes

- GitHub Actions fails at the account level; local `./scripts/check.sh` is the merge gate, and verified PRs merge with `gh pr merge --merge --admin`.
- `global/` is symlinked into `~/.pi/agent` from the main checkout; read `git diff global/` there before editing.
