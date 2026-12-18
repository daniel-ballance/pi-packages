"""Analysis input validation, drift against a previous report, and the offline CLI."""

import json
from pathlib import Path

import pytest
from pydantic import JsonValue

from pareto.analysis import (
    Report,
    Row,
    object_or_empty,
    policy_projection,
)
from pareto.cli import main
from pareto.report import markdown
from tests.analysis_inputs import (
    array,
    fixture,
    obj,
)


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
