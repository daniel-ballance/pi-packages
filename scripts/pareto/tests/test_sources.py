"""Ported primary-source invariants, isolated from the network."""

from http.client import HTTPException
from pathlib import Path

import pytest
from pydantic import ValidationError

from pareto.evidence import MAX_BYTES, Response, digest
from pareto.sources import (
    ReadableText,
    SourceManifest,
    SourceURL,
    snapshot_source,
    snapshot_sources,
)

URL = "https://artificialanalysis.ai/agents/coding-agents"
RAW = b"<h1>Score 42</h1><script>must_not_execute()</script><style>private</style><p>Version 1</p>"


class Transport:
    def __init__(self, responses: list[Response | OSError | HTTPException]) -> None:
        self.responses = responses
        self.calls: list[str] = []

    def __call__(self, url: str, headers: dict[str, str]) -> Response:
        assert "x-api-key" not in headers
        self.calls.append(url)
        response = self.responses[len(self.calls) - 1]
        if isinstance(response, (OSError, HTTPException)):
            raise response
        return response


@pytest.mark.parametrize(
    "url",
    [
        "http://artificialanalysis.ai/",
        "https://localhost/",
        "https://artificialanalysis.ai.evil.test/",
        "https://user:password@artificialanalysis.ai/",
        "https://artificialanalysis.ai:444/",
        "https://artificialanalysis.ai:bad/",
        "https://cursor.com/cursorbench",
        "https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json",
        "https://github.com/datacurve-ai/deep-swe",
        "https://raw.githubusercontent.com/datacurve-ai/deep-swe/main/README.md",
        "https://github.com/unrelated/repo",
    ],
)
def test_rejects_untrusted_urls(url: str) -> None:
    with pytest.raises(ValidationError):
        SourceURL(url=url)


@pytest.mark.parametrize(
    "url",
    [
        URL,
        "https://artificialanalysis.ai/methodology/intelligence-benchmarking",
        "https://artificialanalysis.ai/data-api/docs",
        "https://artificialanalysis.ai:443/",
    ],
)
def test_allowlisted_primary_sources(url: str) -> None:
    assert SourceURL(url=url).url == url


def test_html_provenance_and_private_files(tmp_path: Path) -> None:
    out = tmp_path / "sources"
    transport = Transport(
        [Response(URL, 200, {"content-type": "text/html; charset=utf-8"}, RAW)]
    )
    result = snapshot_sources(out, [URL], transport=transport, clock=lambda: "fixed")
    entry = result.sources[0]
    assert entry.status == 200 and entry.error is None
    assert entry.sha256 == digest(RAW) and entry.retrievedAt == "fixed"
    assert entry.finalUrl == URL and entry.requestedUrl == URL
    assert (out / "source-01.html").read_bytes() == RAW
    text = (out / "source-01.txt").read_text()
    assert text == "Score 42\nVersion 1"
    assert out.stat().st_mode & 0o777 == 0o700
    for path in out.iterdir():
        assert path.stat().st_mode & 0o777 == 0o600
    assert (
        SourceManifest.model_validate_json((out / "manifest.json").read_bytes())
        == result
    )
    before = {p.name: p.read_bytes() for p in out.iterdir()}
    with pytest.raises(FileExistsError):
        snapshot_sources(out, [URL], transport=transport)
    assert {p.name: p.read_bytes() for p in out.iterdir()} == before
    assert len(transport.calls) == 1


@pytest.mark.parametrize(
    ("content_type", "raw", "suffix", "expected"),
    [
        ("text/plain", b"plain\xff", "source.txt", "plain\ufffd"),
        ("application/json", b'{"score":42}', "json", '{"score":42}'),
        ("text/html; charset=latin-1", b"<h1>caf\xe9</h1>", "html", "caf\xe9"),
        ("", b"default text", "source.txt", "default text"),
    ],
)
def test_supported_content(
    tmp_path: Path, content_type: str, raw: bytes, suffix: str, expected: str
) -> None:
    result = snapshot_source(
        URL,
        tmp_path,
        "ok",
        transport=Transport([Response(URL, 200, {"content-type": content_type}, raw)]),
    )
    assert result.error is None
    assert (tmp_path / f"ok.{suffix}").read_bytes() == raw
    assert (tmp_path / "ok.txt").read_text() == expected


