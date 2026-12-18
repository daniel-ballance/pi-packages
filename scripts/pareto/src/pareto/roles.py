"""Draft roles from AA evaluation percentiles across all menu entries.

A task stands out if the model's average percentile gap to its composite
across menu efforts reaches SPREAD in either direction, or if this entry
ranks in the top or bottom EDGE. A relative strength also requires a rank
at or above STRONG_FLOOR, and a relative weakness at or below WEAK_CEILING.
That keeps "Use for" off low entries and "Avoid" off good ones. Traits use
only the entry's percentile against TRAIT_EDGE.
"""

from dataclasses import dataclass

from pareto.evaluations import EVALS, Eval, EvalRecord
from pareto.report_schema import Row

SPREAD = 0.25
EDGE = 0.2
STRONG_FLOOR = 0.4
WEAK_CEILING = 0.6
TRAIT_EDGE = 0.25
LIMIT = 2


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
