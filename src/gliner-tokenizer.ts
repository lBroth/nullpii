// SPDX-License-Identifier: Apache-2.0
// Word splitting ported from the GLiNER library (Apache-2.0); see NOTICE.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TOKENIZER_FILE } from './defaults.js';
import { ModelNotFoundError } from './errors.js';
import { logf } from './log.js';
import { fileExists } from './paths.js';
import type { RuntimeOverrides, TextTokenizer } from './types/config.js';
import { MAX_SEQUENCE_LENGTH } from './types/constants.js';

/** Builds the tokenizer from `tokenizer.json` (see `RuntimeOverrides.tokenizer`). */
export type TokenizerFactory = NonNullable<RuntimeOverrides['tokenizer']>;

/** `tokenizer_config.json`, read for a factory that wants it. */
const TOKENIZER_CONFIG_FILE = 'tokenizer_config.json';

const LOG_SCOPE = 'nullpii:gliner-tokenizer';

/** GLiNER special tokens (from `gliner_config.json`). */
const ENT_TOKEN = '<<ENT>>';
const SEP_TOKEN = '<<SEP>>';

/** Sequence wrappers, by backbone convention: BERT and DeBERTa use
 * `[CLS]` / `[SEP]`, RoBERTa and XLM-R (e5, for example) `<s>` / `</s>`.
 * The first name the vocabulary has wins. */
const CLS_TOKEN_CANDIDATES = ['[CLS]', '<s>'] as const;
const SEP_TOKEN_CANDIDATES = ['[SEP]', '</s>'] as const;

/** From `gliner_config.json`: max_width=12, max_len=384. */
export const DEFAULT_MAX_SPAN_WIDTH = 12;
export const DEFAULT_MAX_SEQUENCE_LENGTH = MAX_SEQUENCE_LENGTH;

/** Defence-in-depth word cap; chunker is the primary bound. */
const MAX_TEXT_WORDS = 500;

/** Word splitter — `\w+(?:[-_]\w+)*|\S` matches word blobs +
 * single non-whitespace symbols (port of upstream GLiNER's regex). */
export interface Word {
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
}

const WORD_SPLITTER_RE = /\w+(?:[-_]\w+)*|\S/gu;

export function splitWords(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(WORD_SPLITTER_RE)) {
    const start = m.index ?? 0;
    out.push({ text: m[0], charStart: start, charEnd: start + m[0].length });
  }
  return out;
}

/** Result of `GlinerTokenizer.encode()`. All `BigInt64Array` outputs are
 * shape `[seqLen]` (batch dim = 1, prepended at ORT call site). The
 * accompanying `words` + `numWords` describe the TEXT word boundaries —
 * needed by the span decoder to map (start_word, end_word) pairs back to
 * character offsets in the original input. */
export interface GlinerEncodeResult {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly wordsMask: BigInt64Array;
  readonly seqLen: number;
  readonly words: readonly Word[];
  readonly numWords: number;
  /** True if the encoder hit the configured `maxSequenceLength` and
   * truncated subwords. Caller may want to chunk the input or warn. */
  readonly truncated: boolean;
}

/**
 * GLiNER multi-PII tokenizer wrapper.
 *
 * Wraps the upstream HF SentencePiece tokenizer (loaded via Hugging
 * Face's `tokenizers` Node binding from `tokenizer.json` shipped with
 * the model).
 * Adds the GLiNER-specific prompt-formatting and `words_mask` computation
 * on top.
 *
 * Lifecycle:
 *   1. Constructor stores `modelDir` only — does not touch disk.
 *   2. First `encode()` call lazy-loads `tokenizer.json` via
 *      `Tokenizer.fromFile()` and registers the two special tokens
 *      (`<<ENT>>` / `<<SEP>>`) so they survive normalization.
 *   3. Subsequent calls reuse the loaded instance.
 *
 * The 6-input ONNX contract derived from this encode result:
 *   - `input_ids`, `attention_mask`, `words_mask` come back here.
 *   - `text_lengths` = `result.numWords`.
 *   - `span_idx` / `span_mask` are built downstream in `gliner-spans.ts`.
 */
function firstTokenId(tok: TextTokenizer, names: readonly string[]): number | null {
  for (const name of names) {
    const id = tok.tokenToId(name);
    if (id !== null && id !== undefined) return id;
  }
  return null;
}

/** The default: Hugging Face's `tokenizers` Node binding (native), imported
 * only when no other factory is given, so a host without native addons never
 * loads it. */
async function nativeTokenizer(path: string, maxSequenceLength: number): Promise<TextTokenizer> {
  const { Tokenizer } = await import('tokenizers');
  const t = Tokenizer.fromFile(path);
  // GLiNER ships `<<ENT>>` and `<<SEP>>` as added tokens in
  // `tokenizer.json` already, but registering them again is a no-op
  // and protects us against repos that strip the added_tokens block.
  t.addSpecialTokens([ENT_TOKEN, SEP_TOKEN]);
  t.setTruncation(maxSequenceLength);
  return {
    tokenToId: (token) => t.tokenToId(token),
    encodeIds: async (text) => (await t.encode(text, null, { addSpecialTokens: false })).getIds(),
  };
}

export class GlinerTokenizer {
  private impl: Promise<TextTokenizer> | null = null;

  constructor(
    private readonly modelDir: string,
    private readonly maxSequenceLength: number = DEFAULT_MAX_SEQUENCE_LENGTH,
    private readonly factory?: TokenizerFactory,
  ) {}

  /** Load the tokenizer now, as the first `encode()` would: a caller that
   * warms the model up before any request (a server) finishes before the
   * first call, or surfaces the failure then, not mid-request. A failed
   * load is forgotten, so the next call retries. */
  load(): Promise<TextTokenizer> {
    if (this.impl === null) {
      this.impl = this.loadOnce().catch((err: unknown) => {
        this.impl = null;
        throw err;
      });
    }
    return this.impl;
  }

