"""Offline equivalents of aa-snapshot.test.ts, plus strict-boundary cases."""

import json
from http.client import HTTPException
from pathlib import Path

import pytest
from pydantic import JsonValue, ValidationError

from pareto.aa import ENDPOINT, Snapshot, SnapshotFailure, retrieve_snapshot
from pareto.evidence import MAX_BYTES, FileIdentity, Response, WireResponse, digest
from pareto.process import ChildOutput, run_child

STAMP = "2026-02-03T04:05:06.000Z"


def clock() -> str:
    return STAMP


def row(identity: str, slug: str | None = None) -> dict[str, JsonValue]:
    return {
        "id": identity,
        "slug": slug or identity,
        "name": f"Model {identity}",
        "evaluations": {"artificial_analysis_intelligence_index": None},
        "additional_evidence": {"zero": 0, "precision": 0.0000123456789},
    }


def payload(
    page: int,
    rows: list[dict[str, JsonValue]],
    *,
    pagination: dict[str, JsonValue] | None = None,
    tier: str = "free",
    version: float | str = 4.3,
) -> bytes:
    paging: dict[str, JsonValue] = {
        "page": page,
        "page_size": 2,
        "total_pages": 2,
        "has_more": page < 2,
    }
    paging.update(pagination or {})
    return json.dumps(
        {
            "tier": tier,
            "intelligence_index_version": version,
            "pagination": paging,
            "data": rows,
        }
    ).encode()


class QueueTransport:
    def __init__(self, responses: list[Response | OSError | HTTPException]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, dict[str, str]]] = []

    def __call__(self, url: str, headers: dict[str, str]) -> Response:
        self.calls.append((url, headers.copy()))
        response = self.responses[len(self.calls) - 1]
        if isinstance(response, (OSError, HTTPException)):
            raise response
        return response


def response(page: int, raw: bytes, status: int = 200) -> Response:
    return Response(f"{ENDPOINT}?page={page}", status, {}, raw)


def read_manifest(out: Path) -> dict[str, JsonValue]:
    from pareto.aa import JSON_OBJECT

    return JSON_OBJECT.validate_json((out / "manifest.json").read_bytes())


def test_snapshot_private_complete_precise_and_no_overwrite(tmp_path: Path) -> None:
    out = tmp_path / "snapshot"
    bodies = [payload(1, [row("a"), row("b")]), payload(2, [row("c")])]
    transport = QueueTransport([response(i, raw) for i, raw in enumerate(bodies, 1)])
    result = retrieve_snapshot(
        out,
        "SECRET_KEY",
        transport=transport,
        clock=clock,
        methodology_version="v4.3.2",
    )
    assert [item["id"] for item in result.data] == ["a", "b", "c"]
    assert result.methodologyVersion == "v4.3.2"
    assert len(transport.calls) == 2
    assert all(headers["x-api-key"] == "SECRET_KEY" for _, headers in transport.calls)
    assert read_manifest(out)["complete"] is True
    assert out.stat().st_mode & 0o777 == 0o700
    for path in out.iterdir():
        assert path.stat().st_mode & 0o777 == 0o600
        assert b"SECRET_KEY" not in path.read_bytes()
    for i, raw in enumerate(bodies, 1):
        assert (out / f"page-{i:03d}.json").read_bytes() == raw
        assert digest(raw).encode() in (out / "manifest.json").read_bytes()
    assert Snapshot.model_validate_json((out / "models.json").read_bytes()) == result
    before = {path.name: path.read_bytes() for path in out.iterdir()}
    with pytest.raises(FileExistsError):
        retrieve_snapshot(out, "SECRET_KEY", transport=transport)
    assert {path.name: path.read_bytes() for path in out.iterdir()} == before
    assert len(transport.calls) == 2


@pytest.mark.parametrize("key", ["", "   "])
def test_missing_auth_creates_nothing(tmp_path: Path, key: str) -> None:
    with pytest.raises(ValueError, match="Missing API key"):
        retrieve_snapshot(tmp_path / "missing", key)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("methodology", ["4.3.2", "v4.3", "v4.x.2"])
def test_invalid_patch_creates_nothing(tmp_path: Path, methodology: str) -> None:
    with pytest.raises(ValueError, match="Invalid methodology"):
        retrieve_snapshot(tmp_path / "invalid", "key", methodology_version=methodology)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("status", [301, 302, 307, 403, 429, 500])
def test_http_failure_body_not_written_and_quota_sanitized(
    tmp_path: Path, status: int
) -> None:
    out = tmp_path / "failure"
    transport = QueueTransport(
        [
            Response(
                f"{ENDPOINT}?page=1",
                status,
                {
                    "retry-after": "123",
                    "x-ratelimit-reset": "1000",
                    "x-ratelimit-limit": "private",
                    "x-ratelimit-remaining": "0",
                },
                b"PRIVATE_ERROR",
            )
        ]
    )
    with pytest.raises(SnapshotFailure, match="details withheld") as error:
        retrieve_snapshot(out, "SECRET_KEY", transport=transport, clock=clock)
    assert "PRIVATE" not in str(error.value)
    assert len(transport.calls) == 1
    assert sorted(path.name for path in out.iterdir()) == ["manifest.json"]
    raw = (out / "manifest.json").read_text()
    assert "SECRET_KEY" not in raw and "PRIVATE_ERROR" not in raw
    assert '"httpStatus": ' + str(status) in raw
    assert '"retry-after": "123"' in raw and '"x-ratelimit-remaining": "0"' in raw
    assert '"x-ratelimit-limit"' not in raw
    assert read_manifest(out)["complete"] is False


