"""Exercise the real request adapter with an isolated HTTP connection boundary."""

import os
from pathlib import Path

import pytest

from pareto.evidence import MAX_BYTES, https_get, now, socket_get, write_private


class FakeResponse:
    def __init__(
        self, status: int, headers: list[tuple[str, str]], body: bytes
    ) -> None:
        self.status = status
        self.headers = headers
        self.body = body
        self.reads: list[int] = []

    def getheaders(self) -> list[tuple[str, str]]:
        return self.headers

    def read(self, limit: int) -> bytes:
        self.reads.append(limit)
        return self.body[:limit]


class FakeConnection:
    def __init__(self, response: FakeResponse) -> None:
        self.response = response
        self.requests: list[tuple[str, str, dict[str, str]]] = []
        self.closed = False

    def request(self, method: str, target: str, *, headers: dict[str, str]) -> None:
        self.requests.append((method, target, headers))

    def getresponse(self) -> FakeResponse:
        return self.response

    def close(self) -> None:
        self.closed = True


def install(monkeypatch: pytest.MonkeyPatch, connection: FakeConnection) -> None:
    def create(hostname: str, *, timeout: int) -> FakeConnection:
        assert hostname == "cursor.com"
        assert timeout == 30
        return connection

    monkeypatch.setattr("pareto.evidence.HTTPSConnection", create)


def test_request_bounds_target_headers_and_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    response = FakeResponse(
        200, [("Content-Length", "4"), ("Content-Type", "text/plain")], b"text"
    )
    connection = FakeConnection(response)
    install(monkeypatch, connection)
    result = socket_get(
        "https://cursor.com/path?page=1#fragment", {"accept": "text/plain"}
    )
    assert result.body == b"text"
    assert result.status == 200
    assert result.headers["content-type"] == "text/plain"
    assert response.reads == [MAX_BYTES + 1]
    assert connection.requests == [("GET", "/path?page=1", {"accept": "text/plain"})]
    assert connection.closed


@pytest.mark.parametrize("status", [301, 302, 307, 403, 429, 500])
def test_does_not_read_error_or_redirect_body(
    monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    response = FakeResponse(
        status, [("Location", "https://evil.test/")], b"SECRET_DIAGNOSTIC"
    )
    connection = FakeConnection(response)
    install(monkeypatch, connection)
    result = socket_get("https://cursor.com", {})
    assert result.body == b""
    assert response.reads == []
    assert len(connection.requests) == 1
    assert connection.requests[0][1] == "/"
    assert connection.closed


@pytest.mark.parametrize(
    ("headers", "body"),
    [
        ([("Content-Length", str(MAX_BYTES + 1))], b""),
        ([("Content-Length", "invalid")], b""),
        ([], b"x" * (MAX_BYTES + 1)),
    ],
)
def test_bounds_close_on_failure(
    monkeypatch: pytest.MonkeyPatch, headers: list[tuple[str, str]], body: bytes
) -> None:
    connection = FakeConnection(FakeResponse(200, headers, body))
    install(monkeypatch, connection)
    with pytest.raises(ValueError):
        socket_get("https://cursor.com/", {})
    assert connection.closed


@pytest.mark.parametrize(
    "url",
    [
        "http://cursor.com/",
        "https:///",
        "https://user:password@cursor.com/",
        "https://cursor.com:444/",
    ],
)
def test_invalid_request_never_connects(url: str) -> None:
    with pytest.raises(ValueError):
        socket_get(url, {})


def test_private_at_creation_under_permissive_umask(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = os.open
    modes: list[int] = []

    def observe(path: Path, flags: int, mode: int) -> int:
        descriptor = original(path, flags, mode)
        modes.append(os.fstat(descriptor).st_mode & 0o777)
        return descriptor

    monkeypatch.setattr("pareto.evidence.os.open", observe)
    previous = os.umask(0)
    try:
        write_private(tmp_path / "evidence", b"private")
    finally:
        os.umask(previous)
    assert modes == [0o600]
    assert (tmp_path / "evidence").stat().st_mode & 0o777 == 0o600


def test_request_uses_enforced_deadline_not_socket_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connection = FakeConnection(FakeResponse(200, [], b"complete after slow chunks"))
    install(monkeypatch, connection)

    def expired(
        arguments: list[str],
        *,
        timeout: float,
        max_bytes: int,
        input_bytes: bytes,
        env: dict[str, str],
    ) -> None:
        assert timeout == 30
        assert b"SECRET" in input_bytes
        assert all("SECRET" not in arg for arg in arguments)
        raise TimeoutError("request deadline")

    monkeypatch.setattr("pareto.evidence.run_child", expired, raising=False)
    with pytest.raises(TimeoutError):
        https_get("https://cursor.com", {"x-api-key": "SECRET"})


def test_clock_and_exclusive_private_write(tmp_path: Path) -> None:
    from datetime import datetime

    assert datetime.fromisoformat(now()).utcoffset() is not None
    path = tmp_path / "private"
    identity = write_private(path, b"first")
    assert path.stat().st_mode & 0o777 == 0o600
    with pytest.raises(FileExistsError):
        write_private(path, b"second")
    assert path.read_bytes() == b"first"
    write_private(path, b"manifest refresh", replace=identity)
    assert path.read_bytes() == b"manifest refresh"
