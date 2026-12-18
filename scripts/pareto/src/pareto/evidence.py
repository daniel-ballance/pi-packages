"""Bounded HTTPS and private evidence writes; no inference or credential storage."""

import json
import os
import stat
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from http.client import HTTPSConnection
from pathlib import Path
from typing import Protocol
from urllib.parse import urlsplit

from pydantic import Field

from pareto.boundaries import BoundaryModel
from pareto.process import run_child

MAX_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class Response:
    url: str
    status: int
    headers: dict[str, str]
    body: bytes


class Transport(Protocol):
    def __call__(self, url: str, headers: dict[str, str]) -> Response: ...


def now() -> str:
    return datetime.now(UTC).isoformat()


def digest(raw: bytes) -> str:
    return sha256(raw).hexdigest()


@dataclass(frozen=True)
class FileIdentity:
    device: int
    inode: int


def write_private(
    path: Path, raw: bytes, *, replace: FileIdentity | None = None
) -> FileIdentity:
    """Private at creation; replacement requires the original run-owned inode.

    Open without truncation or symlink following; verify the descriptor before
    modifying it. A substituted path cannot cause unrelated data to be overwritten.
    """
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    if replace is None:
        flags |= os.O_CREAT | os.O_EXCL
    descriptor = os.open(path, flags, 0o600)
    try:
        info = os.fstat(descriptor)
        identity = FileIdentity(info.st_dev, info.st_ino)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_nlink != 1
            or info.st_mode & 0o777 != 0o600
            or (replace is not None and identity != replace)
        ):
            raise ValueError("Not the private file owned by this run")
        if replace is not None:
            os.ftruncate(descriptor, 0)
        with os.fdopen(descriptor, "wb", closefd=False) as file:
            file.write(raw)
        return identity
    finally:
        os.close(descriptor)


def read_bounded(path: Path, limit: int) -> bytes:
    """Read a regular file of at most limit bytes, even if it grows after stat."""
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError("Input must be a regular file within its size bound")
    with path.open("rb") as file:
        raw = file.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Input exceeds its size bound")
    return raw


class WireResponse(BoundaryModel):
    url: str
    status: int = Field(ge=100, le=599)
    headers: dict[str, str]
    body: str = Field(max_length=MAX_BYTES * 2, pattern=r"^(?:[0-9a-f]{2})*$")


def https_get(url: str, headers: dict[str, str]) -> Response:
    """Request-wide 30s deadline enforced by terminating an isolated worker.

    DNS, connect, TLS, headers and slow chunks cannot extend the deadline.
    Credentials travel only through stdin, never argv, environment or logs.
    """
    environment = {"PATH": os.defpath, "LANG": "C.UTF-8"}
    for key in ("SSL_CERT_FILE", "SSL_CERT_DIR"):
        if (value := os.environ.get(key)) is not None:
            environment[key] = value
    result = run_child(
        [sys.executable, "-m", "pareto.http_worker"],
        env=environment,
        timeout=30,
        max_bytes=MAX_BYTES * 2 + 256 * 1024,
        input_bytes=json.dumps({"url": url, "headers": headers}).encode(),
    )
    parsed = WireResponse.model_validate_json(result.stdout)
    if parsed.url != url:
        raise ValueError("Request identity mismatch")
    return Response(
        parsed.url, parsed.status, parsed.headers, bytes.fromhex(parsed.body)
    )


def socket_get(url: str, headers: dict[str, str]) -> Response:
    """Worker operation only. Public callers must use the enforced deadline.

    Error and redirect bodies may contain private diagnostics and are never read.
    """
    parsed = urlsplit(url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 443)
    ):
        raise ValueError("Invalid HTTPS request")
    connection = HTTPSConnection(parsed.hostname, timeout=30)
    try:
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        connection.request("GET", target, headers=headers)
        response = connection.getresponse()
        public_headers = {key.lower(): value for key, value in response.getheaders()}
        raw = b""
        if 200 <= response.status < 300:
            declared = public_headers.get("content-length")
            if declared is not None and int(declared) > MAX_BYTES:
                raise ValueError("Response too large")
            raw = response.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise ValueError("Response too large")
        return Response(url, response.status, public_headers, raw)
    finally:
        connection.close()
