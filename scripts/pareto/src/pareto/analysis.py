"""Complete offline Pi/AA/reviewed-mapping join.

Intelligence/task-cost only; no inferred identities, roles or policy application.
"""

from itertools import combinations
from typing import Literal

from pydantic import Field, JsonValue, TypeAdapter, model_validator

from pareto.aa import JSON_OBJECT, Snapshot, identities, validate_methodology
from pareto.boundaries import BoundaryModel, NonNegative, Timestamp, unique
from pareto.frontier import (
    LEVELS,
    ConfigurationId,
    Mapping,
    Mappings,
    Point,
    Preferences,
    Step,
    View,
    frontier_view,
    tradeoff,
)
from pareto.inventory import Inventory, Thinking

SCHEMA = "pareto-inventory-analysis-v1"


class PolicyEntry(BoundaryModel):
    id: ConfigurationId
    description: str | None = None


class Policy(BoundaryModel):
    models: list[PolicyEntry]

    @model_validator(mode="after")
    def unique_models(self) -> Policy:
        unique([entry.id for entry in self.models])
        return self


def policy_projection(raw: bytes) -> Policy:
    """Read models only; other execution-policy permissions are not interpreted."""
    document = JSON_OBJECT.validate_json(raw)
    return Policy.model_validate({"models": document.get("models")})


class Row(BoundaryModel):
    id: ConfigurationId
    model: str
    thinking: Thinking
    pool: str = Field(min_length=1)
    parentOnly: bool
    status: Literal["measured", "unranked"]
    reason: str | None = None
    aaId: str | None = None
    aaSlug: str | None = None
    aaName: str | None = None
    mapping: Mapping | None = None
    score: NonNegative | None = None
    cost: NonNegative | None = None
    blendedPrice: NonNegative | None = None

    @model_validator(mode="after")
    def consistent(self) -> Row:
        if self.id != f"{self.model}:{self.thinking}":
            raise ValueError("Report identity mismatch")
        if self.status == "measured" and (self.score is None or self.cost is None):
            raise ValueError("Measured report row needs score and cost")
        return self

    def point(self, *, blended: bool = False) -> Point:
        cost = self.blendedPrice if blended else self.cost
        if self.score is None or cost is None:
            raise ValueError("Point requires measured metrics")
        return Point(self.id, self.score, cost, self.pool, self.parentOnly)


class Exclusion(BoundaryModel):
    id: str
    reason: Literal[
        "provider-outside-reviewed-hosted-pools",
        "not-subscription",
        "outside-realm",
    ]


class PoolViews(BoundaryModel):
    pool: str
    full: View
    subagents: View


class BlendedViews(BoundaryModel):
    unit: str
    global_view: View = Field(alias="global")
    subagents: View


class FullViews(BoundaryModel):
    global_view: View = Field(alias="global")
    subagents: View
    pools: list[PoolViews]
    blendedTokenPrice: BlendedViews


class Crossover(BoundaryModel):
    baseline: str
    candidates: list[str]
    missing: list[str]
    fromBaseline: list[Step]
    versusSameModelMax: list[Step]


class PolicyComparison(BoundaryModel):
    id: str
    measured: bool
    alternatives: list[Step]


class Comparisons(BoundaryModel):
    thinking: list[Step]
    crossovers: list[Crossover]
    currentPolicy: list[PolicyComparison]


class Sources(BoundaryModel):
    piVersion: str = Field(min_length=1)
    inventoryCheckedAt: Timestamp
    aaRetrievedAt: Timestamp
    intelligenceIndexVersion: float = Field(gt=0, allow_inf_nan=False)
    methodologyVersion: str | None

    @model_validator(mode="after")
    def versions_valid(self) -> Sources:
        validate_methodology(self.methodologyVersion, self.intelligenceIndexVersion)
        return self


class Coverage(BoundaryModel):
    inventoryModels: int = Field(ge=0)
    eligibleCombinations: int = Field(ge=0)
    measured: int = Field(ge=0)
    unranked: int = Field(ge=0)


class EvidenceChange(BoundaryModel):
    id: str
    before: Row
    after: Row


class FrontierChange(BoundaryModel):
    pool: str
    added: list[str]
    removed: list[str]


