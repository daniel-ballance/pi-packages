# Frontier analysis in Pareto

Pareto owns evidence retrieval, exact-runtime inventory, reviewed identity/effort
joins and offline reports. These tools compute evidence; the skill in
[SKILL.md](SKILL.md) applies the owner's standing policy to it.

## Commands and private artifacts

Run Pareto commands from the repository root with `uv run --project scripts/pareto --locked pareto`.
Store frozen inputs and outputs in a new persistent private directory outside the repository:

```sh
umask 077
BASE="${XDG_STATE_HOME:-$HOME/.local/state}/pareto/model-selection"
mkdir -p "$BASE"
RUN="$(mktemp -d "$BASE/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
PARETO="uv run --project scripts/pareto --locked pareto"
$PARETO --help
$PARETO inventory --pi "$(command -v pi)" --out "$RUN/inventory.json"
# ARTIFICIAL_ANALYSIS_API_KEY must already be in the environment.
# Observe the current methodology patch version; do not assume this example.
$PARETO aa --out "$RUN/aa" --methodology-version v5.0.2
$PARETO sources --out "$RUN/methodology" https://artificialanalysis.ai/methodology/intelligence-benchmarking https://artificialanalysis.ai/data-api/docs https://artificialanalysis.ai/agents/coding-agents https://artificialanalysis.ai/methodology/coding-agents-benchmarking https://artificialanalysis.ai/leaderboards/models
cp .pi/skills/pareto/model-selection.json "$RUN/preferences.json"
# Prepare/review $RUN/mappings.json separately; no automatic name matching.
$PARETO analyze --inventory "$RUN/inventory.json" --aa "$RUN/aa/models.json" --mappings "$RUN/mappings.json" --config "$RUN/preferences.json" --out "$RUN/analysis"
# Optional: --policy MODELS_JSON --previous OLD_REPORT_JSON
```

No command installs dependencies, invokes a model, edits settings or applies a policy.

AA uses `/api/v2/language/models/free` with environment-only authentication,
8 MiB/page, 100-page and **request-wide 30-second** bounds. An isolated Python
worker covers DNS, connection, TLS, headers and delayed chunks; a per-socket
operation timeout alone is not the deadline. Worker credentials travel through
stdin, not arguments/environment/logs. No retry or redirect following occurs.
Pagination/tier/version/identity failures preserve raw completed pages and an
incomplete manifest. Observe quota/reset headers before deciding on a later run.
Private files are created exclusively with mode 0600; run-owned AA manifests can
be refreshed only after descriptor/inode validation, without following symlinks.

