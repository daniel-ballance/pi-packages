"""The overlay of every pool's frontier: what it shows, why, and where it gaps."""

from pathlib import Path

import pytest

from pareto.evaluations import EvalRecord, missing_fields
from pareto.frontier import Point
from pareto.overlay import (
    BREAK,
    Entry,
    entries,
    faster,
    gaps,
    notes,
    overlay,
    overlay_markdown,
)
from pareto.report_schema import Report

REPORT = Report.model_validate_json(
    (Path(__file__).parent / "fixtures/report-v2.json").read_bytes()
)


def entry(
    id: str,
    score: float,
    cost: float,
    minutes: float | None = None,
    *,
    pool: str = "a",
    parent_only: bool = False,
) -> Entry:
    return Entry(Point(id, score, cost, pool, parent_only), minutes, {})


def evaluated(id: str, **values: float) -> EvalRecord:
    return EvalRecord(aaId=id, name=f"Model {id}", values=values)


def test_entries_prefer_the_exact_page_score_and_cost() -> None:
    found = entries(
        REPORT, [evaluated("0", score=10.4, cost=0.012, timePerTask=90, briefcase=900)]
    )
    by_id = {item.point.id: item for item in found}
    assert len(found) == REPORT.coverage.measured
    exact = by_id["one/small:low"]
    assert (exact.point.score, exact.point.cost, exact.minutes) == (10.4, 0.012, 1.5)
    assert exact.values["briefcase"] == 900
    rounded = by_id["one/small:high"]
    assert (rounded.point.score, rounded.point.cost, rounded.minutes) == (
        20,
        0.02,
        None,
    )


def test_entries_leave_out_unmeasured_rows() -> None:
    first, *rest = REPORT.rows
    unscored = first.model_copy(update={"score": None, "status": "unranked"})
    report = REPORT.model_copy(update={"rows": [unscored, *rest]})
    assert first.id not in {item.point.id for item in entries(report, [])}


def test_each_pool_keeps_its_own_frontier() -> None:
    cheap = entry("a/x:low", 30, 0.1)
    beaten_elsewhere = entry("b/y:low", 20, 1.0, pool="b")
    others = [cheap, beaten_elsewhere]
    assert notes(cheap, others, []) == ["combined frontier"]
    assert notes(beaten_elsewhere, others, []) == ["lab frontier"]


def test_a_beaten_entry_is_left_out_unless_it_is_faster() -> None:
    winner = entry("a/x:max", 54, 1.1, 12)
    slower = entry("a/y:low", 53, 1.2, 13)
    quicker = entry("a/z:low", 53, 1.2, 3)
    others = [winner, slower, quicker]
    assert notes(slower, others, []) == []
    assert notes(quicker, others, []) == [
        "off the frontier, but faster than all that beat it"
    ]
    assert [line.entry.point.id for line in overlay(others, [])] == [
        "a/z:low",
        "a/x:max",
    ]


@pytest.mark.parametrize(
    ("minutes", "rival", "expected"),
    [(3, 12, True), (12, 3, False), (3, 3, False), (None, 12, False), (3, None, False)],
)
def test_faster_needs_both_times_and_a_strict_win(
    minutes: float | None, rival: float | None, expected: bool
) -> None:
    candidate = entry("a/x:low", 1, 1, minutes)
    assert faster(candidate, [entry("a/y:low", 2, 1, rival)]) is expected


def test_the_menu_stays_visible_when_a_newer_model_beats_it() -> None:
    old, new = entry("a/old:low", 40, 1.0), entry("a/new:low", 50, 0.5)
    assert notes(old, [old, new], ["a/old:low"]) == ["in menu"]
    assert notes(old, [old, new], []) == []


def test_main_session_models_are_shown_and_marked() -> None:
    reserved = entry("a/big:high", 60, 9.0, parent_only=True)
    beaten = entry("a/big:low", 50, 9.5, parent_only=True)
    others = [reserved, beaten]
    assert notes(reserved, others, []) == ["combined frontier", "main session only"]
    assert notes(beaten, others, []) == []


def test_gaps_are_widest_first_and_start_at_the_threshold() -> None:
    scores = [10.0, 10.0 + BREAK, 20.0, 20.5]
    lines = overlay(
        [entry(f"a/m{i}:low", score, 1 + i) for i, score in enumerate(scores)], []
    )
    assert [(below, above) for _, below, above in gaps(lines)] == [
        (11.75, 20.0),
        (10.0, 11.75),
    ]
    assert gaps(lines[:1]) == gaps([]) == []


def test_markdown_shows_gaps_columns_and_what_was_left_out() -> None:
    text = overlay_markdown(
        REPORT,
        [evaluated("0", briefcase=901.6, recall=0.456)],
        ["one/small:low", "one/gone:low"],
    )
    row = next(line for line in text.splitlines() if "| one/small:low |" in line)
    assert row == (
        "| 10.0 | one/small:low | 0.01 | — | — | — | 902 | — | 0.46 | — "
        "| combined frontier, in menu |"
    )
    assert "**gap 10.0**" in text
    assert "- 10.0: 10.0 to 20.0" in text
    assert (
        "- one/small:max (26.0, $0.08): beaten by one/large:medium (30.0, $0.06)"
        in (text)
    )
    assert "- in menu: one/gone:low" in text
    assert "no measured configuration" not in text


def test_markdown_table_rows_have_one_width() -> None:
    table = [
        line
        for line in overlay_markdown(REPORT, [], []).splitlines()
        if line.startswith("|")
    ]
    assert len({line.count("|") for line in table}) == 1


def test_markdown_names_a_pool_without_scores() -> None:
    rows = [row for row in REPORT.rows if row.pool != "backup"]
    text = overlay_markdown(REPORT.model_copy(update={"rows": rows}), [], [])
    assert "- pool backup: no measured configuration" in text


def test_missing_fields_names_only_fields_no_record_has() -> None:
    found = missing_fields([evaluated("0", score=1), evaluated("1", briefcase=1)])
    assert "frontiercode20" in found
    assert "intelligenceIndexCostPerTask.cost.total" in found
    assert "intelligenceIndex" not in found
    assert "briefcaseBreakdown.overall.elo" not in found
