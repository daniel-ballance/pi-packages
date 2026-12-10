"""Build reviewed mappings from a Pi inventory to an AA snapshot.

Usage: uv run --locked python make_mappings.py INVENTORY AA_MODELS REVIEWED_AT OUT

aa-names.json beside this script is the reviewed table of Pi model ids to AA
display names. A configuration maps only when exactly one AA row is named
"<display> (<Effort>)" or "<display> (<Effort>, Default Fallback)". Every other
configuration of a listed model is printed as a gap.
"""

import sys
from pathlib import Path

from pydantic import JsonValue, TypeAdapter

from pareto.aa import Snapshot, identities
from pareto.evidence import write_private
from pareto.frontier import Mapping, Mappings
from pareto.inventory import Inventory

NAMES = Path(__file__).with_name("aa-names.json")
EFFORT = {
    "off": "Non-reasoning",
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
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
