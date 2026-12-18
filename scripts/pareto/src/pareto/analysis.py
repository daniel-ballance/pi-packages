"""Complete offline Pi/AA/reviewed-mapping join.

Intelligence/task-cost only; no inferred identities, roles or policy application.
"""

from pydantic import JsonValue, TypeAdapter

from pareto.aa_schema import JSON_OBJECT, Snapshot, identities
from pareto.boundaries import BoundaryModel, NonNegative
from pareto.comparisons import (
    Policy,
    PolicyEntry,
    compare,
    comparisons,
    policy_projection,
)
from pareto.frontier import (
    Mapping,
    Mappings,
    Point,
    Preferences,
    Thinking,
    View,
    frontier_view,
)
from pareto.inventory import Inventory
from pareto.report_schema import (
    SCHEMA,
    BlendedViews,
    Changes,
    Comparisons,
    Coverage,
    Crossover,
    EvidenceChange,
    Exclusion,
    FrontierChange,
    FullViews,
    PolicyComparison,
    PoolViews,
    Report,
    Row,
    Sources,
)

__all__ = [
    "OPTIONAL_NUMBER",
    "SCHEMA",
    "BlendedViews",
    "Changes",
    "Comparisons",
    "Coverage",
    "Crossover",
    "EvidenceChange",
    "Exclusion",
    "FrontierChange",
    "FullViews",
    "Policy",
    "PolicyComparison",
    "PolicyEntry",
    "PoolViews",
    "Report",
    "Row",
    "Sources",
    "analyze",
    "compare",
    "comparisons",
    "joined_row",
    "object_or_empty",
    "optional_number",
    "policy_projection",
    "views",
]


OPTIONAL_NUMBER = TypeAdapter(NonNegative | None, config=BoundaryModel.model_config)


def optional_number(value: JsonValue) -> float | None:
    return OPTIONAL_NUMBER.validate_python(value)


def object_or_empty(value: JsonValue) -> dict[str, JsonValue]:
    return {} if value is None else JSON_OBJECT.validate_python(value)


def _task_cost(aa: dict[str, JsonValue]) -> float | None:
    costs = object_or_empty(aa.get("artificial_analysis_intelligence_index_cost"))
    task = object_or_empty(costs.get("cost_per_task"))
    return optional_number(task.get("total_cost"))


def _blended_price(pricing: dict[str, JsonValue]) -> float | None:
    cache = optional_number(pricing.get("price_1m_cache_hit_tokens"))
    input_rate = optional_number(pricing.get("price_1m_input_tokens"))
    output = optional_number(pricing.get("price_1m_output_tokens"))
    if cache is None or input_rate is None or output is None:
        return None
    return cache * 0.7 + input_rate * 0.2 + output * 0.1


def joined_row(
    *,
    model: str,
    thinking: Thinking,
    pool: str,
    parent_only: bool,
    mapping: Mapping | None,
    aa_by_id: dict[str, dict[str, JsonValue]],
) -> Row:
    """Only attach evidence after the reviewed AA identity matches in full."""
    joined = None
    score = cost = blended = None
    if mapping is None:
        reason = "no-reviewed-mapping"
    elif (aa := aa_by_id.get(mapping.aaId)) is None:
        reason = "mapped-aa-entry-missing"
    elif aa["slug"] != mapping.aaSlug or aa["name"] != mapping.aaName:
        reason = "mapping-identity-changed"
    else:
        joined = mapping
        evaluations = object_or_empty(aa.get("evaluations"))
        score = optional_number(
            evaluations.get("artificial_analysis_intelligence_index")
        )
        cost = _task_cost(aa)
        blended = _blended_price(object_or_empty(aa.get("pricing")))
        measured = score is not None and cost is not None
        reason = None if measured else "missing-score-or-task-cost"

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
        """Omit task budgets because token prices use a different unit."""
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


def _join_inventory(
    inventory: Inventory, aa: Snapshot, mappings: Mappings, config: Preferences
) -> tuple[list[Row], list[Exclusion], list[str]]:
    """A level offered by Pi still uses its mapping if the realm excludes it."""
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
    return rows, excluded, sorted(mapped.keys() - encountered)


def _warnings(
    inventory: Inventory, aa: Snapshot, config: Preferences, unused: list[str]
) -> list[str]:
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
    return warnings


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
    rows, excluded, unused = _join_inventory(inventory, aa, mappings, config)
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
        warnings=_warnings(inventory, aa, config, unused),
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
