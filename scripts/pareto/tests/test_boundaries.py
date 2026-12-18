"""Exercise boundary policy through a concrete test-only schema."""

import pytest
from pydantic import Field, ValidationError

from pareto.boundaries import BoundaryModel, timestamp, unique


class Request(BoundaryModel):
    name: str
    attempts: int = Field(ge=1, le=5)


@pytest.mark.parametrize("attempts", [1, 3, 5])
def test_accepts_valid_input(attempts: int) -> None:
    request = Request.model_validate({"name": "example", "attempts": attempts})

    assert request.name == "example"
    assert request.attempts == attempts


@pytest.mark.parametrize(
    ("payload", "error_type", "field"),
    [
        ({"name": "example"}, "missing", "attempts"),
        ({"name": "example", "attempts": "2"}, "int_type", "attempts"),
        ({"name": "example", "attempts": True}, "int_type", "attempts"),
        ({"name": "example", "attempts": 2.0}, "int_type", "attempts"),
        ({"name": 123, "attempts": 2}, "string_type", "name"),
        ({"name": "example", "attempts": 0}, "greater_than_equal", "attempts"),
        ({"name": "example", "attempts": 6}, "less_than_equal", "attempts"),
        (
            {"name": "example", "attempts": 2, "unexpected": "value"},
            "extra_forbidden",
            "unexpected",
        ),
    ],
)
def test_rejects_invalid_input(
    payload: dict[str, object], error_type: str, field: str
) -> None:
    with pytest.raises(ValidationError) as caught:
        Request.model_validate(payload)

    assert len(caught.value.errors()) == 1
    assert caught.value.errors()[0]["type"] == error_type
    assert caught.value.errors()[0]["loc"] == (field,)


def test_json_round_trip() -> None:
    original = Request(name="example", attempts=2)

    restored = Request.model_validate_json(original.model_dump_json())

    assert restored == original
    assert restored is not original


@pytest.mark.parametrize(("field", "value"), [("name", "changed"), ("attempts", 3)])
def test_rejects_field_reassignment(field: str, value: object) -> None:
    request = Request(name="example", attempts=2)

    with pytest.raises(ValidationError) as caught:
        setattr(request, field, value)

    assert caught.value.errors()[0]["type"] == "frozen_instance"
    assert request.model_dump() == {"name": "example", "attempts": 2}


def test_unique_returns_distinct_values_unchanged() -> None:
    values = ["alpha", "beta"]

    assert unique(values) is values


def test_unique_names_the_duplicate_problem() -> None:
    with pytest.raises(ValueError, match=r"^Duplicate values$"):
        unique(["alpha", "alpha"])


@pytest.mark.parametrize(
    "value", ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05+00:00", "2026-01-02"]
)
def test_timestamp_returns_iso_text_unchanged(value: str) -> None:
    assert timestamp(value) == value


@pytest.mark.parametrize("value", ["", "yesterday", "2026-13-01T00:00:00Z"])
def test_timestamp_rejects_text_that_is_not_an_iso_instant(value: str) -> None:
    with pytest.raises(ValueError, match="Invalid isoformat string|month must be"):
        timestamp(value)
