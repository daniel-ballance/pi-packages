"""Read AA's per-evaluation scores and draft subagent menu descriptions.

Usage:
  uv run --project scripts/pareto --locked python describe_models.py \
      read REPORT OUT
  uv run --project scripts/pareto --locked python describe_models.py \
      draft REPORT EVALS POLICY OUT

The AA Free API returns only the composite and capability indexes. Each public
model page embeds every effort's full record, including the private
evaluations, in its Next.js payload. `read` opens /models/<aaSlug> with
Playwright for every subagent menu entry in REPORT. AA redirects that address to
the release page, which lists all of the release's efforts. It keeps only the
allowlisted numeric fields of the records whose id matches a menu entry's aaId.
Page content is untrusted: no page text reaches a description.

`draft` writes POLICY with its `models` replaced by each pool's subagent ladder
from REPORT. A description's role text is carried over from POLICY when the entry
already has one in the contract format; otherwise the role is drafted from the
private evaluations. The facts and the next step are always recomputed. Run it
again on the edited policy: an unchanged output means the facts are current.
"""

import json
import re
import sys
from collections.abc import Callable, Generator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import JsonValue

from pareto.aa import JSON_OBJECT
from pareto.analysis import Report, Row
from pareto.boundaries import BoundaryModel, Timestamp
from pareto.evaluations import EVALS as EVALS
from pareto.evaluations import FIELDS as FIELDS
from pareto.evaluations import MODELS_KEY as MODELS_KEY
from pareto.evaluations import (
    OPERATIONAL,
    EvalRecord,
    extract,
    payload,
    records,
)
from pareto.evaluations import PUSH as PUSH
from pareto.evaluations import Eval as Eval
from pareto.evaluations import lookup as lookup
from pareto.evidence import write_private
from pareto.roles import EDGE as EDGE
from pareto.roles import LIMIT as LIMIT
from pareto.roles import SPREAD as SPREAD
from pareto.roles import STRONG_FLOOR as STRONG_FLOOR
from pareto.roles import TRAIT_EDGE as TRAIT_EDGE
from pareto.roles import WEAK_CEILING as WEAK_CEILING
from pareto.roles import (
    Signal,
    drafted_role,
    signals,
    strengths,
)
from pareto.roles import mean as mean
from pareto.roles import percentile as percentile
from pareto.roles import traits as traits
from pareto.roles import weaknesses as weaknesses

SITE = "https://artificialanalysis.ai/models/"
INSTALL_HINT = (
    "Install the browser once: uv run --project scripts/pareto --locked "
    "playwright install --only-shell chromium"
)
PAGE_TIMEOUT_MS = 90_000

type OpenPage = Callable[[str], tuple[str, int, list[str]]]


