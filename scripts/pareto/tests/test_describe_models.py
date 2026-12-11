"""The refresh skill's description script: AA page records and drafted roles."""

import importlib.util
import json
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import pytest
from pydantic import JsonValue

SCRIPTS = Path(__file__).resolve().parents[3] / ".pi/skills/pareto/scripts"
REPORT = Path(__file__).parent / "fixtures/report-v1.json"


def load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


describe = load("describe_models")


def script(*chunks: str) -> str:
    return "".join(f"self.__next_f.push([1,{json.dumps(chunk)}])" for chunk in chunks)


def record(id: str, **values: JsonValue) -> dict[str, JsonValue]:
    return {"id": id, "name": f"Model {id}", **values}


def page(*records: dict[str, JsonValue]) -> list[str]:
    text = json.dumps({"initialModels": list(records)})
    middle = len(text) // 2
    return ["noise()", script(text[:middle], text[middle:])]


def test_payload_joins_chunks_and_reads_every_model_list() -> None:
    first = json.dumps({"initialModels": [record("a"), "skip"]})
    second = json.dumps({"x": {"initialModels": [record("b")]}, "initialModels": 3})
    broken = '"initialModels":$L1f,'
    scripts = [
        script(first[:9], first[9:]),
        "other()",
        script(broken, 'say "hi"', second),
    ]
    text = describe.payload(scripts)
    assert 'say "hi"' in text
    assert [item["id"] for item in describe.records(text)] == ["a", "b"]


def test_extract_keeps_only_allowlisted_nonnegative_numbers() -> None:
    extracted = describe.extract(
        record(
            "a",
            frontierCode20=0.4,
            briefcaseBreakdown={"overall": {"elo": 1500}},
            automationBenchPartialScore=True,
            critptAgenticHard=-1,
            omniscienceAccuracy="0.5",
            headline={"outputSpeed": 50},
            hleDiamond=None,
            mmmuPro=[1],
            unknownScore=1,
        )
    )
    assert extracted.aaId == "a"
    assert extracted.values == {
        "frontierCode": 0.4,
        "briefcase": 1500,
        "outputSpeed": 50,
    }
    assert describe.extract({"id": 7, "name": None}).name == ""


type OpenPage = Callable[[str], tuple[str, int, list[str]]]


def fake_site(
    pages: dict[str, tuple[str, int, list[str]]],
) -> tuple[list[str], OpenPage]:
    opened: list[str] = []

    def open_page(url: str) -> tuple[str, int, list[str]]:
        opened.append(url)
        return pages[url]

    return opened, open_page


SITE = "https://artificialanalysis.ai/models/"


def site() -> tuple[list[str], OpenPage]:
    small = page(
        record("0", frontierCode20=0.1, omniscienceHallucinationRate=0.9),
        record(
            "1",
            frontierCode20=0.2,
            omniscienceHallucinationRate=0.2,
            intelligenceIndexTimePerTask=30,
        ),
        record("2", frontierCode20=0.3, briefcaseBreakdown={"overall": {"elo": 900}}),
        record("3", frontierCode20=0.6, intelligenceIndexTimePerTask=600),
        record("99", frontierCode20=1.0),
    )
    return fake_site(
        {
            SITE + "model-0": (SITE + "small", 200, small),
            SITE + "model-6": (SITE + "model-6", 404, []),
        }
    )


def test_read_opens_one_page_per_release_and_lists_missing_records() -> None:
    report = describe.load_report(str(REPORT))
    opened, open_page = site()
    snapshot = describe.read(report, open_page)
    assert opened == [SITE + "model-0", SITE + "model-6"]
    assert [model.aaId for model in snapshot.models] == ["0", "1", "2", "3"]
    assert snapshot.missing == ["6"]
    assert snapshot.pages[1].status == 404


def run_read(tmp_path: Path) -> Path:
    out = tmp_path / "aa-evals.json"
    _, open_page = site()
    assert describe.main(["read", str(REPORT), str(out)], open_page) == 0
    assert out.stat().st_mode & 0o777 == 0o600
    return out


