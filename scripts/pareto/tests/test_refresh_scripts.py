"""The refresh skill's scripts: reviewed AA mappings and the forced catalog refresh."""

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest
from pydantic import JsonValue

from pareto.inventory import Inventory

SCRIPTS = Path(__file__).resolve().parents[3] / ".pi/skills/pareto/scripts"


def load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


make_mappings = load("make_mappings")
refresh_catalog = load("refresh_claude_catalog")


def inventory(models: dict[str, list[str]]) -> Inventory:
    return Inventory.model_validate(
        {
            "schemaVersion": 1,
            "complete": True,
            "runtimeVerified": True,
            "piVersion": "1.5.2",
            "targetPiVersion": "1.5.2",
            "checkedAt": "2026-11-10T00:00:00Z",
            "models": [
                {
                    "id": id,
                    "provider": id.split("/")[0],
                    "model": id.split("/")[1],
                    "thinkingLevels": levels,
                    "billing": {"oauth": True, "subscription": True},
                }
                for id, levels in models.items()
            ],
        }
    )


def row(name: str, slug: str) -> dict[str, JsonValue]:
    return {"id": f"id-{slug}", "slug": slug, "name": name}


def test_mappings_take_only_the_single_exact_name_and_effort() -> None:
    rows = [
        row("Alpha 2 (Low)", "alpha-2-low"),
        row("Alpha 2 (High, Default Fallback)", "alpha-2-high"),
        row("Alpha 2 (Max)", "alpha-2"),
        row("Alpha 2 (Max, Default Fallback)", "alpha-2-max-fallback"),
        row("Beta (Low)", "beta-low"),
    ]
    mappings, gaps = make_mappings.build(
        inventory(
            {
                "p/alpha-2": ["minimal", "low", "medium", "high", "max"],
                "p/beta": ["low"],
            }
        ),
        rows,
        {"p/alpha-2": "Alpha 2"},
        "2026-11-10",
    )
    by_id = {mapping.piId: mapping for mapping in mappings.mappings}
    assert sorted(by_id) == ["p/alpha-2:high", "p/alpha-2:low"]
    assert by_id["p/alpha-2:low"].aaSlug == "alpha-2-low"
    assert "refusal fallback" in by_id["p/alpha-2:high"].notes
    assert "refusal fallback" not in by_id["p/alpha-2:low"].notes
    assert by_id["p/alpha-2:low"].evidence.endswith("/models/alpha-2-low")
    assert gaps == [
        "p/alpha-2:minimal: 0 AA rows",
        "p/alpha-2:medium: 0 AA rows",
        "p/alpha-2:max: 2 AA rows",
    ]


def test_mapping_script_writes_privately_and_never_overwrites(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    inventory_path = tmp_path / "inventory.json"
    inventory_path.write_text(
        inventory({"openai-codex/gpt-6-luna": ["low"]}).model_dump_json()
    )
    snapshot = {
        "schemaVersion": 1,
        "complete": True,
        "retrievedAt": "2026-11-10T00:00:00Z",
        "tier": "free",
        "intelligenceIndexVersion": 5.0,
        "methodologyVersion": "v5.0.1",
        "data": [row("GPT-6 Luna (Low)", "gpt-6-luna-low")],
    }
    aa_path = tmp_path / "aa.json"
    aa_path.write_text(json.dumps(snapshot))
    out = tmp_path / "mappings.json"
    arguments = [str(inventory_path), str(aa_path), "2026-11-10", str(out)]

    assert make_mappings.main(arguments) == 0
    assert "1 mappings; 0 unmapped" in capsys.readouterr().out
    assert out.stat().st_mode & 0o777 == 0o600
    assert json.loads(out.read_text())["mappings"][0]["piId"] == (
        "openai-codex/gpt-6-luna:low"
    )
    with pytest.raises(FileExistsError):
        make_mappings.main(arguments)
    assert make_mappings.main(arguments[:3]) == 2


def store(tmp_path: Path, checked: int) -> Path:
    path = tmp_path / "models-store.json"
    path.write_text(
        json.dumps(
            {
                "other": {"checkedAt": 5, "models": []},
                "claude-subscription": {
                    "checkedAt": checked,
                    "models": [{"id": "claude-old"}],
                },
            }
        )
    )
    return path


def fake_pi(tmp_path: Path, path: Path, refreshes: bool) -> str:
    body = (
        "data = json.loads(store.read_text())\n"
        "data['claude-subscription'] = {'checkedAt': 99, "
        "'models': [{'id': 'claude-new'}, {'id': 'claude-old'}]}\n"
        "store.write_text(json.dumps(data))\n"
        if refreshes
        else ""
    )
    pi = tmp_path / "fake-pi"
    pi.write_text(
        f"#!{sys.executable}\nimport json, sys, time\nfrom pathlib import Path\n"
        f"assert sys.argv[1:] == ['--no-session'], sys.argv\n"
        f"store = Path({str(path)!r})\n{body}time.sleep(60)\n"
    )
    pi.chmod(0o700)
    return str(pi)


def test_catalog_refresh_backs_up_ages_and_waits_for_the_rewrite(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = store(tmp_path, 1234)
    before = path.read_bytes()
    backup = tmp_path / "run"
    backup.mkdir()
    pi = fake_pi(tmp_path, path, refreshes=True)

    assert refresh_catalog.main([str(backup), "--store", str(path), "--pi", pi]) == 0
    assert capsys.readouterr().out.split() == ["claude-new", "claude-old"]
    assert (backup / "models-store.before.json").read_bytes() == before
    data = json.loads(path.read_text())
    assert data["claude-subscription"]["checkedAt"] == 99
    assert data["other"] == {"checkedAt": 5, "models": []}


def test_catalog_refresh_reports_a_pi_that_never_refreshes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = store(tmp_path, 1234)
    pi = fake_pi(tmp_path, path, refreshes=False)
    arguments = [str(tmp_path), "--store", str(path), "--pi", pi, "--timeout", "1"]

    assert refresh_catalog.main(arguments) == 1
    assert "was not refreshed within 1s" in capsys.readouterr().err
    assert json.loads(path.read_text())["claude-subscription"]["checkedAt"] == 0
    assert (path.stat().st_mode & 0o777) == 0o600


def test_catalog_refresh_refuses_a_store_without_the_provider(tmp_path: Path) -> None:
    path = tmp_path / "models-store.json"
    path.write_text(json.dumps({"xai": {"checkedAt": 1}}))
    with pytest.raises(ValueError, match="no claude-subscription entry"):
        refresh_catalog.main([str(tmp_path), "--store", str(path)])
    assert not (tmp_path / "models-store.before.json").exists()
