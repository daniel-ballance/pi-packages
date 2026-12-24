"""Compare efforts, current policy and earlier reports."""

from itertools import combinations

from pydantic import model_validator

from pareto.aa_schema import JSON_OBJECT
from pareto.boundaries import BoundaryModel, unique
from pareto.frontier import (
    LEVELS,
    ConfigurationId,
    Point,
    Step,
    tradeoff,
)
from pareto.report_schema import (
    Changes,
    Comparisons,
    EvidenceChange,
    FrontierChange,
    PolicyComparison,
    Report,
    Row,
)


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


def _thinking_steps(measured: list[Row]) -> list[Step]:
    by_model: dict[str, list[Row]] = {}
    for row in measured:
        by_model.setdefault(row.model, []).append(row)
    steps: list[Step] = []
    for model in sorted(by_model):
        options = sorted(by_model[model], key=lambda row: LEVELS.index(row.thinking))
        steps.extend(
            tradeoff(a.point(), b.point()) for a, b in combinations(options, 2)
        )
    return steps


def _policy_comparison(
    entry: PolicyEntry, baseline: Point | None, candidates: list[Point]
) -> PolicyComparison:
    if baseline is None:
        return PolicyComparison(id=entry.id, measured=False, alternatives=[])
    alternatives = [
        tradeoff(baseline, option)
        for option in candidates
        if not option.parent_only
        and (
            option.score > baseline.score
            or (option.score == baseline.score and option.cost < baseline.cost)
        )
    ]
    return PolicyComparison(id=entry.id, measured=True, alternatives=alternatives)


def comparisons(rows: list[Row], policy: Policy | None) -> Comparisons:
    measured = [row for row in rows if row.status == "measured"]
    candidates = [row.point() for row in measured]
    points = {point.id: point for point in candidates}
    return Comparisons(
        thinking=_thinking_steps(measured),
        currentPolicy=[
            _policy_comparison(entry, points.get(entry.id), candidates)
            for entry in policy.models
        ]
        if policy is not None
        else [],
    )


def _difference(frontier: list[str], other: list[str]) -> list[str]:
    """Keep frontier order when reporting arrivals and departures."""
    excluded = set(other)
    return [id for id in frontier if id not in excluded]


def _pool_changes(report: Report, previous: Report) -> list[FrontierChange]:
    old = {pool.pool: pool.subagents.frontier for pool in previous.views.pools}
    new = {pool.pool: pool.subagents.frontier for pool in report.views.pools}
    return [
        FrontierChange(
            pool=pool,
            added=_difference(new.get(pool, []), old.get(pool, [])),
            removed=_difference(old.get(pool, []), new.get(pool, [])),
        )
        for pool in sorted(old.keys() | new.keys())
    ]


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
    before, after = previous.views, report.views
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
        frontierAdded=_difference(after.subagents.frontier, before.subagents.frontier),
        frontierRemoved=_difference(
            before.subagents.frontier, after.subagents.frontier
        ),
        globalFrontierAdded=_difference(
            after.global_view.frontier, before.global_view.frontier
        ),
        globalFrontierRemoved=_difference(
            before.global_view.frontier, after.global_view.frontier
        ),
        poolFrontiers=_pool_changes(report, previous),
    )