def test_redirect_or_network_details_withheld(tmp_path: Path) -> None:
    for name, queued in [
        ("redirect", Response("https://untrusted.test/", 200, {}, b"secret")),
        ("network", OSError("SECRET_HEADER network private")),
        ("protocol", HTTPException("SECRET_HEADER status line")),
    ]:
        out = tmp_path / name
        transport = QueueTransport([queued])
        with pytest.raises(SnapshotFailure):
            retrieve_snapshot(out, "KEY", transport=transport)
        assert len(transport.calls) == 1
        assert "SECRET_HEADER" not in (out / "manifest.json").read_text()
        assert not (out / "page-001.json").exists()


@pytest.mark.parametrize(
    "bad",
    [
        payload(2, [row("c")], pagination={"page": 1}),
        payload(2, [row("c")], version=5.0),
        payload(2, [row("a")]),
        payload(2, [row("c", "a")]),
        payload(2, []),
        payload(2, [row("c")], tier="pro"),
        payload(2, [row("c")], pagination={"total_pages": 3}),
        payload(2, [row("c")], pagination={"page_size": 3}),
    ],
)
def test_inconsistent_second_page_retains_first(tmp_path: Path, bad: bytes) -> None:
    out = tmp_path / "bad"
    first = payload(1, [row("a"), row("b")])
    transport = QueueTransport([response(1, first), response(2, bad)])
    with pytest.raises(SnapshotFailure):
        retrieve_snapshot(out, "x", transport=transport)
    assert len(transport.calls) == 2
    assert (out / "page-001.json").read_bytes() == first
    assert (out / "page-002.json").read_bytes() == bad
    assert read_manifest(out)["complete"] is False
    assert not (out / "models.json").exists()


@pytest.mark.parametrize(
    "raw",
    [
        b"secret-malformed-json",
        payload(1, [row("a"), row("b")], pagination={"total_pages": 101}),
        payload(1, [row("a"), row("b")], pagination={"has_more": False}),
        payload(1, [row("a"), row("b")], pagination={"page_size": 3}),
        payload(1, [row("a"), row("b")], version="4.3"),
        payload(1, [row("a"), row("b")], version=4.2),
        payload(1, [row("a"), row("b", "a")]),
        payload(1, [{"id": "a", "slug": "a"}, row("b")]),
        payload(1, [row(" "), row("b")]),
        payload(1, [row("a"), row("b")], pagination={"page": True}),
        payload(1, [row("a"), row("b"), row("c")]),
    ],
)
def test_malformed_page_fails_closed(tmp_path: Path, raw: bytes) -> None:
    out = tmp_path / "bad"
    transport = QueueTransport([response(1, raw)])
    with pytest.raises(SnapshotFailure):
        retrieve_snapshot(out, "x", transport=transport, methodology_version="v4.3.2")
    assert len(transport.calls) == 1
    assert read_manifest(out)["complete"] is False
    assert not (out / "models.json").exists()


@pytest.mark.parametrize("tier", ["free", "pro", "commercial"])
def test_accepts_higher_tiers_single_page_and_optional_patch(
    tmp_path: Path, tier: str
) -> None:
    transport = QueueTransport(
        [
            response(
                1,
                payload(
                    1,
                    [row("a")],
                    tier=tier,
                    pagination={"total_pages": 1, "has_more": False},
                ),
            )
        ]
    )
    result = retrieve_snapshot(tmp_path / "single", "x", transport=transport)
    assert result.tier == tier
    assert result.methodologyVersion is None


@pytest.mark.parametrize(
    "response_value",
    [
        Response(
            f"{ENDPOINT}?page=1", 200, {"content-length": str(MAX_BYTES + 1)}, b""
        ),
        Response(f"{ENDPOINT}?page=1", 200, {}, b"x" * (MAX_BYTES + 1)),
        Response(f"{ENDPOINT}?page=1", 200, {"content-length": "invalid"}, b""),
    ],
)
def test_response_bounds(tmp_path: Path, response_value: Response) -> None:
    with pytest.raises(SnapshotFailure):
        retrieve_snapshot(
            tmp_path / "large", "x", transport=QueueTransport([response_value])
        )
    assert not (tmp_path / "large" / "page-001.json").exists()


