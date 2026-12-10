# SPDX-License-Identifier: Apache-2.0
"""A local run: bench.yml's parts, shard for shard, several at once, each
resumable, then `score`; the nano model only from a checked directory,
and no private path inside the repository."""
import dataclasses
import hashlib
import json
import re

import pytest

from pipeline import build, capture, models, parts, settings, views
from pipeline.tests.test_cli import _value, bench_pipeline, children  # noqa: F401 - the fixture

BENCH = views.ROOT / ".github" / "workflows" / "bench.yml"
MATRIX_ROW = re.compile(r"- \{ group: ([a-z0-9]+), preset: '?([a-z]*)'?, shard: '?([0-9/]*)'? \}")


def _run(tmp_path, *args):
    return bench_pipeline.main(["run", "--frozen", str(tmp_path / "frozen"), "--work", str(tmp_path / "w"),
                                "--dist", str(tmp_path), *args])


def _parts(tmp_path) -> set[str]:
    return {p.name for p in (tmp_path / "w" / "parts").iterdir()}


def _model_children(calls):
    return [c for c in calls if str(settings.SCORE_CAPTURE) in c or str(settings.ROUNDTRIP) in c]


def test_a_run_captures_the_parts_of_the_ci_matrix():
    ci = [(g, p or None, s or None) for g, p, s in MATRIX_ROW.findall(BENCH.read_text(encoding="utf-8"))]
    tasks = [(t.group, t.preset, f"{t.shard.index}/{t.shard.count}" if t.shard else None)
             for t in bench_pipeline.run_tasks()]
    assert sorted(tasks, key=str) == sorted(ci, key=str) and len(tasks) == 35


def test_a_run_captures_every_part_then_scores(tmp_path, children, monkeypatch):
    monkeypatch.setattr(build, "cpu_model", lambda: "a CPU")
    _run(tmp_path, "--jobs", "4", "--threads", "3")
    assert _parts(tmp_path) == {t.name for t in bench_pipeline.run_tasks() if t.shard is not None}
    measured = json.loads((tmp_path / "w" / "out" / "MEASURED.json").read_text())
    assert measured["model"] == models.FULL.pins(views.ROOT).identity and measured["cpus"] == ["a CPU"]
    for call in _model_children(children):
        assert json.loads(_value(call, "--config"))[capture.THREADS_OPTION] == 3 and "--model-dir" not in call


def test_the_threads_default_to_the_cpus_shared_out(monkeypatch):
    monkeypatch.setattr("os.cpu_count", lambda: 24)
    assert bench_pipeline.default_jobs() == 12 and bench_pipeline.threads_per_job(12) == 2
    assert bench_pipeline.threads_per_job(5) == 4 and bench_pipeline.threads_per_job(48) == 1


def test_a_run_refuses_a_work_directory_with_parts_unless_resumed(tmp_path, children):
    _run(tmp_path, "--jobs", "2")
    with pytest.raises(SystemExit, match="already holds parts: --resume"):
        _run(tmp_path, "--jobs", "2")


def test_a_resumed_run_captures_only_what_is_not_finished(tmp_path, children):
    _run(tmp_path, "--jobs", "2")
    (tmp_path / "w" / "parts" / "r3-everything-3-of-8" / parts.PART_MARKER).unlink()
    children.clear()
    _run(tmp_path, "--jobs", "2", "--resume")
    captured = {_value(c, "--checkpoints") for c in _model_children(children) if "--checkpoints" in c}
    assert captured == {str(tmp_path / "w" / "parts" / "r3-everything-3-of-8")}
    assert all("--resume" in c for c in _model_children(children))


def test_a_failed_part_fails_the_run_after_the_others_and_is_not_scored(tmp_path, children, monkeypatch):
    record = capture.run

    def dies_once(args, cwd=settings.EVAL):
        if any("ab1-everything-2-of-4" in str(a) for a in args):
            raise RuntimeError("node … exited with 1")
        return record(args, cwd)
    monkeypatch.setattr(capture, "run", dies_once)
    with pytest.raises(SystemExit, match=r"--resume to capture them\):\n  ab1-everything-2-of-4: node … exited with 1"):
        _run(tmp_path, "--jobs", "3")
    assert len(_parts(tmp_path)) == 34 and not (tmp_path / "w" / "out").exists()


