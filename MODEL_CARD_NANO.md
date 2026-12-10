---
license: apache-2.0
base_model: lBroth/nullpii
base_model_relation: quantized
datasets:
  - nvidia/Nemotron-PII
  - allenai/c4
language:
  - en
  - de
  - fr
  - it
  - es
  - pt
pipeline_tag: token-classification
library_name: onnx
tags:
  - pii
  - privacy
  - redaction
  - gliner
  - onnx
  - 4-bit
---

<!-- Source of the model card on huggingface.co/lBroth/nullpii-nano. The release uploads it as README.md, with the files below. -->

# nullpii-nano

A smaller copy of the [nullpii detection model](https://huggingface.co/lBroth/nullpii), for hosts where the full model is too large. The [nullpii Jira app](https://github.com/lBroth/nullpii/tree/main/packages/atlassian-forge) ships it inside Atlassian Forge's 100 MB limit.

[nullpii](https://lbroth.github.io/nullpii/) hides personal data and secrets in text before the text goes to an LLM, and puts the real values back in the reply. Everything runs on your machine.

- **Base model:** [`lBroth/nullpii`](https://huggingface.co/lBroth/nullpii) at revision `5dd3c7991483c3b1bccb68beba53890d24cbd2d3`, the nullpii 0.5 weights. Nothing was trained again.
<!-- card-changed:begin -->
- **What changed:** the vocabulary is cut to 43,000 pieces (16,000 of them chosen as the most frequent in the corpus below), and the weights are quantised to 4 bits (ONNX Runtime's `MatMulNBits`, blocks of 64). Its four files are 83 MB.
<!-- card-changed:end -->
- **Format:** ONNX (`model.onnx`). It needs ONNX Runtime's `MatMulNBits` operator from the `com.microsoft` domain, in ONNX Runtime for Node.js and for the web.
- **Licence:** Apache-2.0. The data it comes from is listed below.

## How it is built

[`shrink_model.py`](https://github.com/lBroth/nullpii/blob/main/packages/atlassian-forge/scripts/shrink_model.py) builds it from the base model's files. It keeps, in this order: the special pieces and the pieces of nullpii's label prompts; every single character that is a symbol, punctuation or a digit, a letter of a European script, or found in the corpus; the pieces most frequent in the corpus; then the rest by the tokenizer's own score, European scripts only. The corpus is the Nemotron-PII train split (the base model's own training data) and WikiText-2. Then it quantises the weights.

Every input and every file it builds is pinned by SHA-256 in [`nano-model.json`](https://github.com/lBroth/nullpii/blob/main/packages/atlassian-forge/nano-model.json). The release builds the files from the pinned inputs and uploads them only when they are the pinned ones.

## How to use it

Download the files below into one directory, and give it to nullpii:

```bash
npm install nullpii onnxruntime-node
```

```ts
import { NullPii } from 'nullpii';

const np = new NullPii({ modelDir: '/path/to/nullpii-nano' });
const safe = await np.sanitize('Email John Smith at john@acme.io');
```

nullpii runs these files with its own tokenizer and decoder. Loading them with the Python `gliner` package has not been tested.

## Results

These numbers are for nullpii as a whole running this model: the model plus the recognizers and filters. They come from the same benchmark as nullpii's, measured on CPU by the benchmark workflow on GitHub-hosted runners, on every minor release and every new build of the model, with the native ONNX Runtime for Node.js (`onnxruntime-node`). The Jira app runs the model on ONNX Runtime for the web (WebAssembly); METHOD records how often the two find the same spans on a sample. The method is in [METHOD.md](https://lbroth.github.io/nullpii/method).

<!-- card-ab1:begin -->
- This build of nullpii-nano has not been measured by the benchmark pipeline yet.
<!-- card-ab1:end -->

<!-- card-r3:begin -->
- This build of nullpii-nano has not been measured by the benchmark pipeline yet.
<!-- card-r3:end -->

## Data

The weights are those of `lBroth/nullpii`, trained on the data its [card](https://huggingface.co/lBroth/nullpii) lists; all of it allows commercial use. Two corpora chose which vocabulary pieces to keep, by how often each piece appears in them:

| Source | Licence | Use |
|---|---|---|
| [`nvidia/Nemotron-PII`](https://huggingface.co/datasets/nvidia/Nemotron-PII), the train split | CC-BY-4.0 | training data of the base model; vocabulary choice |
| [WikiText-2](https://huggingface.co/datasets/Salesforce/wikitext) (raw, `wiki.train.raw`) | CC-BY-SA-3.0 | vocabulary choice only |

WikiText-2 was used only to count vocabulary pieces. No text of it is in these files, and no weight was trained on it.

## Limits

- The vocabulary keeps European scripts. Text in other scripts is split into single characters or unknown pieces, and is found less well than by nullpii's full model.
- The quantised weights round every weight of the full model, so the two can disagree on some spans. The results above measure the difference on the benchmark.
<!-- card-limits:begin -->
- This build of nullpii-nano has not been measured by the benchmark pipeline yet.
<!-- card-limits:end -->

## Files

| File | Size | SHA-256 |
|---|---:|---|
| `model.onnx` | 81,621,796 bytes | `e81a061464426cf90f4232bcec8e2daf9cca015295b4e4bcab70d95c95074c45` |
| `tokenizer.json` | 1,414,393 bytes | `0108c81deb7dd17476f186e218f521d4245ca80c047e31bb8d060cb5ec8a47d1` |
| `tokenizer_config.json` | 483 bytes | `1c0b8b5c180b8f0ec8ab3193b810faee0dfb7d612d7a95639d72fcea8c3ecc4e` |
| `gliner_config.json` | 1,925 bytes | `560ea19c0ac89bae44f6a4cedd386de291ccfa00786d6b74346406f2ab7f8802` |

## Licence and attribution

Apache-2.0. If you redistribute the weights, keep the licence, the `NOTICE` file, and the attributions to NVIDIA (Nemotron-PII, CC-BY-4.0) and to the Allen Institute for AI and Common Crawl (C4, ODC-BY). WikiText-2 is by Stephen Merity, Caiming Xiong, James Bradbury and Richard Socher (*Pointer Sentinel Mixture Models*, 2016), under CC-BY-SA-3.0.

The base model is GLiNER: Zaratiana, Tomeh, Holat and Charnois, *GLiNER: Generalist Model for Named Entity Recognition using Bidirectional Transformer*, NAACL 2024.
