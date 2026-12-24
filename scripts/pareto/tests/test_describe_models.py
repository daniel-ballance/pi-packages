"""The refresh skill's menu script: AA page records, overlay and finished menu."""

import importlib.util
import json
import re
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import pytest
from playwright.sync_api import Error
from pydantic import JsonValue

from pareto.evaluations import extract, payload, records

SCRIPTS = Path(__file__).resolve().parents[3] / ".pi/skills/pareto/scripts"
REPORT = Path(__file__).parent / "fixtures/report-v2.json"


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
    text = payload(scripts)
    assert 'say "hi"' in text
    assert [item["id"] for item in records(text)] == ["a", "b"]


def test_extract_keeps_only_allowlisted_nonnegative_numbers() -> None:
    extracted = extract(
        record(
            "a",
            frontiercode20=0.4,
            briefcaseBreakdown={"overall": {"elo": 1500}},
            automationbenchPartialScore=True,
            frontierphysics=-1,
            omniscienceAccuracy="0.5",
            omniscienceHallucinationRate=None,
            intelligenceIndex=[1],
            intelligenceIndexCostPerTask={"cost": {"total": 0.5}},
            unknownScore=1,
        )
    )
    assert extracted.aaId == "a"
    assert extracted.values == {
        "frontierCode": 0.4,
        "briefcase": 1500,
        "cost": 0.5,
    }
    assert extract({"id": 7, "name": None}).name == ""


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
        record("0", frontiercode20=0.1),
        record("1", frontiercode20=0.2, intelligenceIndexTimePerTask=30),
        record("2", frontiercode20=0.3, briefcaseBreakdown={"overall": {"elo": 900}}),
        record("3", frontiercode20=0.6, intelligenceIndexTimePerTask=600),
        record("99", frontiercode20=1.0),
    )
    large = page(record("4", intelligenceIndex=30.4), record("5"))
    return fake_site(
        {
            SITE + "model-0": (SITE + "small", 200, small),
            SITE + "model-4": (SITE + "large", 200, large),
            SITE + "model-6": (SITE + "model-6", 404, []),
        }
    )


def test_read_opens_one_page_per_release_for_every_measured_row() -> None:
    report = describe.load_report(str(REPORT))
    opened, open_page = site()
    snapshot = describe.read(report, open_page)
    assert sorted(opened) == [SITE + "model-0", SITE + "model-4", SITE + "model-6"]
    assert {model.aaId for model in snapshot.models} == {"0", "1", "2", "3", "4", "5"}
    assert snapshot.missing == ["6"]
    assert {page.status for page in snapshot.pages} == {200, 404}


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


