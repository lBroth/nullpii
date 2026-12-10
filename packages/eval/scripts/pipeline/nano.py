# SPDX-License-Identifier: Apache-2.0
"""nullpii-nano's published run: `published-bench/nano/`, which
`render --model nano` writes from a run measured on a local machine
(`bench_pipeline.py run --model nano`), never by bench.yml.

Every render reads it whatever outputs it renders, as it reads the
latency, so the nano regions of the docs always say what it holds, and
say that nothing was measured while it holds no run."""
from __future__ import annotations

from pathlib import Path

from pipeline import models, views

NOT_MEASURED = "nullpii-nano has not been measured by the benchmark pipeline yet."


def is_nano(measured: dict) -> bool:
    """Whether a run measured nullpii-nano (`models.nano_identity`)."""
    return str(measured.get("model", "")).startswith(f"{models.NANO.repo}@sha256:")


def load(path: Path | None = None) -> views.Bench | None:
    """The run `published-bench/nano/` holds, None when it holds none, or
    the run in `path` (a run's out, or a copy of `published-bench/nano/`).
    Anything but a run of the pipeline that measured nullpii-nano is an
    error."""
    source = path or models.NANO.published
    if path is None and not (source / views.OUTPUTS_MARKER).is_file():
        return None
    b = views.load(source)
    if b.names != views.RUN_NAMES or not is_nano(b.measured):
        raise views.ViewError(f"{source}: not a run of the pipeline that measured {models.NANO.repo}")
    return b
