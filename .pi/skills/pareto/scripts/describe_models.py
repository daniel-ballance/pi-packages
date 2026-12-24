"""Read AA's per-evaluation scores, overlay the labs, and finish the menu.

Usage:
  uv run --project scripts/pareto --locked python describe_models.py \
      read REPORT OUT
  uv run --project scripts/pareto --locked python describe_models.py \
      overlay REPORT EVALS POLICY OUT
  uv run --project scripts/pareto --locked python describe_models.py \
      draft REPORT EVALS POLICY OUT

The AA Free API returns only rounded composites. Each public model page embeds
every effort's full record, including the private evaluations, in its Next.js
payload. `read` opens /models/<aaSlug> for every measured configuration in REPORT;
one page covers all of a release's efforts. It keeps only allowlisted numbers.
Page content is untrusted: no page text reaches a description.

`overlay` writes one table of every lab's frontier, sorted by score, with the gaps
that suggest groups and the entries it left out. POLICY only marks which entries
the menu holds today.

`draft` finishes a menu whose picks are already made. In POLICY, list the models in
menu order and start each description with "<Group> work, main: <role>" or
"<Group> work, alternate: <role>". `draft` keeps the group and role and rewrites the
rest: the AA facts, and a next step to the following group's main. Run it again on
its own output: unchanged bytes mean the facts are current.
"""

import json
import re
import shutil
import sys
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import JsonValue

from pareto.aa import JSON_OBJECT
from pareto.analysis import Report, Row, policy_projection
from pareto.boundaries import BoundaryModel, Timestamp
from pareto.evaluations import (
    EvalRecord,
    extract,
    missing_fields,
    payload,
    records,
)
from pareto.evidence import write_private
from pareto.overlay import overlay_markdown

if TYPE_CHECKING:
    from playwright.sync_api import Browser, Playwright

SITE = "https://artificialanalysis.ai/models/"
INSTALL_HINT = (
    "Install Chromium, or run: uv run --project scripts/pareto --locked "
    "playwright install --only-shell chromium"
)
PAGE_TIMEOUT_MS = 90_000

type OpenPage = Callable[[str], tuple[str, int, list[str]]]

HIGHEST = "Highest menu entry; if still blocked, return evidence to the parent."
ENTRY = re.compile(
    r"^(?P<group>\w+) work, (?P<kind>main|alternate): (?P<role>\S.*?\.)"
    r"(?: \(AA [^()]+\) (?:Next: \S+\.|Highest \S[^;]* entry; if still blocked, "
    r"return evidence to the parent\.))?$"
)


class Page(BoundaryModel):
    requested: str
    final: str
    status: int


class EvalSnapshot(BoundaryModel):
    schemaVersion: Literal[1]
    retrievedAt: Timestamp
    pages: list[Page]
    models: list[EvalRecord]
    missing: list[str]


def read(report: Report, open_page: OpenPage) -> EvalSnapshot:
    wanted = {
        row.aaId: row.aaSlug
        for row in report.rows
        if row.status == "measured" and row.aaId and row.aaSlug
    }
    pages: list[Page] = []
    found: dict[str, EvalRecord] = {}
    for aa_id, slug in wanted.items():
        if aa_id in found:
            continue
        url = SITE + slug
        final, status, scripts = open_page(url)
        pages.append(Page(requested=url, final=final, status=status))
        if status != 200:
            continue
        for record in records(payload(scripts)):
            if record.get("id") in wanted:
                found[str(record["id"])] = extract(record)
    return EvalSnapshot(
        schemaVersion=1,
        retrievedAt=datetime.now(UTC).isoformat(),
        pages=pages,
        models=[found[id] for id in wanted if id in found],
        missing=[id for id in wanted if id not in found],
    )


def launch(playwright: Playwright) -> Browser:
    """Playwright's own Chromium, or the system's when that is not installed."""
    from playwright.sync_api import Error

    try:
        return playwright.chromium.launch()
    except Error as error:
        system = shutil.which("chromium")
        if system is None:
            first = error.message.splitlines()[0]
            raise SystemExit(f"{first}\n{INSTALL_HINT}") from error
        return playwright.chromium.launch(executable_path=system)


@contextmanager
def browser() -> Generator[OpenPage]:
    """One headless Chromium page; returns final URL, status and script texts."""
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        chromium = launch(playwright)
        page = chromium.new_page()

        def open_page(url: str) -> tuple[str, int, list[str]]:
            """Read flight chunks from script elements because self.__next_f
            stops being an array after hydration.
            """
            response = page.goto(url, wait_until="load", timeout=PAGE_TIMEOUT_MS)
            status = response.status if response is not None else 0
            return page.url, status, page.locator("script").all_text_contents()

        try:
            yield open_page
        finally:
            chromium.close()


def number(value: float) -> str:
    return f"{value:g}"