  private async loadOnce(): Promise<TextTokenizer> {
    const path = join(this.modelDir, TOKENIZER_FILE);
    if (!(await fileExists(path))) {
      throw new ModelNotFoundError(path);
    }
    logf(LOG_SCOPE, 'load', { path, maxLen: this.maxSequenceLength });
    if (this.factory === undefined) return nativeTokenizer(path, this.maxSequenceLength);
    const configPath = join(this.modelDir, TOKENIZER_CONFIG_FILE);
    const [json, config] = await Promise.all([
      readFile(path, 'utf8'),
      (await fileExists(configPath)) ? readFile(configPath, 'utf8') : Promise.resolve(null),
    ]);
    return this.factory(json, config);
  }

  /** Encode `text` for a given label set. The label list determines
   * the prompt prefix and the model's output `num_classes` dimension —
   * caller must pass the same array to the span decoder.
   *
   * Implementation: the napi binding nullpii used before `tokenizers`
   * (`@anush008/tokenizers`) did not honor `isPretokenized: true` for
   * arrays (rejected with `StringExpected`). So: encode each prompt token + each
   * text word separately with `addSpecialTokens: false`, concatenate
   * the ids, and track our own word index. CLS/SEP wrappers are added
   * manually using ids resolved via `tok.tokenToId()`.
   */
  async encode(text: string, labels: readonly string[]): Promise<GlinerEncodeResult> {
    const tok = await this.load();

    const words = splitWords(text);

    // Resolve special tokens by name: the backbone's sequence wrappers,
    // and ENT/SEP_TOKEN, which GLiNER adds. If any of these is missing
    // the encoder is unusable — fail loud.
    const clsId = firstTokenId(tok, CLS_TOKEN_CANDIDATES);
    const sepId = firstTokenId(tok, SEP_TOKEN_CANDIDATES);
    const entId = firstTokenId(tok, [ENT_TOKEN]);
    const sepGlinerId = firstTokenId(tok, [SEP_TOKEN]);
    if (clsId === null || sepId === null || entId === null || sepGlinerId === null) {
      throw new Error(
        `gliner-tokenizer: missing special token id (CLS=${clsId}, SEP=${sepId}, ENT=${entId}, GLINER_SEP=${sepGlinerId})`,
      );
    }

    const ids: number[] = [];
    const wordsMaskArr: number[] = [];

    // [CLS] at start.
    ids.push(clsId);
    wordsMaskArr.push(0);

    // Prompt: each label gets <<ENT>> + (sub-tokens of label name).
    // All prompt subwords map to words_mask = 0.
    for (const lab of labels) {
      ids.push(entId);
      wordsMaskArr.push(0);
      for (const subId of await tok.encodeIds(lab)) {
        ids.push(subId);
        wordsMaskArr.push(0);
      }
    }
    ids.push(sepGlinerId);
    wordsMaskArr.push(0);

    // Text words: each word's first subword gets words_mask = wordIdx+1
    // (1-indexed). Continuation subwords get 0.
    let truncatedSubwords = false;
    let truncatedByWordCap = false;
    const limit = this.maxSequenceLength - 1; // reserve 1 slot for trailing [SEP]
    let truncatedWordCount = 0;
    const wordCap = Math.min(words.length, MAX_TEXT_WORDS);
    for (let wi = 0; wi < wordCap; wi++) {
      if (ids.length >= limit) {
        truncatedSubwords = true;
        break;
      }
      const w = words[wi];
      if (w === undefined) continue;
      const subIds = await tok.encodeIds(w.text);
      // Snapshot lengths so we can roll back this word's partial subwords
      // if the limit is hit mid-word. Otherwise `words_mask` keeps a
      // `wi+1` value for a word that `numTextWords` does not count,
      // which then writes out of range in the GLiNER head's ScatterND.
      const idsBefore = ids.length;
      const wmBefore = wordsMaskArr.length;
      let first = true;
      let hitLimit = false;
      for (const subId of subIds) {
        if (ids.length >= limit) {
          hitLimit = true;
          break;
        }
        ids.push(subId);
        wordsMaskArr.push(first ? wi + 1 : 0);
        first = false;
      }
      if (hitLimit) {
        // Roll back partial subwords for this word.
        ids.length = idsBefore;
        wordsMaskArr.length = wmBefore;
        truncatedSubwords = true;
        break;
      }
      truncatedWordCount = wi + 1;
    }
    if (truncatedWordCount === MAX_TEXT_WORDS && words.length > MAX_TEXT_WORDS) {
      truncatedByWordCap = true;
    }
    const numTextWords =
      truncatedSubwords || truncatedByWordCap ? truncatedWordCount : words.length;

    // [SEP] at end.
    ids.push(sepId);
    wordsMaskArr.push(0);

    const seqLen = ids.length;
    if (truncatedSubwords || truncatedByWordCap) {
      logf(LOG_SCOPE, 'encode.truncated', {
        words: numTextWords,
        count: words.length,
        maxLen: this.maxSequenceLength,
        truncated: true,
        cap: truncatedByWordCap ? MAX_TEXT_WORDS : this.maxSequenceLength,
      });
    }

    const truncatedWords = words.slice(0, numTextWords);

    return {
      inputIds: BigInt64Array.from(ids, (n) => BigInt(n)),
      attentionMask: new BigInt64Array(seqLen).fill(1n),
      wordsMask: BigInt64Array.from(wordsMaskArr, (n) => BigInt(n)),
      seqLen,
      words: truncatedWords,
      numWords: numTextWords,
      truncated: truncatedSubwords,
    };
  }
}
