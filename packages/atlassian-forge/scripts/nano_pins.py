# SPDX-License-Identifier: Apache-2.0
"""What the model-build scripts (fetch_shrink_inputs.py, shrink_model.py) share: the nano model's
pins, nano-model.json, and the SHA-256 they check every file by."""
import hashlib
import json
from pathlib import Path

PINS = Path(__file__).resolve().parents[1] / "nano-model.json"


def read_pins() -> dict:
    return json.loads(PINS.read_text(encoding="utf-8"))


def sha256(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()
