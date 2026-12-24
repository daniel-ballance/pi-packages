"""Offline frontier, mapping, and preferences contracts."""

from itertools import permutations
from pathlib import Path

import pytest
from pydantic import ValidationError

from pareto.frontier import (
    Mapping,
    Mappings,
    Point,
    Pool,
    Preferences,
    View,
    configuration_identity,
    dominates,
    frontier_view,
    tradeoff,
)


def preferences() -> Preferences:
    return Preferences(
        version=1,
        costMetric="costPerTask",
        subscriptionPools=[
            Pool(id="primary", providers=["one"]),
            Pool(id="backup", providers=["two"]),
        ],
        parentOnlyModels=["one/large"],
        scoreTolerances=[0.0, 1.0, 2.0],
        budgetsUsdPerTask=[0.001, 0.04, 0.08, 1.0],
    )


def computed(rows: list[Point]) -> View:
    config = preferences()
    return frontier_view(
        rows, budgets=config.budgetsUsdPerTask, tolerances=config.scoreTolerances
    )


def points() -> list[Point]:
    return [
        Point("one/small:low", 10, 0.01, "primary"),
        Point("one/small:high", 20, 0.02, "primary"),
        Point("one/small:xhigh", 25, 0.04, "primary"),
        Point("one/small:max", 26, 0.08, "primary"),
        Point("one/large:medium", 30, 0.06, "primary", True),
        Point("one/large:high", 31, 0.09, "primary", True),
        Point("two/backup:high", 24, 0.2, "backup"),
    ]


def test_ties_zero_cost_and_unrounded_scores() -> None:
    rows = [Point("a", 1, 0), Point("b", 1, 0), Point("c", 1.00001, 1)]
    view = computed(rows)
    assert view.frontier == ["a", "b", "c"]
    assert view.adjacent[0].costMultiplier is None
    assert view.adjacent[0].additionalCostPerPoint is None
    assert view.adjacent[1].pointsPerCostDoubling is None
    assert not dominates(rows[0], rows[1])
    assert tradeoff(rows[0], rows[1]).relation == "tie"


@pytest.mark.parametrize(
    ("a", "b", "relation"),
    [
        (Point("a", 10, 1), Point("b", 12, 2), "tradeoff"),
        (Point("a", 10, 1), Point("b", 12, 0.5), "destination-dominates"),
        (Point("a", 12, 0.5), Point("b", 10, 1), "source-dominates"),
        (Point("a", 10, 1), Point("b", 10, 1), "tie"),
        (Point("a", 10, 1), Point("b", 12, 1), "destination-dominates"),
        (Point("a", 12, 2), Point("b", 10, 1), "tradeoff"),
        (Point("a", 10, 1), Point("b", 10, 0), "destination-dominates"),
    ],
)
def test_relations_and_undefined_ratios(a: Point, b: Point, relation: str) -> None:
    result = tradeoff(a, b)
    assert result.relation == relation
    assert result.intelligenceGain == b.score - a.score
    assert result.additionalCost == b.cost - a.cost
    if relation != "tradeoff" or b.cost < a.cost:
        assert result.additionalCostPerPoint is None
        assert result.pointsPerCostDoubling is None


def test_absolute_relative_and_marginal_returns() -> None:
    result = tradeoff(Point("a", 10, 1), Point("b", 12, 2))
    assert result.intelligenceGain == 2
    assert result.additionalCost == 1
    assert result.costMultiplier == 2
    assert result.costIncreasePercent == 100
    assert result.additionalCostPerPoint == 0.5
    assert result.pointsPerCostDoubling == 2
    assert tradeoff(Point("a", 1, 0), Point("b", 2, 1)).costIncreasePercent is None


def test_budget_tolerances_and_equal_cost_alternatives() -> None:
    subagents = [row for row in points() if not row.parent_only]
    choices = computed(subagents).budgetChoices
    assert choices[0].bestScore is None
    assert choices[0].tolerances[0].cheapestIds == []
    assert choices[2].tolerances[0].cheapestIds == ["one/small:max"]
    assert choices[2].tolerances[1].cheapestIds == ["one/small:xhigh"]
    ties = computed([Point("a", 1, 0.01), Point("b", 1, 0.01)])
    assert ties.budgetChoices[1].tolerances[0].cheapestIds == ["a", "b"]
    assert computed([]).frontier == []


