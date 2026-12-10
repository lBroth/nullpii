# SPDX-License-Identifier: Apache-2.0
"""Which models a push to main re-measures (`bench_pipeline.py plan`,
bench.yml's `plan` job).

bench.yml runs on a push that changes any path of its `push` filter. The
full model is re-measured when a changed file matches that filter without
`nano-model.json`, exactly as before nullpii-nano had a run of its own.
nullpii-nano is re-measured on updates, never on patches: when
nano-model.json changes, or when package.json's major.minor is not the one
published-bench/nano/ last measured (or it holds no run yet)."""
from __future__ import annotations

import json
import re
from pathlib import Path

from pipeline import build, models, views

BENCH = views.ROOT / ".github" / "workflows" / "bench.yml"
FULL, NANO = models.FULL.key, models.NANO.key


def push_paths(workflow: Path = BENCH) -> list[str]:
    """The `paths` of the workflow's `push` trigger, in order."""
    lines = workflow.read_text(encoding="utf-8").splitlines()
    start = lines.index("  push:")
    paths, inside = [], False
    for line in lines[start + 1:]:
        if not line.startswith("    "):
            break
        if line.strip() == "paths:":
            inside = True
        elif inside and line.strip().startswith("- "):
            paths.append(line.strip()[2:].strip("'\""))
        elif inside and not line.strip().startswith("#"):
            inside = False
    if not paths:
        raise ValueError(f"{workflow.name} has no push paths")
    return paths


def _glob(pattern: str) -> re.Pattern:
    """GitHub's filter globs: `**` any characters, `*` any but `/`."""
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**", i):
            out, i = out + ".*", i + 2
        elif pattern[i] == "*":
            out, i = out + "[^/]*", i + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    return re.compile(out)


def triggers(paths: list[str], path: str) -> bool:
    """Whether a change to `path` runs a workflow filtered on `paths` (the
    last pattern that matches decides; `!` excludes)."""
    hit = False
    for pattern in paths:
        negative = pattern.startswith("!")
        if _glob(pattern.lstrip("!")).fullmatch(path):
            hit = not negative
    return hit


def full_paths(workflow: Path = BENCH) -> list[str]:
    """The push filter of the full model's runs: bench.yml's, without the
    nano model's pins."""
    return [p for p in push_paths(workflow) if p.lstrip("!") != models.NANO_PINS]


def minor(version: str) -> tuple[int, int]:
    major, minor_, *_ = version.split("-")[0].split(".")
    return int(major), int(minor_)


def nano_measured_version(root: Path = views.ROOT) -> str | None:
    """The nullpii version published-bench/nano/ measured, None if it
    holds no run."""
    marker = root / models.NANO.published.relative_to(views.ROOT) / views.OUTPUTS_MARKER
    if not marker.is_file():
        return None
    return json.loads(marker.read_text(encoding="utf-8"))[views.VERSION_KEY]


def models_due(changed: list[str] | None, root: Path = views.ROOT) -> dict[str, bool]:
    """Whether a push re-measures each model. `changed` is the push's
    changed files; None when they are unknown (a new branch, a history the
    runner cannot see), which re-measures the full model."""
    full = changed is None or any(triggers(full_paths(), p) for p in changed)
    published = nano_measured_version(root)
    current = build.nullpii_version(root)
    nano = (changed is not None and models.NANO_PINS in changed) or published is None \
        or minor(published) != minor(current)
    return {FULL: full, NANO: nano}
