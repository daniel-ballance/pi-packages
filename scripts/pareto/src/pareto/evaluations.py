"""Extract allowlisted evaluation values from public AA model pages.

EVALS lists the private evaluations of Intelligence Index v5.0.2 (60%),
then its open-source components (40%), then AA evaluations outside the index.
"""

import json
import re
from dataclasses import dataclass
from typing import Literal

from pydantic import Field, JsonValue, TypeAdapter

from pareto.boundaries import BoundaryModel, NonNegative

PUSH = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')
MODELS_KEY = '"initialModels":'


@dataclass(frozen=True)
class Eval:
    """One AA evaluation and the words a drafted role may use for it.

    A `task` evaluation names work: its phrases follow "Use for" and "Avoid". A
    `trait` evaluation describes behaviour: its phrases are whole sentences. A
    `context` evaluation is open-source or outside the index; it is printed in
    the profile but never drafted into a role.
    """

    key: str
    path: tuple[str, ...]
    name: str
    kind: Literal["task", "trait", "context"]
    strong: str = ""
    weak: str = ""
    lower_is_better: bool = False


EVALS = (
    Eval(
        "frontierCode",
        ("frontierCode20",),
        "FrontierCode-AA 2.0",
        "task",
        "repository code changes",
        "multi-file code changes",
    ),
    Eval(
        "briefcase",
        ("briefcaseBreakdown", "overall", "elo"),
        "AA-Briefcase v1.1",
        "task",
        "long knowledge-work projects with document deliverables",
        "long research or writing deliverables",
    ),
    Eval(
        "automation",
        ("automationBenchPartialScore",),
        "AutomationBench-AA",
        "task",
        "multi-step API and tool workflows",
        "multi-step API and tool workflows",
    ),
    Eval(
        "critpt",
        ("critptAgenticHard",),
        "CritPt v2 Hard",
        "task",
        "research-level maths and physics",
        "research-level maths and physics",
    ),
    Eval(
        "recall",
        ("omniscienceAccuracy",),
        "AA-Omniscience accuracy",
        "trait",
        "Strong factual recall.",
        "Weak factual recall; give it sources.",
    ),
    Eval(
        "hallucination",
        ("omniscienceHallucinationRate",),
        "AA-Omniscience hallucination rate",
        "trait",
        "Says when it does not know.",
        "Guesses when unsure; verify its facts.",
        lower_is_better=True,
    ),
    Eval("terminal", ("terminalBench41",), "Terminal-Bench 4.1", "context"),
    Eval(
        "scienceTerminal",
        ("terminalBenchScience",),
        "Terminal-Bench-Science 0.1",
        "context",
    ),
    Eval("hle", ("hleDiamond",), "HLE-Diamond", "context"),
    Eval("pdf", ("gdpPdfAllPass",), "GDP.pdf", "context"),
    Eval("longContext", ("lcr",), "AA-LCR (outside index)", "context"),
    Eval("instructions", ("ifbench",), "IFBench (outside index)", "context"),
    Eval("vision", ("mmmuPro",), "MMMU-Pro (outside index)", "context"),
)
OPERATIONAL = {
    "timePerTask": ("intelligenceIndexTimePerTask",),
    "outputSpeed": ("headline", "outputSpeed"),
    "contextWindow": ("contextWindowTokens",),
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
