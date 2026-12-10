"""Force claude-subscription to fetch its account's model list now.

Usage: uv run --locked python refresh_claude_catalog.py BACKUP_DIR [--store PATH] [--pi EXE]

The provider keeps its list for 24 hours and `pi update --models` leaves it
alone. This backs the store up to BACKUP_DIR, ages the provider's entry, starts
Pi interactively on a pseudo-terminal in an empty directory, and stops it once
the entry is rewritten. Pi refreshes catalogs only in interactive mode.
"""

import argparse
import json
import os
import pty
import select
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path

from pareto.evidence import write_private

PROVIDER = "claude-subscription"
DEFAULT_STORE = Path.home() / ".pi" / "agent" / "models-store.json"


def entry(store: Path) -> dict[str, object]:
    data = json.loads(store.read_text())
    if not isinstance(data, dict) or not isinstance(data.get(PROVIDER), dict):
        raise ValueError(f"{store} has no {PROVIDER} entry")
    return data[PROVIDER]


def checked_at(store: Path) -> object:
    return entry(store).get("checkedAt")


def age(store: Path) -> None:
    data = json.loads(store.read_text())
    data[PROVIDER]["checkedAt"] = 0
    temporary = store.with_name(store.name + ".tmp")
    temporary.write_text(json.dumps(data, indent=2))
    temporary.chmod(0o600)
    os.replace(temporary, store)


def stop(pid: int) -> None:
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            break
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if os.waitpid(pid, os.WNOHANG) != (0, 0):
                return
            time.sleep(0.05)
    os.waitpid(pid, 0)


def refresh(store: Path, pi: str, timeout: float) -> bool:
    """Run Pi until the provider entry is rewritten; True when it was."""
    scratch = tempfile.mkdtemp(prefix="pi-catalog-")
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(scratch)
        os.environ["TERM"] = "xterm-256color"
        os.execvp(pi, [pi, "--no-session"])
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and checked_at(store) == 0:
            ready, _, _ = select.select([fd], [], [], 0.2)
            if ready:
                try:
                    os.read(fd, 65536)
                except OSError:
                    break
        return checked_at(store) != 0
    finally:
        stop(pid)
        os.close(fd)
        shutil.rmtree(scratch, ignore_errors=True)


def main(arguments: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("backup", type=Path)
    parser.add_argument("--store", type=Path, default=DEFAULT_STORE)
    parser.add_argument("--pi", default="pi")
    parser.add_argument("--timeout", type=float, default=75)
    args = parser.parse_args(arguments)
    entry(args.store)
    write_private(args.backup / "models-store.before.json", args.store.read_bytes())
    age(args.store)
    if not refresh(args.store, args.pi, args.timeout):
        print(f"{PROVIDER} was not refreshed within {args.timeout:g}s", file=sys.stderr)
        return 1
    models = entry(args.store).get("models")
    ids = (
        sorted(
            str(model["id"])
            for model in models
            if isinstance(model, dict) and "id" in model
        )
        if isinstance(models, list)
        else []
    )
    print("\n".join(ids))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
