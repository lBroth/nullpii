# SPDX-License-Identifier: Apache-2.0
"""The model cards, uploaded at release only: MODEL_CARD.md becomes the
README.md of the model repository the library pins (FULL), and
MODEL_CARD_NANO.md, with the nano model's files, that of nullpii-nano
(NANO, `models.py`).

`check` makes sure a card is the card of the release being tagged:
- the tag is the package's version, a release (not a pre-release), and
  the highest release tagged, so an older release re-run never replaces
  a newer card;
- the card's Files table lists exactly the files and SHA-256 the tree
  pins (src/defaults.ts for FULL, whose repository must hold those files
  at the pinned revision; packages/atlassian-forge/nano-model.json for
  NANO, whose built files, given with `weights`, must be those);
- the model's published-bench holds a run of the pipeline that measured
  this model, and this very version (FULL) or a version of the same
  major.minor (NANO, measured by hand on minor releases only), and the
  card's rendered regions say what it holds.
`upload` then puts it on the model repository with a token of its own
(write access to that repository only) and reads it back at the commit
the upload made. For NANO the card and the weights go up in one commit,
and nothing is uploaded when the repository already holds them."""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

from pipeline import build, models, render, settings, views

HF_CARD = "README.md"
PACKAGE_JSON = build.PACKAGE_JSON
FILES_ROW = re.compile(r"^\| `([^`]+)` \| [0-9,]+ bytes \| `([0-9a-f]{64})` \|$", re.MULTILINE)
RELEASE_TAG = re.compile(r"v([0-9]+)\.([0-9]+)\.([0-9]+)")
MAIN = "main"


class CardError(Exception):
    """The card is not the card of this release, or could not be uploaded."""


@dataclass(frozen=True)
class Checked:
    """A card checked against the release it is uploaded with, and for
    NANO the directory of the built files that go up with it."""

    model: models.Model
    tag: str
    version: str
    commit: str
    content: bytes
    pins: models.Pins
    weights: Path | None = None


def pins_of(root: Path, model: models.Model) -> models.Pins:
    try:
        return model.pins(root)
    except models.ModelError as e:
        raise CardError(str(e)) from e


def card_files(card: str) -> dict[str, str]:
    """The card's Files table: each file and its SHA-256."""
    return {m.group(1): m.group(2) for m in FILES_ROW.finditer(card)}


def _git(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], stdout=subprocess.PIPE, check=True, text=True).stdout


def release_of(tag: str) -> tuple[int, int, int] | None:
    m = RELEASE_TAG.fullmatch(tag)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


def newer_releases(tag: str, tags: list[str]) -> list[str]:
    """The release tags above `tag`; a tag that is no release is an error."""
    mine = release_of(tag)
    if mine is None:
        raise CardError(f"{tag} is not a release tag (vX.Y.Z): a pre-release does not replace the card")
    return sorted(t for t in tags if (v := release_of(t)) is not None and v > mine)


def _card_regions_render(root: Path, model: models.Model) -> list[str]:
    """The differences of the card's regions: every region renders from
    published-bench (NANO's from its own run, `nano.py`)."""
    diffs = render.check(settings.PUBLISHED, settings.PUBLISHED, root)
    return [str(d) for d in diffs if d.where.split(" ")[0] == model.card]


def published_measurement(published: Path) -> tuple[str, dict]:
    """In whose row names published-bench is, and what it measured."""
    names = views.layout_names(published)
    return names, views.measured(published, names)


def _remote_hashes(repo: str, revision: str, names: list[str]) -> dict[str, str]:
    """The SHA-256 of each file of the model repository at `revision`."""
    from huggingface_hub import HfApi, hf_hub_download

    out = {}
    for info in HfApi().get_paths_info(repo, names, revision=revision, repo_type="model"):
        if getattr(info, "lfs", None) is not None:
            out[info.path] = info.lfs.sha256
        else:
            local = Path(hf_hub_download(repo, info.path, revision=revision, repo_type="model"))
            out[info.path] = hashlib.sha256(local.read_bytes()).hexdigest()
    return out


def _where(model: models.Model) -> str:
    return model.published.relative_to(views.ROOT).as_posix() + "/"


def _check_measurement(model: models.Model, version: str, identity: str) -> None:
    try:
        names, measured = published_measurement(model.published)
    except views.ViewError as e:
        raise CardError(f"{_where(model)} holds no run of the pipeline of {model.repo}: {e}") from e
    if names != views.RUN_NAMES:
        raise CardError("published-bench holds the published 0.5 run, not a run of the pipeline of this release:"
                        " merge a numbers PR of bench.yml for it before tagging")
    rule = "nullpii " + (f"{views.short_version(version)}.x" if model.same_minor else version)
    if measured.get("model") != identity or not model.counts_for(measured.get("nullpii", ""), version):
        raise CardError(f"{_where(model)} measured nullpii {measured.get('nullpii')} with {measured.get('model')};"
                        f" the release needs {rule} with {identity}: re-measure and merge its numbers PR first")


def _check_files(model: models.Model, content: bytes, pins: models.Pins) -> None:
    listed = card_files(content.decode("utf-8"))
    if listed != pins.files:
        differ = sorted({n for n in set(listed) | set(pins.files) if listed.get(n) != pins.files.get(n)})
        raise CardError(f"{model.card}'s Files table is not the files and SHA-256 the tree pins (differ: {', '.join(differ)})")


