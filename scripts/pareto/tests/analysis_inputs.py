"""Synthetic inventory, AA, mapping and configuration inputs for analysis tests."""

from dataclasses import dataclass

import pytest
from pydantic import JsonValue

from pareto.aa import Snapshot
from pareto.analysis import (
    Policy,
    Report,
    analyze,
)
from pareto.frontier import Mappings, Preferences
from pareto.inventory import Inventory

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
