"""Private offline outputs and CLI failure paths; no network or inference."""

import json
import runpy
from pathlib import Path

import pytest

from pareto.cli import main, read_input
from pareto.sources import SourceEntry, SourceManifest


def test_validate_existing_aa_offline(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "models.json"
    path.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "complete": True,
                "retrievedAt": "2026-09-27T00:00:00Z",
                "tier": "free",
                "intelligenceIndexVersion": 4.3,
                "methodologyVersion": "v4.3.2",
                "data": [{"id": "a", "name": "A", "slug": "a"}],
            }
        )
    )
    assert main(["aa-check", "--snapshot", str(path)]) == 0
    assert "1 records; index 4.3" in capsys.readouterr().out
    before = path.read_bytes()
    assert main(["aa-check", "--snapshot", str(path)]) == 0
    assert path.read_bytes() == before
    path.write_text("PRIVATE_BAD_JSON")
    assert main(["aa-check", "--snapshot", str(path)]) == 1
    assert "PRIVATE_BAD_JSON" not in capsys.readouterr().err


def test_help_bad_argument_and_module_entry(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(SystemExit) as help_exit:
        main(["--help"])
    assert help_exit.value.code == 0
    with pytest.raises(SystemExit) as bad_exit:
        main(["analyze", "--unknown"])
    assert bad_exit.value.code == 2
    monkeypatch.setattr("sys.argv", ["pareto.cli", "--help"])
    with pytest.raises(SystemExit) as module_exit:
        runpy.run_path(
            str(Path(__file__).resolve().parents[1] / "src/pareto/cli.py"),
            run_name="__main__",
        )
    assert module_exit.value.code == 0


def test_argument_errors_do_not_echo_accidental_credentials(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as error:
        main(["inventory", "--api-key", "SECRET_ACCIDENTAL"])
    assert error.value.code == 2
    captured = capsys.readouterr()
    assert "SECRET_ACCIDENTAL" not in captured.out + captured.err


def test_aa_uses_environment_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[Path, str, str | None]] = []

    def fake(out: Path, key: str, *, methodology_version: str | None = None) -> None:
        calls.append((out, key, methodology_version))

    monkeypatch.setenv("ARTIFICIAL_ANALYSIS_API_KEY", "SECRET_KEY")
    monkeypatch.setattr("pareto.cli.retrieve_snapshot", fake)
    assert (
        main(["aa", "--out", str(tmp_path / "aa"), "--methodology-version", "v4.3.2"])
        == 0
    )
    assert calls == [(tmp_path / "aa", "SECRET_KEY", "v4.3.2")]


def test_aa_missing_key_generic_and_no_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("ARTIFICIAL_ANALYSIS_API_KEY", raising=False)
    assert main(["aa", "--out", str(tmp_path / "aa")]) == 1
    assert "Details withheld" in capsys.readouterr().err
    assert not (tmp_path / "aa").exists()


@pytest.mark.parametrize("blocked", [False, True])
def test_source_cli_complete_or_partial(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, blocked: bool
) -> None:
    def fake(out: Path, urls: list[str]) -> SourceManifest:
        assert out == tmp_path / "sources"
        assert urls == ["https://artificialanalysis.ai/data-api/docs"]
        return SourceManifest(
            sources=[
                SourceEntry(
                    requestedUrl=urls[0],
                    retrievedAt="fixed",
                    error="blocked" if blocked else None,
                )
            ]
        )

    monkeypatch.setattr("pareto.cli.snapshot_sources", fake)
    assert main(
        [
            "sources",
            "--out",
            str(tmp_path / "sources"),
            "https://artificialanalysis.ai/data-api/docs",
        ]
    ) == int(blocked)


def test_input_file_bounds_and_not_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with pytest.raises(ValueError):
        read_input(tmp_path)
    monkeypatch.setattr("pareto.cli.MAX_INPUT_BYTES", 2)
    path = tmp_path / "large"
    path.write_bytes(b"abc")
    with pytest.raises(ValueError):
        read_input(path)


def test_input_growing_after_stat_is_bounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    path = tmp_path / "growing"
    path.write_bytes(b"abc")
    original = Path.stat

    def understated(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        info = original(path, follow_symlinks=follow_symlinks)
        fields = list(info)
        fields[6] = 1
        return os.stat_result(fields)

    monkeypatch.setattr(Path, "stat", understated)
    monkeypatch.setattr("pareto.cli.MAX_INPUT_BYTES", 2)
    with pytest.raises(ValueError, match="exceeds"):
        read_input(path)
