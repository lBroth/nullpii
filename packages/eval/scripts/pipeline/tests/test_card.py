# SPDX-License-Identifier: Apache-2.0
"""The model card goes up at release only as the card of that release:
the tag's version, the files and hashes the library pins, the numbers
published-bench holds; and never without its own token."""
import hashlib
import json
import re
import shutil
import sys
import types
from pathlib import Path

import pytest

from pipeline import card, models, settings, views


def _pinned():
    pins = models.FULL.pins(views.ROOT)
    return pins.repo, pins.revision, pins.files


def test_the_card_lists_the_files_the_library_pins():
    repo, revision, pinned = _pinned()
    assert repo == models.FULL.repo and len(revision) == 40
    assert card.card_files((views.ROOT / models.FULL.card).read_text(encoding="utf-8")) == pinned
    assert len(pinned) == 5


@pytest.fixture
def root(tmp_path, monkeypatch):
    """A copy of what `check` reads, the model repository answering with
    the pinned hashes, and the card's regions saying what published-bench
    holds."""
    for rel in (models.FULL.card, models.NANO.card, models.DEFAULTS, models.NANO_PINS, card.PACKAGE_JSON):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(views.ROOT / rel, tmp_path / rel)
    repo, revision, pinned = _pinned()
    version = json.loads((tmp_path / card.PACKAGE_JSON).read_text())["version"]
    monkeypatch.setattr(card, "_remote_hashes", lambda repo, revision, names: dict(pinned))
    monkeypatch.setattr(card, "_card_regions_render", lambda r, m: [])
    monkeypatch.setattr(card, "published_measurement", lambda p: (views.RUN_NAMES, {
        "nullpii": version, "model": f"{repo}@{revision}", "backend": "cpu"}))
    tags = ["v0.4.0", "v0.5.0", f"v{version}", "v99.0.0-rc.1"]

    def git(root, *args):
        return "\n".join(tags) + "\n" if args[0] == "tag" else "f" * 40 + "\n"
    monkeypatch.setattr(card, "_git", git)
    tmp_path.joinpath(".tags").write_text(json.dumps(tags))
    return tmp_path


def _tag(root: Path) -> str:
    return "v" + json.loads((root / card.PACKAGE_JSON).read_text())["version"]


def test_the_card_of_this_release_passes(root):
    checked = card.check(root, _tag(root))
    assert checked.content == (root / models.FULL.card).read_bytes()
    assert checked.commit == "f" * 40 and checked.pins.repo == models.FULL.repo


def test_another_versions_tag_is_refused(root):
    with pytest.raises(card.CardError, match="the package's version is"):
        card.check(root, "v0.0.1")


def test_a_release_older_than_one_already_tagged_keeps_the_newer_card(root, monkeypatch):
    tag = _tag(root)
    monkeypatch.setattr(card, "_git", lambda r, *a: f"{tag}\nv99.1.0\nv99.0.0\n" if a[0] == "tag" else "f" * 40)
    with pytest.raises(card.CardError, match="v99.0.0, v99.1.0 are released after"):
        card.check(root, tag)


@pytest.mark.parametrize("tag, tags, newer", [
    ("v0.5.4", ["v0.5.4", "v0.5.10"], ["v0.5.10"]),
    ("v0.5.10", ["v0.5.4", "v0.5.10", "v0.6.0-rc.1"], []),
    ("v1.0.0", ["v0.99.99"], []),
])
def test_releases_are_ordered_as_versions_not_text(tag, tags, newer):
    assert card.newer_releases(tag, tags) == newer


def test_a_pre_release_never_uploads_a_card():
    with pytest.raises(card.CardError, match="not a release tag"):
        card.newer_releases("v0.6.0-rc.1", [])


def test_a_card_published_bench_did_not_measure_for_this_release_is_refused(root, monkeypatch):
    repo, revision, _ = _pinned()
    version = json.loads((root / card.PACKAGE_JSON).read_text())["version"]
    for names, measured, said in (
        (views.PUBLISHED_NAMES, {"nullpii": "0.5", "model": f"{repo}@{revision}", "backend": "cuda"}, "published 0.5 run"),
        (views.RUN_NAMES, {"nullpii": "0.0.1", "model": f"{repo}@{revision}", "backend": "cpu"}, "measured nullpii 0.0.1"),
        (views.RUN_NAMES, {"nullpii": version, "model": f"{repo}@{'0' * 40}", "backend": "cpu"}, "re-measure"),
    ):
        monkeypatch.setattr(card, "published_measurement", lambda p, n=names, m=measured: (n, m))
        with pytest.raises(card.CardError, match=said):
            card.check(root, _tag(root))