POOL_NAMES = {
    "chatgpt": "ChatGPT",
    "claude": "Claude",
    "grok": "Grok",
    "google-ai-ultra": "Google AI Ultra",
}
TOP = "entry; if still blocked, return evidence to the parent."
DESCRIPTION = re.compile(
    r"^(?P<role>\S.*\.) \(AA [^()]+\) "
    r"(?:Next: \S+\.|Highest \S[^;]* entry; if still blocked, "
    r"return evidence to the parent\.)$"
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


def menu(report: Report, order: list[str]) -> list[tuple[str, list[Row]]]:
    """Each pool's subagent ladder, pools in POLICY order, then REPORT order."""
    rows = {row.id: row for row in report.rows}
    pools = {view.pool: view.subagents.frontier for view in report.views.pools}

    def rank(pool: str) -> int:
        return order.index(pool) if pool in order else len(order)

    ordered = sorted(pools, key=rank)
    return [(pool, [rows[id] for id in pools[pool]]) for pool in ordered]


def read(report: Report, open_page: OpenPage) -> EvalSnapshot:
    wanted = {
        row.aaId: row.aaSlug
        for _, ladder in menu(report, [])
        for row in ladder
        if row.aaId and row.aaSlug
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


@contextmanager
def browser() -> Generator[OpenPage]:  # pragma: no cover - needs network and Chromium
    """One headless Chromium page; returns final URL, status and script texts."""
    from playwright.sync_api import Error, sync_playwright

    with sync_playwright() as playwright:
        try:
            chromium = playwright.chromium.launch()
        except Error as error:
            first = error.message.splitlines()[0]
            raise SystemExit(f"{first}\n{INSTALL_HINT}") from error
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
    parts = [f"AA {number(row.score or 0)}", f"{money(row.cost or 0)}/task"]
    seconds = record.values.get("timePerTask") if record else None
    if seconds is not None:
        parts.append(f"~{max(1, round(seconds / 60))} min/task")
    return "(" + ", ".join(parts) + ")"


def carried_role(description: str | None) -> str | None:
    """Recover a role using the contract in global/tests/test_model_policy.py."""
    match = DESCRIPTION.match(description or "")
    return match.group("role") if match else None


def describe(
    report: Report, snapshot: EvalSnapshot, policy: dict[str, JsonValue]
) -> tuple[list[dict[str, str]], list[str]]:
    listed = policy.get("models")
    previous = {
        str(entry.get("id")): entry.get("description")
        for entry in (listed if isinstance(listed, list) else [])
        if isinstance(entry, dict)
    }
    by_aa = {record.aaId: record for record in snapshot.models}
    providers = [str(id).split("/", 1)[0] for id in previous]
    pool_of = {
        provider: pool.id
        for pool in report.config.subscriptionPools
        for provider in pool.providers
    }
    order = list(dict.fromkeys(pool_of.get(p, p) for p in providers))
    models: list[dict[str, str]] = []
    notes: list[str] = []
    ladders = menu(report, order)
    entries = [
        (row, by_aa.get(row.aaId or "")) for _, ladder in ladders for row in ladder
    ]
    profile = signals(entries)
    for pool, ladder in ladders:
        seen_strengths: set[str] = set()
        for index, row in enumerate(ladder):
            record = by_aa.get(row.aaId or "")
            old = previous.get(row.id)
            carried = carried_role(old if isinstance(old, str) else None)
            suggestion = drafted_role(profile[row.id], seen_strengths)
            seen_strengths.update(s.eval.strong for s in strengths(profile[row.id]))
            role = carried or suggestion
            if index + 1 < len(ladder):
                step = f"Next: {ladder[index + 1].id}."
            else:
                step = f"Highest {POOL_NAMES.get(pool, pool)} {TOP}"
            models.append(
                {"id": row.id, "description": f"{role} {facts(row, record)} {step}"}
            )
            notes.append(
                profile_line(row, record, profile[row.id], carried, suggestion)
            )
    for id in previous:
        if id not in {model["id"] for model in models}:
            notes.append(f"removed {id}: no longer on its pool's subagent ladder")
    return models, notes


def profile_line(
    row: Row,
    record: EvalRecord | None,
    items: list[Signal],
    carried: str | None,
    suggestion: str,
) -> str:
    lines = [f"{row.id}  AA {number(row.score or 0)}  {money(row.cost or 0)}/task"]
    if record is None:
        lines.append("  no AA evaluation record")
    for s in items:
        lines.append(
            f"  {s.eval.kind:<7} {s.eval.name:<36} {number(round(s.value, 3)):>8}"
            f"  p{round(s.percentile * 100):>3}  {round(s.delta * 100):+4d}"
            f"  model {round(s.model_delta * 100):+4d}"
        )
    if record is not None:
        for key in OPERATIONAL:
            if key in record.values:
                lines.append(f"  {key:<44} {number(round(record.values[key], 1)):>8}")
    lines.append(f"  suggested: {suggestion}")
    if carried is None:
        lines.append("  role: NEW (suggested text used; review it)")
    elif carried != suggestion:
        lines.append(f"  role: carried over: {carried}")
    return "\n".join(lines)


def load_report(path: str) -> Report:
    return Report.model_validate_json(Path(path).read_bytes())


def main(arguments: list[str], open_page: OpenPage | None = None) -> int:
    if arguments[:1] == ["read"] and len(arguments) == 3:
        report = load_report(arguments[1])
        if open_page is None:  # pragma: no cover - needs network and Chromium
            with browser() as page:
                snapshot = read(report, page)
        else:
            snapshot = read(report, open_page)
        write_private(
            Path(arguments[2]), (snapshot.model_dump_json(indent=2) + "\n").encode()
        )
        print(f"{len(snapshot.models)} records from {len(snapshot.pages)} pages")
        for page in snapshot.pages:
            if page.status != 200:
                print(f"  page {page.requested}: HTTP {page.status}")
        for id in snapshot.missing:
            print(f"  missing AA record {id}")
        return 0
    if arguments[:1] == ["draft"] and len(arguments) == 5:
        _, report_path, evals_path, policy_path, out = arguments
        report = load_report(report_path)
        snapshot = EvalSnapshot.model_validate_json(Path(evals_path).read_bytes())
        policy = JSON_OBJECT.validate_json(Path(policy_path).read_bytes())
        models, notes = describe(report, snapshot, policy)
        document = {**policy, "models": models}
        raw = json.dumps(document, indent=2, ensure_ascii=False) + "\n"
        write_private(Path(out), raw.encode())
        print("\n".join(notes))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
