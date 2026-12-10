"""Full inventory/AA/mapping analysis invariants on a synthetic fixture."""

import json
from dataclasses import dataclass
from pathlib import Path

import pytest
from pydantic import JsonValue

from pareto.aa import JSON_OBJECT, Snapshot
from pareto.analysis import (
    Policy,
    Report,
    Row,
    analyze,
    object_or_empty,
    policy_projection,
)
from pareto.cli import main
from pareto.frontier import Mappings, Preferences
from pareto.inventory import Inventory
from pareto.report import markdown

STAMP = "2026-09-27T00:00:00Z"


def obj(value: JsonValue) -> dict[str, JsonValue]:
    assert isinstance(value, dict)
    return value


def array(value: JsonValue) -> list[JsonValue]:
    assert isinstance(value, list)
    return value


@dataclass
class Inputs:
    inventory: dict[str, JsonValue]
    aa: dict[str, JsonValue]
    mappings: dict[str, JsonValue]
    config: dict[str, JsonValue]

    def run(
        self,
        *,
        previous: Report | None = None,
        policy: dict[str, JsonValue] | None = None,
    ) -> Report:
        return analyze(
            inventory=Inventory.model_validate(self.inventory),
            aa=Snapshot.model_validate(self.aa),
            mappings=Mappings.model_validate(self.mappings),
            config=Preferences.model_validate(self.config),
            previous=previous,
            policy=Policy.model_validate(policy) if policy is not None else None,
        )

    def data(self, index: int) -> dict[str, JsonValue]:
        return obj(array(self.aa["data"])[index])

    def model(self, index: int) -> dict[str, JsonValue]:
        return obj(array(self.inventory["models"])[index])

    def mapping(self, index: int) -> dict[str, JsonValue]:
        return obj(array(self.mappings["mappings"])[index])


def json_strings(values: list[str]) -> list[JsonValue]:
    return [value for value in values]


def fixture() -> Inputs:
    definitions = [
        ("one/small", ["low", "high", "xhigh", "max"], True),
        ("one/large", ["medium", "high"], True),
        ("two/backup", ["high"], True),
        ("one/api-only", ["high"], False),
        ("local/model", ["high"], True),
    ]
    models: list[JsonValue] = [
        {
            "id": id,
            "provider": id.split("/")[0],
            "model": id.split("/")[1],
            "thinkingLevels": json_strings(levels),
            "billing": {"subscription": subscription},
        }
        for id, levels, subscription in definitions
    ]
    inventory: dict[str, JsonValue] = {
        "schemaVersion": 1,
        "complete": True,
        "runtimeVerified": True,
        "piVersion": "test-1",
        "targetPiVersion": "test-1",
        "checkedAt": STAMP,
        "models": models,
    }
    measurements = [
        ("one/small:low", 10, 0.01),
        ("one/small:high", 20, 0.02),
        ("one/small:xhigh", 25, 0.04),
        ("one/small:max", 26, 0.08),
        ("one/large:medium", 30, 0.06),
        ("one/large:high", 31, 0.09),
        ("two/backup:high", 24, 0.2),
    ]
    data: list[JsonValue] = [
        {
            "id": str(i),
            "slug": f"model-{i}",
            "name": id,
            "evaluations": {"artificial_analysis_intelligence_index": score},
            "artificial_analysis_intelligence_index_cost": {
                "cost_per_task": {"total_cost": cost}
            },
            "pricing": {
                "price_1m_input_tokens": 1,
                "price_1m_output_tokens": 2,
                "price_1m_cache_hit_tokens": 0.1,
            },
        }
        for i, (id, score, cost) in enumerate(measurements)
    ]
    aa: dict[str, JsonValue] = {
        "schemaVersion": 1,
        "complete": True,
        "tier": "free",
        "intelligenceIndexVersion": 4.3,
        "methodologyVersion": "v4.3.2",
        "retrievedAt": STAMP,
        "data": data,
    }
    mappings: dict[str, JsonValue] = {
        "version": 1,
        "mappings": [
            {
                "piId": obj(row)["name"],
                "aaId": obj(row)["id"],
                "aaSlug": obj(row)["slug"],
                "aaName": obj(row)["name"],
                "reviewedAt": "2026-09-27",
                "evidence": "https://example.test/methodology",
                "notes": "Synthetic matched-effort fixture; not a deployment assertion.",
            }
            for row in data
        ],
    }
    config: dict[str, JsonValue] = {
        "version": 1,
        "costMetric": "costPerTask",
        "subscriptionPools": [
            {"id": "primary", "providers": ["one"]},
            {"id": "backup", "providers": ["two"]},
        ],
        "parentOnlyModels": ["one/large"],
        "ladders": [["one/small", "one/large"]],
        "scoreTolerances": [0, 1, 2],
        "budgetsUsdPerTask": [0.001, 0.04, 0.08, 1],
    }
    return Inputs(inventory, aa, mappings, config)