def test_a_card_whose_files_are_not_the_pinned_ones_is_refused(root):
    text = (root / models.FULL.card).read_text()
    (root / models.FULL.card).write_text(text.replace("58b6d795693fc3e79f465134a8e5acd4", "0" * 32))
    with pytest.raises(card.CardError, match="Files table is not the files and SHA-256"):
        card.check(root, _tag(root))


def test_a_card_that_lost_a_file_is_refused(root):
    lines = [line for line in (root / models.FULL.card).read_text().splitlines(keepends=True)
             if "`tokenizer.json`" not in line]
    (root / models.FULL.card).write_text("".join(lines))
    with pytest.raises(card.CardError, match="Files table"):
        card.check(root, _tag(root))


def test_a_card_that_does_not_say_what_published_bench_holds_is_refused(root, monkeypatch):
    monkeypatch.setattr(card, "_card_regions_render", lambda r, m: ["MODEL_CARD.md <!-- card-r3 -->: differs"])
    with pytest.raises(card.CardError, match="card-r3"):
        card.check(root, _tag(root))


def test_a_model_repository_without_the_pinned_files_is_refused(root, monkeypatch):
    monkeypatch.setattr(card, "_remote_hashes", lambda repo, revision, names: {n: "0" * 64 for n in names})
    with pytest.raises(card.CardError, match="does not hold the files"):
        card.check(root, _tag(root))


@pytest.mark.parametrize("model", models.MODELS.values(), ids=lambda m: m.key)
def test_the_card_regions_are_checked_against_published_bench(model):
    assert card._card_regions_render(views.ROOT, model) == []


def test_published_bench_reads_as_what_its_marker_records():
    # The tracked published-bench holds the published 0.5 run until a
    # numbers PR of bench.yml replaces it with a run of the pipeline.
    published = views.ROOT / "packages" / "eval" / "published-bench"
    marker = json.loads((published / views.OUTPUTS_MARKER).read_text())
    names, measured = card.published_measurement(published)
    assert names == marker["names"] and measured == marker["measured"]
    if names == views.PUBLISHED_NAMES:
        assert measured == settings.PUBLISHED_MEASURED


def _checked(root):
    return card.check(root, _tag(root))


def test_no_upload_without_the_cards_own_token(root, monkeypatch):
    monkeypatch.delenv(models.FULL.token_env, raising=False)
    monkeypatch.setenv("HF_TOKEN", "the frozen inputs' token")
    with pytest.raises(card.CardError, match="HF_MODEL_CARD_TOKEN is not set: the owner creates a fine-grained"):
        card.upload(root, _checked(root))


def _fake_hub(monkeypatch, back: bytes):
    calls = {}
    hub = types.ModuleType("huggingface_hub")

    class Api:
        def __init__(self, token=None):
            calls["token"] = token

        def upload_file(self, **kwargs):
            calls["upload"] = kwargs
            return types.SimpleNamespace(oid="c" * 40, commit_url="https://huggingface.co/lBroth/nullpii/commit/abc")

    def download(repo, name, **kwargs):
        path = Path(calls["dir"]) / name
        path.write_bytes(back)
        calls["download"] = (repo, name, kwargs)
        return str(path)
    hub.HfApi, hub.hf_hub_download = Api, download
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)
    return calls


def test_the_upload_is_the_card_as_readme_read_back(root, monkeypatch, tmp_path):
    checked = _checked(root)
    calls = _fake_hub(monkeypatch, checked.content)
    calls["dir"] = tmp_path
    monkeypatch.setenv(models.FULL.token_env, "write-to-the-model-only")
    said = card.upload(root, checked)
    assert calls["token"] == "write-to-the-model-only"
    up = calls["upload"]
    assert (up["path_in_repo"], up["repo_id"], up["repo_type"]) == ("README.md", "lBroth/nullpii", "model")
    assert up["path_or_fileobj"] == checked.content
    assert checked.tag in up["commit_message"] and checked.commit in up["commit_description"]
    assert calls["download"][2]["force_download"] is True
    # Read back at the commit the upload made, not at whatever main is.
    assert calls["download"][2]["revision"] == "c" * 40
    assert "commit/abc" in said