class Changes(BoundaryModel):
    comparableMethodology: bool
    sameConfig: bool
    warning: str | None
    added: list[str]
    removed: list[str]
    changed: list[EvidenceChange]
    frontierAdded: list[str]
    frontierRemoved: list[str]
    poolFrontiers: list[FrontierChange]
    globalFrontierAdded: list[str]
    globalFrontierRemoved: list[str]


class Report(BoundaryModel):
    schemaVersion: int = Field(ge=1, le=1)
    report_schema: Literal["pareto-inventory-analysis-v1"] = Field(alias="schema")
    sources: Sources
    config: Preferences
    warnings: list[str]
    coverage: Coverage
    rows: list[Row]
    excluded: list[Exclusion]
    unusedMappings: list[str]
    views: FullViews
    comparisons: Comparisons
    changes: Changes | None = None
    inputSha256: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def unique_rows(self) -> Report:
        unique([row.id for row in self.rows])
        measured = sum(row.status == "measured" for row in self.rows)
        if (
            self.coverage.eligibleCombinations != len(self.rows)
            or self.coverage.measured != measured
            or self.coverage.unranked != len(self.rows) - measured
        ):
            raise ValueError("Report coverage mismatch")
        return self


OPTIONAL_NUMBER = TypeAdapter(NonNegative | None, config=BoundaryModel.model_config)


def optional_number(value: JsonValue) -> float | None:
    return OPTIONAL_NUMBER.validate_python(value)


def object_or_empty(value: JsonValue) -> dict[str, JsonValue]:
    return {} if value is None else JSON_OBJECT.validate_python(value)


def joined_row(
    *,
    model: str,
    thinking: Thinking,
    pool: str,
    parent_only: bool,
    mapping: Mapping | None,
    aa_by_id: dict[str, dict[str, JsonValue]],
) -> Row:
    def row(
        reason: str | None,
        *,
        joined: Mapping | None = None,
        score: float | None = None,
        cost: float | None = None,
        blended: float | None = None,
    ) -> Row:
        return Row(
            id=f"{model}:{thinking}",
            model=model,
            thinking=thinking,
            pool=pool,
            parentOnly=parent_only,
            status="unranked" if reason is not None else "measured",
            reason=reason,
            aaId=joined.aaId if joined is not None else None,
            aaSlug=joined.aaSlug if joined is not None else None,
            aaName=joined.aaName if joined is not None else None,
            mapping=joined,
            score=score,
            cost=cost,
            blendedPrice=blended,
        )

    if mapping is None:
        return row("no-reviewed-mapping")
    aa = aa_by_id.get(mapping.aaId)
    if aa is None:
        return row("mapped-aa-entry-missing")
    if aa["slug"] != mapping.aaSlug or aa["name"] != mapping.aaName:
        return row("mapping-identity-changed")
    score = optional_number(
        object_or_empty(aa.get("evaluations")).get(
            "artificial_analysis_intelligence_index"
        )
    )
    cost = optional_number(
        object_or_empty(
            object_or_empty(aa.get("artificial_analysis_intelligence_index_cost")).get(
                "cost_per_task"
            )
        ).get("total_cost")
    )
    pricing = object_or_empty(aa.get("pricing"))
    cache, input_rate, output = [
        optional_number(pricing.get(key))
        for key in (
            "price_1m_cache_hit_tokens",
            "price_1m_input_tokens",
            "price_1m_output_tokens",
        )
    ]
    blended = (
        cache * 0.7 + input_rate * 0.2 + output * 0.1
        if cache is not None and input_rate is not None and output is not None
        else None
    )
    measured = score is not None and cost is not None
    return row(
        None if measured else "missing-score-or-task-cost",
        joined=mapping,
        score=score,
        cost=cost,
        blended=blended,
    )


