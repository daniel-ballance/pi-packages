"""Validated rows, frontier views and changes in a versioned analysis report."""

from typing import Literal

from pydantic import Field, model_validator

from pareto.aa_schema import validate_methodology
from pareto.boundaries import BoundaryModel, NonNegative, Timestamp, unique
from pareto.frontier import (
    ConfigurationId,
    Mapping,
    Point,
    Preferences,
    Step,
    Thinking,
    View,
)

SCHEMA = "pareto-inventory-analysis-v1"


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