def test_an_upload_that_does_not_read_back_fails(root, monkeypatch, tmp_path):
    checked = _checked(root)
    calls = _fake_hub(monkeypatch, b"another card")
    calls["dir"] = tmp_path
    monkeypatch.setenv(models.FULL.token_env, "t")
    with pytest.raises(card.CardError, match="is not MODEL_CARD.md after the upload"):
        card.upload(root, checked)


# nullpii-nano --------------------------------------------------------------------

NANO_SIZES = re.compile(r"^\| `([^`]+)` \| ([0-9,]+) bytes \|", re.MULTILINE)


def _nano_card() -> str:
    return (views.ROOT / models.NANO.card).read_text(encoding="utf-8")


def test_the_nano_card_lists_the_files_and_sizes_nano_model_json_pins():
    text = _nano_card()
    assert card.card_files(text) == models.NANO.pins(views.ROOT).files
    pinned = json.loads((views.ROOT / models.NANO_PINS).read_text())["files"]
    assert {n: int(b.replace(",", "")) for n, b in NANO_SIZES.findall(text)} == {n: f["bytes"] for n, f in pinned.items()}


def test_the_nano_card_says_what_it_is_built_from_and_credits_wikitext():
    text = _nano_card()
    revision = models.FULL.pins(views.ROOT).revision
    for said in ("license: apache-2.0\n", "base_model: lBroth/nullpii\n", "base_model_relation: quantized\n",
                 f"revision `{revision}`", "WikiText-2", "CC-BY-SA-3.0", "vocabulary choice only",
                 "No text of it is in these files"):
        assert said in text, said


def _version(root: Path) -> str:
    return json.loads((root / card.PACKAGE_JSON).read_text())["version"]


@pytest.fixture
def nano_root(root, monkeypatch):
    """`root`, with published-bench/nano measuring the pinned nano model in
    another patch of this major.minor."""
    major, minor, _ = _version(root).split(".", 2)
    identity = models.NANO.pins(root).identity
    monkeypatch.setattr(card, "published_measurement", lambda p: (views.RUN_NAMES, {
        "nullpii": f"{major}.{minor}.99", "model": identity, "backend": "cpu"}))
    return root


def test_the_nano_card_of_any_release_of_the_measured_minor_passes(nano_root):
    checked = card.check(nano_root, _tag(nano_root), models.NANO)
    assert checked.model is models.NANO and checked.content == (nano_root / models.NANO.card).read_bytes()
    assert checked.weights is None and checked.pins.revision is None


@pytest.mark.parametrize("measured, said", [
    ({"nullpii": "0.0.1"}, "measured nullpii 0.0.1"),
    ({"model": "lBroth/nullpii-nano@sha256:" + "0" * 64}, "re-measure"),
    ({"model": "lBroth/nullpii@" + "5" * 40}, "re-measure"),
])
def test_a_nano_card_measured_in_another_minor_or_of_another_model_is_refused(nano_root, monkeypatch, measured, said):
    _, before = card.published_measurement(None)
    monkeypatch.setattr(card, "published_measurement", lambda p: (views.RUN_NAMES, {**before, **measured}))
    with pytest.raises(card.CardError, match=said):
        card.check(nano_root, _tag(nano_root), models.NANO)


def test_a_nano_card_with_no_run_measured_is_refused(nano_root, monkeypatch):
    def none(p):
        raise views.ViewError("no MEASURED.json")
    monkeypatch.setattr(card, "published_measurement", none)
    with pytest.raises(card.CardError, match="published-bench/nano/ holds no run of the pipeline"):
        card.check(nano_root, _tag(nano_root), models.NANO)


def test_nano_weights_that_are_not_the_pinned_files_are_refused(nano_root, tmp_path):
    weights = tmp_path / "built"
    weights.mkdir()
    (weights / "model.onnx").write_bytes(b"other weights")
    with pytest.raises(card.CardError, match="does not hold the files lBroth/nullpii-nano pins"):
        card.check(nano_root, _tag(nano_root), models.NANO, weights)


