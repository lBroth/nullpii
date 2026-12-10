# SPDX-License-Identifier: Apache-2.0
"""The two models nullpii publishes, and what pins each.

FULL is the model the library downloads, pinned in src/defaults.ts by
repository, revision and SHA-256; a measurement names it
`<repository>@<revision>`. NANO is nullpii-nano, the smaller copy the
Jira app ships (packages/atlassian-forge/scripts/shrink_model.py builds
it), pinned in packages/atlassian-forge/nano-model.json by SHA-256 and
size. Its weights are uploaded by the release, so no revision pins them:
a measurement names it `<repository>@sha256:<digest>`, the digest of its
sorted `name:sha256` lines, which changes whenever a file does.

A measurement of FULL counts for the release of the very version it
measured (bench.yml re-measures every version). NANO is measured on
updates only (bench.yml's nano runs: a new major.minor, or a new build),
never on a patch, so its measurement counts for every release of the same
major.minor."""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from pipeline import settings

DEFAULTS = "src/defaults.ts"
NANO_PINS = "packages/atlassian-forge/nano-model.json"
BYTES_PER_MB = 1_000_000
REVISION = re.compile(r"^export const DEFAULT_MODEL_REVISION = '([0-9a-f]{40})';$", re.MULTILINE)
REPO = re.compile(r"^export const DEFAULT_MODEL_REPO = '([^']+)';$", re.MULTILINE)
HASHES = re.compile(r"^export const DEFAULT_MODEL_SHA256[^=]*= \{\n(.*?)\n\};$", re.MULTILINE | re.DOTALL)
HASH_ENTRY = re.compile(r"^\s*'([^']+)': '([0-9a-f]{64})',$")
SHA256 = re.compile(r"[0-9a-f]{64}")


class ModelError(Exception):
    """The tree does not say which model it pins, or a model directory
    does not hold the pinned files."""


@dataclass(frozen=True)
class Pins:
    """A model's repository, its files and their SHA-256, and the name a
    measurement records for it. Only FULL has a revision."""

    repo: str
    files: dict[str, str]
    identity: str
    revision: str | None = None


def full_pins(root: Path) -> Pins:
    """The repository, revision and per-file SHA-256 the library pins."""
    text = (root / DEFAULTS).read_text(encoding="utf-8")
    repo, revision, hashes = REPO.search(text), REVISION.search(text), HASHES.search(text)
    if repo is None or revision is None or hashes is None:
        raise ModelError(f"{DEFAULTS}: no DEFAULT_MODEL_REPO, 40-hex DEFAULT_MODEL_REVISION or DEFAULT_MODEL_SHA256")
    files = {}
    for line in hashes.group(1).splitlines():
        m = HASH_ENTRY.match(line)
        if m is None:
            raise ModelError(f"{DEFAULTS}: a DEFAULT_MODEL_SHA256 line that is not 'file': 'sha256',")
        files[m.group(1)] = m.group(2)
    return Pins(repo.group(1), files, f"{repo.group(1)}@{revision.group(1)}", revision.group(1))


def nano_identity(repo: str, files: dict[str, str]) -> str:
    lines = "".join(f"{name}:{sha}\n" for name, sha in sorted(files.items()))
    return f"{repo}@sha256:{hashlib.sha256(lines.encode('utf-8')).hexdigest()}"


def nano_pins(root: Path) -> Pins:
    """The files nano-model.json pins, by SHA-256."""
    return nano_pins_of(json.loads((root / NANO_PINS).read_text(encoding="utf-8")))


def nano_pins_of(data: dict) -> Pins:
    """The files a nano-model.json's content pins, by SHA-256."""
    files = {name: pin["sha256"] for name, pin in data["files"].items()}
    if not files or not all(SHA256.fullmatch(sha) for sha in files.values()):
        raise ModelError(f"{NANO_PINS}: every file needs a 64-hex sha256")
    return Pins(data["repo"], files, nano_identity(data["repo"], files))


@dataclass(frozen=True)
class NanoBuild:
    """How nullpii-nano is built (nano-model.json's `build`) and the size of
    its files: what the docs say of it, rendered rather than written."""

    vocabulary: int
    corpus_top: int
    bits: int
    block: int
    bytes: int
    files: int

    @property
    def megabytes(self) -> int:
        return round(self.bytes / BYTES_PER_MB)


def nano_build(root: Path) -> NanoBuild:
    data = json.loads((root / NANO_PINS).read_text(encoding="utf-8"))
    b = data["build"]
    return NanoBuild(b["vocabulary"], b["corpus_top"], b["bits"], b["block"],
                     sum(pin["bytes"] for pin in data["files"].values()), len(data["files"]))


@dataclass(frozen=True)
class Model:
    """A model nullpii publishes: where its card and its benchmark run
    live, and the token its upload takes."""

    key: str
    repo: str
    card: str  # from the repository's root
    token_env: str
    published: Path  # where published-bench keeps its run
    same_minor: bool  # a measurement counts for every release of its major.minor
    read_pins: Callable[[Path], Pins]

    def pins(self, root: Path) -> Pins:
        pins = self.read_pins(root)
        if pins.repo != self.repo:
            raise ModelError(f"the tree pins {pins.repo} for {self.key}, not {self.repo}")
        return pins

    def counts_for(self, measured_version: str, release_version: str) -> bool:
        """Whether a measurement of nullpii `measured_version` counts for
        the release `release_version`."""
        if self.same_minor:
            return _minor(measured_version) == _minor(release_version)
        return measured_version == release_version


def _minor(version: str) -> tuple[str, str]:
    major, minor = version.split(".")[:2]
    return major, minor


FULL = Model("full", "lBroth/nullpii", "MODEL_CARD.md", "HF_MODEL_CARD_TOKEN", settings.PUBLISHED, False, full_pins)
NANO = Model("nano", "lBroth/nullpii-nano", "MODEL_CARD_NANO.md", "HF_NANO_TOKEN", settings.PUBLISHED / "nano", True,
             nano_pins)
MODELS = {m.key: m for m in (FULL, NANO)}


def sha256(path: Path) -> str:
    # The Jira app's model-build scripts share their own (nano_pins.py): the
    # pipeline never imports another package's scripts, only nano-model.json.
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_dir(model_dir: Path, pins: Pins) -> None:
    """Raise ModelError naming each pinned file `model_dir` lacks or holds
    with another SHA-256."""
    wrong = sorted(name for name, sha in pins.files.items()
                   if not (model_dir / name).is_file() or sha256(model_dir / name) != sha)
    if wrong:
        raise ModelError(f"{model_dir} does not hold the files {pins.repo} pins (missing or differing: {', '.join(wrong)})")
