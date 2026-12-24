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
    obj,
)


def test_full_synthetic_report_matches_frozen_baseline() -> None:
    path = Path(__file__).parent / "fixtures/report-v2.json"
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


def test_all_effort_pairs_within_each_model() -> None:
    report = fixture().run()
    assert len(report.comparisons.thinking) == 7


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
