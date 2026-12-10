"""Bounded worker protocol, socket failure isolation and whole-request deadlines."""

import io
import json
import sys
from pathlib import Path

import pytest

from pareto import http_worker
from pareto.evidence import MAX_BYTES, Response, WireResponse, https_get
from pareto.process import ChildFailure, ChildOutput, run_child


def input_stream(monkeypatch: pytest.MonkeyPatch, raw: bytes) -> None:
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw)))


def test_worker_bounded_valid_response(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    input_stream(
        monkeypatch, b'{"url":"https://cursor.com/","headers":{"x-api-key":"SECRET"}}'
    )

    def get(url: str, headers: dict[str, str]) -> Response:
        assert headers == {"x-api-key": "SECRET"}
        return Response(url, 200, {"content-type": "text/plain"}, b"data")

    monkeypatch.setattr(http_worker, "socket_get", get)
    assert http_worker.main() == 0
    captured = capsys.readouterr()
    wire = WireResponse.model_validate_json(captured.out)
    assert bytes.fromhex(wire.body) == b"data"
    assert "SECRET" not in captured.out + captured.err


@pytest.mark.parametrize(
    "raw",
    [
        b"x" * 65537,
        b"malformed SECRET",
        b'{"url":"https://cursor.com/","headers":[],"apiKey":"SECRET"}',
        b'{"url":"http://cursor.com/","headers":{}}',
    ],
)
def test_worker_invalid_input_no_output(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], raw: bytes
) -> None:
    input_stream(monkeypatch, raw)
    assert http_worker.main() == 1
    captured = capsys.readouterr()
    assert captured.out == captured.err == ""


def test_worker_socket_failure_withheld(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    input_stream(monkeypatch, b'{"url":"https://cursor.com/","headers":{}}')

    def fail(url: str, headers: dict[str, str]) -> Response:
        raise OSError("SECRET_DIAGNOSTIC")

    monkeypatch.setattr(http_worker, "socket_get", fail)
    assert http_worker.main() == 1
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize("url", ["https://cursor.com/", "https://different.test/"])
def test_parent_protocol_response_and_identity(
    monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    def child(
        arguments: list[str],
        *,
        timeout: float,
        max_bytes: int,
        input_bytes: bytes,
        env: dict[str, str],
    ) -> ChildOutput:
        assert timeout == 30
        assert max_bytes == MAX_BYTES * 2 + 256 * 1024
        assert json.loads(input_bytes)["url"] == "https://cursor.com/"
        return ChildOutput(
            WireResponse(url=url, status=200, headers={}, body=b"response".hex())
            .model_dump_json()
            .encode(),
            b"",
        )

    monkeypatch.setattr("pareto.evidence.run_child", child)
    if url.endswith("different.test/"):
        with pytest.raises(ValueError, match="identity mismatch"):
            https_get("https://cursor.com/", {})
    else:
        assert https_get(url, {}).body == b"response"


def test_worker_module_entry_exits_without_logging(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import runpy

    input_stream(monkeypatch, b"SECRET_INVALID_INPUT")
    path = Path(__file__).resolve().parents[1] / "src/pareto/http_worker.py"
    with pytest.raises(SystemExit) as error:
        runpy.run_path(str(path), run_name="__main__")
    assert error.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == captured.err == ""


def test_https_worker_environment_does_not_inherit_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ARTIFICIAL_ANALYSIS_API_KEY", "SECRET_AMBIENT")
    monkeypatch.setenv("SSL_CERT_FILE", "/controlled/public-cert.pem")
    monkeypatch.setenv("SSL_CERT_DIR", "/controlled/public-certs")

    def child(
        arguments: list[str],
        *,
        timeout: float,
        max_bytes: int,
        input_bytes: bytes,
        env: dict[str, str] | None = None,
    ) -> ChildOutput:
        assert env is not None, "Worker inherits credential-bearing environment"
        assert "ARTIFICIAL_ANALYSIS_API_KEY" not in env
        assert "SECRET_AMBIENT" not in env.values()
        assert env["SSL_CERT_FILE"] == "/controlled/public-cert.pem"
        assert env["SSL_CERT_DIR"] == "/controlled/public-certs"
        assert set(env) == {"PATH", "LANG", "SSL_CERT_FILE", "SSL_CERT_DIR"}
        return ChildOutput(
            WireResponse(url="https://cursor.com/", status=200, headers={}, body="")
            .model_dump_json()
            .encode(),
            b"",
        )

    monkeypatch.setattr("pareto.evidence.run_child", child)
    assert https_get("https://cursor.com/", {"x-api-key": "SECRET_STDIN"}).status == 200


def test_real_isolated_worker_rejects_invalid_url_without_network() -> None:
    with pytest.raises(ChildFailure):
        https_get("http://cursor.com/", {"x-api-key": "SECRET"})


def test_request_delayed_chunks_enforced_by_process_not_read_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def child(
        arguments: list[str],
        *,
        timeout: float,
        max_bytes: int,
        input_bytes: bytes,
        env: dict[str, str],
    ) -> ChildOutput:
        assert timeout == 30
        script = "import sys,time; sys.stdin.buffer.read();\nwhile True: sys.stdout.write('chunk');sys.stdout.flush();time.sleep(.015)"
        return run_child(
            [sys.executable, "-c", script],
            timeout=0.15,
            max_bytes=max_bytes,
            input_bytes=input_bytes,
            env=env,
        )

    monkeypatch.setattr("pareto.evidence.run_child", child)
    with pytest.raises(ChildFailure):
        https_get("https://cursor.com/", {"x-api-key": "SECRET"})


def test_private_manifest_replacement_checks_ownership_and_not_symlinks(
    tmp_path: Path,
) -> None:
    from pareto.evidence import write_private

    path, unrelated = tmp_path / "owned", tmp_path / "unrelated"
    identity = write_private(path, b"first")
    write_private(unrelated, b"unrelated")
    with pytest.raises(ValueError, match="owned by this run"):
        write_private(unrelated, b"overwrite", replace=identity)
    assert unrelated.read_bytes() == b"unrelated"
    path.unlink()
    path.symlink_to(unrelated)
    with pytest.raises(OSError):
        write_private(path, b"overwrite", replace=identity)
    assert unrelated.read_bytes() == b"unrelated"


def test_private_manifest_rejects_hardlinks_permissions_and_closes_descriptor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    from pareto.evidence import write_private

    path = tmp_path / "owned"
    identity = write_private(path, b"owned")
    link = tmp_path / "link"
    link.hardlink_to(path)
    with pytest.raises(ValueError):
        write_private(path, b"overwrite", replace=identity)
    link.unlink()
    path.chmod(0o644)
    with pytest.raises(ValueError):
        write_private(path, b"overwrite", replace=identity)
    assert path.read_bytes() == b"owned"
    path.chmod(0o600)
    original = os.open
    descriptors: list[int] = []

    def opened(path: Path, flags: int, mode: int) -> int:
        fd = original(path, flags, mode)
        descriptors.append(fd)
        return fd

    def failed(fd: int, mode: str, *, closefd: bool) -> io.BufferedWriter:
        raise OSError("write failure")

    monkeypatch.setattr("pareto.evidence.os.open", opened)
    monkeypatch.setattr("pareto.evidence.os.fdopen", failed)
    with pytest.raises(OSError):
        write_private(path, b"updated", replace=identity)
    assert len(descriptors) == 1
    with pytest.raises(OSError):
        os.fstat(descriptors[0])
