"""Deterministic child bounds; scripts never access credentials or the network."""

import sys
import time
from pathlib import Path

import pytest

from pareto.process import ChildFailure, run_child


def test_input_output_and_stderr() -> None:
    result = run_child(
        [
            sys.executable,
            "-c",
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.stderr.write('diagnostic')",
        ],
        input_bytes=b"request",
    )
    assert result.stdout == b"request"
    assert result.stderr == b"diagnostic"


@pytest.mark.parametrize("stream", ["stdout", "stderr"])
def test_delayed_chunks_have_whole_child_deadline(stream: str) -> None:
    started = time.monotonic()
    with pytest.raises(ChildFailure):
        run_child(
            [
                sys.executable,
                "-c",
                f"import sys,time; s=sys.{stream};\nwhile True: s.write('chunk'); s.flush(); time.sleep(.015)",
            ],
            timeout=0.15,
        )
    assert time.monotonic() - started < 2


@pytest.mark.parametrize(
    "code",
    [
        "import time; time.sleep(20)",
        "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(20)",
        "import sys; sys.stderr.write('SECRET'); sys.exit(7)",
    ],
)
def test_failures_are_generic_and_reaped(code: str) -> None:
    with pytest.raises(ChildFailure) as error:
        run_child([sys.executable, "-c", code], timeout=0.1)
    assert "SECRET" not in str(error.value)


@pytest.mark.parametrize("stream", ["stdout", "stderr"])
def test_output_bounds(stream: str) -> None:
    with pytest.raises(ChildFailure):
        run_child(
            [sys.executable, "-c", f"import sys; sys.{stream}.write('x'*100000)"],
            max_bytes=100,
        )


def test_missing_command_and_invalid_bounds() -> None:
    with pytest.raises(ChildFailure):
        run_child(["/does/not/exist"])
    for timeout, limit in [(0, 1), (1, 0)]:
        with pytest.raises(ValueError):
            run_child([sys.executable], timeout=timeout, max_bytes=limit)


def test_closed_streams_still_require_child_exit_before_deadline() -> None:
    with pytest.raises(ChildFailure):
        run_child(
            [
                sys.executable,
                "-c",
                "import os,time;os.close(1);os.close(2);time.sleep(20)",
            ],
            timeout=0.15,
        )


def test_large_input_and_environment() -> None:
    raw = b"x" * 200000
    result = run_child(
        [
            sys.executable,
            "-c",
            "import sys,os; sys.stdout.buffer.write(sys.stdin.buffer.read()+os.environ['TEST'].encode())",
        ],
        env={"TEST": "controlled"},
        max_bytes=300000,
        input_bytes=raw,
    )
    assert result.stdout == raw + b"controlled"


def test_descendant_with_inherited_pipe_is_killed(tmp_path: Path) -> None:
    marker = tmp_path / "pid"
    code = "import os,time; pid=os.fork();\nif pid==0: time.sleep(20)\nelse: open(os.environ['PID_FILE'],'w').write(str(pid))"
    with pytest.raises(ChildFailure):
        run_child(
            [sys.executable, "-c", code], env={"PID_FILE": str(marker)}, timeout=0.2
        )
    pid = int(marker.read_text())
    # A briefly unreaped grandchild can be a zombie, but cannot keep running.
    status = Path(f"/proc/{pid}/stat")

    def stopped() -> bool:
        try:
            return status.read_text().split()[2] == "Z"
        except FileNotFoundError:
            return True

    deadline = time.monotonic() + 1
    while not stopped() and time.monotonic() < deadline:
        time.sleep(0.005)
    assert stopped()
