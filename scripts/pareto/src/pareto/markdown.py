"""Render the ordered sections of a subscription model frontier report."""

from collections.abc import Iterable, Iterator

from pareto.frontier import Step, View
from pareto.report_schema import Changes, Comparisons, Report, Row


def cell(value: str) -> str:
    return value.replace("|", "\\|").replace("\r", " ").replace("\n", " ")


def fmt(value: float | None) -> str:
    return "—" if value is None else f"{value:.4f}".rstrip("0").rstrip(".")


def steps(values: list[Step]) -> list[str]:
    return [
        f"- {cell(t.from_id)} → {cell(t.to)}: Δ index {fmt(t.intelligenceGain)}; Δ cost {fmt(t.additionalCost)}; cost × {fmt(t.costMultiplier)}; increase {fmt(t.costIncreasePercent)}%; Δ cost/point {fmt(t.additionalCostPerPoint)}; points/doubling {fmt(t.pointsPerCostDoubling)} ({t.relation})."
        for t in values
    ]


def _ids(values: Iterable[str]) -> str:
    return ", ".join(cell(id) for id in values) or "none"


def _view(
    title: str, value: View, rows: dict[str, Row], *, blended: bool = False
) -> Iterator[str]:
    yield ""
    yield f"## {cell(title)}"
    yield ""
    yield "| Pi configuration | Intelligence | Cost |"
    yield "|---|---:|---:|"
    for id in value.frontier:
        row = rows[id]
        cost = row.blendedPrice if blended else row.cost
        yield f"| {cell(id)} | {fmt(row.score)} | {fmt(cost)} |"
    if not value.frontier:
        yield "No measured candidates."
    yield ""
    if blended:
        yield "Cost: USD/million tokens (computed 7:2:1 blend)."
    else:
        yield "Cost: AA USD/task (not subscription quota or cost per successful task)."
    yield ""
    yield "### Adjacent tradeoffs"
    yield ""
    yield from steps(value.adjacent)
    yield ""
    yield "### Dominance"
    yield ""
    for entry in value.dominance:
        yield f"- {cell(entry.id)}: dominators {_ids(entry.dominators)}."
    for budget in value.budgetChoices:
        yield f"- Budget {fmt(budget.budget)} USD/task; best index {fmt(budget.bestScore)}."
        for choice in budget.tolerances:
            yield f"  - Tolerance {fmt(choice.tolerance)}: {_ids(choice.cheapestIds)}."


def _frontiers(report: Report) -> Iterator[str]:
    rows = {row.id: row for row in report.rows}
    yield from _view("Full eligible frontier", report.views.global_view, rows)
    yield from _view("Subagent-constrained frontier", report.views.subagents, rows)
    for pool in report.views.pools:
        yield from _view(f"Pool {pool.pool} — full", pool.full, rows)
        yield from _view(f"Pool {pool.pool} — subagents", pool.subagents, rows)
    yield from _view(
        "Secondary blended-token-price frontier — full",
        report.views.blendedTokenPrice.global_view,
        rows,
        blended=True,
    )
    yield from _view(
        "Secondary blended-token-price frontier — subagents",
        report.views.blendedTokenPrice.subagents,
        rows,
        blended=True,
    )


def _comparisons(comparisons: Comparisons) -> Iterator[str]:
    yield ""
    yield "## All within-model thinking comparisons"
    yield ""
    yield from steps(comparisons.thinking)
    yield ""
    yield "## Model-up / effort-down comparisons"
    yield ""
    for crossover in comparisons.crossovers:
        yield f"### From {cell(crossover.baseline)}"
        yield ""
        yield f"Unmeasured: {_ids(crossover.missing)}."
        yield from steps(crossover.fromBaseline)
        yield from steps(crossover.versusSameModelMax)
    yield ""
    yield "## Current-policy alternatives"
    yield ""
    for comparison in comparisons.currentPolicy:
        yield f"### {cell(comparison.id)} (measured: {comparison.measured})"
        yield ""
        yield from steps(comparison.alternatives)


def _gaps(report: Report) -> Iterator[str]:
    yield ""
    yield "## Coverage gaps"
    yield ""
    for row in report.rows:
        if row.status != "measured":
            yield f"- {cell(row.id)}: {cell(row.reason or 'unknown')}"
    for exclusion in report.excluded:
        yield f"- {cell(exclusion.id)}: {exclusion.reason}"
    for id in report.unusedMappings:
        yield f"- {cell(id)}: unused mapping (unavailable/unsupported/out of scope)"


def _changes(changes: Changes | None) -> Iterator[str]:
    if changes is None:
        return
    yield ""
    yield "## Changes since previous report"
    yield ""
    yield f"Comparable methodology: {changes.comparableMethodology}; same preferences: {changes.sameConfig}."
    yield changes.warning or ""
    yield f"Added combinations: {_ids(changes.added)}."
    yield f"Removed combinations: {_ids(changes.removed)}."
    yield f"Changed evidence: {_ids(row.id for row in changes.changed)}."
    yield f"New subagent frontier points: {_ids(changes.frontierAdded)}."
    yield f"Departed subagent frontier points: {_ids(changes.frontierRemoved)}."
    yield f"New global frontier points: {_ids(changes.globalFrontierAdded)}."
    yield f"Departed global frontier points: {_ids(changes.globalFrontierRemoved)}."
    for pool in changes.poolFrontiers:
        yield f"Pool {cell(pool.pool)}: added {_ids(pool.added)}; removed {_ids(pool.removed)}."


def markdown(report: Report) -> str:
    sources = report.sources
    lines = [
        "# Subscription model frontier",
        "",
        "Source: [Artificial Analysis](https://artificialanalysis.ai/data-api/docs). Private analysis; review licensing before redistribution.",
        "",
        f"Pi {cell(sources.piVersion)}; AA index {sources.intelligenceIndexVersion}; methodology {cell(sources.methodologyVersion or 'unknown')}.",
        f"Inventory checked {cell(sources.inventoryCheckedAt)}; AA retrieved {cell(sources.aaRetrievedAt)}.",
        f"Coverage: {report.coverage.measured}/{report.coverage.eligibleCombinations} eligible combinations measured.",
        "",
        "This is evidence, not a policy proposal. Index points are not percent intelligence or task-success probabilities.",
        "",
        *[f"- {cell(warning)}" for warning in report.warnings],
        *_frontiers(report),
        *_comparisons(report.comparisons),
        *_gaps(report),
        *_changes(report.changes),
        "",
        "## Input SHA-256",
        "",
        *[
            f"- {cell(key)}: `{value}`"
            for key, value in sorted(report.inputSha256.items())
        ],
        "",
        "Small score gaps require judgment. Tolerances are preferences, not confidence intervals. Points/doubling describe a measured step, not extrapolated returns.",
        "",
    ]
    return "\n".join(lines)
