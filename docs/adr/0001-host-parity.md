# Host parity: one contract per capability, a native backend per host

Pi runs in a terminal and under T3 Code. Extensions use [the shared helper](../../shared/host.ts) to detect the host and provide one contract per capability with a host-native backend.

## Considered options

- **One delegation system everywhere**: rejected. A second Manager under T3 would create children outside T3's task tree, cancellation, and UI. The subagents component registers no tools there.
- **Hide every duplicate tool under T3**: rejected. A deferred tool stays available to tool search and codemode without taking space in the prompt. Todo stays direct on both hosts. It does not infer a duplicate from a tool name.
- **Detect the host in each extension**: rejected. Standalone installs need the same detection rule as the root package. A generated copy avoids a separate runtime dependency. The root check catches stale copies.

## Consequences

- Keep tool results useful as plain text. Check `hasUI` before calling the UI. If an unattended question needs a default, tell the caller which default to apply. A display-only command can do nothing without a UI.
- In host-sensitive packages (`subagents`, `todo`, `t3-agent`), `npm test` runs with `T3_MCP_URL` unset and again with a fake URL so host-specific behavior is covered on both hosts. Native RPC fixtures clear the URL for their Pi child; T3 does not start a native Manager. Root packaging tests load the same installation on both hosts.
- A fake URL exercises a code path, not the T3 bridge. Check live behavior under T3 before claiming that a capability works there.
