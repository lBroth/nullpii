# SPDX-License-Identifier: Apache-2.0
"""Which models a run of bench.yml on a push re-measures
(`bench_pipeline.py plan`, bench.yml's `plan` job).

The decision is from the state of main, never from what one push changed,
so a push whose run was cancelled while it waited (GitHub keeps only the
latest waiting run) loses nothing: the next run sees the same state.

- The full model is due when a file on bench.yml's push filter (without
  nano-model.json, so the filter is the one it always had) differs between
  HEAD and the commit published-bench/ last measured, or when that commit
  is unknown (a run that did not record it, a history the runner cannot
  see).
- nullpii-nano is due on updates only, never on a patch: when the build
  nano-model.json pins is not the one published-bench/nano/ measured, when
  package.json's major.minor is not the one it measured, or when it holds
  no run yet. Until its numbers PR merges that stays so, so a due nano run
  is dispatched only when nothing already measures this build and minor:
  no open nano numbers PR of it, and no queued or running nano run of a
  commit that pins it (`nano_covered`)."""
from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Callable
from pathlib import Path

from pipeline import build, models, settings, views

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


def _published_measured(root: Path, published: Path) -> dict | None:
    """What the outputs laid out in `published` (in the tree at `root`)
    measured, None when it holds none."""
    marker = root / published.relative_to(views.ROOT) / views.OUTPUTS_MARKER
    if not marker.is_file():
        return None
    return json.loads(marker.read_text(encoding="utf-8")).get(views.MEASURED_KEY) or {}


def git_changed(root: Path, commit: str) -> list[str] | None:
    """The files that differ between `commit` and HEAD, None when git
    cannot tell (the commit is not in this history)."""
    done = subprocess.run(["git", "-C", str(root), "diff", "--name-only", commit, "HEAD"], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True, check=False)
    if done.returncode != 0:
        return None
    return [line for line in done.stdout.splitlines() if line]


def full_due(root: Path, changed_since: Callable[[Path, str], list[str] | None] = git_changed) -> bool:
    measured = _published_measured(root, settings.PUBLISHED)
    commit = (measured or {}).get("commit")
    if not commit:
        return True
    changed = changed_since(root, commit)
    return changed is None or any(triggers(full_paths(), p) for p in changed)


def nano_due(root: Path) -> bool:
    measured = _published_measured(root, models.NANO.published)
    if measured is None or not measured.get("nullpii"):
        return True
    return (measured.get("model") != models.NANO.pins(root).identity
            or minor(measured["nullpii"]) != minor(build.nullpii_version(root)))


def nano_covered(root: Path, prs: list[dict], runs: list[dict]) -> str | None:
    """Why a due nano run need not be dispatched, None when it must be.
    `prs` are the open same-repository nano numbers PRs, each with the
    `measured` record of its published-bench/nano/OUTPUTS.json; `runs` the
    queued or running nano runs of bench.yml, each with the content of
    nano-model.json (`pins`) and package.json's `version` at its commit.
    Either covers this build when it measured, or measures, the build
    nano-model.json pins now in the same major.minor."""
    identity, current = models.NANO.pins(root).identity, minor(build.nullpii_version(root))

    def same(model: object, version: object) -> bool:
        try:
            return model == identity and minor(str(version)) == current
        except ValueError:
            return False

    for pr in prs:
        measured = pr.get("measured") if isinstance(pr, dict) else None
        if isinstance(measured, dict) and same(measured.get("model"), measured.get("nullpii")):
            return f"open nano numbers PR #{pr.get('number')} ({pr.get('branch')}) measured this build"
    for run in runs:
        if not isinstance(run, dict):
            continue
        try:
            model = models.nano_pins_of(run["pins"]).identity
        except (KeyError, TypeError, AttributeError, models.ModelError):
            continue
        if same(model, run.get("version")):
            return f"nano run {run.get('run')} of {run.get('sha')} is measuring this build"
    return None


def models_due(root: Path = views.ROOT,
               changed_since: Callable[[Path, str], list[str] | None] = git_changed) -> dict[str, bool]:
    """Whether a run on a push re-measures each model."""
    return {FULL: full_due(root, changed_since), NANO: nano_due(root)}
