# Changelog

## [0.1.0] - 2026-12-10

- Upgraded the repository and all seven packages to Pi 1.9.0 and Claude Agent SDK 0.3.337.
- Removed `antigravity-provider` in favor of Pi 1.9.0's built-in `google-ai-ultra` provider.
- Upgraded `claude-subscription` with first-party subscription checks across all entry points, Pi-scoped credential/cwd propagation, incremental `ToolCallArgumentsStream` parsing, context-overflow mapping, effort reconciliation, SDK 0.3.337 diagnostics, and typed codemode outputs on optional tools.
- Upgraded `subagents`, `self-reload`, `computer-use`, `todo`, `ask-user`, and `t3-agent` to adopt Pi 1.8/1.9 lifecycle, usage accounting (`pi.appendUsage()`), codemode `api()` discovery, `executionMode: "sequential"`, linear RPC framing, per-directory trust, and cleanup improvements.
