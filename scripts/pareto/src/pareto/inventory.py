"""Exact, offline Pi inventory launcher. Availability is not an inference test."""

import json
import os
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from pydantic import Field, model_validator

from pareto.boundaries import (
    BoundaryModel,
    NonBlank,
    NonNegative,
    Timestamp,
    Unique,
    unique,
)
from pareto.evidence import read_bounded, write_private
from pareto.frontier import LEVELS, ModelId, Thinking
from pareto.process import ChildFailure, run_child

ADAPTERS = Path(__file__).parent / "adapters"
MAX_INVENTORY_BYTES = 8 * 1024 * 1024


class Billing(BoundaryModel):
    subscription: bool
    oauth: bool | None = None


class Rates(BoundaryModel):
    input: NonNegative | None = None
    output: NonNegative | None = None
    cacheRead: NonNegative | None = None
    cacheWrite: NonNegative | None = None


class RateTier(Rates):
    inputTokensAbove: NonNegative


class RegistryRates(Rates):
    tiers: list[RateTier] | None = None


class Pricing(BoundaryModel):
    unit: str
    rates: RegistryRates


class InventoryModel(BoundaryModel):
    id: ModelId
    provider: str = Field(min_length=1)
    model: str = Field(min_length=1)
    thinkingLevels: Unique[Thinking]
    billing: Billing
    api: str | None = None
    input: list[Literal["text", "image", "audio", "video"]] | None = None
    contextWindow: int | None = Field(default=None, ge=0)
    maxOutputTokens: int | None = Field(default=None, ge=0)
    thinkingLevelMap: dict[str, str | int | None] | None = None
    pricing: Pricing | None = None

    @model_validator(mode="after")
    def identities(self) -> InventoryModel:
        if self.id != f"{self.provider}/{self.model}":
            raise ValueError("Inventory identity mismatch")
        if self.thinkingLevelMap is not None and any(
            key not in LEVELS for key in self.thinkingLevelMap
        ):
            raise ValueError("Unsupported thinking map key")
        return self


class Inventory(BoundaryModel):
    schemaVersion: int = Field(ge=1, le=1)
    complete: bool
    runtimeVerified: bool
    piVersion: NonBlank
    targetPiVersion: str | None
    checkedAt: Timestamp
    models: list[InventoryModel]
    scope: str | None = None
    excluded: Unique[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def valid(self) -> Inventory:
        unique([row.id for row in self.models])
        if not self.complete:
            raise ValueError("Incomplete inventory")
        if self.runtimeVerified and self.piVersion != self.targetPiVersion:
            raise ValueError("Runtime version mismatch")
        if not self.runtimeVerified and self.targetPiVersion is not None:
            raise ValueError("SDK inventory must not claim target verification")
        return self

    def require_runtime(self) -> None:
        if not self.runtimeVerified:
            raise ValueError("A complete runtime-verified inventory is required")


def _sdk_inventory(
    node: str, root: Path, excluded: tuple[str, ...], timeout: float
) -> Inventory:
    output = run_child(
        [node, str(ADAPTERS / "sdk.mjs"), str(root), json.dumps(excluded)],
        timeout=timeout,
        max_bytes=MAX_INVENTORY_BYTES,
    )
    inventory = Inventory.model_validate_json(output.stdout)
    if inventory.runtimeVerified:
        raise ValueError("SDK mode cannot verify an executable")
    return inventory


def _runtime_inventory(
    pi: str, extensions: tuple[str, ...], excluded: tuple[str, ...], timeout: float
) -> Inventory:
    output = run_child([pi, "--version"], timeout=timeout)
    match = re.search(
        rb"(?:^|\b)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\b|$)", output.stdout
    )
    if match is None:
        raise ValueError("Runtime version unavailable; details withheld")
    version = match[1].decode("ascii")
    with TemporaryDirectory(prefix="pareto-pi-inventory-") as directory:
        path = Path(directory) / "inventory.json"
        arguments = [
            pi,
            "--offline",
            "--mode",
            "rpc",
            "--no-session",
            "--no-tools",
            "--no-extensions",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-approve",
        ]
        for extension in extensions:
            arguments.extend(["--extension", extension])
        arguments.extend(["--extension", str(ADAPTERS / "inventory.ts")])
        env = dict(os.environ)
        env.update(
            PI_MODEL_INVENTORY_OUTPUT=str(path),
            PI_MODEL_INVENTORY_TARGET_VERSION=version,
            PI_MODEL_INVENTORY_EXCLUDE=json.dumps(excluded),
            PI_OFFLINE="1",
        )
        run_child(arguments, env=env, timeout=timeout)
        if path.is_symlink():
            raise ValueError("Invalid inventory output")
        inventory = Inventory.model_validate_json(
            read_bounded(path, MAX_INVENTORY_BYTES)
        )
        inventory.require_runtime()
        if inventory.piVersion != version or inventory.excluded != list(excluded):
            raise ValueError("Inventory request mismatch")
        return inventory


def _capture_inventory(
    *,
    pi: str | None = None,
    extensions: tuple[str, ...] = (),
    excluded: tuple[str, ...] = (),
    sdk_root: Path | None = None,
    node: str = "node",
    timeout: float = 30,
) -> Inventory:
    if extensions and pi is None:
        raise ValueError("Reviewed extensions require --pi")
    if pi is not None and sdk_root is not None:
        raise ValueError("Choose runtime or SDK mode, not both")
    unique(list(excluded))
    if any(not value.strip() for value in excluded + extensions):
        raise ValueError("Blank exclusion or extension")
    if pi is None:
        return _sdk_inventory(node, sdk_root or Path.cwd(), excluded, timeout)
    return _runtime_inventory(pi, extensions, excluded, timeout)


def capture_inventory(
    *,
    pi: str | None = None,
    extensions: tuple[str, ...] = (),
    excluded: tuple[str, ...] = (),
    sdk_root: Path | None = None,
    node: str = "node",
    timeout: float = 30,
) -> Inventory:
    try:
        return _capture_inventory(
            pi=pi,
            extensions=extensions,
            excluded=excluded,
            sdk_root=sdk_root,
            node=node,
            timeout=timeout,
        )
    except ValueError:
        raise ValueError("Inventory invalid; details withheld") from None
    except OSError:
        raise ChildFailure("Inventory child failed; details withheld") from None


def save_inventory(inventory: Inventory, path: Path) -> None:
    write_private(path, (inventory.model_dump_json(indent=2) + "\n").encode())
