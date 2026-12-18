"""Full inventory/AA/mapping analysis invariants on a synthetic fixture."""

from pathlib import Path

from pydantic import JsonValue

from pareto.aa import JSON_OBJECT
from pareto.analysis import (
    Report,
)
from pareto.report import markdown
from tests.analysis_inputs import (
    array,
    assert_same_json,
    fixture,
    json_strings,
    obj,
)


def test_full_synthetic_report_matches_frozen_baseline() -> None:
    path = Path(__file__).parent / "fixtures/report-v1.json"
    expected = Report.model_validate_json(path.read_bytes())
    assert_same_json(
        JSON_OBJECT.validate_json(fixture().run().model_dump_json(by_alias=True)),
        JSON_OBJECT.validate_json(path.read_bytes()),
    )
    compared = fixture().run(previous=expected)
    assert compared.changes is not None
    assert compared.changes.comparableMethodology and compared.changes.sameConfig
    assert (
        compared.changes.changed
        == compared.changes.added
        == compared.changes.removed
        == []
    )


def test_report_without_realm_is_unfiltered() -> None:
    report = fixture().run()
    assert report.config.realm is None
    assert "outside-realm" not in {row.reason for row in report.excluded}
    assert report.coverage.eligibleCombinations == 7
    assert "one/small:max" in report.views.subagents.frontier
    assert "one/large:medium" in report.views.global_view.frontier


def test_analyze_keeps_only_configurations_inside_the_realm() -> None:
    source = fixture()
    array(source.inventory["models"]).append(
        {
            "id": "one/extra",
            "provider": "one",
            "model": "extra",
            "thinkingLevels": ["low", "high"],
            "billing": {"subscription": True},
        }
    )
    array(source.mappings["mappings"]).append(
        {
            "piId": "one/missing:high",
            "aaId": "missing",
            "aaSlug": "missing",
            "aaName": "Missing",
            "reviewedAt": "2026-09-27",
            "evidence": "https://example.test/methodology",
            "notes": "Synthetic mapping for a configuration the inventory does not offer.",
        }
    )
    source.config["realm"] = {
        "exclude": ["one/extra"],
        "efforts": [
            {"match": "one/large", "min": "high", "max": "high"},
            {"match": "one/", "min": "low", "max": "high"},
        ],
    }
    report = source.run(
        policy={"models": [{"id": "one/small:low"}, {"id": "one/small:max"}]}
    )
    outside = {row.id for row in report.excluded if row.reason == "outside-realm"}
    assert outside == {
        "one/extra:low",
        "one/extra:high",
        "one/large:medium",
        "one/small:xhigh",
        "one/small:max",
        "two/backup:high",
    }
    assert outside.isdisjoint({row.id for row in report.rows})
    assert [
        (row.id, row.reason) for row in report.excluded if row.reason != "outside-realm"
    ] == [
        ("local/model", "provider-outside-reviewed-hosted-pools"),
        ("one/api-only", "not-subscription"),
    ]
    assert report.coverage.eligibleCombinations == 3
    assert report.unusedMappings == ["one/missing:high"]
    large = next(row for row in report.rows if row.id == "one/large:high")
    assert large.parentOnly
    frontiers = [
        report.views.global_view.frontier,
        report.views.subagents.frontier,
        report.views.blendedTokenPrice.global_view.frontier,
        report.views.blendedTokenPrice.subagents.frontier,
        *[pool.full.frontier for pool in report.views.pools],
        *[pool.subagents.frontier for pool in report.views.pools],
    ]
    assert "one/large:high" in report.views.global_view.frontier
    assert "one/large:high" not in report.views.subagents.frontier
    assert "one/large:high" not in report.views.pools[0].subagents.frontier
    for frontier in frontiers:
        assert outside.isdisjoint(frontier)
    thinking = {step.from_id for step in report.comparisons.thinking} | {
        step.to for step in report.comparisons.thinking
    }
    assert outside.isdisjoint(thinking)
    assert {step.to for step in report.comparisons.currentPolicy[0].alternatives} == {
        "one/small:high"
    }
    assert not report.comparisons.currentPolicy[1].measured
    assert report.comparisons.currentPolicy[1].alternatives == []
    text = markdown(report)
    for configuration in sorted(outside):
        assert f"- {configuration}: outside-realm" in text


