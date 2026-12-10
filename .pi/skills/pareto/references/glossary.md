# Pareto

Pareto measures which model and thinking-effort configurations give the most intelligence for their cost, and turns that evidence into the owner's subagent menu.

## Language

**Configuration**:
One model at one thinking effort, written `provider/model:effort`.
_Avoid_: Model (when the effort matters), variant

**Realm**:
The set of configurations the owner accepts on intelligence and cost, defined by rules: an effort cap and a floor for each family, the parent-only models, and the excluded families.
_Avoid_: Allowlist, acceptable range, spectrum

**Effort cap**:
The highest thinking effort a family may use inside the realm.
_Avoid_: Reasoning limit, max effort

**Parent-only**:
A model the owner runs as the parent session and never offers to subagents.
_Avoid_: Reserved, top tier

**Pool**:
The configurations one subscription pays for, such as ChatGPT, Claude or Grok.
_Avoid_: Provider (a pool may span providers), plan

**Ladder**:
A pool's frontier inside the realm, ordered from cheapest to most capable, that a subagent escalates along.
_Avoid_: Escalation path, tier list

**Menu**:
The configurations a parent may give its subagents: each pool's ladder plus the role models.
_Avoid_: Policy (the policy file also holds permissions), catalog