def test_safe_redirect_validation_before_second_request(tmp_path: Path) -> None:
    transport = Transport(
        [Response(URL, 302, {"location": "https://localhost/private"}, b"")]
    )
    result = snapshot_source(URL, tmp_path, "blocked", transport=transport)
    assert result.error and len(transport.calls) == 1
    assert not list(tmp_path.iterdir())
    safe = Transport(
        [
            Response(
                URL, 302, {"location": "/methodology/intelligence-benchmarking"}, b""
            ),
            Response(
                "https://artificialanalysis.ai/methodology/intelligence-benchmarking",
                200,
                {"content-type": "text/plain"},
                b"safe",
            ),
        ]
    )
    result = snapshot_source(URL, tmp_path, "safe", transport=safe)
    assert result.error is None
    assert safe.calls == [
        URL,
        "https://artificialanalysis.ai/methodology/intelligence-benchmarking",
    ]
    assert result.finalUrl == safe.calls[1]


@pytest.mark.parametrize("status", [403, 404, 429, 500])
def test_http_failure_manifest_and_no_retry(tmp_path: Path, status: int) -> None:
    transport = Transport([Response(URL, status, {}, b"private response")])
    manifest = snapshot_sources(tmp_path / "blocked", [URL], transport=transport)
    entry = manifest.sources[0]
    assert entry.status == status and entry.error is not None
    assert entry.rawFile is None and entry.sha256 is None
    assert len(transport.calls) == 1
    assert (
        "private response" not in (tmp_path / "blocked" / "manifest.json").read_text()
    )
    assert len(list((tmp_path / "blocked").iterdir())) == 1


@pytest.mark.parametrize(
    "queued",
    [
        Response(URL, 302, {}, b""),
        Response("https://evil.test/", 200, {}, b""),
        Response(URL, 200, {"content-type": "image/png"}, b"fake"),
        Response(URL, 200, {"content-type": "text/plain"}, b"x" * (MAX_BYTES + 1)),
        Response(
            URL, 200, {"content-type": "text/plain; charset=unknown-encoding"}, b"text"
        ),
        OSError("PRIVATE_NETWORK"),
        HTTPException("PRIVATE_NETWORK"),
    ],
)
def test_errors_generic_and_preserve_existing(
    tmp_path: Path, queued: Response | OSError | HTTPException
) -> None:
    result = snapshot_source(URL, tmp_path, "bad", transport=Transport([queued]))
    assert result.error is not None and "PRIVATE_NETWORK" not in result.error
    assert not list(tmp_path.iterdir())
    (tmp_path / "exists.source.txt").write_bytes(b"preserve")
    result = snapshot_source(
        URL, tmp_path, "exists", transport=Transport([Response(URL, 200, {}, b"new")])
    )
    assert result.error is not None
    assert (tmp_path / "exists.source.txt").read_bytes() == b"preserve"


def test_redirect_limit(tmp_path: Path) -> None:
    transport = Transport(
        [Response(URL, 301, {"location": URL}, b"") for _ in range(11)]
    )
    result = snapshot_source(URL, tmp_path, "loop", transport=transport)
    assert result.error is not None
    assert len(transport.calls) == 11


def test_invalid_input_does_not_create_output(tmp_path: Path) -> None:
    for urls in ([], ["https://user:password@artificialanalysis.ai/"]):
        with pytest.raises(ValueError):
            snapshot_sources(tmp_path / "bad", urls)
    assert not list(tmp_path.iterdir())


def test_invalid_url_is_not_serialized(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        snapshot_source(
            "https://user:password@artificialanalysis.ai/",
            tmp_path,
            "bad",
            transport=Transport([]),
        )
    assert not list(tmp_path.iterdir())


def test_stem_cannot_escape_output(tmp_path: Path) -> None:
    result = snapshot_source(URL, tmp_path, "../outside", transport=Transport([]))
    assert result.error is not None
    assert not (tmp_path.parent / "outside.txt").exists()


def test_parser_nested_skip_and_stray_end() -> None:
    parser = ReadableText()
    parser.feed("</script>  <style><script>skip</script>skip</style> <p>kept</p>")
    assert parser.parts == ["kept"]
