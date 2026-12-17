"""Private, complete JSON and human-readable full-engine reports."""

from pathlib import Path

from pareto.evidence import write_private
from pareto.markdown import cell, fmt, markdown, steps
from pareto.report_schema import Report

__all__ = ["cell", "fmt", "markdown", "save_report", "steps"]


def save_report(report: Report, out: Path) -> None:
    out.mkdir(mode=0o700)
    write_private(
        out / "report.json",
        (report.model_dump_json(indent=2, by_alias=True) + "\n").encode(),
    )
    write_private(out / "report.md", markdown(report).encode())