def test_the_full_model_takes_no_weights(root, tmp_path):
    with pytest.raises(card.CardError, match="already on it"):
        card.check(root, _tag(root), models.FULL, tmp_path)


def _nano_checked(nano_root, monkeypatch, tmp_path):
    monkeypatch.setattr(models, "check_dir", lambda d, pins: None)
    return card.check(nano_root, _tag(nano_root), models.NANO, tmp_path)


def _fake_nano_hub(monkeypatch):
    calls = {"commits": []}
    hub = types.ModuleType("huggingface_hub")

    class Add:
        def __init__(self, path_in_repo, path_or_fileobj):
            self.path_in_repo, self.path_or_fileobj = path_in_repo, path_or_fileobj

    class Api:
        def __init__(self, token=None):
            calls["token"] = token

        def create_commit(self, **kwargs):
            calls["commits"].append(kwargs)
            return types.SimpleNamespace(oid="d" * 40, commit_url="https://huggingface.co/lBroth/nullpii-nano/commit/d")
    hub.HfApi, hub.CommitOperationAdd = Api, Add
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)
    return calls


def _wanted(checked) -> dict[str, str]:
    return {**checked.pins.files, card.HF_CARD: hashlib.sha256(checked.content).hexdigest()}


def test_the_nano_upload_is_the_weights_and_the_card_in_one_commit_read_back(nano_root, monkeypatch, tmp_path):
    checked = _nano_checked(nano_root, monkeypatch, tmp_path)
    calls = _fake_nano_hub(monkeypatch)
    seen = []
    answers = iter([{}, _wanted(checked)])
    monkeypatch.setattr(card, "_remote_hashes", lambda repo, rev, names: seen.append((repo, rev)) or next(answers))
    monkeypatch.setenv(models.NANO.token_env, "write-to-nano-only")
    said = card.upload(nano_root, checked)
    [commit] = calls["commits"]
    assert calls["token"] == "write-to-nano-only" and commit["repo_id"] == "lBroth/nullpii-nano"
    ops = {op.path_in_repo: op.path_or_fileobj for op in commit["operations"]}
    assert ops == {**{n: str(tmp_path / n) for n in checked.pins.files}, card.HF_CARD: checked.content}
    assert checked.tag in commit["commit_message"] and checked.commit in commit["commit_description"]
    # Compared with main first, read back at the commit the upload made.
    assert seen == [("lBroth/nullpii-nano", "main"), ("lBroth/nullpii-nano", "d" * 40)]
    assert "commit/d" in said


def test_a_nano_repository_that_already_holds_them_gets_no_commit(nano_root, monkeypatch, tmp_path):
    checked = _nano_checked(nano_root, monkeypatch, tmp_path)
    calls = _fake_nano_hub(monkeypatch)
    monkeypatch.setattr(card, "_remote_hashes", lambda repo, rev, names: _wanted(checked))
    monkeypatch.setenv(models.NANO.token_env, "t")
    assert "nothing uploaded" in card.upload(nano_root, checked)
    assert calls["commits"] == []


def test_a_nano_upload_that_does_not_read_back_fails(nano_root, monkeypatch, tmp_path):
    checked = _nano_checked(nano_root, monkeypatch, tmp_path)
    _fake_nano_hub(monkeypatch)
    monkeypatch.setattr(card, "_remote_hashes", lambda repo, rev, names: {})
    monkeypatch.setenv(models.NANO.token_env, "t")
    with pytest.raises(card.CardError, match="after the upload"):
        card.upload(nano_root, checked)


def test_no_nano_upload_without_its_own_token_or_its_weights(nano_root, monkeypatch, tmp_path):
    monkeypatch.delenv(models.NANO.token_env, raising=False)
    monkeypatch.setenv(models.FULL.token_env, "the full card's token")
    with pytest.raises(card.CardError, match="HF_NANO_TOKEN is not set"):
        card.upload(nano_root, _nano_checked(nano_root, monkeypatch, tmp_path))
    monkeypatch.setenv(models.NANO.token_env, "t")
    with pytest.raises(card.CardError, match="give --weights"):
        card.upload(nano_root, card.check(nano_root, _tag(nano_root), models.NANO))
