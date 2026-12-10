"""Private, complete JSON and human-readable full-engine reports."""

from pathlib import Path

from pareto.analysis import Report
from pareto.evidence import write_private
from pareto.frontier import Step, View


def cell(value: str) -> str:
    return value.replace("|", "\\|").replace("\r", " ").replace("\n", " ")


def fmt(value: float | None) -> str:
    return "—" if value is None else f"{value:.4f}".rstrip("0").rstrip(".")


def steps(values: list[Step]) -> list[str]:
    return [
        f"- {cell(t.from_id)} → {cell(t.to)}: Δ index {fmt(t.intelligenceGain)}; Δ cost {fmt(t.additionalCost)}; cost × {fmt(t.costMultiplier)}; increase {fmt(t.costIncreasePercent)}%; Δ cost/point {fmt(t.additionalCostPerPoint)}; points/doubling {fmt(t.pointsPerCostDoubling)} ({t.relation})."
        for t in values
    ]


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
    ]
    rows = {row.id: row for row in report.rows}

    def view(title: str, value: View, *, blended: bool = False) -> None:
        lines.extend(
            [
                "",
                f"## {cell(title)}",
                "",
                "| Pi configuration | Intelligence | Cost |",
                "|---|---:|---:|",
            ]
        )
        for id in value.frontier:
            row = rows[id]
            lines.append(
                f"| {cell(id)} | {fmt(row.score)} | {fmt(row.blendedPrice if blended else row.cost)} |"
            )
        if not value.frontier:
            lines.append("No measured candidates.")
        lines.extend(
            [
                "",
                "Cost: USD/million tokens (computed 7:2:1 blend)."
                if blended
                else "Cost: AA USD/task (not subscription quota or cost per successful task).",
                "",
                "### Adjacent tradeoffs",
                "",
                *steps(value.adjacent),
                "",
                "### Dominance",
                "",
            ]
        )
        for row in value.dominance:
            lines.append(
                f"- {cell(row.id)}: dominators {', '.join(cell(id) for id in row.dominators) or 'none'}."
            )
        for budget in value.budgetChoices:
            lines.append(
                f"- Budget {fmt(budget.budget)} USD/task; best index {fmt(budget.bestScore)}."
            )
            lines.extend(
                f"  - Tolerance {fmt(choice.tolerance)}: {', '.join(cell(id) for id in choice.cheapestIds) or 'none'}."
                for choice in budget.tolerances
            )

    view("Full eligible frontier", report.views.global_view)
    view("Subagent-constrained frontier", report.views.subagents)
    for pool in report.views.pools:
        view(f"Pool {pool.pool} — full", pool.full)
        view(f"Pool {pool.pool} — subagents", pool.subagents)
    view(
        "Secondary blended-token-price frontier — full",
        report.views.blendedTokenPrice.global_view,
        blended=True,
    )
    view(
        "Secondary blended-token-price frontier — subagents",
        report.views.blendedTokenPrice.subagents,
        blended=True,
    )
    lines.extend(
        [
            "",
            "## All within-model thinking comparisons",
            "",
            *steps(report.comparisons.thinking),
            "",
            "## Model-up / effort-down comparisons",
            "",
        ]
    )
    for crossover in report.comparisons.crossovers:
        lines.extend(
            [
                f"### From {cell(crossover.baseline)}",
                "",
                f"Unmeasured: {', '.join(cell(id) for id in crossover.missing) or 'none'}.",
                *steps(crossover.fromBaseline),
                *steps(crossover.versusSameModelMax),
            ]
        )
    lines.extend(["", "## Current-policy alternatives", ""])
    for comparison in report.comparisons.currentPolicy:
        lines.extend(
            [
                f"### {cell(comparison.id)} (measured: {comparison.measured})",
                "",
                *steps(comparison.alternatives),
            ]
        )
    lines.extend(["", "## Coverage gaps", ""])
    lines.extend(
        f"- {cell(row.id)}: {cell(row.reason or 'unknown')}"
        for row in report.rows
        if row.status != "measured"
    )
    lines.extend(f"- {cell(row.id)}: {row.reason}" for row in report.excluded)
    lines.extend(
        f"- {cell(id)}: unused mapping (unavailable/unsupported/out of scope)"
        for id in report.unusedMappings
    )
    changes = report.changes
    if changes is not None:
        lines.extend(
            [
                "",
                "## Changes since previous report",
                "",
                f"Comparable methodology: {changes.comparableMethodology}; same preferences: {changes.sameConfig}.",
                changes.warning or "",
                f"Added combinations: {', '.join(cell(id) for id in changes.added) or 'none'}.",
                f"Removed combinations: {', '.join(cell(id) for id in changes.removed) or 'none'}.",
                f"Changed evidence: {', '.join(cell(row.id) for row in changes.changed) or 'none'}.",
                f"New subagent frontier points: {', '.join(cell(id) for id in changes.frontierAdded) or 'none'}.",
                f"Departed subagent frontier points: {', '.join(cell(id) for id in changes.frontierRemoved) or 'none'}.",
                f"New global frontier points: {', '.join(cell(id) for id in changes.globalFrontierAdded) or 'none'}.",
                f"Departed global frontier points: {', '.join(cell(id) for id in changes.globalFrontierRemoved) or 'none'}.",
            ]
        )
        lines.extend(
            f"Pool {cell(pool.pool)}: added {', '.join(cell(id) for id in pool.added) or 'none'}; removed {', '.join(cell(id) for id in pool.removed) or 'none'}."
            for pool in changes.poolFrontiers
        )
    lines.extend(
        [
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
    )
    return "\n".join(lines)


def save_report(report: Report, out: Path) -> None:
    out.mkdir(mode=0o700)
    write_private(
        out / "report.json",
        (report.model_dump_json(indent=2, by_alias=True) + "\n").encode(),
    )
    write_private(out / "report.md", markdown(report).encode())
