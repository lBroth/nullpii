# SPDX-License-Identifier: Apache-2.0
"""A local run: bench.yml's parts, shard for shard, several at once, each
resumable, then `score`; the nano model only from a checked directory,
and no private path inside the repository."""
import dataclasses
import hashlib
import json
import re
from pathlib import Path

import pytest

from pipeline import build, capture, docs, models, parity, parts, settings, views
from pipeline.prose import RenderError
from pipeline.tests.test_cli import _value, bench_pipeline, children  # noqa: F401 - the fixture

BENCH = views.ROOT / ".github" / "workflows" / "bench.yml"
MATRIX_ROW = re.compile(r"- \{ group: ([a-z0-9]+), preset: '?([a-z]*)'?, shard: '?([0-9/]*)'? \}")


def _dist(tmp_path, content="export {};\n"):
    dist = tmp_path / "dist"
    dist.mkdir(exist_ok=True)
    (dist / "index.js").write_text(content)
    return dist


def _run(tmp_path, *args):
    if not (tmp_path / "dist").exists():
        _dist(tmp_path)
    return bench_pipeline.main(["run", "--frozen", str(tmp_path / "frozen"), "--work", str(tmp_path / "w"),
                                "--dist", str(tmp_path / "dist"), *args])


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


def test_a_run_records_what_it_measures_and_with_which_dist(tmp_path, children):
    _run(tmp_path, "--jobs", "2", "--limit", "1")
    stamp = json.loads((tmp_path / "w" / bench_pipeline.RUN_STAMP).read_text())
    assert stamp["measured"]["model"] == models.FULL.pins(views.ROOT).identity and stamp["limit"] == 1
    assert stamp["dist"] == str((tmp_path / "dist").resolve()) and len(stamp["dist_sha256"]) == 64


@pytest.mark.parametrize("change, differs", [
    (lambda tmp_path: _dist(tmp_path, "export const rebuilt = 1;\n"), "dist_sha256"),
    (lambda tmp_path: None, "limit"),
])
def test_a_resumed_run_refuses_another_dist_or_limit(tmp_path, children, change, differs):
    _run(tmp_path, "--jobs", "2", "--limit", "1")
    change(tmp_path)
    with pytest.raises(SystemExit, match=f"--resume would mix runs: {differs} differ"):
        _run(tmp_path, "--jobs", "2", "--resume", *(["--limit", "1"] if differs != "limit" else []))


def test_a_resumed_run_refuses_another_model(tmp_path, children, nano_dir):
    _run(tmp_path, "--jobs", "2", "--limit", "1")
    with pytest.raises(SystemExit, match="--resume would mix runs: measured differ"):
        _run(tmp_path, "--jobs", "2", "--limit", "1", "--resume", "--model", "nano", "--model-dir", str(nano_dir[0]))


def test_a_resumed_run_refuses_a_work_directory_with_no_record(tmp_path, children):
    (tmp_path / "w" / "parts" / "r3-default-1-of-8").mkdir(parents=True)
    with pytest.raises(SystemExit, match="has no RUN.json"):
        _run(tmp_path, "--jobs", "2", "--resume")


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


# The Forge runtime against the native one -----------------------------------------

def _parity(tmp_path, model_dir, *args):
    return bench_pipeline.main(["parity", "--frozen", str(tmp_path / "frozen"), "--work", str(tmp_path / "pw"),
                                "--native", str(tmp_path / "native"), "--wasm", str(tmp_path / "wasm"),
                                "--model-dir", str(model_dir), "--out", str(tmp_path / "parity.json"), *args])


def test_parity_captures_both_dists_and_counts_the_texts_with_the_same_spans(tmp_path, children, nano_dir, monkeypatch):
    model_dir, pins = nano_dir
    record = capture.run

    def wasm_finds_one_more(args, cwd=settings.EVAL):
        out = record(args, cwd)
        if _value(args, "--dist") == str(tmp_path / "wasm") and "--checkpoints" in args:
            first = sorted(Path(_value(args, "--checkpoints")).glob("*.jsonl"))[0]
            rows = [json.loads(line) for line in first.read_text().splitlines()]
            rows[0]["spans"] = [[0, 1, "private_date"]]
            first.write_text("".join(json.dumps(r) + "\n" for r in rows))
        return out
    monkeypatch.setattr(capture, "run", wasm_finds_one_more)
    _parity(tmp_path, model_dir, "--limit", "2")
    dists = {_value(c, "--dist") for c in _model_children(children)}
    assert dists == {str(tmp_path / "native"), str(tmp_path / "wasm")}
    assert all(_value(c, "--model-dir") == str(model_dir) for c in _model_children(children))
    out = json.loads((tmp_path / "parity.json").read_text())
    assert out["model"] == pins.identity and out["limit"] == 2 and out["preset"] == "default"
    t = parity.totals(out["sets"])
    assert t["texts"] == t["identical"] + 2 and t["only_wasm"] == 2 and t["only_native"] == 0


def test_parity_refuses_a_work_directory_that_is_not_new(tmp_path, children, nano_dir):
    (tmp_path / "pw").mkdir()
    (tmp_path / "pw" / "x").write_text("")
    with pytest.raises(SystemExit, match="is not empty"):
        _parity(tmp_path, nano_dir[0])