def test_read_reports_failed_pages_missing_records_and_renamed_fields(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    run_read(tmp_path)
    out = capsys.readouterr().out
    assert "6 records from 3 pages" in out
    assert f"page {SITE}model-6: HTTP 404" in out
    assert "missing AA record 6" in out
    assert "RENAMED? no record has frontierphysics" in out
    assert "no record has frontiercode20" not in out


PICKS = [
    {"id": "one/small:high", "description": "Light work, main: lookups."},
    {
        "id": "two/backup:high",
        "description": "Light work, alternate: pick it for speed (or quota). "
        "(AA 1, $9.00/task) Next: one/stale:low.",
    },
    {"id": "one/small:max", "description": "Top work, main: large features."},
]


def test_draft_keeps_roles_and_rewrites_facts_and_steps(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    evals = run_read(tmp_path)
    capsys.readouterr()
    source, out = policy(tmp_path, PICKS), tmp_path / "draft.json"
    assert describe.main(["draft", str(REPORT), str(evals), str(source), str(out)]) == 0
    document = json.loads(out.read_text())
    assert document["tools"] == ["read"]
    assert document["models"] == [
        {
            "id": "one/small:high",
            "description": "Light work, main: lookups. "
            "(AA 20, $0.02/task, ~1 min/task) Next: one/small:max.",
        },
        {
            "id": "two/backup:high",
            "description": "Light work, alternate: pick it for speed (or quota). "
            "(AA 24, $0.20/task) Next: one/small:max.",
        },
        {
            "id": "one/small:max",
            "description": "Top work, main: large features. "
            "(AA 26, $0.08/task, ~10 min/task) "
            "Highest menu entry; if still blocked, return evidence to the parent.",
        },
    ]
    assert capsys.readouterr().out.splitlines() == [
        "3 entries",
        "Top: no backup entry",
    ]
    again = tmp_path / "again.json"
    assert describe.main(["draft", str(REPORT), str(evals), str(out), str(again)]) == 0
    assert again.read_bytes() == out.read_bytes()


@pytest.mark.parametrize(
    ("changes", "problem"),
    [
        ({0: {"description": "Lookups."}}, "one/small:high: start with"),
        ({0: {"description": "Light work, spare: lookups."}}, "start with"),
        ({0: {"description": "Light work, main: no full stop"}}, "start with"),
        ({0: {"id": "one/gone:low"}}, "one/gone:low: Pi does not offer it"),
        (
            {1: {"description": "Light work, main: a second main."}},
            "Light: needs one main, has 2",
        ),
        (
            {2: {"description": "Top work, alternate: nothing to step up to."}},
            "Top: needs one main, has 0",
        ),
    ],
)
def test_draft_refuses_a_menu_it_cannot_finish(
    changes: dict[int, dict[str, str]], problem: str
) -> None:
    models = [{**pick, **changes.get(i, {})} for i, pick in enumerate(PICKS)]
    with pytest.raises(SystemExit, match=re.escape(problem)):
        describe.picks(describe.load_report(str(REPORT)), {"models": models})


def test_draft_reports_every_problem_at_once() -> None:
    models = [{"id": "one/gone:low"}, {"id": "one/small:low", "description": "Old."}]
    with pytest.raises(SystemExit) as raised:
        describe.picks(describe.load_report(str(REPORT)), {"models": models})
    assert len(str(raised.value).splitlines()) == 3


def test_a_model_without_a_score_says_so() -> None:
    row = describe.load_report(str(REPORT)).rows[0]
    unscored = row.model_copy(update={"score": None, "status": "unranked"})
    assert describe.facts(unscored, None) == "(AA has not scored it)"


def test_overlay_command_prints_and_saves_privately(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    evals = run_read(tmp_path)
    capsys.readouterr()
    out = tmp_path / "overlay.md"
    source = policy(tmp_path, PICKS)
    arguments = ["overlay", str(REPORT), str(evals), str(source), str(out)]
    assert describe.main(arguments) == 0
    text = out.read_text()
    assert capsys.readouterr().out == text + "\n"
    assert out.stat().st_mode & 0o777 == 0o600
    assert "| 30.4 | one/large:medium |" in text
    with pytest.raises(FileExistsError):
        describe.main(arguments)


class FakeChromium:
    """Playwright's bundled browser is missing; only an explicit path starts."""

    def launch(self, executable_path: str | None = None) -> str:
        if executable_path is None:
            raise Error("Executable doesn't exist\nmore")
        return executable_path


class FakePlaywright:
    chromium = FakeChromium()


def test_launch_falls_back_to_the_system_chromium(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(describe.shutil, "which", lambda name: f"/bin/{name}")
    assert describe.launch(FakePlaywright()) == "/bin/chromium"


def test_launch_without_any_chromium_says_how_to_install_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(describe.shutil, "which", lambda name: None)
    with pytest.raises(SystemExit, match="playwright install"):
        describe.launch(FakePlaywright())


@pytest.mark.parametrize(
    ("value", "expected"), [(0.0783, "$0.08"), (9.99, "$9.99"), (12.4, "$12")]
)
def test_money_drops_cents_from_ten_dollars(value: float, expected: str) -> None:
    assert describe.money(value) == expected


def test_usage_errors_print_the_docstring(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert describe.main(["read", "only-one"]) == 2
    assert describe.main([]) == 2
    assert "Usage:" in capsys.readouterr().err