def money(value: float) -> str:
    return f"${value:.2f}" if value < 10 else f"${value:.0f}"


def facts(row: Row, record: EvalRecord | None) -> str:
    if row.score is None or row.cost is None:
        return "(AA has not scored it)"
    parts = [f"AA {number(row.score)}", f"{money(row.cost)}/task"]
    seconds = record.values.get("timePerTask") if record else None
    if seconds is not None:
        parts.append(f"~{max(1, round(seconds / 60))} min/task")
    return "(" + ", ".join(parts) + ")"


@dataclass(frozen=True)
class Pick:
    row: Row
    group: str
    kind: str
    role: str


def picks(report: Report, policy: dict[str, JsonValue]) -> list[Pick]:
    """The menu's choices in order; every problem is reported at once."""
    rows = {row.id: row for row in report.rows}
    listed = policy_projection(json.dumps({"models": policy.get("models")}).encode())
    found: list[Pick] = []
    problems: list[str] = []
    for entry in listed.models:
        match = ENTRY.match(entry.description or "")
        row = rows.get(entry.id)
        if match is None:
            problems.append(
                f"{entry.id}: start with '<Group> work, main: <role>.' "
                "or '<Group> work, alternate: <role>.'"
            )
        if row is None:
            problems.append(f"{entry.id}: Pi does not offer it")
        if match is not None and row is not None:
            found.append(Pick(row, match["group"], match["kind"], match["role"]))
    for group in dict.fromkeys(pick.group for pick in found):
        mains = sum(pick.group == group and pick.kind == "main" for pick in found)
        if mains != 1:
            problems.append(f"{group}: needs one main, has {mains}")
    if problems:
        raise SystemExit("\n".join(problems))
    return found


def describe(
    report: Report, snapshot: EvalSnapshot, chosen: list[Pick]
) -> list[dict[str, str]]:
    by_aa = {record.aaId: record for record in snapshot.models}
    groups = list(dict.fromkeys(pick.group for pick in chosen))
    mains = {pick.group: pick.row.id for pick in chosen if pick.kind == "main"}
    following = dict(zip(groups, groups[1:], strict=False))
    models = []
    for pick in chosen:
        step = (
            f"Next: {mains[following[pick.group]]}."
            if pick.group in following
            else HIGHEST
        )
        fact = facts(pick.row, by_aa.get(pick.row.aaId or ""))
        text = f"{pick.group} work, {pick.kind}: {pick.role} {fact} {step}"
        models.append({"id": pick.row.id, "description": text})
    return models


def coverage(report: Report, chosen: list[Pick]) -> list[str]:
    """Subscription pools with no entry in a group."""
    held = {(pick.group, pick.row.pool) for pick in chosen}
    return [
        f"{group}: no {pool.id} entry"
        for group in dict.fromkeys(pick.group for pick in chosen)
        for pool in report.config.subscriptionPools
        if (group, pool.id) not in held
    ]


def load_report(path: str) -> Report:
    return Report.model_validate_json(Path(path).read_bytes())


def run_read(report_path: str, out: str, open_page: OpenPage | None) -> None:
    report = load_report(report_path)
    if open_page is None:
        with browser() as page:
            snapshot = read(report, page)
    else:
        snapshot = read(report, open_page)
    write_private(Path(out), (snapshot.model_dump_json(indent=2) + "\n").encode())
    print(f"{len(snapshot.models)} records from {len(snapshot.pages)} pages")
    for page in snapshot.pages:
        if page.status != 200:
            print(f"  page {page.requested}: HTTP {page.status}")
    for id in snapshot.missing:
        print(f"  missing AA record {id}")
    for field in missing_fields(snapshot.models):
        print(f"  RENAMED? no record has {field}; update pareto/evaluations.py")


def main(arguments: list[str], open_page: OpenPage | None = None) -> int:
    match arguments:
        case ["read", report_path, out]:
            run_read(report_path, out, open_page)
            return 0
        case [
            "overlay" | "draft" as command,
            report_path,
            evals_path,
            policy_path,
            out,
        ]:
            report = load_report(report_path)
            snapshot = EvalSnapshot.model_validate_json(Path(evals_path).read_bytes())
            raw = Path(policy_path).read_bytes()
            if command == "overlay":
                menu = [entry.id for entry in policy_projection(raw).models]
                text = overlay_markdown(report, snapshot.models, menu)
                write_private(Path(out), text.encode())
                print(text)
                return 0
            policy = JSON_OBJECT.validate_json(raw)
            chosen = picks(report, policy)
            document = {**policy, "models": describe(report, snapshot, chosen)}
            text = json.dumps(document, indent=2, ensure_ascii=False) + "\n"
            write_private(Path(out), text.encode())
            print("\n".join([f"{len(chosen)} entries", *coverage(report, chosen)]))
            return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