def assert_same_json(actual: JsonValue, expected: JsonValue) -> None:
    if isinstance(expected, dict):
        assert isinstance(actual, dict)
        assert actual.keys() == expected.keys()
        for key, value in expected.items():
            assert_same_json(actual[key], value)
    elif isinstance(expected, list):
        assert isinstance(actual, list)
        assert len(actual) == len(expected)
        for a, b in zip(actual, expected, strict=True):
            assert_same_json(a, b)
    elif isinstance(expected, float):
        assert isinstance(actual, (int, float)) and not isinstance(actual, bool)
        assert actual == pytest.approx(expected, rel=1e-12, abs=1e-15)
    else:
        assert actual == expected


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


@pytest.mark.parametrize(
    ("document", "field", "value"),
    [
        ("inventory", "piVersion", "other"),
        ("inventory", "runtimeVerified", False),
        ("inventory", "complete", False),
        ("inventory", "schemaVersion", True),
        ("inventory", "checkedAt", "not a date"),
        ("aa", "complete", False),
        ("aa", "retrievedAt", "not a date"),
        ("aa", "schemaVersion", True),
        ("aa", "methodologyVersion", "v5.0.1"),
        ("aa", "intelligenceIndexVersion", float("inf")),
        ("config", "autoApply", True),
    ],
)
def test_invalid_documents_fail_closed(
    document: str, field: str, value: JsonValue
) -> None:
    input = fixture()
    documents = {"inventory": input.inventory, "aa": input.aa, "config": input.config}
    documents[document][field] = value
    with pytest.raises(ValueError):
        input.run()


@pytest.mark.parametrize(
    "case",
    [
        "pool",
        "mapping",
        "notes",
        "aa-id",
        "aa-slug",
        "model",
        "thinking",
        "subscription",
        "identity",
    ],
)
def test_ambiguous_invalid_or_missing_input(case: str) -> None:
    input = fixture()
    if case == "pool":
        array(obj(array(input.config["subscriptionPools"])[1])["providers"]).append(
            "one"
        )
    elif case == "mapping":
        array(input.mappings["mappings"]).append(input.mapping(0))
    elif case == "notes":
        del input.mapping(0)["notes"]
    elif case == "aa-id":
        array(input.aa["data"]).append(input.data(0))
    elif case == "aa-slug":
        input.data(1)["slug"] = input.data(0)["slug"]
    elif case == "model":
        array(input.inventory["models"]).append(input.model(0))
    elif case == "thinking":
        input.model(0)["thinkingLevels"] = ["high", "high"]
    elif case == "subscription":
        obj(input.model(0)["billing"])["subscription"] = 1
    else:
        input.model(0)["provider"] = "different"
    with pytest.raises(ValueError):
        input.run()


