"""Deterministic offline frontier algebra; no policy edits or model calls.

The Pi/AA inventory join and versioned reports live in pareto.analysis.
"""

from dataclasses import dataclass
from math import log2
from typing import Annotated, Literal

from pydantic import AfterValidator, Field, model_validator

from pareto.boundaries import (
    BoundaryModel,
    NonBlank,
    NonNegative,
    Timestamp,
    Unique,
    unique,
)

Thinking = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]
LEVELS: tuple[Thinking, ...] = (
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)


def bare_identity(value: str) -> str:
    provider, separator, model = value.partition("/")
    if not separator or not provider.strip() or not model.strip():
        raise ValueError("Exact provider/model identity required")
    return value


def configuration_identity(value: str) -> str:
    model, separator, effort = value.rpartition(":")
    if not separator or effort not in LEVELS:
        raise ValueError("Exact model:thinking identity required")
    bare_identity(model)
    return value


ModelId = Annotated[str, AfterValidator(bare_identity)]
ConfigurationId = Annotated[str, AfterValidator(configuration_identity)]


class Pool(BoundaryModel):
    id: NonBlank
    providers: Unique[NonBlank] = Field(min_length=1)
    requireSubscription: bool = True


class EffortRule(BoundaryModel):
    match: NonBlank
    min: Thinking
    max: Thinking

    @model_validator(mode="after")
    def bounds(self) -> EffortRule:
        if LEVELS.index(self.min) > LEVELS.index(self.max):
            raise ValueError("Effort minimum is above maximum")
        return self


class Realm(BoundaryModel):
    exclude: Unique[NonBlank]
    efforts: list[EffortRule] = Field(min_length=1)

    @model_validator(mode="after")
    def valid(self) -> Realm:
        unique([rule.match for rule in self.efforts])
        return self

    def rule(self, model_id: str) -> EffortRule | None:
        if any(model_id.startswith(prefix) for prefix in self.exclude):
            return None
        return next(
            (rule for rule in self.efforts if model_id.startswith(rule.match)), None
        )

    def contains(self, model_id: str, effort: Thinking) -> bool:
        rule = self.rule(model_id)
        return rule is not None and (
            LEVELS.index(rule.min) <= LEVELS.index(effort) <= LEVELS.index(rule.max)
        )

    def cap(self, model_id: str) -> Thinking | None:
        rule = self.rule(model_id)
        return None if rule is None else rule.max


class Preferences(BoundaryModel):
    version: int = Field(ge=1, le=1)
    costMetric: Literal["costPerTask"]
    subscriptionPools: list[Pool] = Field(min_length=1)
    parentOnlyModels: Unique[ModelId]
    ladders: list[Annotated[Unique[ModelId], Field(min_length=2)]]
    scoreTolerances: Unique[NonNegative]
    budgetsUsdPerTask: Unique[NonNegative]
    realm: Realm | None = None

    @model_validator(mode="after")
    def valid(self) -> Preferences:
        unique([pool.id for pool in self.subscriptionPools])
        unique([p for pool in self.subscriptionPools for p in pool.providers])
        return self


class Mapping(BoundaryModel):
    piId: ConfigurationId
    aaId: NonBlank
    aaSlug: NonBlank
    aaName: NonBlank
    reviewedAt: Timestamp
    evidence: NonBlank
    notes: NonBlank


class Mappings(BoundaryModel):
    version: int = Field(ge=1, le=1)
    mappings: list[Mapping]

    @model_validator(mode="after")
    def valid(self) -> Mappings:
        unique([mapping.piId for mapping in self.mappings])
        return self


@dataclass(frozen=True)
class Point:
    id: str
    score: float
    cost: float
    pool: str = ""
    parent_only: bool = False


Relation = Literal["destination-dominates", "source-dominates", "tie", "tradeoff"]


class Step(BoundaryModel):
    from_id: str = Field(alias="from")
    to: str
    intelligenceGain: float = Field(allow_inf_nan=False)
    additionalCost: float = Field(allow_inf_nan=False)
    costMultiplier: float | None = Field(allow_inf_nan=False)
    costIncreasePercent: float | None = Field(allow_inf_nan=False)
    additionalCostPerPoint: float | None = Field(allow_inf_nan=False)
    pointsPerCostDoubling: float | None = Field(allow_inf_nan=False)
    relation: Relation


class Dominators(BoundaryModel):
    id: str
    dominators: list[str]


class Tolerance(BoundaryModel):
    tolerance: float
    cheapestIds: list[str]


class Budget(BoundaryModel):
    budget: float
    bestScore: float | None
    tolerances: list[Tolerance]


class View(BoundaryModel):
    frontier: list[str]
    dominance: list[Dominators]
    adjacent: list[Step]
    budgetChoices: list[Budget]


def dominates(a: Point, b: Point) -> bool:
    return (
        a.score >= b.score
        and a.cost <= b.cost
        and (a.score > b.score or a.cost < b.cost)
    )


def tradeoff(a: Point, b: Point) -> Step:
    gain, cost = b.score - a.score, b.cost - a.cost
    multiplier = b.cost / a.cost if a.cost > 0 else None
    increasing = gain > 0 and cost > 0
    relation: Relation
    if dominates(b, a):
        relation = "destination-dominates"
    elif dominates(a, b):
        relation = "source-dominates"
    elif a.score == b.score and a.cost == b.cost:
        relation = "tie"
    else:
        relation = "tradeoff"
    return Step.model_validate(
        {
            "from": a.id,
            "to": b.id,
            "intelligenceGain": gain,
            "additionalCost": cost,
            "costMultiplier": multiplier,
            "costIncreasePercent": (multiplier - 1) * 100
            if multiplier is not None
            else None,
            "additionalCostPerPoint": cost / gain if increasing else None,
            "pointsPerCostDoubling": gain / log2(multiplier)
            if increasing and multiplier is not None
            else None,
            "relation": relation,
        }
    )


def frontier_view(
    rows: list[Point], *, budgets: list[float], tolerances: list[float]
) -> View:
    ordered = sorted(rows, key=lambda row: (row.cost, -row.score, row.id))
    dominance = [
        Dominators(id=b.id, dominators=[a.id for a in ordered if dominates(a, b)])
        for b in ordered
    ]
    frontier = [
        row for row, d in zip(ordered, dominance, strict=True) if not d.dominators
    ]
    choices: list[Budget] = []
    for budget in sorted(budgets):
        affordable = [row for row in ordered if row.cost <= budget]
        best = max((row.score for row in affordable), default=None)
        within: list[Tolerance] = []
        for tolerance in sorted(tolerances):
            accepted = [
                row
                for row in affordable
                if best is not None and row.score >= best - tolerance
            ]
            cheapest = accepted[0].cost if accepted else None
            within.append(
                Tolerance(
                    tolerance=tolerance,
                    cheapestIds=[row.id for row in accepted if row.cost == cheapest],
                )
            )
        choices.append(Budget(budget=budget, bestScore=best, tolerances=within))
    return View(
        frontier=[row.id for row in frontier],
        dominance=dominance,
        adjacent=[tradeoff(a, b) for a, b in zip(frontier, frontier[1:], strict=False)],
        budgetChoices=choices,
    )