def test_storage_failure_stays_generic(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_write(
        path: Path, raw: bytes, *, replace: FileIdentity | None = None
    ) -> FileIdentity:
        raise OSError("PRIVATE_PATH")

    monkeypatch.setattr("pareto.aa.write_private", fail_write)
    with pytest.raises(SnapshotFailure, match="details withheld"):
        retrieve_snapshot(
            tmp_path / "fail", "x", transport=QueueTransport([response(1, b"{}")])
        )


def test_request_wide_delayed_chunks_failure_preserves_progress_without_leaks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys

    count = 0

    def child(
        arguments: list[str],
        *,
        timeout: float,
        max_bytes: int,
        input_bytes: bytes,
        env: dict[str, str],
    ) -> ChildOutput:
        nonlocal count
        count += 1
        assert timeout == 30
        assert all("SECRET_KEY" not in arg for arg in arguments)
        if count == 1:
            raw = WireResponse(
                url=f"{ENDPOINT}?page=1",
                status=200,
                headers={},
                body=payload(1, [row("a"), row("b")]).hex(),
            ).model_dump_json()
            script = f"import sys; sys.stdin.buffer.read(); sys.stdout.write({raw!r})"
            budget = 1.0
        else:
            script = "import sys,time;sys.stdin.buffer.read();sys.stderr.write('SECRET_DIAGNOSTIC');sys.stderr.flush();\\nwhile True: sys.stdout.write('slow-chunk');sys.stdout.flush();time.sleep(.015)"
            budget = 0.15
        return run_child(
            [sys.executable, "-c", script],
            timeout=budget,
            max_bytes=max_bytes,
            input_bytes=input_bytes,
            env=env,
        )

    monkeypatch.setattr("pareto.evidence.run_child", child)
    out = tmp_path / "deadline"
    with pytest.raises(SnapshotFailure, match="details withheld"):
        retrieve_snapshot(out, "SECRET_KEY", clock=clock)
    assert count == 2
    assert (out / "page-001.json").is_file()
    assert not (out / "models.json").exists()
    manifest = read_manifest(out)
    assert manifest["complete"] is False
    assert '"status": "error"' in (out / "manifest.json").read_text()
    assert all(b"SECRET" not in path.read_bytes() for path in out.iterdir())


@pytest.mark.parametrize("number", [float("nan"), float("inf"), -float("inf")])
def test_nonjson_numbers_are_rejected_not_silently_normalized(
    tmp_path: Path, number: float
) -> None:
    entry = row("a")
    entry["unknown"] = number
    raw = payload(1, [entry], pagination={"total_pages": 1, "has_more": False})
    out = tmp_path / "invalid-json-number"
    with pytest.raises(SnapshotFailure):
        retrieve_snapshot(out, "x", transport=QueueTransport([response(1, raw)]))
    assert (out / "page-001.json").read_bytes() == raw
    assert read_manifest(out)["complete"] is False
    assert not (out / "models.json").exists()
    with pytest.raises(ValidationError):
        Snapshot.model_validate(
            {
                "schemaVersion": 1,
                "complete": True,
                "retrievedAt": STAMP,
                "tier": "free",
                "intelligenceIndexVersion": 4.3,
                "methodologyVersion": None,
                "data": [entry],
            }
        )


def test_snapshot_validation_rejects_duplicates_and_patch_mismatch(
    tmp_path: Path,
) -> None:
    transport = QueueTransport(
        [
            response(
                1,
                payload(
                    1, [row("a")], pagination={"total_pages": 1, "has_more": False}
                ),
            )
        ]
    )
    snapshot = retrieve_snapshot(tmp_path / "ok", "x", transport=transport)
    value = snapshot.model_dump()
    for field, invalid in [
        ("schemaVersion", True),
        ("complete", 1),
        ("complete", False),
    ]:
        invalid_value = snapshot.model_dump()
        invalid_value[field] = invalid
        with pytest.raises(ValidationError):
            Snapshot.model_validate(invalid_value)
    value["data"] = [row("a"), row("a")]
    with pytest.raises(ValidationError):
        Snapshot.model_validate(value)
    value["data"] = [row("a")]
    value["methodologyVersion"] = "v5.0.1"
    with pytest.raises(ValidationError):
        Snapshot.model_validate(value)


def test_page_limit_bounds_only_the_first_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("pareto.aa.MAX_PAGES", 2)
    out = tmp_path / "snapshot"
    three: dict[str, JsonValue] = {"total_pages": 3, "has_more": True}
    bodies = [
        payload(1, [row("a"), row("b")], pagination=three),
        payload(2, [row("c"), row("d")], pagination=three),
        payload(3, [row("e")], pagination={"total_pages": 3, "has_more": False}),
    ]
    transport = QueueTransport([response(i, raw) for i, raw in enumerate(bodies, 1)])
    result = retrieve_snapshot(out, "SECRET_KEY", transport=transport, clock=clock)
    assert [item["id"] for item in result.data] == ["a", "b", "c", "d", "e"]
    assert len(transport.calls) == 3
    assert read_manifest(out)["complete"] is True


def test_zero_page_limit_fails_closed_with_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("pareto.aa.MAX_PAGES", 0)
    out = tmp_path / "snapshot"
    transport = QueueTransport([])
    with pytest.raises(SnapshotFailure):
        retrieve_snapshot(out, "SECRET_KEY", transport=transport, clock=clock)
    assert transport.calls == []
    assert read_manifest(out)["complete"] is False
    assert not (out / "models.json").exists()
