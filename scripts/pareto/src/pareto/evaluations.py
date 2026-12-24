"""Extract allowlisted evaluation values from public AA model pages.

EVALS lists the private evaluations of Intelligence Index v5.1.1. Labs can train
on the open-source ones, so those stay inside the composite and are not shown.
AA renames these fields between index versions: missing_fields names any field
that no record carries.
"""

import json
import re
from dataclasses import dataclass

from pydantic import Field, JsonValue, TypeAdapter

from pareto.boundaries import BoundaryModel, NonNegative

PUSH = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')
MODELS_KEY = '"initialModels":'


@dataclass(frozen=True)
class Eval:
    """One private AA evaluation and its overlay column."""

    key: str
    path: tuple[str, ...]
    name: str
    column: str
    digits: int = 2


EVALS = (
    Eval("frontierCode", ("frontiercode20",), "FrontierCode-AA 2.0", "Code"),
    Eval(
        "automation",
        ("automationbenchPartialScore",),
        "AutomationBench-AA v1.5",
        "Tools",
    ),
    Eval(
        "briefcase",
        ("briefcaseBreakdown", "overall", "elo"),
        "AA-Briefcase v1.1",
        "Docs",
        digits=0,
    ),
    Eval("physics", ("frontierphysics",), "FrontierPhysics", "Science"),
    Eval("recall", ("omniscienceAccuracy",), "AA-Omniscience accuracy", "Recall"),
    Eval(
        "hallucination",
        ("omniscienceHallucinationRate",),
        "AA-Omniscience hallucination rate",
        "Invents",
    ),
)
OPERATIONAL = {
    "score": ("intelligenceIndex",),
    "cost": ("intelligenceIndexCostPerTask", "cost", "total"),
    "timePerTask": ("intelligenceIndexTimePerTask",),
}
FIELDS = {e.key: e.path for e in EVALS} | OPERATIONAL


class EvalRecord(BoundaryModel):
    aaId: str = Field(min_length=1)
    name: str
    values: dict[str, NonNegative]


def payload(scripts: list[str]) -> str:
    """Join the Next.js flight chunks embedded in a rendered page's scripts."""
    chunks = [
        TypeAdapter(str).validate_json(match.group(1))
        for script in scripts
        for match in PUSH.finditer(script)
    ]
    return "".join(chunks)


def records(text: str) -> list[dict[str, JsonValue]]:
    """Every model record listed under an `initialModels` key."""
    found: list[dict[str, JsonValue]] = []
    decoder = json.JSONDecoder()
    start = text.find(MODELS_KEY)
    while start != -1:
        index = start + len(MODELS_KEY)
        while index < len(text) and text[index].isspace():
            index += 1
        try:
            value, index = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            value = None
        if isinstance(value, list):
            found.extend(item for item in value if isinstance(item, dict))
        start = text.find(MODELS_KEY, index)
    return found


def lookup(record: dict[str, JsonValue], path: tuple[str, ...]) -> float | None:
    value: JsonValue = record
    for part in path:
        if not isinstance(value, dict):
            return None
        value = value.get(part)
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if value >= 0 else None


def extract(record: dict[str, JsonValue]) -> EvalRecord:
    values = {key: lookup(record, path) for key, path in FIELDS.items()}
    name = record.get("name")
    return EvalRecord(
        aaId=str(record["id"]),
        name=name if isinstance(name, str) else "",
        values={key: value for key, value in values.items() if value is not None},
    )


def missing_fields(found: list[EvalRecord]) -> list[str]:
    """Page paths that no record carries, which usually means AA renamed them."""
    return [
        ".".join(path)
        for key, path in FIELDS.items()
        if not any(key in record.values for record in found)
    ]