@pytest.mark.parametrize("value", ["30", -1, True, float("inf"), float("nan"), {}, []])
@pytest.mark.parametrize("metric", ["score", "cost", "cache", "input", "output"])
def test_consumed_metrics_finite_nonnegative_and_never_coerced(
    metric: str, value: JsonValue
) -> None:
    input = fixture()
    row = input.data(0)
    if metric == "score":
        obj(row["evaluations"])["artificial_analysis_intelligence_index"] = value
    elif metric == "cost":
        obj(obj(row["artificial_analysis_intelligence_index_cost"])["cost_per_task"])[
            "total_cost"
        ] = value
    else:
        key = {
            "cache": "price_1m_cache_hit_tokens",
            "input": "price_1m_input_tokens",
            "output": "price_1m_output_tokens",
        }[metric]
        obj(row["pricing"])[key] = value
    with pytest.raises(ValueError):
        input.run()


@pytest.mark.parametrize(
    "field", ["evaluations", "artificial_analysis_intelligence_index_cost", "pricing"]
)
def test_absent_metrics_unknown_not_zero(field: str) -> None:
    input = fixture()
    del input.data(0)[field]
    report = input.run()
    row = next(row for row in report.rows if row.id == "one/small:low")
    assert (
        (row.blendedPrice is None) if field == "pricing" else (row.status == "unranked")
    )


def test_zero_ties_precision_and_unknown_methodology() -> None:
    input = fixture()
    for i in (0, 1):
        obj(input.data(i)["evaluations"])["artificial_analysis_intelligence_index"] = 10
        obj(
            obj(input.data(i)["artificial_analysis_intelligence_index_cost"])[
                "cost_per_task"
            ]
        )["total_cost"] = 0
    obj(input.data(2)["evaluations"])["artificial_analysis_intelligence_index"] = (
        10.00001
    )
    input.aa["methodologyVersion"] = None
    input.config["parentOnlyModels"] = ["one/large", "absent/model"]
    report = input.run()
    assert {"one/small:low", "one/small:high"} <= set(report.views.subagents.frontier)
    assert any(
        row.id == "one/small:xhigh" and row.score == 10.00001 for row in report.rows
    )
    assert any("stale exclusions" in warning for warning in report.warnings)
    assert any("patch methodology" in warning for warning in report.warnings)
    changes = input.run(previous=report).changes
    assert changes is not None and not changes.comparableMethodology


def test_added_removed_global_and_pool_frontier_changes() -> None:
    input = fixture()
    previous = input.run()
    input.model(0)["thinkingLevels"] = ["low", "high", "xhigh"]
    array(input.inventory["models"]).append(
        {
            "id": "two/new",
            "provider": "two",
            "model": "new",
            "thinkingLevels": ["high"],
            "billing": {"subscription": True},
        }
    )
    input.config["parentOnlyModels"] = []
    changes = input.run(previous=previous).changes
    assert changes is not None
    assert changes.added == ["two/new:high"]
    assert changes.removed == ["one/small:max"]
    assert "one/small:max" in changes.frontierRemoved
    assert "one/large:high" in changes.frontierAdded
    primary = next(pool for pool in changes.poolFrontiers if pool.pool == "primary")
    assert "one/small:max" in primary.removed
    assert "one/large:medium" in primary.added
    assert "Changes since previous report" in markdown(input.run(previous=previous))


def test_missing_baseline_and_max_crossovers_empty_and_unranked() -> None:
    input = fixture()
    input.mappings["mappings"] = []
    report = input.run()
    assert report.coverage.measured == 0
    assert report.coverage.unranked == 7
    assert report.comparisons.crossovers[0].fromBaseline == []
    assert report.comparisons.crossovers[0].versusSameModelMax == []
    assert "No measured candidates" in markdown(report)
    assert len(report.rows) == 7


def test_previous_requires_this_report_schema() -> None:
    raw = fixture().run().model_dump(mode="json", by_alias=True)
    assert Report.model_validate(raw).report_schema == "pareto-inventory-analysis-v1"
    for schema in ["pareto-reviewed-points-v1", "pareto-inventory-analysis-v2"]:
        with pytest.raises(ValueError):
            Report.model_validate({**raw, "schema": schema})
    del raw["schema"]
    with pytest.raises(ValueError):
        Report.model_validate(raw)