def policy(tmp_path: Path, models: list[dict[str, str]]) -> Path:
    path = tmp_path / "subagents.json"
    path.write_text(json.dumps({"version": 1, "models": models, "tools": ["read"]}))
    return path


def test_read_reports_pages_and_missing_records(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    run_read(tmp_path)
    out = capsys.readouterr().out
    assert "4 records from 2 pages" in out
    assert f"page {SITE}model-6: HTTP 404" in out
    assert "missing AA record 6" in out


def test_draft_orders_pools_carries_roles_and_recomputes_facts(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    evals = run_read(tmp_path)
    capsys.readouterr()
    carried = "Kept role. (AA 1, $9.00/task) Next: one/stale:low."
    source = policy(
        tmp_path,
        [
            {"id": "two/backup:high", "description": "Legacy text"},
            {"id": "one/small:high", "description": carried},
            {"id": "one/gone:low"},
        ],
    )
    out = tmp_path / "draft.json"
    arguments = ["draft", str(REPORT), str(evals), str(source), str(out)]
    assert describe.main(arguments) == 0
    notes = capsys.readouterr().out
    document = json.loads(out.read_text())
    assert document["tools"] == ["read"]
    models = {model["id"]: model["description"] for model in document["models"]}
    assert list(models) == [
        "two/backup:high",
        "one/small:low",
        "one/small:high",
        "one/small:xhigh",
        "one/small:max",
    ]
    assert models["one/small:high"] == (
        "Kept role. (AA 20, $0.02/task, ~1 min/task) Next: one/small:xhigh."
    )
    assert models["one/small:max"].startswith("Use for repository code changes.")
    assert models["one/small:max"].endswith(
        "(AA 26, $0.08/task, ~10 min/task) Highest primary entry; "
        "if still blocked, return evidence to the parent."
    )
    assert models["one/small:low"].startswith(
        "Avoid multi-file code changes. Guesses when unsure; verify its facts."
    )
    assert models["two/backup:high"].startswith("No AA evaluation detail")
    assert all(describe.DESCRIPTION.match(text) for text in models.values())
    assert "no AA evaluation record" in notes
    assert "role: NEW" in notes
    assert "removed one/gone:low" in notes

    again = tmp_path / "again.json"
    assert describe.main(["draft", str(REPORT), str(evals), str(out), str(again)]) == 0
    assert again.read_bytes() == out.read_bytes()


def test_roles_need_an_absolute_floor_and_ceiling() -> None:
    task = describe.EVALS[0]
    trait = next(e for e in describe.EVALS if e.key == "recall")

    def signal(evaluation: object, rank: float, gap: float) -> object:
        return describe.Signal(evaluation, 1.0, rank, gap, gap)

    assert describe.drafted_role([signal(task, 0.3, 0.5)]) == (
        "No standout private AA strength or weakness; choose by score and cost."
    )
    assert describe.drafted_role([signal(task, 0.7, -0.5)]).startswith("No standout")
    assert describe.drafted_role([signal(task, 0.5, -0.5)]) == (
        "Avoid multi-file code changes."
    )
    assert describe.drafted_role([signal(task, 0.9, 0.5)]) == (
        "Use for repository code changes."
    )
    assert describe.drafted_role(
        [signal(task, 0.9, 0.5)], prior_strengths={"repository code changes"}
    ) == ("Escalate repository code changes when cheaper entries stall.")
    assert describe.drafted_role([signal(trait, 0.9, 0)]) == "Strong factual recall."
    assert describe.drafted_role([signal(trait, 0.5, 0)]).startswith("No standout")
    assert describe.drafted_role([]).startswith("No AA evaluation detail")
    assert describe.percentile(3, [3], False) == 0.5
    assert describe.money(12.4) == "$12"


def test_usage_errors_print_the_docstring(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert describe.main(["read", "only-one"]) == 2
    assert describe.main([]) == 2
    assert "Usage:" in capsys.readouterr().err
