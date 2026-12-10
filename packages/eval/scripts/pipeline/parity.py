# SPDX-License-Identifier: Apache-2.0
"""Whether nullpii-nano finds the same spans on the Forge runtime as on
the native one.

nullpii-nano is benchmarked on the native runtime (onnxruntime-node, the
core's `dist/`), many parts at once; the Jira app runs it on Forge, on
onnxruntime-web (WebAssembly, `packages/atlassian-forge/scripts/
bench-dist.mjs`), one thread, far slower. `bench_pipeline.py parity`
captures the first texts of each AB-1 and R3 set through both, and this
module compares the spans text by text: start, end and label, exactly.

`published-bench/nano/parity.json` keeps the result: counts per set and
what was measured, never a text or a span. No other step writes it, and
every render reads it for METHOD's nullpii-nano section."""
from __future__ import annotations

import json
from pathlib import Path

from pipeline import models
from pipeline.prose import RenderError

PARITY = models.NANO.published / "parity.json"
NATIVE, WASM = "native", "wasm"
SIDES = (NATIVE, WASM)
# The checkpoint groups it captures: every AB-1 and R3 set.
GROUPS = ("ab1", "r3")
DEFAULT_LIMIT = 20
COUNTS = ("texts", "identical", "spans_native", "spans_wasm", "only_native", "only_wasm")
KEYS = ("model", "nullpii", "cpu", "preset", "limit", "sets")


class ParityError(Exception):
    """The two captures cannot be compared: not the same sets or texts."""


def _rows(path: Path) -> dict[int, set[tuple]]:
    rows = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row["idx"] in rows:
            raise ParityError(f"{path.name}: text {row['idx']} is there twice")
        rows[row["idx"]] = {tuple(span[:3]) for span in row["spans"]}
    return rows


def compare_set(native: Path, wasm: Path) -> dict[str, int]:
    """One set's checkpoint, captured natively and on WebAssembly."""
    a, b = _rows(native), _rows(wasm)
    if a.keys() != b.keys():
        raise ParityError(f"{native.name}: the two captures hold different texts")
    return {
        "texts": len(a),
        "identical": sum(1 for idx in a if a[idx] == b[idx]),
        "spans_native": sum(len(s) for s in a.values()),
        "spans_wasm": sum(len(s) for s in b.values()),
        "only_native": sum(len(a[idx] - b[idx]) for idx in a),
        "only_wasm": sum(len(b[idx] - a[idx]) for idx in a),
    }


def compare(native: list[Path], wasm: list[Path]) -> dict[str, dict[str, int]]:
    """Each set's counts, from the checkpoint directories of each side
    (one per group, in the same order)."""
    sets = {}
    for a_dir, b_dir in zip(native, wasm, strict=True):
        a_files = {p.name for p in a_dir.glob("*.jsonl")}
        if a_files != {p.name for p in b_dir.glob("*.jsonl")}:
            raise ParityError(f"{a_dir.name}: the two captures hold different sets")
        for name in sorted(a_files):
            sets[name.removesuffix(".jsonl")] = compare_set(a_dir / name, b_dir / name)
    if not sets:
        raise ParityError("the captures hold no set")
    return sets


def totals(sets: dict[str, dict[str, int]]) -> dict[str, int]:
    return {k: sum(s[k] for s in sets.values()) for k in COUNTS}


def check(data: dict, identity: str) -> dict:
    """A parity record, refused unless it is whole and measured the model
    nano-model.json pins now."""
    missing = [k for k in KEYS if k not in data]
    if missing:
        raise RenderError(f"{PARITY.name}: no {', '.join(missing)}")
    if data["model"] != identity:
        raise RenderError(f"{PARITY.name} measured {data['model']}, not the pinned {identity}: run `parity` again")
    for name, counts in data["sets"].items():
        if sorted(counts) != sorted(COUNTS) or counts["identical"] > counts["texts"]:
            raise RenderError(f"{PARITY.name}: the counts of {name} are not a parity check's")
    return data


def load(root: Path, path: Path | None = None) -> dict | None:
    """The published parity check, None when none was run on the pinned
    build (after a re-pin, the record is of another build: the docs say it
    was not run on this one). A record given by path must be of the pinned
    build."""
    source = path or PARITY
    if not source.is_file():
        return None
    data = json.loads(source.read_text(encoding="utf-8"))
    identity = models.NANO.pins(root).identity
    if path is None and data.get("model") != identity:
        return None
    return check(data, identity)
