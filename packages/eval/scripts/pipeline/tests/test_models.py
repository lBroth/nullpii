# SPDX-License-Identifier: Apache-2.0
"""The two models and what pins each: a measurement names the model it
measured, a nano measurement only from a directory holding the pinned
files, and each counts for the releases its rule says."""
import dataclasses
import hashlib
import json
import re

import pytest

from pipeline import build, models, nano, views
from pipeline.prose import RenderError


def _nano_dir(tmp_path) -> models.Pins:
    """A model directory holding a file of each name nano-model.json pins,
    and pins of those files."""
    files = {}
    for name in models.NANO.pins(views.ROOT).files:
        (tmp_path / name).write_bytes(name.encode())
        files[name] = hashlib.sha256(name.encode()).hexdigest()
    return models.Pins(models.NANO.repo, files, models.nano_identity(models.NANO.repo, files))


def test_the_full_model_is_the_one_the_library_pins():
    pins = models.FULL.pins(views.ROOT)
    assert pins.repo == "lBroth/nullpii" and pins.identity == f"lBroth/nullpii@{pins.revision}"
    assert len(pins.revision) == 40 and len(pins.files) == 5


def test_the_nano_model_is_named_by_the_digest_of_its_pins():
    pins = models.NANO.pins(views.ROOT)
    pinned = json.loads((views.ROOT / models.NANO_PINS).read_text())
    assert pins.files == {n: f["sha256"] for n, f in pinned["files"].items()}
    lines = "".join(f"{n}:{s}\n" for n, s in sorted(pins.files.items()))
    assert pins.identity == f"lBroth/nullpii-nano@sha256:{hashlib.sha256(lines.encode()).hexdigest()}"
    assert pins.revision is None and nano.is_nano({"model": pins.identity})
    assert not nano.is_nano({"model": models.FULL.pins(views.ROOT).identity})


def test_another_file_is_another_identity():
    files = {"model.onnx": "a" * 64, "tokenizer.json": "b" * 64}
    assert models.nano_identity("r", files) != models.nano_identity("r", {**files, "model.onnx": "c" * 64})
    assert models.nano_identity("r", files) == models.nano_identity("r", dict(reversed(files.items())))


def test_the_nano_model_builds_from_the_files_the_library_pins():
    source = json.loads((views.ROOT / models.NANO_PINS).read_text())["inputs"]["model"]
    full = models.FULL.pins(views.ROOT)
    assert (source["repo"], source["revision"]) == (full.repo, full.revision)
    assert source["files"] == {n: full.files[n] for n in source["files"]}


@pytest.mark.parametrize("model, measured, release, counts", [
    (models.FULL, "0.6.0", "0.6.0", True),
    (models.FULL, "0.6.0", "0.6.1", False),
    (models.NANO, "0.6.0", "0.6.3", True),
    (models.NANO, "0.6.2", "0.6.0", True),
    (models.NANO, "0.6.0", "0.7.0", False),
    (models.NANO, "0.6.0", "1.6.0", False),
])
def test_a_measurement_counts_for_the_releases_its_rule_says(model, measured, release, counts):
    assert model.counts_for(measured, release) is counts


def test_a_nano_measurement_records_the_nano_identity_of_a_checked_directory(tmp_path, monkeypatch):
    pins = _nano_dir(tmp_path)
    nano_model = models.Model(**{**models.NANO.__dict__, "read_pins": lambda root: pins})
    monkeypatch.setattr(build, "cpu_model", lambda: "a CPU")
    measured = build.measured(views.ROOT, nano_model, tmp_path)
    assert measured == {"nullpii": build.nullpii_version(views.ROOT), "model": pins.identity,
                        "commit": build.commit(views.ROOT), "cpu": "a CPU"}
    (tmp_path / "model.onnx").write_bytes(b"other weights")
    with pytest.raises(models.ModelError, match="missing or differing: model.onnx"):
        build.measured(views.ROOT, nano_model, tmp_path)
    (tmp_path / "tokenizer.json").unlink()
    with pytest.raises(models.ModelError, match="model.onnx, tokenizer.json"):
        build.measured(views.ROOT, nano_model, tmp_path)


