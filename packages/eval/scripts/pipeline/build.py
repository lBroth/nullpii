# SPDX-License-Identifier: Apache-2.0
"""What a capture measured: the nullpii version of the tree the pipeline
runs in (the tree `--dist` must be built from), the model it measured
(`models.py`: the one the tree pins for FULL, a checked model directory
for NANO), the commit of that tree (what `plan` diffs against to know
whether a push changed anything the numbers depend on), and the CPU it
ran on (ONNX Runtime's CPU kernels can differ by instruction set).
Recorded in each part, put together by `score` in
MEASURED.json, and kept by `render` in published-bench's OUTPUTS.json."""
from __future__ import annotations

import json
import platform
import subprocess
from pathlib import Path

from pipeline import models

PACKAGE_JSON = "package.json"
CPUINFO = Path("/proc/cpuinfo")
UNKNOWN_CPU = "unknown CPU"
SHA1_HEX = 40


def nullpii_version(root: Path) -> str:
    """The package version of the tree at `root`, in full."""
    return json.loads((root / PACKAGE_JSON).read_text(encoding="utf-8"))["version"]


def cpu_model() -> str:
    """The CPU's model name, as the system reports it."""
    if CPUINFO.is_file():
        for line in CPUINFO.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    if platform.system() == "Darwin":
        done = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], stdout=subprocess.PIPE, text=True, check=False)
        if done.returncode == 0 and done.stdout.strip():
            return done.stdout.strip()
    return platform.processor() or UNKNOWN_CPU


def measured(root: Path, model: models.Model = models.FULL, model_dir: Path | None = None) -> dict[str, str]:
    """What a capture in the tree at `root` measures, and on what. FULL is
    the model the library fetches and checks itself; NANO is read from
    `model_dir`, which must hold the files the tree pins."""
    pins = model.pins(root)
    if (model_dir is None) != (model is models.FULL):
        raise models.ModelError(f"the {model.key} model is measured "
                                + ("from --model-dir" if model_dir is None else "as the library fetches it, no --model-dir"))
    if model_dir is not None:
        models.check_dir(model_dir, pins)
    return {"nullpii": nullpii_version(root), "model": pins.identity, "commit": commit(root), "cpu": cpu_model()}


def commit(root: Path) -> str:
    """The commit the tree at `root` is checked out at."""
    done = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, check=False)
    sha = done.stdout.strip()
    if done.returncode != 0 or len(sha) != SHA1_HEX:
        raise models.ModelError(f"{root}: not a git checkout, so the commit measured is unknown ({done.stderr.strip()})")
    return sha