def comparisons(
    rows: list[Row], config: Preferences, policy: Policy | None
) -> Comparisons:
    measured = [row for row in rows if row.status == "measured"]
    by_id = {row.id: row for row in measured}
    thinking: list[Step] = []
    for model in sorted({row.model for row in measured}):
        options = sorted(
            [row for row in measured if row.model == model],
            key=lambda row: LEVELS.index(row.thinking),
        )
        thinking.extend(
            tradeoff(a.point(), b.point()) for a, b in combinations(options, 2)
        )
    crossovers: list[Crossover] = []
    realm = config.realm
    for ladder in config.ladders:
        for source, destination in zip(ladder, ladder[1:], strict=False):
            # The last effort step on this model, against the next model three
            # and two efforts below the cap. Without a realm the cap is max.
            cap = "max" if realm is None else realm.cap(source)
            if cap is None:
                continue
            top = LEVELS.index(cap)

            def inside(model: str, index: int) -> bool:
                return index >= 0 and (
                    realm is None or realm.contains(model, LEVELS[index])
                )

            if not inside(source, top - 1):
                continue
            baseline, same_max = f"{source}:{LEVELS[top - 1]}", f"{source}:{cap}"
            lower = [
                f"{destination}:{LEVELS[index]}"
                for index in (top - 3, top - 2)
                if inside(destination, index)
            ]
            candidates = [same_max, *lower]
            crossovers.append(
                Crossover(
                    baseline=baseline,
                    candidates=candidates,
                    missing=[id for id in [baseline, *candidates] if id not in by_id],
                    fromBaseline=[
                        tradeoff(by_id[baseline].point(), by_id[id].point())
                        for id in candidates
                        if id in by_id
                    ]
                    if baseline in by_id
                    else [],
                    versusSameModelMax=[
                        tradeoff(by_id[same_max].point(), by_id[id].point())
                        for id in lower
                        if id in by_id
                    ]
                    if same_max in by_id
                    else [],
                )
            )
    current: list[PolicyComparison] = []
    for entry in policy.models if policy is not None else []:
        baseline_row = by_id.get(entry.id)
        alternatives: list[Step] = []
        if baseline_row is not None:
            baseline_point = baseline_row.point()
            for row in measured:
                alternative = row.point()
                if not row.parentOnly and (
                    alternative.score > baseline_point.score
                    or (
                        alternative.score == baseline_point.score
                        and alternative.cost < baseline_point.cost
                    )
                ):
                    alternatives.append(tradeoff(baseline_point, alternative))
        current.append(
            PolicyComparison(
                id=entry.id,
                measured=baseline_row is not None,
                alternatives=alternatives,
            )
        )
    return Comparisons(thinking=thinking, crossovers=crossovers, currentPolicy=current)


def views(rows: list[Row], config: Preferences) -> FullViews:
    measured = [row.point() for row in rows if row.status == "measured"]
    blended = [
        row.point(blended=True)
        for row in rows
        if row.score is not None and row.blendedPrice is not None
    ]

    def subagents(points: list[Point]) -> list[Point]:
        return [point for point in points if not point.parent_only]

    def task_cost(points: list[Point]) -> View:
        return frontier_view(
            points,
            budgets=config.budgetsUsdPerTask,
            tolerances=config.scoreTolerances,
        )

    def token_price(points: list[Point]) -> View:
        # Task budgets are a different unit from token prices.
        return frontier_view(points, budgets=[], tolerances=config.scoreTolerances)

    pools = [
        (pool.id, [point for point in measured if point.pool == pool.id])
        for pool in config.subscriptionPools
    ]
    return FullViews.model_validate(
        {
            "global": task_cost(measured),
            "subagents": task_cost(subagents(measured)),
            "pools": [
                PoolViews(
                    pool=pool,
                    full=task_cost(points),
                    subagents=task_cost(subagents(points)),
                )
                for pool, points in pools
            ],
            "blendedTokenPrice": {
                "unit": "USD per million tokens, computed 7:2:1 cache-hit/input/output; not task cost",
                "global": token_price(blended),
                "subagents": token_price(subagents(blended)),
            },
        }
    )


def compare(report: Report, previous: Report) -> Changes:
    old, current = (
        {row.id: row for row in previous.rows},
        {row.id: row for row in report.rows},
    )
    comparable = (
        report.sources.methodologyVersion is not None
        and previous.sources.methodologyVersion == report.sources.methodologyVersion
        and previous.sources.intelligenceIndexVersion
        == report.sources.intelligenceIndexVersion
    )
    same_config = previous.config == report.config
    old_pools = {pool.pool: pool.subagents.frontier for pool in previous.views.pools}
    new_pools = {pool.pool: pool.subagents.frontier for pool in report.views.pools}
    return Changes(
        comparableMethodology=comparable,
        sameConfig=same_config,
        warning=None
        if comparable and same_config
        else "Methodology or preferences differ/are unknown; changes are descriptive, not a like-for-like performance trend.",
        added=[row.id for row in report.rows if row.id not in old],
        removed=[row.id for row in previous.rows if row.id not in current],
        changed=[
            EvidenceChange(id=row.id, before=old[row.id], after=row)
            for row in report.rows
            if row.id in old and row != old[row.id]
        ],
        frontierAdded=[
            id
            for id in report.views.subagents.frontier
            if id not in previous.views.subagents.frontier
        ],
        frontierRemoved=[
            id
            for id in previous.views.subagents.frontier
            if id not in report.views.subagents.frontier
        ],
        globalFrontierAdded=[
            id
            for id in report.views.global_view.frontier
            if id not in previous.views.global_view.frontier
        ],
        globalFrontierRemoved=[
            id
            for id in previous.views.global_view.frontier
            if id not in report.views.global_view.frontier
        ],
        poolFrontiers=[
            FrontierChange(
                pool=pool,
                added=[
                    id
                    for id in new_pools.get(pool, [])
                    if id not in old_pools.get(pool, [])
                ],
                removed=[
                    id
                    for id in old_pools.get(pool, [])
                    if id not in new_pools.get(pool, [])
                ],
            )
            for pool in sorted(old_pools.keys() | new_pools.keys())
        ],
    )


