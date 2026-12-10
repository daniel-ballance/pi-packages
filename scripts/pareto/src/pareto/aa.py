"""Artificial Analysis Free route snapshots, adapted from pi-packages research.

Unknown record fields are preserved as validated JSON evidence, never interpreted.
Consumed pagination/identity/version fields use strict BoundaryModel projections.
"""

import json
import re
from collections.abc import Callable
from contextlib import suppress
from http.client import HTTPException
from pathlib import Path
from typing import Literal, Self

from pydantic import (
    Field,
    JsonValue,
    TypeAdapter,
    field_validator,
    model_validator,
)

from pareto.boundaries import BoundaryModel, NonBlank, Timestamp
from pareto.evidence import (
    MAX_BYTES,
    FileIdentity,
    Transport,
    digest,
    https_get,
    now,
    write_private,
)

ENDPOINT = "https://artificialanalysis.ai/api/v2/language/models/free"
MAX_PAGES = 100
JSON_OBJECT = TypeAdapter(dict[str, JsonValue], config=BoundaryModel.model_config)


def json_records(rows: list[dict[str, JsonValue]]) -> list[dict[str, JsonValue]]:
    # Pydantic's JSON parser accepts NaN/Infinity; standard JSON does not.
    # Refuse them rather than silently turning unknown evidence into null.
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


def encode(value: dict[str, JsonValue]) -> bytes:
    return (json.dumps(value, indent=2, allow_nan=False) + "\n").encode()


class SnapshotFailure(ValueError):
    """A secret-safe failure; the incomplete manifest retains progress."""


def retrieve_snapshot(
    out: Path,
    api_key: str,
    *,
    transport: Transport = https_get,
    clock: Callable[[], str] = now,
    methodology_version: str | None = None,
) -> Snapshot:
    if not api_key.strip():
        raise ValueError("Missing API key")
    validate_methodology(methodology_version)
    out.mkdir(mode=0o700)
    pages: list[JsonValue] = []
    manifest: dict[str, JsonValue] = {
        "schemaVersion": 1,
        "complete": False,
        "retrievedAt": clock(),
        "endpoint": ENDPOINT,
        "pages": pages,
        "tier": None,
        "intelligenceIndexVersion": None,
        "methodologyVersion": methodology_version,
    }
    rows: list[dict[str, JsonValue]] = []
    ids: set[str] = set()
    slugs: set[str] = set()
    expected: int | None = None
    page_size: int | None = None
    tier: Literal["free", "pro", "commercial"] | None = None
    index: float | None = None
    page_number = 1
    item: dict[str, JsonValue] = {}
    manifest_identity: FileIdentity | None = None
    try:
        while page_number <= (expected or MAX_PAGES):
            url = f"{ENDPOINT}?page={page_number}"
            item = {"page": page_number, "url": url, "retrievedAt": clock()}
            pages.append(item)
            response = transport(
                url, {"x-api-key": api_key, "accept": "application/json"}
            )
            item["httpStatus"] = response.status
            item["rateLimit"] = {
                key: value
                for key in (
                    "x-ratelimit-limit",
                    "x-ratelimit-remaining",
                    "x-ratelimit-reset",
                    "retry-after",
                )
                if (value := response.headers.get(key)) and re.fullmatch(r"\d+", value)
            }
            if not 200 <= response.status < 300 or response.url != url:
                raise ValueError("Request failed")
            declared = response.headers.get("content-length")
            if (declared is not None and int(declared) > MAX_BYTES) or len(
                response.body
            ) > MAX_BYTES:
                raise ValueError("Response too large")
            filename = f"page-{page_number:03d}.json"
            write_private(out / filename, response.body)
            item.update(file=filename, sha256=digest(response.body))
            parsed = Page.model_validate_json(response.body)
            pagination = parsed.pagination
            validate_methodology(methodology_version, parsed.intelligence_index_version)
            if (
                pagination.page != page_number
                or pagination.total_pages != (expected or pagination.total_pages)
                or pagination.page_size != (page_size or pagination.page_size)
                or pagination.has_more != (page_number < pagination.total_pages)
                or len(parsed.data) > pagination.page_size
                or not parsed.data
                or (pagination.has_more and len(parsed.data) != pagination.page_size)
                or (tier is not None and tier != parsed.tier)
                or (index is not None and index != parsed.intelligence_index_version)
            ):
                raise ValueError("Inconsistent page")
            for row in identities(parsed.data):
                if row.id in ids or row.slug in slugs:
                    raise ValueError("Repeated identity")
                ids.add(row.id)
                slugs.add(row.slug)
            expected = pagination.total_pages
            page_size = pagination.page_size
            tier = parsed.tier
            index = parsed.intelligence_index_version
            manifest.update(tier=tier, intelligenceIndexVersion=index)
            item.update(status="ok", count=len(parsed.data))
            rows.extend(parsed.data)
            manifest_identity = write_private(
                out / "manifest.json", encode(manifest), replace=manifest_identity
            )
            page_number += 1
        snapshot = Snapshot.model_validate(
            {
                "schemaVersion": 1,
                "complete": True,
                "retrievedAt": manifest["retrievedAt"],
                "tier": tier,
                "intelligenceIndexVersion": index,
                "methodologyVersion": methodology_version,
                "data": rows,
            }
        )
        write_private(
            out / "models.json", (snapshot.model_dump_json(indent=2) + "\n").encode()
        )
        manifest["complete"] = True
        write_private(
            out / "manifest.json", encode(manifest), replace=manifest_identity
        )
        return snapshot
    except OSError, HTTPException, ValueError:
        item.update(
            status="error", error="Request or response invalid; details withheld"
        )
        manifest["complete"] = False
        # Preserve the primary secret-safe failure if storage is unavailable.
        with suppress(OSError, ValueError):
            write_private(
                out / "manifest.json", encode(manifest), replace=manifest_identity
            )
        raise SnapshotFailure(
            "AA snapshot failed; details withheld; no retries"
        ) from None
