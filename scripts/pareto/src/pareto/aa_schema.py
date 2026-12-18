"""Validate AA pages and snapshots without interpreting unknown record fields.

Consumed pagination, identity and version fields use strict BoundaryModel
projections. Other fields are preserved as validated JSON evidence.
"""

import json
import re
from typing import Literal, Self

from pydantic import (
    Field,
    JsonValue,
    TypeAdapter,
    field_validator,
    model_validator,
)

from pareto.boundaries import BoundaryModel, NonBlank, Timestamp

MAX_PAGES = 100
JSON_OBJECT = TypeAdapter(dict[str, JsonValue], config=BoundaryModel.model_config)


def json_records(rows: list[dict[str, JsonValue]]) -> list[dict[str, JsonValue]]:
    """Reject NaN and Infinity before serialization can turn evidence into null.

    Pydantic's parser accepts both values even though standard JSON forbids them.
    """
    json.dumps(rows, allow_nan=False)
    return rows


class Identity(BoundaryModel):
    id: NonBlank
    slug: NonBlank
    name: NonBlank


class Pagination(BoundaryModel):
    page: int = Field(ge=1, le=MAX_PAGES)
    page_size: int = Field(ge=1)
    total_pages: int = Field(ge=1, le=MAX_PAGES)
    has_more: bool


class Page(BoundaryModel):
    tier: Literal["free", "pro", "commercial"]
    intelligence_index_version: float = Field(gt=0, allow_inf_nan=False)
    pagination: Pagination
    data: list[dict[str, JsonValue]]

    @field_validator("data")
    @classmethod
    def valid_json(cls, rows: list[dict[str, JsonValue]]) -> list[dict[str, JsonValue]]:
        return json_records(rows)


class Snapshot(BoundaryModel):
    schemaVersion: int = Field(ge=1, le=1)
    complete: bool
    retrievedAt: Timestamp
    tier: Literal["free", "pro", "commercial"]
    intelligenceIndexVersion: float = Field(gt=0, allow_inf_nan=False)
    methodologyVersion: str | None
    data: list[dict[str, JsonValue]]

    @field_validator("data")
    @classmethod
    def valid_json(cls, rows: list[dict[str, JsonValue]]) -> list[dict[str, JsonValue]]:
        return json_records(rows)

    @field_validator("complete")
    @classmethod
    def complete_required(cls, complete: bool) -> bool:
        if not complete:
            raise ValueError("A complete snapshot is required")
        return complete

    @model_validator(mode="after")
    def versions_and_identities(self) -> Self:
        validate_methodology(self.methodologyVersion, self.intelligenceIndexVersion)
        identities(self.data)
        return self


def validate_methodology(version: str | None, index: float | None = None) -> None:
    if version is None:
        return
    if not re.fullmatch(r"v\d+\.\d+\.\d+", version):
        raise ValueError("Invalid methodology version")
    major_minor = float(".".join(version[1:].split(".")[:2]))
    if index is not None and major_minor != index:
        raise ValueError("Methodology mismatch")


def identities(rows: list[dict[str, JsonValue]]) -> list[Identity]:
    result = [
        Identity.model_validate({key: row.get(key) for key in ("id", "slug", "name")})
        for row in rows
    ]
    if len({row.id for row in result}) != len(result) or len(
        {row.slug for row in result}
    ) != len(result):
        raise ValueError("Duplicate identity")
    return result


class PageSequence:
    """Accumulate rows only from consistent pages with distinct identities."""

    def __init__(self, methodology_version: str | None) -> None:
        self.methodology_version = methodology_version
        self.rows: list[dict[str, JsonValue]] = []
        self._ids: set[str] = set()
        self._slugs: set[str] = set()
        self._previous: Page | None = None

    @property
    def total_pages(self) -> int | None:
        return self._previous.pagination.total_pages if self._previous else None

    @property
    def tier(self) -> Literal["free", "pro", "commercial"] | None:
        return self._previous.tier if self._previous else None

    @property
    def intelligence_index_version(self) -> float | None:
        return self._previous.intelligence_index_version if self._previous else None

    def append(self, page: Page, number: int) -> None:
        validate_methodology(self.methodology_version, page.intelligence_index_version)
        pagination = page.pagination
        if (
            pagination.page != number
            or pagination.has_more != (number < pagination.total_pages)
            or len(page.data) > pagination.page_size
            or not page.data
            or (pagination.has_more and len(page.data) != pagination.page_size)
        ):
            raise ValueError("Inconsistent page")
        previous = self._previous
        if previous is not None and (
            pagination.total_pages != previous.pagination.total_pages
            or pagination.page_size != previous.pagination.page_size
            or page.tier != previous.tier
            or page.intelligence_index_version != previous.intelligence_index_version
        ):
            raise ValueError("Inconsistent page")
        entries = identities(page.data)
        if any(row.id in self._ids or row.slug in self._slugs for row in entries):
            raise ValueError("Repeated identity")
        self._ids.update(row.id for row in entries)
        self._slugs.update(row.slug for row in entries)
        self.rows.extend(page.data)
        self._previous = page