def analyze(
    *,
    inventory: Inventory,
    aa: Snapshot,
    mappings: Mappings,
    config: Preferences,
    policy: Policy | None = None,
    previous: Report | None = None,
    hashes: dict[str, str] | None = None,
) -> Report:
    inventory.require_runtime()
    pool_by_provider = {
        provider: pool
        for pool in config.subscriptionPools
        for provider in pool.providers
    }
    aa_by_id = {
        identity.id: row
        for identity, row in zip(identities(aa.data), aa.data, strict=True)
    }
    mapped = {mapping.piId: mapping for mapping in mappings.mappings}
    rows: list[Row] = []
    excluded: list[Exclusion] = []
    encountered: set[str] = set()
    for model in sorted(inventory.models, key=lambda row: row.id):
        pool = pool_by_provider.get(model.provider)
        if pool is None or (
            pool.requireSubscription and not model.billing.subscription
        ):
            excluded.append(
                Exclusion(
                    id=model.id,
                    reason="provider-outside-reviewed-hosted-pools"
                    if pool is None
                    else "not-subscription",
                )
            )
            continue
        for level in model.thinkingLevels:
            id = f"{model.id}:{level}"
            encountered.add(id)
            if config.realm is not None and not config.realm.contains(model.id, level):
                excluded.append(Exclusion(id=id, reason="outside-realm"))
                continue
            rows.append(
                joined_row(
                    model=model.id,
                    thinking=level,
                    pool=pool.id,
                    parent_only=model.id in config.parentOnlyModels,
                    mapping=mapped.get(id),
                    aa_by_id=aa_by_id,
                )
            )
    unused = sorted(mapped.keys() - encountered)
    warnings: list[str] = []
    if unused:
        warnings.append(
            "Mappings exist for unavailable, unsupported or out-of-scope combinations; review unusedMappings."
        )
    if aa.methodologyVersion is None:
        warnings.append(
            "AA patch methodology version not recorded; API major.minor alone cannot identify all methodology changes."
        )
    missing = [
        id
        for id in config.parentOnlyModels
        if not any(model.id == id for model in inventory.models)
    ]
    if missing:
        warnings.append(
            f"Parent-only identities absent from inventory; review for stale exclusions: {', '.join(missing)}"
        )
    warnings.append(
        "Name/effort mappings are reviewed hypotheses, not proof of API/subscription deployment equivalence. Unknown quota is not free capacity."
    )
    measured = sum(row.status == "measured" for row in rows)
    report = Report(
        schemaVersion=1,
        schema=SCHEMA,
        sources=Sources(
            piVersion=inventory.piVersion,
            inventoryCheckedAt=inventory.checkedAt,
            aaRetrievedAt=aa.retrievedAt,
            intelligenceIndexVersion=aa.intelligenceIndexVersion,
            methodologyVersion=aa.methodologyVersion,
        ),
        config=config,
        warnings=warnings,
        coverage=Coverage(
            inventoryModels=len(inventory.models),
            eligibleCombinations=len(rows),
            measured=measured,
            unranked=len(rows) - measured,
        ),
        rows=rows,
        excluded=excluded,
        unusedMappings=unused,
        views=views(rows, config),
        comparisons=comparisons(rows, config, policy),
        inputSha256=dict(hashes or {}),
    )
    if previous is None:
        return report
    return report.model_copy(update={"changes": compare(report, previous)})
