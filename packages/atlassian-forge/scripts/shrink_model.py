# SPDX-License-Identifier: Apache-2.0
"""Builds the small model the Jira app ships, from the nullpii 0.5 weights: a smaller vocabulary
and quantised weights, as nano-model.json's `build` sets them (pieces kept, bits, block size).

  python scripts/shrink_model.py <nullpii model dir> <Nemotron-PII train parquet> <wiki.train.raw> <out dir>

The pieces kept, in this order:
  1. the specials and the pieces of nullpii's label prompts, which must stay exact;
  2. every single character that is a symbol, punctuation or digit, a letter of a European
     script, or found in the corpus;
  3. the `corpus_top` pieces most frequent in the corpus: the Nemotron-PII train split (the model's
     own training data) and WikiText-2 (English Wikipedia);
  4. the rest by the tokenizer's own unigram score, European scripts only.
"""
import collections
import json
import re
import shutil
import sys
import tempfile
import unicodedata
from pathlib import Path

import numpy as np
import onnx
import pyarrow.parquet as pq
from onnx import numpy_helper
from onnxruntime.quantization.matmul_nbits_quantizer import DefaultWeightOnlyQuantConfig, MatMulNBitsQuantizer
from tokenizers import Tokenizer

# Every input's SHA-256 and the files this script must build are the nano model's pins
# (nano-model.json), which package.mjs and the eval pipeline read too.
# Run with `python -I`, which leaves this directory off sys.path: the shared helpers are here.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from nano_pins import PINS, read_pins, sha256  # noqa: E402

# What the build keeps and how it quantises: pinned with the files it must produce.
BUILD = read_pins()["build"]
VOCAB_SIZE = BUILD["vocabulary"]
CORPUS_TOP = BUILD["corpus_top"]
SPECIALS = [0, 1, 2, 3]
FIRST_PIECE, ADDED_FIRST = 4, 250_001  # ids from 250,001 on are added tokens
ADDED_KEPT = [250_101, 250_102, 250_103, 250_104]
CLASS_TOKEN_CONSTANT = "/core/Constant_2_output_0"
CHUNK_CHARS = 4_000
BATCH = 2_000
QUANT_BITS, QUANT_BLOCK = BUILD["bits"], BUILD["block"]
QUANT_ACCURACY_LEVEL = 0  # unset: the runtime picks the compute type
WORD_START = "\u2581"
OUT_DIR_MODE = 0o755  # mkdtemp makes it 0700
BYTE_PIECE = re.compile(r"<0x[0-9A-F]{2}>")  # never produced: the tokenizer has no byte fallback
# Must match PII_LABELS in src/types/labels.ts, without 'O'.
LABELS = ["account_number", "private_address", "private_date", "private_demographic", "private_driver_license",
          "private_email", "private_geolocation", "private_ip", "private_mac", "private_occupation",
          "private_organization", "private_passport", "private_person", "private_phone", "private_sensitive",
          "private_title", "private_url", "private_vehicle_id", "secret"]
EUROPEAN = [(0x20, 0x24F), (0x1E00, 0x1EFF), (0x370, 0x3FF), (0x400, 0x4FF), (0x2000, 0x206F), (0x20A0, 0x20CF),
            (0x2100, 0x22FF)]


def wanted(ch: str) -> bool:
    return unicodedata.category(ch)[0] in "SPN" or any(a <= ord(ch) <= b for a, b in EUROPEAN)


def read_corpus(nemotron: Path, wikitext: Path) -> list[str]:
    s = wikitext.read_text(encoding="utf-8")
    texts = [s[i:i + CHUNK_CHARS] for i in range(0, len(s), CHUNK_CHARS)]
    return texts + pq.read_table(nemotron, columns=["text"]).column("text").to_pylist()


def count_pieces(tok: Tokenizer, texts: list[str]) -> collections.Counter:
    counts = collections.Counter()
    for i in range(0, len(texts), BATCH):
        for e in tok.encode_batch(texts[i:i + BATCH], add_special_tokens=False):
            counts.update(e.ids)
    return counts


