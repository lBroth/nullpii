// SPDX-License-Identifier: Apache-2.0
// Span-candidate layout ported from the GLiNER library (Apache-2.0); see NOTICE.

import { DEFAULT_MAX_SPAN_WIDTH } from './gliner-tokenizer.js';

export interface SpanCandidates {
  /** Flat `[start0, end0, start1, end1, …]`. */
  readonly spanIdx: BigInt64Array;
  /** 1 = valid, 0 = padding. */
  readonly spanMask: BigInt64Array;
  readonly numSpans: number;
  readonly maxWidth: number;
}

export function buildSpanCandidates(
  numWords: number,
  maxWidth: number = DEFAULT_MAX_SPAN_WIDTH,
): SpanCandidates {
  const numSpans = numWords * maxWidth;
  const spanIdx = new BigInt64Array(numSpans * 2);
  const spanMask = new BigInt64Array(numSpans);
  // The head's ScatterND reads masked slots too, and an out-of-range end crashes ORT, so masked
  // slots hold 0 (as upstream `prepare_span_idx`).
  let p = 0;
  for (let start = 0; start < numWords; start++) {
    for (let offset = 0; offset < maxWidth; offset++) {
      const end = start + offset;
      const valid = end < numWords;
      spanIdx[p * 2] = valid ? BigInt(start) : 0n;
      spanIdx[p * 2 + 1] = valid ? BigInt(end) : 0n;
      spanMask[p] = valid ? 1n : 0n;
      p++;
    }
  }
  return { spanIdx, spanMask, numSpans, maxWidth };
}
