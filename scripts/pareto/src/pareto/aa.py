"""Archive raw Artificial Analysis Free route pages and normalized snapshots.

Adapted from pi-packages research. Only validated pages advance the manifest.
"""

import json
import re
from collections.abc import Callable
from contextlib import suppress
from http.client import HTTPException
from pathlib import Path

from pydantic import JsonValue

from pareto.aa_schema import (
    JSON_OBJECT,
    MAX_PAGES,
    Identity,
    Page,
    PageSequence,
    Pagination,
    Snapshot,
    identities,
    json_records,
    validate_methodology,
)
from pareto.evidence import (
    MAX_BYTES,
    FileIdentity,
    Response,
    Transport,
    digest,
    https_get,
    now,
    write_private,
)

ENDPOINT = "https://artificialanalysis.ai/api/v2/language/models/free"

__all__ = [
    "ENDPOINT",
    "JSON_OBJECT",
    "MAX_PAGES",
    "Identity",
    "Page",
    "Pagination",
    "Snapshot",
    "SnapshotFailure",
    "encode",
    "identities",
    "json_records",
    "retrieve_snapshot",
    "validate_methodology",
]


def encode(value: dict[str, JsonValue]) -> bytes:
    return (json.dumps(value, indent=2, allow_nan=False) + "\n").encode()


class SnapshotFailure(ValueError):
    """A secret-safe failure; the incomplete manifest retains progress."""


class _Manifest:
    """Checkpoint each request in the same private file throughout a run."""

    def __init__(self, out: Path, stamp: str, methodology_version: str | None) -> None:
        self.path = out / "manifest.json"
        self.identity: FileIdentity | None = None
        self.pages: list[JsonValue] = []
        self.item: dict[str, JsonValue] = {}
        self.document: dict[str, JsonValue] = {
            "schemaVersion": 1,
            "complete": False,
            "retrievedAt": stamp,
            "endpoint": ENDPOINT,
            "pages": self.pages,
            "tier": None,
            "intelligenceIndexVersion": None,
            "methodologyVersion": methodology_version,
        }

    def start_page(self, number: int, url: str, stamp: str) -> dict[str, JsonValue]:
        self.item = {"page": number, "url": url, "retrievedAt": stamp}
        self.pages.append(self.item)
        return self.item

    def record_page(self, page: Page) -> None:
        self.document.update(
            tier=page.tier, intelligenceIndexVersion=page.intelligence_index_version
        )
        self.item.update(status="ok", count=len(page.data))
        self.save(complete=False)

    def save(self, *, complete: bool) -> None:
        self.document["complete"] = complete
        self.identity = write_private(
            self.path, encode(self.document), replace=self.identity
        )

    def record_failure(self) -> None:
        """Preserve the primary secret-safe failure if storage is unavailable."""
        self.item.update(
            status="error", error="Request or response invalid; details withheld"
        )
        with suppress(OSError, ValueError):
            self.save(complete=False)


def _archive_page(
    out: Path, number: int, url: str, response: Response, item: dict[str, JsonValue]
) -> Page:
    """Keep numeric quotas on failure. Archive bounded successes before parsing."""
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
    filename = f"page-{number:03d}.json"
    write_private(out / filename, response.body)
    item.update(file=filename, sha256=digest(response.body))
    return Page.model_validate_json(response.body)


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
    stamp = clock()
    manifest = _Manifest(out, stamp, methodology_version)
    sequence = PageSequence(methodology_version)
    try:
        number = 1
        while number <= (sequence.total_pages or MAX_PAGES):
            url = f"{ENDPOINT}?page={number}"
            item = manifest.start_page(number, url, clock())
            response = transport(
                url, {"x-api-key": api_key, "accept": "application/json"}
            )
            page = _archive_page(out, number, url, response, item)
            sequence.append(page, number)
            manifest.record_page(page)
            number += 1
        snapshot = Snapshot.model_validate(
            {
                "schemaVersion": 1,
                "complete": True,
                "retrievedAt": stamp,
                "tier": sequence.tier,
                "intelligenceIndexVersion": sequence.intelligence_index_version,
                "methodologyVersion": methodology_version,
                "data": sequence.rows,
            }
        )
        write_private(
            out / "models.json", (snapshot.model_dump_json(indent=2) + "\n").encode()
        )
        manifest.save(complete=True)
        return snapshot
    except OSError, HTTPException, ValueError:
        manifest.record_failure()
        raise SnapshotFailure(
            "AA snapshot failed; details withheld; no retries"
        ) from None