def test_parity_compares_the_same_texts_only(tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    for d, idx in ((a, (0, 1)), (b, (0, 2))):
        d.mkdir()
        (d / "t-s.jsonl").write_text("".join(json.dumps({"idx": i, "spans": []}) + "\n" for i in idx))
    with pytest.raises(parity.ParityError, match="different texts"):
        parity.compare([a], [b])


def test_a_parity_record_of_another_build_is_refused(tmp_path):
    (tmp_path / "p.json").write_text(json.dumps({"model": "lBroth/nullpii-nano@sha256:old", "nullpii": "0.6.0",
                                                 "cpu": "c", "preset": "default", "limit": 1, "sets": {}}))
    with pytest.raises(RenderError, match="not the pinned"):
        parity.load(views.ROOT, tmp_path / "p.json")


def test_after_a_re_pin_the_published_parity_record_reads_as_not_run(tmp_path, monkeypatch):
    (tmp_path / "p.json").write_text(json.dumps({"model": "lBroth/nullpii-nano@sha256:old", "nullpii": "0.6.0",
                                                 "cpu": "c", "preset": "default", "limit": 1, "sets": {}}))
    monkeypatch.setattr(parity, "PARITY", tmp_path / "p.json")
    assert parity.load(views.ROOT) is None
    text = docs.method_parity(views.load(views.ROOT / "packages" / "eval" / "published-bench"))
    assert "has not been run on this build" in text


def test_method_renders_the_parity_record(tmp_path, monkeypatch):
    identity = models.NANO.pins(views.ROOT).identity
    counts = {"texts": 20, "identical": 19, "spans_native": 30, "spans_wasm": 31, "only_native": 0, "only_wasm": 1}
    (tmp_path / "p.json").write_text(json.dumps({"model": identity, "nullpii": "0.6.0", "cpu": "a CPU",
                                                 "preset": "default", "limit": 20, "sets": {"nullpii-default-a": counts}}))
    monkeypatch.setattr(parity, "PARITY", tmp_path / "p.json")
    text = docs.method_parity(views.load(views.ROOT / "packages" / "eval" / "published-bench"))
    assert "in 19 of 20 texts" in text and "1 only on WebAssembly" in text and "| nullpii-default-a | 20 | 19 | 30 / 31 |" in text


# nullpii-nano in bench.yml --------------------------------------------------------------

def test_plan_prints_a_line_per_model_for_github_output(capsys, monkeypatch):
    monkeypatch.setattr("pipeline.plan.models_due", lambda: {"full": False, "nano": True})
    bench_pipeline.main(["plan"])
    assert capsys.readouterr().out == "full=false\nnano=true\n"


def test_nano_covered_prints_whether_to_dispatch_and_why_not(tmp_path, capsys, monkeypatch):
    (tmp_path / "prs.json").write_text("[]")
    (tmp_path / "runs.json").write_text("[]")
    monkeypatch.setattr("pipeline.plan.nano_covered", lambda root, prs, runs: None)
    bench_pipeline.main(["nano-covered", "--prs", str(tmp_path / "prs.json"), "--runs", str(tmp_path / "runs.json")])
    assert capsys.readouterr().out == "dispatch=true\n"
    monkeypatch.setattr("pipeline.plan.nano_covered", lambda root, prs, runs: "open nano numbers PR #7")
    bench_pipeline.main(["nano-covered", "--prs", str(tmp_path / "prs.json"), "--runs", str(tmp_path / "runs.json")])
    out = capsys.readouterr()
    assert out.out == "dispatch=false\n" and "not dispatched: open nano numbers PR #7" in out.err


@pytest.mark.parametrize("prs, runs", [(None, "[]"), ("[]", None), ("", "[]"), ("{}", "[]")])
def test_nano_covered_dispatches_when_the_prs_and_runs_could_not_be_read(tmp_path, capsys, monkeypatch, prs, runs):
    for name, content in (("prs.json", prs), ("runs.json", runs)):
        if content is not None:
            (tmp_path / name).write_text(content)
    monkeypatch.setattr("pipeline.plan.nano_covered", lambda root, prs, runs: "covered")
    bench_pipeline.main(["nano-covered", "--prs", str(tmp_path / "prs.json"), "--runs", str(tmp_path / "runs.json")])
    assert capsys.readouterr().out == "dispatch=true\n"


def test_with_no_nano_run_published_everything_is_new(tmp_path, monkeypatch):
    monkeypatch.setattr(models, "NANO", dataclasses.replace(models.NANO, published=tmp_path / "none"))
    report = tmp_path / "report.md"
    code = bench_pipeline.main(["compare", "--new", str(tmp_path), "--published-bench", "--frozen", str(tmp_path / "f"),
                                "--model", "nano", "--report", str(report)])
    assert code == 3 and "No nullpii-nano run" in report.read_text()
    assert bench_pipeline.main(["measured-differs", "--run", str(tmp_path), "--model", "nano"]) == 3


def test_a_nano_numbers_pr_says_what_it_measured():
    from pipeline import proposal
    run = proposal.Run(commit="a" * 40, compare_exit=3, run_url="https://x", runner="r",
                       measured={"nullpii": "0.7.0", "model": models.NANO.pins(views.ROOT).identity, "cpus": ["c"]})
    assert proposal.title(run).startswith("chore(bench): nullpii-nano CPU measurement of aaaaaaaaaaaa")
    body = proposal.body(run, "report", ["packages/eval/published-bench/nano/OUTPUTS.json"])
    assert "parity.json" in body and "CUDA" not in body