def test_nano_is_measured_from_a_directory_and_full_never(tmp_path):
    with pytest.raises(models.ModelError, match="from --model-dir"):
        build.measured(views.ROOT, models.NANO)
    with pytest.raises(models.ModelError, match="no --model-dir"):
        build.measured(views.ROOT, models.FULL, tmp_path)


def test_a_tree_pinning_another_repository_is_refused(tmp_path):
    (tmp_path / models.NANO_PINS).parent.mkdir(parents=True)
    pinned = json.loads((views.ROOT / models.NANO_PINS).read_text())
    (tmp_path / models.NANO_PINS).write_text(json.dumps({**pinned, "repo": "someone/else"}))
    with pytest.raises(models.ModelError, match="pins someone/else for nano"):
        models.NANO.pins(tmp_path)


def test_no_nano_run_reads_as_none_and_a_full_run_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(models, "NANO", dataclasses.replace(models.NANO, published=tmp_path))
    assert nano.load() is None
    (tmp_path / views.OUTPUTS_MARKER).write_text("{}")
    monkeypatch.setattr(views, "load", lambda source: views.Bench(None, views.RUN_NAMES, {"model": "lBroth/nullpii@a"}))
    with pytest.raises(views.ViewError, match="not a run of the pipeline that measured lBroth/nullpii-nano"):
        nano.load(tmp_path)


def test_a_published_nano_run_of_another_build_reads_as_not_measured(tmp_path, monkeypatch):
    """After nano-model.json is pinned to a new build, the old build's run
    no longer renders under nullpii-nano's name, and nothing fails: the
    regions say this build was not measured. Given by path, to render it,
    it is refused."""
    monkeypatch.setattr(models, "NANO", dataclasses.replace(models.NANO, published=tmp_path))
    (tmp_path / views.OUTPUTS_MARKER).write_text("{}")
    old = f"{models.NANO.repo}@sha256:{'0' * 64}"
    monkeypatch.setattr(views, "load", lambda source: views.Bench(None, views.RUN_NAMES, {"model": old}))
    assert nano.load() is None
    with pytest.raises(RenderError, match="not the build nano-model.json pins"):
        nano.load(tmp_path)
    pinned = models.NANO.pins(views.ROOT).identity
    monkeypatch.setattr(views, "load", lambda source: views.Bench(None, views.RUN_NAMES, {"model": pinned}))
    assert nano.load().measured["model"] == pinned


def test_the_nano_build_figures_come_from_nano_model_json():
    data = json.loads((views.ROOT / models.NANO_PINS).read_text())
    nb = models.nano_build(views.ROOT)
    assert (nb.vocabulary, nb.corpus_top, nb.bits, nb.block) == tuple(
        data["build"][k] for k in ("vocabulary", "corpus_top", "bits", "block"))
    assert nb.bytes == sum(pin["bytes"] for pin in data["files"].values()) and nb.files == len(data["files"])
    assert nb.megabytes == round(nb.bytes / 1_000_000)


def test_the_docs_render_the_nano_build_figures(monkeypatch):
    from pipeline import docs
    monkeypatch.setattr(models, "nano_build", lambda root: models.NanoBuild(12_345, 678, 3, 32, 9_500_000, 3))
    b = views.load(views.ROOT / "packages" / "eval" / "published-bench")
    assert "12,345 pieces (678 of them" in docs.card_changed(b) and "blocks of 32" in docs.card_changed(b)
    assert "3-bit weights and a 12,345-piece vocabulary, 10 MB" in docs.card_nano(b)
    assert "keeps 12,345 vocabulary pieces and quantises the weights to 3 bits: its three files are 10 MB" in docs.nano_table(b)


def test_the_nano_cards_bit_tag_is_the_pinned_build():
    """Hugging Face reads the tags from the front matter, which no region
    can render: this test keeps the tag on nano-model.json's bits."""
    front = (views.ROOT / models.NANO.card).read_text().split("\n---\n", 1)[0]
    tags = re.findall(r"^  - (\d+)-bit$", front, flags=re.MULTILINE)
    assert tags == [str(models.nano_build(views.ROOT).bits)]
