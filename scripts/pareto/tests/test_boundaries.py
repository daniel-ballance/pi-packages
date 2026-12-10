"""Exercise boundary policy through a concrete test-only schema."""

import pytest
from pydantic import Field, ValidationError

from pareto.boundaries import BoundaryModel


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
