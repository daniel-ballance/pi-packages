"""POSIX bounded child execution: no shell, no diagnostics or secrets in errors."""

import os
import selectors
import signal
import subprocess
import time
from contextlib import suppress
from dataclasses import dataclass
from typing import IO


class ChildFailure(OSError):
    """A generic error; child output is deliberately withheld."""


@dataclass(frozen=True)
class ChildOutput:
    stdout: bytes
    stderr: bytes


def _write_input(
    selector: selectors.BaseSelector, stream: IO[bytes], pending: memoryview[int]
) -> memoryview[int]:
    written = os.write(stream.fileno(), pending[:65536])
    pending = pending[written:]
    if not pending:
        selector.unregister(stream)
        stream.close()
    return pending


def _read_output(
    selector: selectors.BaseSelector, fd: int, target: bytearray, max_bytes: int
) -> None:
    chunk = os.read(fd, 65536)
    if not chunk:
        selector.unregister(fd)
        return
    if len(target) + len(chunk) > max_bytes:
        raise ChildFailure("Child output exceeded bound; details withheld")
    target.extend(chunk)


def _exchange(
    child: subprocess.Popen[bytes], input_bytes: bytes, deadline: float, max_bytes: int
) -> ChildOutput:
    """Feed stdin while draining stdout and stderr under separate byte limits."""
    if child.stdin is None or child.stdout is None or child.stderr is None:
        raise ChildFailure("Child failed; details withheld")
    stdout, stderr = bytearray(), bytearray()
    output = {child.stdout.fileno(): stdout, child.stderr.fileno(): stderr}
    pending = memoryview(input_bytes)
    with selectors.DefaultSelector() as selector:
        for stream in (child.stdout, child.stderr):
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ)
        os.set_blocking(child.stdin.fileno(), False)
        if pending:
            selector.register(child.stdin, selectors.EVENT_WRITE)
        else:
            child.stdin.close()
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ChildFailure("Child deadline exceeded; details withheld")
            for key, event in selector.select(remaining):
                if event & selectors.EVENT_WRITE:
                    pending = _write_input(selector, child.stdin, pending)
                else:
                    _read_output(selector, key.fd, output[key.fd], max_bytes)
    remaining = deadline - time.monotonic()
    if remaining <= 0 or child.wait(timeout=remaining) != 0:
        raise ChildFailure("Child failed; details withheld")
    return ChildOutput(bytes(stdout), bytes(stderr))


def _terminate_group(child: subprocess.Popen[bytes]) -> None:
    """Descendants can hold pipes and files even after the direct child exits."""
    with suppress(ProcessLookupError):
        os.killpg(child.pid, signal.SIGTERM)
    with suppress(subprocess.TimeoutExpired):
        child.wait(timeout=0.25)
    with suppress(ProcessLookupError):
        os.killpg(child.pid, signal.SIGKILL)
    child.wait()


def run_child(
    arguments: list[str],
    *,
    env: dict[str, str] | None = None,
    timeout: float = 30,
    max_bytes: int = 256 * 1024,
    input_bytes: bytes = b"",
) -> ChildOutput:
    """Deadline includes startup, input, both output streams and child exit.

    Nonblocking pipes avoid a slow/chunked writer defeating the deadline. A
    separate process group is terminated/reaped before callers remove files.
    """
    if timeout <= 0 or max_bytes < 1:
        raise ValueError("Invalid child bounds")
    deadline = time.monotonic() + timeout
    try:
        with subprocess.Popen(
            arguments,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            start_new_session=True,
        ) as child:
            try:
                return _exchange(child, input_bytes, deadline, max_bytes)
            finally:
                _terminate_group(child)
    except OSError, subprocess.TimeoutExpired:
        raise ChildFailure("Child failed; details withheld") from None