def _check_weights(model: models.Model, pins: models.Pins, weights: Path | None) -> None:
    """FULL: the model repository holds the pinned files at the pinned
    revision. NANO: `weights`, when given, holds the pinned files."""
    if model is models.FULL:
        remote = _remote_hashes(pins.repo, pins.revision, sorted(pins.files))
        if remote != pins.files:
            raise CardError(f"{pins.repo}@{pins.revision[:12]} does not hold the files the library pins")
    elif weights is not None:
        try:
            models.check_dir(weights, pins)
        except models.ModelError as e:
            raise CardError(str(e)) from e


def check(root: Path, tag: str, model: models.Model = models.FULL, weights: Path | None = None) -> Checked:
    """Raise CardError naming the first way the card is not this release's."""
    version = json.loads((root / PACKAGE_JSON).read_text(encoding="utf-8"))["version"]
    if tag != f"v{version}":
        raise CardError(f"the tag is {tag}, the package's version is {version}")
    newer = newer_releases(tag, _git(root, "tag", "--list", "v*").split())
    if newer:
        raise CardError(f"{', '.join(newer)} {'is' if len(newer) == 1 else 'are'} released after {tag}: its card stays")
    if weights is not None and model is models.FULL:
        raise CardError(f"the weights of {model.repo} are already on it, at the revision the library pins")
    pins = pins_of(root, model)
    content = (root / model.card).read_bytes()
    _check_files(model, content, pins)
    _check_measurement(model, version, pins.identity)
    stale = _card_regions_render(root, model)
    if stale:
        raise CardError(f"{model.card} does not say what {_where(model)} holds: {'; '.join(stale)}")
    _check_weights(model, pins, weights)
    return Checked(model, tag, version, _git(root, "rev-parse", "HEAD").strip(), content, pins, weights)


def _token(model: models.Model) -> str:
    token = os.environ.get(model.token_env, "")
    if not token:
        raise CardError(f"{model.token_env} is not set: the owner creates a fine-grained Hugging Face token with write"
                        f" access to {model.repo} only, and adds it as the secret {model.token_env} of the release"
                        " environment")
    return token


def upload(root: Path, checked: Checked) -> str:
    """Upload the checked card as the model repository's README.md (NANO:
    with its weights, in one commit), read it back at the commit the
    upload made, and say where it is."""
    token = _token(checked.model)
    if checked.model is models.FULL:
        return _upload_card(checked, token)
    if checked.weights is None:
        raise CardError(f"{checked.model.repo} gets its weights with its card: give --weights <the built model dir>")
    return _upload_nano(checked, token)


def _upload_card(checked: Checked, token: str) -> str:
    from huggingface_hub import HfApi, hf_hub_download

    card, repo = checked.model.card, checked.pins.repo
    api = HfApi(token=token)
    info = api.upload_file(
        path_or_fileobj=checked.content, path_in_repo=HF_CARD, repo_id=repo, repo_type="model",
        commit_message=f"Model card of nullpii {checked.version} ({checked.tag})",
        commit_description=(f"{card} of lBroth/nullpii at {checked.commit}, the release {checked.tag}. It describes"
                            f" the files at revision {checked.pins.revision}, which the release pins."),
    )
    back = Path(hf_hub_download(repo, HF_CARD, repo_type="model", revision=info.oid, token=token,
                                force_download=True))
    if back.read_bytes() != checked.content:
        raise CardError(f"{repo}'s {HF_CARD} at {info.oid[:12]} is not {card} after the upload")
    return f"model-card: {card} of {checked.tag} is {repo}'s {HF_CARD} ({info.commit_url})"


def _upload_nano(checked: Checked, token: str) -> str:
    from huggingface_hub import CommitOperationAdd, HfApi

    card, repo = checked.model.card, checked.pins.repo
    want = {**checked.pins.files, HF_CARD: hashlib.sha256(checked.content).hexdigest()}
    if _remote_hashes(repo, MAIN, sorted(want)) == want:
        return f"model-card: {repo} already holds {card} of {checked.tag} and the pinned files: nothing uploaded"
    ops = [CommitOperationAdd(path_in_repo=name, path_or_fileobj=str(checked.weights / name))
           for name in sorted(checked.pins.files)]
    ops.append(CommitOperationAdd(path_in_repo=HF_CARD, path_or_fileobj=checked.content))
    info = HfApi(token=token).create_commit(
        repo_id=repo, repo_type="model", operations=ops,
        commit_message=f"nullpii-nano and its card, nullpii {checked.version} ({checked.tag})",
        commit_description=(f"The files packages/atlassian-forge/nano-model.json pins and {card}, of lBroth/nullpii"
                            f" at {checked.commit}, the release {checked.tag}."),
    )
    if _remote_hashes(repo, info.oid, sorted(want)) != want:
        raise CardError(f"{repo} at {info.oid[:12]} does not hold {card} and the pinned files after the upload")
    return f"model-card: {card} of {checked.tag} and the pinned files are {repo}'s ({info.commit_url})"
