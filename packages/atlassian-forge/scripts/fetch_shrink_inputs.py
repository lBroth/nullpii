# SPDX-License-Identifier: Apache-2.0
"""Downloads the inputs of shrink_model.py at the revisions nano-model.json pins, checks each
against its SHA-256, and prints the paths to give shrink_model.py. All three are public: no token.

  python scripts/fetch_shrink_inputs.py <new dir>

<new dir>/model/             the nullpii files the nano model is built from
<new dir>/nemotron.parquet   the Nemotron-PII train split
<new dir>/wiki.train.raw     WikiText-2 raw, from its zip
"""
import hashlib
import json
import shutil
import sys
import zipfile
from pathlib import Path

from huggingface_hub import hf_hub_download

PINS = Path(__file__).resolve().parents[1] / "nano-model.json"
MODEL_DIR, NEMOTRON, WIKITEXT, DOWNLOADS = "model", "nemotron.parquet", "wiki.train.raw", "downloads"


def sha256(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def checked(path: Path, expected: str) -> Path:
    if sha256(path) != expected:
        sys.exit(f"{path}: SHA-256 is not {expected[:8]}…, not the pinned file")
    return path


def fetch(repo_type: str, repo: str, revision: str, name: str, downloads: Path) -> Path:
    return Path(hf_hub_download(repo, name, repo_type=repo_type, revision=revision, local_dir=downloads))


def fetch_model(source: dict, out: Path, downloads: Path) -> Path:
    for name, expected in source["files"].items():
        path = checked(fetch("model", source["repo"], source["revision"], name, downloads / MODEL_DIR), expected)
        shutil.move(path, out / MODEL_DIR / name)
    return out / MODEL_DIR


def fetch_nemotron(source: dict, out: Path, downloads: Path) -> Path:
    path = checked(fetch("dataset", source["repo"], source["revision"], source["file"], downloads), source["sha256"])
    shutil.move(path, out / NEMOTRON)
    return out / NEMOTRON


def fetch_wikitext(source: dict, out: Path, downloads: Path) -> Path:
    archive = checked(fetch("dataset", source["repo"], source["revision"], source["file"], downloads), source["sha256"])
    with zipfile.ZipFile(archive) as z, z.open(source["member"]) as member, (out / WIKITEXT).open("wb") as raw:
        shutil.copyfileobj(member, raw)
    return checked(out / WIKITEXT, source["member_sha256"])


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: fetch_shrink_inputs.py <new dir>")
    out = Path(sys.argv[1])
    if out.exists():
        sys.exit(f"{out} exists; give a new directory")
    inputs = json.loads(PINS.read_text(encoding="utf-8"))["inputs"]
    downloads = out / DOWNLOADS
    (out / MODEL_DIR).mkdir(parents=True)
    paths = (fetch_model(inputs["model"], out, downloads), fetch_nemotron(inputs["nemotron"], out, downloads),
             fetch_wikitext(inputs["wikitext"], out, downloads))
    shutil.rmtree(downloads)
    print(" ".join(str(p) for p in paths))


if __name__ == "__main__":
    main()
