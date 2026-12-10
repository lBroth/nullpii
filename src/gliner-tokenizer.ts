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

export type TokenizerFactory = NonNullable<RuntimeOverrides['tokenizer']>;

const TOKENIZER_CONFIG_FILE = 'tokenizer_config.json';

const LOG_SCOPE = 'nullpii:gliner-tokenizer';

const ENT_TOKEN = '<<ENT>>';
const SEP_TOKEN = '<<SEP>>';

/** BERT and DeBERTa wrap sequences in `[CLS]`/`[SEP]`, RoBERTa and XLM-R in `<s>`/`</s>`. */
const CLS_TOKEN_CANDIDATES = ['[CLS]', '<s>'] as const;
const SEP_TOKEN_CANDIDATES = ['[SEP]', '</s>'] as const;

/** `max_width` in `gliner_config.json`. */
export const DEFAULT_MAX_SPAN_WIDTH = 12;
export const DEFAULT_MAX_SEQUENCE_LENGTH = MAX_SEQUENCE_LENGTH;

/** Defence in depth: the chunker is the primary bound. */
const MAX_TEXT_WORDS = 500;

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

export interface GlinerEncodeResult {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly wordsMask: BigInt64Array;
  readonly seqLen: number;
  readonly words: readonly Word[];
  readonly numWords: number;
  /** The subword budget cut the text; `words` holds only what fit. */
  readonly truncated: boolean;
}

function firstTokenId(tok: TextTokenizer, names: readonly string[]): number | null {
  for (const name of names) {
    const id = tok.tokenToId(name);
    if (id !== null && id !== undefined) return id;
  }
  return null;
}

/** Imported lazily, so a host without native addons never loads it. */
async function nativeTokenizer(path: string, maxSequenceLength: number): Promise<TextTokenizer> {
  const { Tokenizer } = await import('tokenizers');
  const t = Tokenizer.fromFile(path);
  // A no-op for GLiNER's own `tokenizer.json`; guards against repos that strip `added_tokens`.
  t.addSpecialTokens([ENT_TOKEN, SEP_TOKEN]);
  t.setTruncation(maxSequenceLength);
  return {
    tokenToId: (token) => t.tokenToId(token),
    encodeIds: async (text) => (await t.encode(text, null, { addSpecialTokens: false })).getIds(),
  };
}

/** GLiNER prompt formatting and `words_mask` on top of the model's subword tokenizer. */
export class GlinerTokenizer {
  private impl: Promise<TextTokenizer> | null = null;

  constructor(
    private readonly modelDir: string,
    private readonly maxSequenceLength: number = DEFAULT_MAX_SEQUENCE_LENGTH,
    private readonly factory?: TokenizerFactory,
  ) {}

  /** Load now rather than on the first `encode()`; a failed load is retried on the next call. */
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

  /** Encode `text` after a prompt of `labels`; the span decoder must get the same labels.
   * Each word is encoded on its own, so any `TextTokenizer` works without pretokenized input. */
  async encode(text: string, labels: readonly string[]): Promise<GlinerEncodeResult> {
    const tok = await this.load();

    const words = splitWords(text);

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

    ids.push(clsId);
    wordsMaskArr.push(0);

    // Prompt subwords all get `words_mask` 0.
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

    // A word's first subword gets its 1-based index in `words_mask`, the others 0.
    let truncatedSubwords = false;
    let truncatedByWordCap = false;
    const limit = this.maxSequenceLength - 1; // room for the closing separator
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
      // A word cut mid-way is rolled back: a `words_mask` index past `numTextWords` writes out
      // of range in the GLiNER head's ScatterND.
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