The API version omits patches. `--methodology-version` records an observed patch
and checks major.minor agreement; it does not verify the website. Keep dated
[methodology](https://artificialanalysis.ai/methodology) and
[API documentation](https://artificialanalysis.ai/data-api/docs) evidence alongside
it. Unknown AA record fields remain JSON evidence, not interpreted metrics.
Non-JSON NaN/Infinity values are rejected, rather than silently normalized to null.

`sources` allows approved HTTPS `artificialanalysis.ai` URLs. Each redirect is validated (ten-followed-redirect cap).
Raw bytes, extracted text, URLs, statuses, hashes and dates are retained; blocked
sources are recorded without retries or bypass. No HTML/JavaScript executes;
client-rendered charts may be absent. No credentials/cookies are supplied.

## Exact inventory and SDK-only mode

`inventory --pi EXECUTABLE` launches that exact executable first with `--version`,
then offline RPC, with no prompt, session persistence, tools, discovered extensions,
skills, templates, themes or project approval. The explicit metadata exporter
loads through Pi's own host-provided module aliases, including standalone Pi;
it does not import pi-packages' dependency tree. Repeated `--extension REVIEWED_FILE`
loads only explicitly reviewed providers in addition to the exporter. Extensions
execute trusted code, not a sandbox; cross-check the intended session's providers.

The exporter checks the runtime version and registry errors before/after listing,
serializes only public IDs, supported thinking levels/maps, input/context/output
limits, allowlisted registry rate fields, OAuth/subscription flags and dates, then
shuts down. Subscription is the active method's flag: OAuth in use requires
`auth.oauth.isSubscription`. When OAuth is not in use, only an explicit
`auth.apiKey.isSubscription` marker counts, so a normal API key stays excluded. It does not resolve or serialize API keys, headers, endpoints or tokens.
Cache warming is stopped explicitly. Output is not the cycling shortlist or
subagent allowlist; availability is not entitlement or a successful inference test.

Each exact-runtime launcher child has a 30-second deadline, 256 KiB per diagnostic stream and
TERM→KILL cleanup; same-process-group descendants are signalled too. The child is reaped before
its private temporary directory is removed. Exported inventory is capped at
8 MiB. An existing final file is never overwritten; omitting `--out` prints public
metadata JSON. `--exclude` is repeatable and matches exact bare model ID or
`provider/model`, not fuzzy patterns.

Without `--pi`, SDK-only research mode resolves already installed Pi SDK modules
at `--sdk-root DIRECTORY` (default: current directory). It needs Node and an
installed SDK; standalone binary installations should use `--pi`. It disables
model network refresh and marks `runtimeVerified: false`, `targetPiVersion: null`;
extension providers are absent. The full analyzer rejects SDK-only inventory.
SDK child streams are separately capped at 8 MiB with the same deadline/cleanup.
No dependency installation or SDK-version/executable inference occurs.

## Reviewed mappings and complete input validation

```json
{
  "version": 1,
  "mappings": [{
    "piId": "provider/model:high",
    "aaId": "exact-aa-id-from-snapshot",
    "aaSlug": "exact-aa-slug",
    "aaName": "Exact AA display name (high)",
    "reviewedAt": "2026-09-27",
    "evidence": "https://artificialanalysis.ai/models/exact-aa-slug",
    "notes": "Same named checkpoint and effort; subscription/API deployment equivalence remains unverified."
  }]
}
```

An explicit `{"version":1,"mappings":[]}` yields a coverage-only report. Similar
names do not justify automatic mappings. Duplicate Pi configurations, missing
review dates/evidence/caveats and unsupported thinking labels fail validation.
Unavailable/out-of-pool/unsupported mappings are reported as unused. Eligible
configurations with absent mappings, absent AA entries or changed ID/name/slug
remain unranked with distinct reasons. Alias reuse needs explicit justification.

The full engine validates completeness, runtime/target alignment, retrieval dates,
AA methodology/index agreement, inventory/AA identities and subscription flags.
Only configured hosted pools are eligible; pools require `billing.subscription: true`
by default (`requireSubscription: true`), unless a pool explicitly sets
`requireSubscription: false` (for example, an ACP-driven control-plane provider).
API-only and outside-pool models have explicit exclusion reasons. Stale parent
reservations are warnings.
Consumed score, task cost and token rates must be finite nonnegative numbers;
strings/booleans/negative/nonfinite metrics fail closed. Missing/null stay unknown;
genuine numeric zero is measured. Unconsumed AA fields are not scoring inputs.

All inputs are regular files capped at 32 MiB, read with a second bounded-length
check. Optional policy input projects **models only**, preserving all execution
permissions; arbitrary TypeScript policy is never executed. Policy entries are
exact `provider/model:thinking`, plus optional description. No role is inferred.

## Full reports, comparisons and compatibility

`analyze` writes new private `report.json` and `report.md` with source metadata,
coverage/gaps, exclusions, unused mappings, warnings and SHA-256 for every input
(including optional policy/previous report). Both retain:

- Full/global and independently recomputed per-pool frontiers; recomputation after
  parent-only exclusions rather than filtering the original frontier.
- Strict ties/full-precision dominance, all dominators, adjacent absolute/relative
  marginal returns and explicit budget/tolerance sensitivity.
- All measured within-model effort pairs and ladder crossovers, including missing
  configurations. A crossover takes the last effort step the realm allows on a
  ladder model, from one below its effort cap to the cap, and compares it with
  the next ladder model three and two efforts below that cap. Without a realm the
  cap is `max`, giving xhigh→same max/next medium-high. A configuration outside
  the realm is left out, and a ladder model with no step inside the realm has no
  crossover.
- All eligible higher-quality/dominating current-policy alternatives, not greedy
  pruning at weak intermediate efforts.
- Separate scored **7:2:1 cache-hit/input/output** token-price frontiers, independent
  of task-cost coverage. Their budget list is empty: task budgets are different units.
- Previous-report additions/removals, full evidence/mapping/pricing changes,
  global/constrained/per-pool subagent frontier changes, and methodology/preferences
  drift warnings. Unknown patch or changed version prevents a like-for-like trend.

Full JSON uses camelCase keys with the explicit
`schema: pareto-inventory-analysis-v1`, `schemaVersion: 1`. `--previous` accepts
only that schema; reports without it and unknown schemas are rejected. Optional
fields are explicit null rather than omitted. The AA snapshot must carry its
`tier` and a `methodologyVersion` key, as `aa` writes them.

## Preferences and interpretation

`model-selection.json` is analysis input, not an execution-policy extension.
Version 1 accepts `costMetric: costPerTask`, nonempty uniquely assigned
`subscriptionPools`, exact bare `parentOnlyModels`, explicit model `ladders`,
unique nonnegative `scoreTolerances` and `budgetsUsdPerTask`, and an optional
`realm`. Any other field is rejected. An absent or null `realm` applies no
realm filter, so an older preferences file keeps the unfiltered report.
`analyze` copies `realm` into the report `config`. That field is null when
preferences omit it. Historical preferences require review. Migration is not
approval of a current menu or new permissions.

`realm.exclude` lists unique non-empty prefixes of `provider/model`.
`realm.efforts` lists one or more rules. Each rule has a unique non-empty
`match` prefix and inclusive `min` and `max` thinking efforts. `min` cannot be
above `max`. Effort order is `off`, `minimal`, `low`, `medium`, `high`,
`xhigh`, `max`.

`analyze` records a configuration as outside the realm when its model id starts
with an `exclude` prefix. An exclude prefix wins over a matching effort rule.
Otherwise the first `efforts` rule whose `match` is a prefix of the model id
decides whether the effort is between `min` and `max`, including both. A model
with no matching rule is outside. The first matching rule wins. A longer prefix
takes effect only when it precedes a shorter prefix.

An outside configuration is an exclusion with reason `outside-realm` and id
`provider/model:effort`. It has no row. Frontiers, pool views, comparisons, and
policy alternatives omit it. The markdown coverage section lists that exclusion
beside the other exclusions. A reviewed mapping for that configuration is
consumed, so it is not an unused mapping. Parent-only marking stays independent
of the realm. A parent-only model inside the realm remains parent-only. A
parent-only model outside the realm is excluded rather than reserved.

`a` dominates `b` if score(a) ≥ score(b), cost(a) ≤ cost(b), with one strict
improvement. Ranking never rounds. Undefined ratios remain null. Points/doubling
are descriptions of a measured step, not extrapolations. AA USD/task is neither
subscription quota nor cost per accepted task; index points are not percent
intelligence or success probabilities. Tolerances are preferences, not confidence
intervals. Token-price blends are USD/million tokens, not task cost. Practical
experience and task-specific [research](references/model-research.md) remain separate evidence.

## Verification and redistribution

The repository gate (`./scripts/check.sh`) runs synthetic/fake-process tests without
accounts, live AA or inference (`ruff format --check`, `ruff check`, `ty check`, and
`pytest` with 90% branch coverage). Adapter tests require Node 22.18+; no npm toolchain
is needed inside the skill. Preserve frozen inputs/raw responses/manifests privately.
Data attribution: [Artificial Analysis](https://artificialanalysis.ai/) — see
[AA terms](https://artificialanalysis.ai/data-api) before redistributing AA data or
derived reports.
