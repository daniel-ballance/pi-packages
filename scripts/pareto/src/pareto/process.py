"""POSIX bounded child execution: no shell, no diagnostics or secrets in errors."""

import os
import selectors
import signal
import subprocess
import time
from contextlib import suppress
from dataclasses import dataclass


class ChildFailure(OSError):
    """A generic error; child output is deliberately withheld."""


@dataclass(frozen=True)
class ChildOutput:
    stdout: bytes
    stderr: bytes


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
                if child.stdin is None or child.stdout is None or child.stderr is None:
                    raise ChildFailure("Child failed; details withheld")
                output = {
                    child.stdout.fileno(): bytearray(),
                    child.stderr.fileno(): bytearray(),
                }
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
                            raise ChildFailure(
                                "Child deadline exceeded; details withheld"
                            )
                        for key, event in selector.select(remaining):
                            if event & selectors.EVENT_WRITE:
                                written = os.write(key.fd, pending[:65536])
                                pending = pending[written:]
                                if not pending:
                                    selector.unregister(key.fd)
                                    child.stdin.close()
                            else:
                                chunk = os.read(key.fd, 65536)
                                if not chunk:
                                    selector.unregister(key.fd)
                                else:
                                    target = output[key.fd]
                                    if len(target) + len(chunk) > max_bytes:
                                        raise ChildFailure(
                                            "Child output exceeded bound; details withheld"
                                        )
                                    target.extend(chunk)
                remaining = deadline - time.monotonic()
                if remaining <= 0 or child.wait(timeout=remaining) != 0:
                    raise ChildFailure("Child failed; details withheld")
                return ChildOutput(
                    bytes(output[child.stdout.fileno()]),
                    bytes(output[child.stderr.fileno()]),
                )
            finally:
                # Descendants can hold pipes/files even when the direct child exits.
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGTERM)
                with suppress(subprocess.TimeoutExpired):
                    child.wait(timeout=0.25)
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
                child.wait()
    except OSError, subprocess.TimeoutExpired:
        raise ChildFailure("Child failed; details withheld") from None
