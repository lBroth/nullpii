// SPDX-License-Identifier: Apache-2.0

import type { OrtBackend } from './backend/backend.js';
import { forEachWindow } from './chunking.js';
import { TextTooLongError } from './errors.js';
import { decodeGlinerLogits } from './gliner-decoder.js';
import { buildSpanCandidates } from './gliner-spans.js';
import { DEFAULT_MAX_SPAN_WIDTH, type GlinerTokenizer } from './gliner-tokenizer.js';
import type { Interval } from './iou.js';
import type { ScoredSpan } from './types/scored-span.js';

/** The lowest score a candidate of a label must reach to be decoded. */
export type LabelCut = (label: string) => number;

export interface ModelPass {
  readonly labels: readonly string[];
  /** Every window is decoded once per cut, from the same scores. */
  readonly cuts: readonly LabelCut[];
  readonly tokenizer: GlinerTokenizer;
  readonly backend: OrtBackend;
  /** Set to throw `TextTooLongError` when the encoder cuts a window. */
  readonly strictMaxLength?: number;
}

export interface PassResult {
  /** One list per cut, in the order of `cuts`. */
  readonly spans: readonly ScoredSpan[][];
  /** Words too long, alone, for any window. */
  readonly unscanned: readonly Interval[];
  readonly windows: number;
}

/** Run the model over `text` window by window; spans carry offsets into `text`. */
export async function runModelPass(text: string, pass: ModelPass): Promise<PassResult> {
  const spans: ScoredSpan[][] = pass.cuts.map(() => []);
  const walk = await forEachWindow(text, async ({ text: chunk, offset }) => {
    const enc = await pass.tokenizer.encode(chunk, pass.labels);
    if (pass.strictMaxLength !== undefined && enc.truncated) {
      throw new TextTooLongError(enc.seqLen, pass.strictMaxLength);
    }
    // The GLiNER head's LSTM reshape fails on zero words.
    if (enc.numWords === 0) return 0;
    const cand = buildSpanCandidates(enc.numWords, DEFAULT_MAX_SPAN_WIDTH);
    const out = await pass.backend.infer({
      inputIds: enc.inputIds,
      attentionMask: enc.attentionMask,
      wordsMask: enc.wordsMask,
      textLength: enc.numWords,
      spanIdx: cand.spanIdx,
      spanMask: cand.spanMask,
      numSpans: cand.numSpans,
    });
    pass.cuts.forEach((cut, i) => {
      const decoded = decodeGlinerLogits(
        out.logits,
        out.textLength,
        out.maxWidth,
        out.numClasses,
        enc.words,
        pass.labels,
        cut,
      );
      for (const s of decoded) {
        spans[i]?.push({
          label: s.label,
          start: s.start + offset,
          end: s.end + offset,
          score: s.score,
        });
      }
    });
    return enc.numWords;
  });
  return { spans, unscanned: walk.unscanned, windows: walk.windows };
}
