"""Overlay every subscription pool's frontier on one score axis.

One combined frontier hides each pool that another pool beats on price, so every
pool keeps its own and the overlay sorts them together. The wide score gaps are
candidate group boundaries; choosing them, and pruning, is the owner's call.

Scores and costs come from AA's model pages. The Free API rounds scores to whole
points, which invents ties between neighbouring efforts.
"""

from collections.abc import Iterator
from dataclasses import dataclass

from pareto.evaluations import EVALS, EvalRecord
from pareto.frontier import Point, dominates
from pareto.markdown import cell
from pareto.report_schema import Report

BREAK = 1.75


@dataclass(frozen=True)
class Entry:
    point: Point
    minutes: float | None
    values: dict[str, float]


@dataclass(frozen=True)
class Line:
    entry: Entry
    notes: list[str]


def entries(report: Report, evaluated: list[EvalRecord]) -> list[Entry]:
    """Every measured configuration, whatever the menu or parent uses today."""
    by_aa = {record.aaId: record.values for record in evaluated}
    found = []
    for row in report.rows:
        if row.score is None or row.cost is None:
            continue
        values = by_aa.get(row.aaId or "", {})
        seconds = values.get("timePerTask")
        point = Point(
            row.id,
            values.get("score", row.score),
            values.get("cost", row.cost),
            row.pool,
            row.parentOnly,
        )
        found.append(Entry(point, seconds / 60 if seconds else None, values))
    return found


def rivals(entry: Entry, others: list[Entry]) -> list[Entry]:
    """Entries of the same pool that score at least as high for no more money."""
    return [
        other
        for other in others
        if other.point.pool == entry.point.pool and dominates(other.point, entry.point)
    ]


def faster(entry: Entry, others: list[Entry]) -> bool:
    return entry.minutes is not None and all(
        other.minutes is not None and entry.minutes < other.minutes for other in others
    )


def notes(entry: Entry, others: list[Entry], menu: list[str]) -> list[str]:
    """Why an entry is shown; an empty list leaves it out."""
    beaten_by = rivals(entry, others)
    found = []
    if not beaten_by:
        everywhere = any(dominates(other.point, entry.point) for other in others)
        found.append("lab frontier" if everywhere else "combined frontier")
    elif faster(entry, beaten_by):
        found.append("off the frontier, but faster than all that beat it")
    if entry.point.id in menu:
        found.append("in menu")
    if found and entry.point.parent_only:
        found.append("main session only")
    return found


def overlay(others: list[Entry], menu: list[str]) -> list[Line]:
    ordered = sorted(others, key=lambda e: (e.point.score, e.point.cost, e.point.id))
    lines = [Line(entry, notes(entry, others, menu)) for entry in ordered]
    return [line for line in lines if line.notes]


def gaps(lines: list[Line]) -> list[tuple[float, float, float]]:
    """(width, score below, score above), widest first, from BREAK upwards."""
    scores = [line.entry.point.score for line in lines]
    found = [
        (above - below, below, above)
        for below, above in zip(scores, scores[1:], strict=False)
        if above - below >= BREAK
    ]
    return sorted(found, reverse=True)


def _value(value: float | None, digits: int) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def _table(lines: list[Line]) -> Iterator[str]:
    headings = [evaluation.column for evaluation in EVALS]
    yield f"| Score | Configuration | $/task | Min | {' | '.join(headings)} | Notes |"
    yield "|---:|---|---:|---:|" + "---:|" * len(EVALS) + "---|"
    previous: float | None = None
    for line in lines:
        point = line.entry.point
        if previous is not None and point.score - previous >= BREAK:
            blanks = " |" * (len(EVALS) + 3)
            yield f"| | **gap {point.score - previous:.1f}** |{blanks}"
        previous = point.score
        cells = [
            _value(point.score, 1),
            cell(point.id),
            _value(point.cost, 2),
            _value(line.entry.minutes, 1),
            *[_value(line.entry.values.get(e.key), e.digits) for e in EVALS],
            ", ".join(line.notes),
        ]
        yield f"| {' | '.join(cells)} |"


def _left_out(others: list[Entry], lines: list[Line]) -> Iterator[str]:
    shown = {line.entry.point.id for line in lines}
    for entry in sorted(others, key=lambda e: e.point.id):
        if entry.point.id not in shown:
            best = max(rivals(entry, others), key=lambda e: e.point.score)
            yield (
                f"- {cell(entry.point.id)} ({entry.point.score:.1f}, "
                f"${entry.point.cost:.2f}): beaten by {cell(best.point.id)} "
                f"({best.point.score:.1f}, ${best.point.cost:.2f})"
            )


def overlay_markdown(
    report: Report, evaluated: list[EvalRecord], menu: list[str]
) -> str:
    others = entries(report, evaluated)
    lines = overlay(others, menu)
    measured = {entry.point.id for entry in others}
    empty = [
        pool.id
        for pool in report.config.subscriptionPools
        if not any(entry.point.pool == pool.id for entry in others)
    ]
    return "\n".join(
        [
            "# Lab frontiers, overlaid",
            "",
            f"[Artificial Analysis](https://artificialanalysis.ai/) index "
            f"{report.sources.intelligenceIndexVersion}, retrieved "
            f"{cell(report.sources.aaRetrievedAt)}. Costs are API prices, not "
            "subscription quota. Invents is a hallucination rate: lower is better.",
            "",
            *_table(lines),
            "",
            "## Widest gaps",
            "",
            *[
                f"- {width:.1f}: {below:.1f} to {above:.1f}"
                for width, below, above in gaps(lines)
            ],
            "",
            "## Left out",
            "",
            *_left_out(others, lines),
            "",
            "## Not measured",
            "",
            *[f"- pool {pool}: no measured configuration" for pool in empty],
            *[f"- in menu: {cell(id)}" for id in menu if id not in measured],
            "",
        ]
    )