def pick_pieces(vocab: list, tok: Tokenizer, texts: list[str]) -> list[int]:
    keep = set()
    for label in LABELS:
        keep.update(i for i in tok.encode(label, add_special_tokens=False).ids if FIRST_PIECE <= i < ADDED_FIRST)
    corpus_chars = set().union(*texts)
    for i in range(FIRST_PIECE, ADDED_FIRST):
        ch = vocab[i][0].replace(WORD_START, "")
        if len(ch) == 1 and (wanted(ch) or ch in corpus_chars):
            keep.add(i)
    fixed = len(keep)
    for i, _ in count_pieces(tok, texts).most_common():
        if len(keep) >= fixed + CORPUS_TOP:
            break
        if FIRST_PIECE <= i < ADDED_FIRST:
            keep.add(i)
    for i in sorted(range(FIRST_PIECE, ADDED_FIRST), key=lambda i: -vocab[i][1]):
        if len(keep) >= VOCAB_SIZE - len(SPECIALS):
            break
        piece = vocab[i][0]
        if not BYTE_PIECE.fullmatch(piece) and all(wanted(ch) for ch in piece.replace(WORD_START, "")):
            keep.add(i)
    if len(keep) + len(SPECIALS) != VOCAB_SIZE:
        sys.exit(f"kept {len(keep) + len(SPECIALS)} pieces, not {VOCAB_SIZE}")
    return SPECIALS + sorted(keep)


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def write_configs(src: Path, out: Path, keep: list[int], old2new: dict[int, int]) -> None:
    """Writes the three JSON files with the new ids."""
    t = read_json(src / "tokenizer.json")
    vocab = t["model"]["vocab"]
    t["model"]["vocab"] = [vocab[i] for i in keep]
    t["added_tokens"] = [dict(a, id=old2new[a["id"]]) for a in t["added_tokens"] if a["id"] in old2new]
    for v in t["post_processor"].get("special_tokens", {}).values():
        v["ids"] = [old2new[i] for i in v["ids"]]
    write_json(out / "tokenizer.json", t)
    tc = read_json(src / "tokenizer_config.json")
    added = {a["content"] for a in t["added_tokens"]}
    tc["extra_special_tokens"] = [x for x in tc["extra_special_tokens"] if x in added]
    write_json(out / "tokenizer_config.json", tc)
    gc = read_json(src / "gliner_config.json")
    gc["vocab_size"] = gc["encoder_config"]["vocab_size"] = len(keep) + len(ADDED_KEPT)
    gc["class_token_index"] = old2new[gc["class_token_index"]]
    write_json(out / "gliner_config.json", gc)


def only(items: list, what: str):
    if len(items) != 1:
        sys.exit(f"{len(items)} {what}, expected 1")
    return items[0]


def cut_embeddings(m: onnx.ModelProto, keep: list[int], old_class: int, new_class: int) -> None:
    table = only([x for x in m.graph.initializer if x.name.endswith("word_embeddings.weight")], "embedding tables")
    table.CopyFrom(numpy_helper.from_array(numpy_helper.to_array(table)[keep + ADDED_KEPT], table.name))
    const = only([a for n in m.graph.node if n.op_type == "Constant" and n.output[0] == CLASS_TOKEN_CONSTANT
                  for a in n.attribute], "class-token constants")
    v = numpy_helper.to_array(const.t)
    if int(v) != old_class:
        sys.exit(f"class-token constant is {int(v)}, gliner_config says {old_class}")
    const.t.CopyFrom(numpy_helper.from_array(np.full_like(v, new_class), const.t.name))