def test_full_precision_and_frontier_invariants_all_orders() -> None:
    rows = [
        Point("cheap", 10, 0.12345678901),
        Point("weaker", 10, 0.12345678902),
        Point("stronger", 10.0000001, 0.12345678903),
        Point("dominated", 9, 0.2),
    ]
    expected = computed(rows)
    assert expected.frontier == ["cheap", "stronger"]
    for order in permutations(rows):
        view = computed(list(order))
        assert view == expected
        frontier = [row for row in rows if row.id in view.frontier]
        assert not any(dominates(a, b) for a in frontier for b in frontier)
        assert all(
            any(dominates(a, b) for a in frontier) for b in rows if b not in frontier
        )


@pytest.mark.parametrize(
    "identity", ["model", "one/model", "one/model:bogus", "one/:high", "/model:high"]
)
def test_exact_configuration_identity(identity: str) -> None:
    with pytest.raises(ValueError):
        configuration_identity(identity)


def test_reviewed_mapping_contract() -> None:
    mapping = Mapping(
        piId="one/small:high",
        aaId="aa-1",
        aaSlug="small-high",
        aaName="Small (High)",
        reviewedAt="2026-09-27",
        evidence="https://example.test/methodology",
        notes="Deployment equivalence unverified",
    )
    assert Mappings(version=1, mappings=[mapping]).mappings == [mapping]
    assert Mappings(version=1, mappings=[]).mappings == []
    with pytest.raises(ValidationError):
        Mappings(version=1, mappings=[mapping, mapping])
    for field, value in [
        ("reviewedAt", "not a date"),
        ("notes", " "),
        ("piId", "one/small:unknown"),
    ]:
        changed = mapping.model_dump()
        changed[field] = value
        with pytest.raises(ValidationError):
            Mapping.model_validate(changed)
    value_without_notes = mapping.model_dump()
    del value_without_notes["notes"]
    with pytest.raises(ValidationError):
        Mapping.model_validate(value_without_notes)


def test_preferences_reject_ambiguous_or_invalid_values() -> None:
    base = preferences()
    invalid = [
        {"version": 2},
        {"version": True},
        {"costMetric": "tokenPrice"},
        {"autoApply": True},
        {"subscriptionPools": []},
        {
            "subscriptionPools": [
                {"id": "primary", "providers": ["one"]},
                {"id": "backup", "providers": ["one"]},
            ]
        },
        {
            "subscriptionPools": [
                {"id": "primary", "providers": ["one"]},
                {"id": "primary", "providers": ["two"]},
            ]
        },
        {"subscriptionPools": [{"id": " ", "providers": ["one"]}]},
        {"subscriptionPools": [{"id": "primary", "providers": [" "]}]},
        {"subscriptionPools": [{"id": "primary", "providers": ["one", "one"]}]},
        {
            "subscriptionPools": [
                {"id": "primary", "providers": ["one"], "requireSubscription": 0}
            ]
        },
        {"parentOnlyModels": ["no-provider"]},
        {"parentOnlyModels": ["one/model", "one/model"]},
        {"ladders": [["one/model", "one/other"]]},
        {"realm": None},
        {"scoreTolerances": [-1.0]},
        {"scoreTolerances": [float("nan")]},
        {"budgetsUsdPerTask": [1.0, 1.0]},
        {"budgetsUsdPerTask": [True]},
    ]
    for change in invalid:
        value = base.model_dump()
        value.update(change)
        with pytest.raises(ValidationError):
            Preferences.model_validate(value)


def test_migrated_preferences_are_valid_and_not_policy() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    config = Preferences.model_validate_json(
        (repo_root / ".pi/skills/pareto/model-selection.json").read_bytes()
    )
    assert "openai/gpt-6-astra" in config.parentOnlyModels
    assert "google-ai-ultra/gemini-4-carbon" in config.parentOnlyModels
    assert "openai/gpt-6.2-astra" not in config.parentOnlyModels
    assert "claude/claude-fable-5-2" not in config.parentOnlyModels
    assert [pool.id for pool in config.subscriptionPools] == [
        "chatgpt",
        "grok",
        "claude",
        "google-ai-ultra",
    ]
    assert config.subscriptionPools[2].providers == ["claude"]
    assert config.subscriptionPools[2].requireSubscription is True
    assert config.subscriptionPools[3].providers == ["google-ai-ultra"]
    assert config.subscriptionPools[3].requireSubscription is True
    assert not (repo_root / ".pi/skills/pareto/subagents.json").exists()