def test_independent_pools_and_constraint_recomputation() -> None:
    report = fixture().run()
    assert report.coverage.measured == 7
    assert "two/backup:high" not in report.views.global_view.frontier
    assert report.views.pools[1].subagents.frontier == ["two/backup:high"]
    assert "one/small:max" not in report.views.global_view.frontier
    assert "one/small:max" in report.views.subagents.frontier
    assert [(r.id, r.reason) for r in report.excluded] == [
        ("local/model", "provider-outside-reviewed-hosted-pools"),
        ("one/api-only", "not-subscription"),
    ]
    assert report.coverage.eligibleCombinations == 7


def test_pool_with_require_subscription_false_allows_non_subscription_models() -> None:
    source = fixture()
    array(source.inventory["models"]).append(
        {
            "id": "acp/model",
            "provider": "acp",
            "model": "model",
            "thinkingLevels": ["high"],
            "billing": {"subscription": False},
        }
    )
    array(source.config["subscriptionPools"]).append(
        {"id": "acp-pool", "providers": ["acp"], "requireSubscription": False}
    )
    report = source.run()
    assert any(
        row.id == "acp/model:high" and row.pool == "acp-pool" for row in report.rows
    )
    assert [(r.id, r.reason) for r in report.excluded] == [
        ("local/model", "provider-outside-reviewed-hosted-pools"),
        ("one/api-only", "not-subscription"),
    ]


def test_all_effort_pairs_and_ladder_crossovers() -> None:
    report = fixture().run()
    assert len(report.comparisons.thinking) == 7
    crossover = report.comparisons.crossovers[0]
    assert len(crossover.fromBaseline) == 3
    assert crossover.versusSameModelMax[0].relation == "destination-dominates"
    assert crossover.versusSameModelMax[0].additionalCostPerPoint is None
    assert crossover.versusSameModelMax[1].to == "one/large:high"


def realm_run(
    *efforts: tuple[str, str, str], exclude: list[str] | None = None
) -> Report:
    source = fixture()
    rules: list[JsonValue] = [
        {"match": match, "min": low, "max": high} for match, low, high in efforts
    ]
    source.config["realm"] = {"exclude": json_strings(exclude or []), "efforts": rules}
    return source.run()


def test_crossovers_compare_the_last_effort_step_inside_the_realm() -> None:
    report = realm_run(("one/small", "low", "xhigh"), ("one/", "low", "high"))
    crossover = report.comparisons.crossovers[0]
    assert crossover.baseline == "one/small:high"
    assert crossover.candidates == [
        "one/small:xhigh",
        "one/large:low",
        "one/large:medium",
    ]
    assert crossover.missing == ["one/large:low"]
    assert [step.to for step in crossover.fromBaseline] == [
        "one/small:xhigh",
        "one/large:medium",
    ]
    assert [(step.from_id, step.to) for step in crossover.versusSameModelMax] == [
        ("one/small:xhigh", "one/large:medium")
    ]


def test_crossovers_omit_candidates_and_sources_outside_the_realm() -> None:
    floor = realm_run(("one/small", "low", "xhigh"), ("one/", "medium", "high"))
    assert floor.comparisons.crossovers[0].candidates == [
        "one/small:xhigh",
        "one/large:medium",
    ]
    assert floor.comparisons.crossovers[0].missing == []
    excluded = realm_run(("one/", "low", "high"), exclude=["one/small"])
    assert excluded.comparisons.crossovers == []
    single = realm_run(("one/small", "high", "high"), ("one/", "low", "high"))
    assert single.comparisons.crossovers == []


