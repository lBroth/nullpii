# SPDX-License-Identifier: Apache-2.0
"""nullpii-nano's published run: `published-bench/nano/`, which
`render --model nano` writes from a nano run: bench.yml's (`model:
nano`), or, as a fallback, `bench_pipeline.py run --model nano` on a local
machine.

Every render reads it whatever outputs it renders, as it reads the
latency, so the nano regions of the docs always say what it holds, and
say that this build was not measured while it holds no run of it. After
a re-pin of nano-model.json, the run it holds is of another build: the
regions say this build was not measured (never the old build's numbers
under its name) until the new build's run is published, and the release
refuses (`card.check`). A run of another build given by path, to render
it, is refused."""
from __future__ import annotations

from pathlib import Path

from pipeline import models, views
from pipeline.prose import RenderError

NOT_MEASURED = "This build of nullpii-nano has not been measured by the benchmark pipeline yet."


def is_nano(measured: dict) -> bool:
    """Whether a run measured nullpii-nano (`models.nano_identity`)."""
    return str(measured.get("model", "")).startswith(f"{models.NANO.repo}@sha256:")


def load(path: Path | None = None) -> views.Bench | None:
    """The run `published-bench/nano/` holds, None when it holds none or
    a run of another build than the pinned one; or the run in `path` (a
    run's out, or a copy of `published-bench/nano/`), which must be of the
    pinned build. Anything but a run of the pipeline that measured
    nullpii-nano is an error."""
    source = path or models.NANO.published
    if path is None and not (source / views.OUTPUTS_MARKER).is_file():
        return None
    b = views.load(source)
    if b.names != views.RUN_NAMES or not is_nano(b.measured):
        raise views.ViewError(f"{source}: not a run of the pipeline that measured {models.NANO.repo}")
    pinned = models.NANO.pins(views.ROOT).identity
    if b.measured["model"] != pinned:
        if path is None:
            return None
        raise RenderError(f"{source} measured {b.measured['model']}, not the build nano-model.json pins ({pinned}):"
                          " measure the pinned build (`run --model nano`) and render it with --model nano")
    return b
