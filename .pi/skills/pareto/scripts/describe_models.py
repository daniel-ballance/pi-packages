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
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import Field, JsonValue, TypeAdapter

from pareto.aa import JSON_OBJECT
from pareto.analysis import Report, Row
from pareto.boundaries import BoundaryModel, NonNegative, Timestamp
from pareto.evidence import write_private

SITE = "https://artificialanalysis.ai/models/"
PUSH = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')
MODELS_KEY = '"initialModels":'
INSTALL_HINT = (
    "Install the browser once: uv run --project scripts/pareto --locked "
    "playwright install --only-shell chromium"
)
PAGE_TIMEOUT_MS = 90_000

type OpenPage = Callable[[str], tuple[str, int, list[str]]]


@dataclass(frozen=True)
class Eval:
    """One AA evaluation and the words a drafted role may use for it.

    A `task` evaluation names work: its phrases follow "Use for" and "Avoid". A
    `trait` evaluation describes behaviour: its phrases are whole sentences. A
    `context` evaluation is open-source or outside the index; it is printed in
    the profile but never drafted into a role.
    """

    key: str
    path: tuple[str, ...]
    name: str
    kind: Literal["task", "trait", "context"]
    strong: str = ""
    weak: str = ""
    lower_is_better: bool = False


# The private evaluations of Intelligence Index v5.0.2 (60%), then its
# open-source components (40%), then AA evaluations outside the index.
EVALS = (
    Eval(
        "frontierCode",
        ("frontierCode20",),
        "FrontierCode-AA 2.0",
        "task",
        "repository code changes",
        "multi-file code changes",
    ),
    Eval(
        "briefcase",
        ("briefcaseBreakdown", "overall", "elo"),
        "AA-Briefcase v1.1",
        "task",
        "long knowledge-work projects with document deliverables",
        "long research or writing deliverables",
    ),
    Eval(
        "automation",
        ("automationBenchPartialScore",),
        "AutomationBench-AA",
        "task",
        "multi-step API and tool workflows",
        "multi-step API and tool workflows",
    ),
    Eval(
        "critpt",
        ("critptAgenticHard",),
        "CritPt v2 Hard",
        "task",
        "research-level maths and physics",
        "research-level maths and physics",
    ),
    Eval(
        "recall",
        ("omniscienceAccuracy",),
        "AA-Omniscience accuracy",
        "trait",
        "Strong factual recall.",
        "Weak factual recall; give it sources.",
    ),
    Eval(
        "hallucination",
        ("omniscienceHallucinationRate",),
        "AA-Omniscience hallucination rate",
        "trait",
        "Says when it does not know.",
        "Guesses when unsure; verify its facts.",
        lower_is_better=True,
    ),
    Eval("terminal", ("terminalBench41",), "Terminal-Bench 4.1", "context"),
    Eval(
        "scienceTerminal",
        ("terminalBenchScience",),
        "Terminal-Bench-Science 0.1",
        "context",
    ),
    Eval("hle", ("hleDiamond",), "HLE-Diamond", "context"),
    Eval("pdf", ("gdpPdfAllPass",), "GDP.pdf", "context"),
    Eval("longContext", ("lcr",), "AA-LCR (outside index)", "context"),
    Eval("instructions", ("ifbench",), "IFBench (outside index)", "context"),
    Eval("vision", ("mmmuPro",), "MMMU-Pro (outside index)", "context"),
)
OPERATIONAL = {
    "timePerTask": ("intelligenceIndexTimePerTask",),
    "outputSpeed": ("headline", "outputSpeed"),
    "contextWindow": ("contextWindowTokens",),
}
FIELDS = {e.key: e.path for e in EVALS} | OPERATIONAL

# Percentiles rank each entry among all menu entries. A task is a strength or
# weakness when the model's percentile on it, averaged over the model's menu
# efforts, is at least SPREAD above or below its composite percentile, or when
# this entry sits in the top or bottom EDGE of the menu. A relative strength
# also needs this entry at or above STRONG_FLOOR, and a relative weakness at or
# below WEAK_CEILING, so a low entry is never told "use for" and a good one is
# never told "avoid". A trait is judged on this entry's percentile alone,
# against TRAIT_EDGE.
SPREAD = 0.25
EDGE = 0.2
STRONG_FLOOR = 0.4
WEAK_CEILING = 0.6
TRAIT_EDGE = 0.25
LIMIT = 2

POOL_NAMES = {
    "chatgpt": "ChatGPT",
    "claude": "Claude",
    "grok": "Grok",
    "google-ai-ultra": "Google AI Ultra",
}
TOP = "entry; if still blocked, return evidence to the parent."
# Kept in step with global/tests/test_model_policy.py.
DESCRIPTION = re.compile(
    r"^(?P<role>\S.*\.) \(AA [^()]+\) "
    r"(?:Next: \S+\.|Highest \S[^;]* entry; if still blocked, "
    r"return evidence to the parent\.)$"
)


class Page(BoundaryModel):
    requested: str
    final: str
    status: int


class EvalRecord(BoundaryModel):
    aaId: str = Field(min_length=1)
    name: str
    values: dict[str, NonNegative]


class EvalSnapshot(BoundaryModel):
    schemaVersion: Literal[1]
    retrievedAt: Timestamp
    pages: list[Page]
    models: list[EvalRecord]
    missing: list[str]