def test_invalid_previous_rows_dates_coverage_and_unmeasured_points() -> None:
    report = fixture().run()
    raw = report.model_dump(mode="json", by_alias=True)
    first = obj(array(raw["rows"])[0])
    first["id"] = "one/other:medium"
    with pytest.raises(ValueError, match="identity mismatch"):
        Report.model_validate(raw)
    raw = report.model_dump(mode="json", by_alias=True)
    obj(array(raw["rows"])[0])["score"] = None
    with pytest.raises(ValueError, match="needs score and cost"):
        Report.model_validate(raw)
    raw = report.model_dump(mode="json", by_alias=True)
    obj(raw["coverage"])["measured"] = 100
    with pytest.raises(ValueError, match="coverage mismatch"):
        Report.model_validate(raw)
    raw = report.model_dump(mode="json", by_alias=True)
    obj(raw["sources"])["aaRetrievedAt"] = "invalid"
    with pytest.raises(ValueError):
        Report.model_validate(raw)
    row = Row(
        id="one/missing:high",
        model="one/missing",
        thinking="high",
        pool="primary",
        parentOnly=False,
        status="unranked",
        reason="no-reviewed-mapping",
    )
    with pytest.raises(ValueError, match="Point requires"):
        row.point()


def test_policy_models_only_projection_and_identity_validation() -> None:
    policy = policy_projection(
        b'{"models":[{"id":"one/small:high","description":"keep"}],"tools":["read"],"permissions":{"unchanged":true}}'
    )
    assert policy.models[0].description == "keep"
    for raw in [
        b"{}",
        b'{"models":[{"id":"one/small:guess"}]}',
        b'{"models":[{"id":"one/small:high"},{"id":"one/small:high"}]}',
    ]:
        with pytest.raises(ValueError):
            policy_projection(raw)
    with pytest.raises(ValueError):
        object_or_empty("not object")


def test_cli_full_offline_reports_private_hashes_no_source_or_policy_change(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    input = fixture()
    documents = {
        "inventory": input.inventory,
        "aa": input.aa,
        "mappings": input.mappings,
        "config": input.config,
        "policy": {
            "models": [{"id": "one/small:high", "description": "Keep me"}],
            "tools": ["read"],
        },
    }
    args = ["analyze"]
    before: dict[Path, bytes] = {}
    for key, document in documents.items():
        path = tmp_path / f"{key}.json"
        raw = json.dumps(document).encode()
        path.write_bytes(raw)
        before[path] = raw
        args.extend([f"--{key}", str(path)])
    out = tmp_path / "output"
    assert main([*args, "--out", str(out)]) == 0
    assert sorted(p.name for p in out.iterdir()) == ["report.json", "report.md"]
    assert out.stat().st_mode & 0o777 == 0o700
    assert all(p.stat().st_mode & 0o777 == 0o600 for p in out.iterdir())
    report = Report.model_validate_json((out / "report.json").read_bytes())
    assert set(report.inputSha256) == set(documents)
    assert all(len(hash) == 64 for hash in report.inputSha256.values())
    assert all(path.read_bytes() == raw for path, raw in before.items())
    assert main([*args, "--out", str(out)]) == 1
    assert (
        main(
            [
                *args,
                "--previous",
                str(out / "report.json"),
                "--out",
                str(tmp_path / "compared"),
            ]
        )
        == 0
    )
    (tmp_path / "inventory.json").write_bytes(b"SECRET-malformed-json")
    assert main([*args, "--out", str(tmp_path / "bad")]) == 1
    assert "SECRET" not in capsys.readouterr().err
    assert not (tmp_path / "bad").exists()
    with pytest.raises(SystemExit) as help_result:
        main(["analyze", "--help"])
    assert help_result.value.code == 0
