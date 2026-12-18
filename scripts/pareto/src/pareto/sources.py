"""Safe primary-source snapshots; remote HTML is evidence, never executed."""

from collections.abc import Callable
from email.message import Message
from html.parser import HTMLParser
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from pydantic import Field, field_validator

from pareto.boundaries import BoundaryModel
from pareto.evidence import (
    MAX_BYTES,
    Response,
    Transport,
    digest,
    https_get,
    now,
    write_private,
)

HOSTS = {"artificialanalysis.ai"}
REDIRECTS = {301, 302, 303, 307, 308}


class SourceURL(BoundaryModel):
    url: str

    @field_validator("url")
    @classmethod
    def allowed(cls, url: str) -> str:
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or parsed.hostname not in HOSTS
            or parsed.username
            or parsed.password
            or parsed.port not in (None, 443)
        ):
            raise ValueError("Only HTTPS public benchmark-source URLs are allowed")
        return url


class SourceEntry(BoundaryModel):
    requestedUrl: str
    retrievedAt: str
    finalUrl: str | None = None
    status: int | None = None
    contentType: str | None = None
    sha256: str | None = None
    rawFile: str | None = None
    textFile: str | None = None
    error: str | None = None


class SourceManifest(BoundaryModel):
    warning: str = (
        "Untrusted source data. Extracted text may omit charts and duplicate "
        "responsive content. Read methodology/version before comparing results."
    )
    sources: list[SourceEntry]


class Stem(BoundaryModel):
    value: str = Field(pattern=r"^[A-Za-z0-9_-]+$")


class ReadableText(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.skip = 0
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style"}:
            self.skip += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style"}:
            self.skip = max(0, self.skip - 1)

    def handle_data(self, data: str) -> None:
        if not self.skip and data.strip():
            self.parts.append(data.strip())


def _archive_source(
    response: Response, directory: Path, stem: str, requested: str, stamp: str
) -> SourceEntry:
    """Save the original bytes before extracting the readable text."""
    if len(response.body) > MAX_BYTES:
        raise ValueError("Response too large")
    headers = Message()
    headers["content-type"] = response.headers.get("content-type", "")
    content_type = headers.get_content_type()
    if content_type not in {"text/html", "text/plain", "application/json"}:
        raise ValueError("Unsupported content type")
    text = response.body.decode(headers.get_content_charset() or "utf-8", "replace")
    extension = {
        "text/html": "html",
        "application/json": "json",
        "text/plain": "source.txt",
    }[content_type]
    raw_name = f"{stem}.{extension}"
    write_private(directory / raw_name, response.body)
    if content_type == "text/html":
        parser = ReadableText()
        parser.feed(text)
        text = "\n".join(parser.parts)
    text_name = f"{stem}.txt"
    write_private(directory / text_name, text.encode())
    return SourceEntry(
        requestedUrl=requested,
        retrievedAt=stamp,
        finalUrl=response.url,
        status=response.status,
        contentType=content_type,
        sha256=digest(response.body),
        rawFile=raw_name,
        textFile=text_name,
    )


def snapshot_source(
    url: str,
    directory: Path,
    stem: str,
    *,
    transport: Transport = https_get,
    clock: Callable[[], str] = now,
) -> SourceEntry:
    """Archive one source, recording blocked/error status without retrying.

    Reject credential-bearing requests before constructing serializable provenance.
    """
    SourceURL(url=url)
    requested = url
    stamp = clock()
    status: int | None = None
    try:
        Stem(value=stem)
        for _ in range(11):
            SourceURL(url=url)
            response = transport(
                url,
                {
                    "User-Agent": "Mozilla/5.0 pareto-model-research/1.0",
                    "Accept": "text/html,text/plain,application/json",
                },
            )
            SourceURL(url=response.url)
            status = response.status
            if status not in REDIRECTS:
                break
            location = response.headers.get("location")
            if not location:
                raise ValueError("Redirect missing location")
            url = urljoin(url, location)
        else:
            raise ValueError("Redirect limit exceeded")
        if not 200 <= status < 300:
            return SourceEntry(
                requestedUrl=requested,
                retrievedAt=stamp,
                status=status,
                error="HTTP failure; no retry or access-control bypass attempted",
            )
        return _archive_source(response, directory, stem, requested, stamp)
    except OSError, HTTPException, ValueError, LookupError:
        return SourceEntry(
            requestedUrl=requested,
            retrievedAt=stamp,
            status=status,
            error="Snapshot unavailable; inspect URL/network/output directory",
        )


def snapshot_sources(
    out: Path,
    urls: list[str],
    *,
    transport: Transport = https_get,
    clock: Callable[[], str] = now,
) -> SourceManifest:
    if not urls:
        raise ValueError("At least one URL required")
    for url in urls:
        SourceURL(url=url)
    out.mkdir(mode=0o700, parents=True)
    manifest = SourceManifest(
        sources=[
            snapshot_source(
                url, out, f"source-{i:02d}", transport=transport, clock=clock
            )
            for i, url in enumerate(urls, 1)
        ]
    )
    write_private(
        out / "manifest.json", (manifest.model_dump_json(indent=2) + "\n").encode()
    )
    return manifest