def payload(scripts: list[str]) -> str:
    """Join the Next.js flight chunks embedded in a rendered page's scripts."""
    chunks = [
        TypeAdapter(str).validate_json(match.group(1))
        for script in scripts
        for match in PUSH.finditer(script)
    ]
    return "".join(chunks)


def records(text: str) -> list[dict[str, JsonValue]]:
    """Every model record listed under an `initialModels` key."""
    found: list[dict[str, JsonValue]] = []
    decoder = json.JSONDecoder()
    start = text.find(MODELS_KEY)
    while start != -1:
        index = start + len(MODELS_KEY)
        while index < len(text) and text[index].isspace():
            index += 1
        try:
            value, index = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            value = None
        if isinstance(value, list):
            found.extend(item for item in value if isinstance(item, dict))
        start = text.find(MODELS_KEY, index)
    return found


def lookup(record: dict[str, JsonValue], path: tuple[str, ...]) -> float | None:
    value: JsonValue = record
    for part in path:
        if not isinstance(value, dict):
            return None
        value = value.get(part)
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if value >= 0 else None


def extract(record: dict[str, JsonValue]) -> EvalRecord:
    values = {key: lookup(record, path) for key, path in FIELDS.items()}
    name = record.get("name")
    return EvalRecord(
        aaId=str(record["id"]),
        name=name if isinstance(name, str) else "",
        values={key: value for key, value in values.items() if value is not None},
    )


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
            response = page.goto(url, wait_until="load", timeout=PAGE_TIMEOUT_MS)
            status = response.status if response is not None else 0
            # self.__next_f stops being an array after hydration, so read the
            # flight chunks from the script elements instead of from JS state.
            return page.url, status, page.locator("script").all_text_contents()

        try:
            yield open_page
        finally:
            chromium.close()


def percentile(value: float, values: list[float], lower_is_better: bool) -> float:
    """Share of the other entries this value beats, ties counting half."""
    others = len(values) - 1
    if others <= 0:
        return 0.5
    better = sum(
        (other > value) if lower_is_better else (other < value) for other in values
    )
    ties = sum(other == value for other in values) - 1
    return (better + ties / 2) / others


@dataclass(frozen=True)
class Signal:
    eval: Eval
    value: float
    percentile: float
    delta: float
    model_delta: float


def signals(
    entries: list[tuple[Row, EvalRecord | None]],
) -> dict[str, list[Signal]]:
    """Each entry's percentile per evaluation, and its gap to the composite's."""
    scores = [row.score for row, _ in entries if row.score is not None]
    raw: dict[str, list[tuple[Eval, float, float, float]]] = {}
    for row, record in entries:
        raw[row.id] = []
        if record is None or row.score is None:
            continue
        composite = percentile(row.score, scores, False)
        for evaluation in EVALS:
            value = record.values.get(evaluation.key)
            if value is None:
                continue
            column = [
                other.values[evaluation.key]
                for _, other in entries
                if other is not None and evaluation.key in other.values
            ]
            rank = percentile(value, column, evaluation.lower_is_better)
            raw[row.id].append((evaluation, value, rank, rank - composite))
    gaps: dict[tuple[str, str], list[float]] = {}
    model = {row.id: row.model for row, _ in entries}
    for id, items in raw.items():
        for evaluation, _, _, delta in items:
            gaps.setdefault((model[id], evaluation.key), []).append(delta)
    return {
        id: [
            Signal(e, value, rank, delta, mean(gaps[(model[id], e.key)]))
            for e, value, rank, delta in items
        ]
        for id, items in raw.items()
    }


def mean(values: list[float]) -> float:
    return sum(values) / len(values)


def strengths(items: list[Signal]) -> list[Signal]:
    chosen = [
        s
        for s in items
        if s.eval.kind == "task"
        and s.percentile >= STRONG_FLOOR
        and (s.model_delta >= SPREAD or s.percentile >= 1 - EDGE)
    ]
    return sorted(chosen, key=lambda s: (-s.model_delta, -s.percentile))[:LIMIT]


def weaknesses(items: list[Signal]) -> list[Signal]:
    chosen = [
        s
        for s in items
        if s.eval.kind == "task"
        and (
            (s.model_delta <= -SPREAD and s.percentile <= WEAK_CEILING)
            or s.percentile <= EDGE
        )
    ]
    return sorted(chosen, key=lambda s: (s.percentile, s.model_delta))[:LIMIT]


def traits(items: list[Signal]) -> list[str]:
    found = []
    for s in items:
        if s.eval.kind != "trait":
            continue
        if s.percentile >= 1 - TRAIT_EDGE:
            found.append(s.eval.strong)
        elif s.percentile <= TRAIT_EDGE:
            found.append(s.eval.weak)
    return found


def drafted_role(items: list[Signal], prior_strengths: set[str] | None = None) -> str:
    strong = [s.eval.strong for s in strengths(items)]
    weak = [s.eval.weak for s in weaknesses(items)]
    parts = []
    if strong:
        if prior_strengths and strong[0] in prior_strengths:
            parts.append(
                "Escalate " + " and ".join(strong) + " when cheaper entries stall."
            )
        else:
            parts.append("Use for " + " and ".join(strong) + ".")
    if weak:
        parts.append("Avoid " + " and ".join(weak) + ".")
    parts.extend(traits(items))
    if parts:
        return " ".join(parts)
    if items:
        return "No standout private AA strength or weakness; choose by score and cost."
    return "No AA evaluation detail; choose by score and cost."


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