def drop_weight_identities(m: onnx.ModelProto) -> None:
    """The export reads shared weights through Identity nodes, which the quantiser takes for
    non-constant inputs and skips. Point their readers at the weights instead."""
    g = m.graph
    weights = {x.name for x in g.initializer}
    outputs = {o.name for o in g.output}
    alias = {n.output[0]: n.input[0] for n in g.node
             if n.op_type == "Identity" and n.input[0] in weights and n.output[0] not in outputs}
    for n in g.node:
        for j, name in enumerate(n.input):
            n.input[j] = alias.get(name, name)
    kept = [n for n in g.node if not (n.op_type == "Identity" and n.output[0] in alias)]
    del g.node[:]
    g.node.extend(kept)


def quantise(m: onnx.ModelProto) -> onnx.ModelProto:
    axes = (("MatMul", 0), ("Gather", 1))
    cfg = DefaultWeightOnlyQuantConfig(block_size=QUANT_BLOCK, is_symmetric=True, bits=QUANT_BITS,
                                       accuracy_level=QUANT_ACCURACY_LEVEL, op_types_to_quantize=("Gather", "MatMul"),
                                       quant_axes=axes)
    q = MatMulNBitsQuantizer(m, algo_config=cfg)
    q.process()
    return q.model.model


def check(path: Path, expected: str) -> None:
    if sha256(path) != expected:
        sys.exit(f"{path}: SHA-256 is not {expected[:8]}…, wrong file")


def check_inputs(inputs: dict, src: Path, nemotron: Path, wikitext: Path) -> None:
    for name, expected in inputs["model"]["files"].items():
        check(src / name, expected)
    check(nemotron, inputs["nemotron"]["sha256"])
    check(wikitext, inputs["wikitext"]["member_sha256"])


def check_outputs(out: Path, pinned: dict) -> None:
    """Fails naming each file built that is not the pinned one: a build on another platform, or a
    change of recipe, which must pin its files in nano-model.json first."""
    built = {name: (sha256(out / name), (out / name).stat().st_size) for name in pinned}
    wrong = [f"  {name}: {built[name][0]} ({built[name][1]:,} bytes)" for name, pin in pinned.items()
             if built[name] != (pin["sha256"], pin["bytes"])]
    if wrong:
        sys.exit(f"{out}: these files are not the ones {PINS.name} pins:\n" + "\n".join(wrong))


def main() -> None:
    if len(sys.argv) != 5:
        sys.exit("usage: shrink_model.py <nullpii model dir> <Nemotron-PII train parquet> <wiki.train.raw> <out dir>")
    src, nemotron, wikitext, out = (Path(p) for p in sys.argv[1:])
    if out.exists():
        sys.exit(f"{out} exists; give a new directory")
    pins = read_pins()
    check_inputs(pins["inputs"], src, nemotron, wikitext)
    tok = Tokenizer.from_file(str(src / "tokenizer.json"))
    tok.no_padding()
    keep = pick_pieces(read_json(src / "tokenizer.json")["model"]["vocab"], tok, read_corpus(nemotron, wikitext))
    old2new = {o: n for n, o in enumerate(keep)} | {o: len(keep) + k for k, o in enumerate(ADDED_KEPT)}
    old_class = read_json(src / "gliner_config.json")["class_token_index"]
    m = onnx.load(src / "model.onnx")
    cut_embeddings(m, keep, old_class, old2new[old_class])
    drop_weight_identities(m)
    m = quantise(m)
    # Written aside and renamed at the end, so a failed write never leaves a mixed model.
    out.parent.mkdir(parents=True, exist_ok=True)
    partial = Path(tempfile.mkdtemp(dir=out.parent, prefix=f"{out.name}."))
    try:
        write_configs(src, partial, keep, old2new)
        onnx.save(m, partial / "model.onnx")
    except BaseException:
        shutil.rmtree(partial)
        raise
    partial.chmod(OUT_DIR_MODE)
    partial.rename(out)
    print(f"{out}: {len(keep)} pieces, model.onnx {(out / 'model.onnx').stat().st_size / 1e6:.1f} MB")
    check_outputs(out, pins["files"])
    print(f"{out}: every file is the one {PINS.name} pins")


if __name__ == "__main__":
    main()
