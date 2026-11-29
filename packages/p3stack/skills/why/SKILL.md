---
name: why
description: "Use for 'why does X work this way', 'why we picked Y', design rationale, regressions, postmortems, or data-backed thresholds. Returns a cited read on decisions and tradeoffs. Use how for runtime behavior."
disable-model-invocation: true
---

# Why

Answer from the record, not the code: read the commits and PR discussions that introduced the target and each later change, and check related issues, design notes, team discussions, or runtime and product evidence when they could explain the decision. For a broad question, delegate independent read-only evidence searches per [Delegate](../poteto-mode/references/host-capabilities.md#delegate) using the `why investigators` role. Give each search the relevant code, commits, and a source to check. Cross-check citations before synthesizing. For a planned change, turn the established rationale into constraints to preserve and risks to verify. Cite what the authors wrote, mark your own inferences as inferences, and say what the record does not answer.
