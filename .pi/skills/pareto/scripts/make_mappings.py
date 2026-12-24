"""Build reviewed mappings from a Pi inventory to an AA snapshot.

Usage: uv run --locked python make_mappings.py INVENTORY AA_MODELS REVIEWED_AT OUT

aa-names.json beside this script is the reviewed table of Pi model ids to AA
display names. A configuration maps only when exactly one AA row is named
"<display> (<Effort>)" or "<display> (<Effort>, Default Fallback)". Every other
configuration of a listed model is printed as a gap.

The table goes stale whenever a lab ships a model, so the script also prints what
it left out: models AA scores for the mapped labs that no mapping uses, and models
Pi offers from the table's providers that the table does not name.
"""

import sys
from pathlib import Path

from pydantic import JsonValue, TypeAdapter

from pareto.aa import Snapshot, identities
from pareto.analysis import object_or_empty
from pareto.evidence import write_private
from pareto.frontier import Mapping, Mappings
from pareto.inventory import Inventory

NAMES = Path(__file__).with_name("aa-names.json")
EFFORT = {
    "off": "Non-reasoning",
    "minimal": "Minimal",
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "Xhigh",
    "max": "Max",
}
FALLBACK = ", Default Fallback"
CAVEAT = (
    "Same named checkpoint and effort; subscription/API deployment equivalence "
    "remains unverified."
)


def build(
    inventory: Inventory,
    rows: list[dict[str, JsonValue]],
    names: dict[str, str],
    reviewed_at: str,
) -> tuple[Mappings, list[str]]:
    by_name: dict[str, list[tuple[str, str, str]]] = {}
    for identity in identities(rows):
        by_name.setdefault(identity.name, []).append(
            (identity.id, identity.slug, identity.name)
        )
    mappings: list[Mapping] = []
    gaps: list[str] = []
    for model in inventory.models:
        display = names.get(model.id)
        if display is None:
            continue
        for level in model.thinkingLevels:
            pi_id = f"{model.id}:{level}"
            label = EFFORT.get(level)
            candidates = (
                []
                if label is None
                else [f"{display} ({label})", f"{display} ({label}{FALLBACK})"]
            )
            found = [row for name in candidates for row in by_name.get(name, [])]
            if len(found) != 1:
                gaps.append(f"{pi_id}: {len(found)} AA rows")
                continue
            aa_id, slug, name = found[0]
            notes = CAVEAT
            if name.endswith(FALLBACK + ")"):
                notes += " AA measures it with Anthropic's default refusal fallback."
            mappings.append(
                Mapping(
                    piId=pi_id,
                    aaId=aa_id,
                    aaSlug=slug,
                    aaName=name,
                    reviewedAt=reviewed_at,
                    evidence=f"https://artificialanalysis.ai/models/{slug}",
                    notes=notes,
                )
            )
    return Mappings(version=1, mappings=mappings), gaps


def unmapped(
    rows: list[dict[str, JsonValue]], mappings: Mappings
) -> list[tuple[str, str]]:
    """(release date, model) AA scores for a mapped lab but no mapping uses.

    Labs come from the mapped rows, so a renamed lab needs no edit here.
    """
    used = {mapping.aaId for mapping in mappings.mappings}
    named = [
        (row, identity) for row, identity in zip(rows, identities(rows), strict=True)
    ]

    def lab(row: dict[str, JsonValue]) -> str:
        return str(object_or_empty(row.get("model_creator")).get("name"))

    def release(name: str) -> str:
        return name.partition(" (")[0]

    labs = {lab(row) for row, identity in named if identity.id in used}
    covered = {release(identity.name) for _, identity in named if identity.id in used}
    found = {
        (str(row.get("release_date")), release(identity.name))
        for row, identity in named
        if lab(row) in labs
        and release(identity.name) not in covered
        and object_or_empty(row.get("evaluations")).get(
            "artificial_analysis_intelligence_index"
        )
        is not None
    }
    return sorted(found, reverse=True)


def unnamed(inventory: Inventory, names: dict[str, str]) -> list[str]:
    """Models Pi offers from a provider in the table that the table omits."""
    providers = {id.split("/", 1)[0] for id in names}
    return sorted(
        model.id
        for model in inventory.models
        if model.provider in providers and model.id not in names
    )


def main(arguments: list[str]) -> int:
    if len(arguments) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    inventory_path, aa_path, reviewed_at, out = arguments
    inventory = Inventory.model_validate_json(Path(inventory_path).read_bytes())
    snapshot = Snapshot.model_validate_json(Path(aa_path).read_bytes())
    names = TypeAdapter(dict[str, str]).validate_json(NAMES.read_bytes())
    mappings, gaps = build(inventory, snapshot.data, names, reviewed_at)
    write_private(Path(out), (mappings.model_dump_json(indent=2) + "\n").encode())
    print(f"{len(mappings.mappings)} mappings; {len(gaps)} unmapped configurations")
    for gap in gaps:
        print("  gap", gap)
    for released, model in unmapped(snapshot.data, mappings):
        print(f"  UNMAPPED AA scores {model} (released {released})")
    for id in unnamed(inventory, names):
        print(f"  UNNAMED Pi offers {id}; aa-names.json does not list it")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