def test_null_cost_score_and_secondary_price_independent_coverage() -> None:
    input = fixture()
    input.data(0)["artificial_analysis_intelligence_index_cost"] = None
    obj(input.data(1)["evaluations"])["artificial_analysis_intelligence_index"] = None
    obj(input.data(2)["pricing"])["price_1m_cache_hit_tokens"] = None
    report = input.run()
    by_id = {row.id: row for row in report.rows}
    assert report.coverage.measured == 5
    assert by_id["one/small:low"].reason == "missing-score-or-task-cost"
    assert by_id["one/small:xhigh"].blendedPrice is None
    assert any(
        r.id == "one/small:low"
        for r in report.views.blendedTokenPrice.global_view.dominance
    )
    assert not any(
        r.id == "one/small:high"
        for r in report.views.blendedTokenPrice.global_view.dominance
    )
    assert report.views.blendedTokenPrice.global_view.budgetChoices == []


def test_mapping_gaps_missing_entries_and_identity_changes_do_not_guess() -> None:
    input = fixture()
    array(input.mappings["mappings"]).pop(0)
    input.data(1)["name"] = "different effort"
    input.aa["data"] = [row for row in array(input.aa["data"]) if obj(row)["id"] != "2"]
    input.model(0)["thinkingLevels"] = ["low", "high", "xhigh"]
    report = input.run()
    by_id = {row.id: row for row in report.rows}
    assert by_id["one/small:low"].reason == "no-reviewed-mapping"
    assert by_id["one/small:high"].reason == "mapping-identity-changed"
    assert by_id["one/small:xhigh"].reason == "mapped-aa-entry-missing"
    assert report.unusedMappings == ["one/small:max"]
    assert "one/small:max" in report.comparisons.crossovers[0].missing


def test_budgets_and_tolerances() -> None:
    choices = fixture().run().views.subagents.budgetChoices
    assert choices[0].bestScore is None
    assert choices[0].tolerances[0].cheapestIds == []
    assert choices[2].tolerances[0].cheapestIds == ["one/small:max"]
    assert choices[2].tolerances[1].cheapestIds == ["one/small:xhigh"]


def test_previous_report_drift_evidence_snapshot_and_roundtrip() -> None:
    input = fixture()
    previous = input.run()
    same = input.run(previous=previous)
    assert same.changes is not None
    assert same.changes.comparableMethodology
    assert same.changes.changed == []
    input.aa["methodologyVersion"] = "v4.3.3"
    obj(input.data(0)["evaluations"])["artificial_analysis_intelligence_index"] = 11
    input.config["parentOnlyModels"] = []
    changed = input.run(previous=previous)
    assert previous.config.parentOnlyModels == ["one/large"]
    assert changed.changes is not None
    assert not changed.changes.comparableMethodology
    assert not changed.changes.sameConfig
    assert any(row.id == "one/small:low" for row in changed.changes.changed)
    assert "descriptive" in (changed.changes.warning or "")
    assert Report.model_validate_json(changed.model_dump_json(by_alias=True)) == changed


def test_deterministic_policy_all_alternatives_and_markdown() -> None:
    input = fixture()
    policy: dict[str, JsonValue] = {
        "models": [{"id": "one/small:xhigh"}, {"id": "absent/model:high"}]
    }
    a, b = input.run(policy=policy), input.run(policy=policy)
    assert a == b
    assert [row.to for row in a.comparisons.currentPolicy[0].alternatives] == [
        "one/small:max"
    ]
    assert not a.comparisons.currentPolicy[1].measured
    for phrase in (
        "Pool backup",
        "Source: [Artificial Analysis]",
        "not a policy proposal",
        "within-model thinking",
        "Current-policy alternatives",
        "7:2:1",
        "USD/task",
    ):
        assert phrase in markdown(a)
    # Removing the parent reservation yields every higher-quality measured option,
    # not only the next effort or frontier point.
    input.config["parentOnlyModels"] = []
    assert {
        row.to
        for row in input.run(policy=policy).comparisons.currentPolicy[0].alternatives
    } == {"one/small:max", "one/large:medium", "one/large:high"}