def test_a_dry_run_is_captured_and_never_scored(tmp_path, children, capsys):
    _run(tmp_path, "--jobs", "2", "--limit", "1")
    assert "a dry run: not scored" in capsys.readouterr().out and not (tmp_path / "w" / "out").exists()


@pytest.fixture
def nano_dir(tmp_path, monkeypatch):
    """A nano model directory, and NANO pinning its files."""
    model_dir = tmp_path / "nano-model"
    model_dir.mkdir()
    files = {}
    for name in models.NANO.pins(views.ROOT).files:
        (model_dir / name).write_bytes(name.encode())
        files[name] = hashlib.sha256(name.encode()).hexdigest()
    pins = models.Pins(models.NANO.repo, files, models.nano_identity(models.NANO.repo, files))
    monkeypatch.setitem(models.MODELS, "nano", dataclasses.replace(models.NANO, read_pins=lambda root: pins))
    return model_dir, pins


def test_a_nano_run_loads_the_checked_directory_and_records_its_identity(tmp_path, children, nano_dir):
    model_dir, pins = nano_dir
    _run(tmp_path, "--model", "nano", "--model-dir", str(model_dir), "--jobs", "3")
    assert all(_value(c, "--model-dir") == str(model_dir) for c in _model_children(children))
    measured = json.loads((tmp_path / "w" / "out" / "MEASURED.json").read_text())
    assert measured["model"] == pins.identity


def test_a_nano_run_refuses_a_directory_that_is_not_the_pinned_model(tmp_path, children, nano_dir):
    model_dir, _ = nano_dir
    (model_dir / "model.onnx").write_bytes(b"other weights")
    with pytest.raises(SystemExit, match="missing or differing: model.onnx"):
        _run(tmp_path, "--model", "nano", "--model-dir", str(model_dir))
    assert not (tmp_path / "w").exists()


@pytest.mark.parametrize("args, said", [
    (["--model", "nano"], "from --model-dir"),
    (["--model-dir", "/m"], "no --model-dir"),
])
def test_the_model_and_its_directory_go_together(tmp_path, children, args, said):
    with pytest.raises(SystemExit, match=said):
        _run(tmp_path, *args)
    with pytest.raises(SystemExit, match=said):
        bench_pipeline.main(["capture", "--frozen", str(tmp_path), "--work", str(tmp_path / "w"),
                             "--dist", str(tmp_path), "--group", "r3", *args])


def test_a_model_directory_in_the_environment_is_refused(tmp_path, children, monkeypatch):
    monkeypatch.setenv(bench_pipeline.MODEL_DIR_ENV, "/somewhere")
    for command in (["run"], ["capture", "--group", "r3"]):
        with pytest.raises(SystemExit, match="NULLPII_MODEL_DIR is set"):
            bench_pipeline.main([command[0], "--frozen", str(tmp_path), "--work", str(tmp_path / "w"),
                                 "--dist", str(tmp_path), *command[1:]])


@pytest.mark.parametrize("command, which", [
    (c, w) for c in ("run", "capture", "score") for w in ("--frozen", "--work")] + [("fetch", "--frozen")])
def test_private_paths_inside_the_repository_are_refused(tmp_path, children, command, which):
    inside = str(views.ROOT / "packages" / "eval" / "results" / "private")
    paths = {"--frozen": str(tmp_path / "f"), "--work": str(tmp_path / "w"), which: inside}
    extra = {"run": ["--dist", str(tmp_path)], "capture": ["--dist", str(tmp_path), "--group", "r3"]}
    work = [] if command == "fetch" else ["--work", paths["--work"]]
    with pytest.raises(SystemExit, match=f"{which} .* is inside the repository"):
        bench_pipeline.main([command, "--frozen", paths["--frozen"], *work, *extra.get(command, [])])
