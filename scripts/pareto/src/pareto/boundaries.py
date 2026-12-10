"""Validation policy for data entering the application."""

from collections.abc import Hashable
from datetime import datetime
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints


class BoundaryModel(BaseModel):
    """Validate external input without coercion or unexpected fields.

    Instances prevent field reassignment, not mutation of nested containers.
    Prefer immutable field types when the entire value must be immutable.
    """

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)


def unique[T: Hashable](values: list[T]) -> list[T]:
    if len(set(values)) != len(values):
        raise ValueError("Duplicate values")
    return values


def timestamp(value: str) -> str:
    datetime.fromisoformat(value.replace("Z", "+00:00"))
    return value


type Unique[T: Hashable] = Annotated[list[T], AfterValidator(unique)]
NonBlank = Annotated[str, StringConstraints(pattern=r"\S")]
NonNegative = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Timestamp = Annotated[str, AfterValidator(timestamp)]
