"""Read-only model-selection tools. Outputs are evidence, never policy edits."""

import argparse
import os
import sys
from pathlib import Path
from typing import NoReturn

from pydantic import Field

from pareto.aa import Snapshot, retrieve_snapshot
from pareto.analysis import Report, analyze, policy_projection
from pareto.boundaries import BoundaryModel
from pareto.evidence import digest, read_bounded
from pareto.frontier import Mappings, Preferences
from pareto.inventory import Inventory, capture_inventory, save_inventory
from pareto.report import save_report
from pareto.sources import snapshot_sources

MAX_INPUT_BYTES = 32 * 1024 * 1024


class SnapshotArgs(BoundaryModel):
    out: Path
    methodology_version: str | None


class CheckAAArgs(BoundaryModel):
    snapshot: Path


class SourcesArgs(BoundaryModel):
    out: Path
    urls: list[str] = Field(min_length=1)


class InventoryArgs(BoundaryModel):
    pi: str | None
    sdk_root: Path | None
    node: str
    extension: list[str]
    exclude: list[str]
    out: Path | None


class AnalysisArgs(BoundaryModel):
    inventory: Path
    aa: Path
    mappings: Path
    config: Path
    policy: Path | None
    previous: Path | None
    out: Path


def report_analysis(args: AnalysisArgs) -> None:
    inventory_raw = read_input(args.inventory)
    aa_raw = read_input(args.aa)
    mappings_raw = read_input(args.mappings)
    config_raw = read_input(args.config)
    policy_raw = read_input(args.policy) if args.policy is not None else None
    previous_raw = read_input(args.previous) if args.previous is not None else None
    hashes = {
        key: digest(raw)
        for key, raw in (
            ("inventory", inventory_raw),
            ("aa", aa_raw),
            ("mappings", mappings_raw),
            ("config", config_raw),
            ("policy", policy_raw),
            ("previous", previous_raw),
        )
        if raw is not None
    }
    report = analyze(
        inventory=Inventory.model_validate_json(inventory_raw),
        aa=Snapshot.model_validate_json(aa_raw),
        mappings=Mappings.model_validate_json(mappings_raw),
        config=Preferences.model_validate_json(config_raw),
        policy=policy_projection(policy_raw) if policy_raw is not None else None,
        previous=Report.model_validate_json(previous_raw)
        if previous_raw is not None
        else None,
        hashes=hashes,
    )
    save_report(report, args.out)
    print(
        f"Analysis complete: {report.coverage.measured}/{report.coverage.eligibleCombinations} combinations measured."
    )


def read_input(path: Path) -> bytes:
    return read_bounded(path, MAX_INPUT_BYTES)


class SafeParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        self.exit(2, "Pareto arguments invalid; use --help. Details withheld.\n")


def _parser() -> SafeParser:
    parser = SafeParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    aa_parser = commands.add_parser(
        "aa", help="Bounded Free route; environment key only"
    )
    aa_parser.add_argument("--out", required=True, type=Path)
    aa_parser.add_argument("--methodology-version")
    check_parser = commands.add_parser(
        "aa-check", help="Validate a complete normalized snapshot offline"
    )
    check_parser.add_argument("--snapshot", required=True, type=Path)
    source_parser = commands.add_parser(
        "sources", help="Public primary-source snapshots"
    )
    source_parser.add_argument("--out", required=True, type=Path)
    source_parser.add_argument("urls", nargs="+")
    inventory_parser = commands.add_parser(
        "inventory",
        help="Exact offline Pi runtime metadata, or explicitly unverified SDK-only mode",
    )
    inventory_parser.add_argument("--pi")
    inventory_parser.add_argument("--sdk-root", type=Path)
    inventory_parser.add_argument("--node", default="node")
    inventory_parser.add_argument("--extension", action="append", default=[])
    inventory_parser.add_argument("--exclude", action="append", default=[])
    inventory_parser.add_argument("--out", type=Path)
    analysis_parser = commands.add_parser(
        "analyze", help="Full offline inventory/AA/reviewed-mapping analysis"
    )
    for name in ("inventory", "aa", "mappings", "config", "out"):
        analysis_parser.add_argument(f"--{name}", required=True, type=Path)
    for name in ("policy", "previous"):
        analysis_parser.add_argument(f"--{name}", type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    namespace = vars(_parser().parse_args(argv))
    command = namespace.pop("command")
    try:
        if command == "aa":
            aa_args = SnapshotArgs.model_validate(namespace)
            retrieve_snapshot(
                aa_args.out,
                os.environ.get("ARTIFICIAL_ANALYSIS_API_KEY", ""),
                methodology_version=aa_args.methodology_version,
            )
        elif command == "aa-check":
            check_args = CheckAAArgs.model_validate(namespace)
            snapshot = Snapshot.model_validate_json(read_input(check_args.snapshot))
            print(
                f"Complete AA snapshot validated: {len(snapshot.data)} records; index {snapshot.intelligenceIndexVersion}."
            )
            return 0
        elif command == "sources":
            source_args = SourcesArgs.model_validate(namespace)
            manifest = snapshot_sources(source_args.out, source_args.urls)
            if any(source.error is not None for source in manifest.sources):
                print(
                    "Source snapshots incomplete; inspect private manifest.",
                    file=sys.stderr,
                )
                return 1
        elif command == "inventory":
            inventory_args = InventoryArgs.model_validate(namespace)
            inventory = capture_inventory(
                pi=inventory_args.pi,
                sdk_root=inventory_args.sdk_root,
                node=inventory_args.node,
                extensions=tuple(inventory_args.extension),
                excluded=tuple(inventory_args.exclude),
            )
            if inventory_args.out is None:
                print(inventory.model_dump_json(indent=2))
                return 0
            save_inventory(inventory, inventory_args.out)
        else:
            report_analysis(AnalysisArgs.model_validate(namespace))
    except OSError, ValueError:
        print(
            "Pareto tool failed; check arguments, evidence and new output path. Details withheld; no policy changed.",
            file=sys.stderr,
        )
        return 1
    print("Private evidence saved; no policy changed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
