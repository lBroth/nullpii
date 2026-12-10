// SPDX-License-Identifier: Apache-2.0

// Return values for tests that mock the tokenizer and the backend. Type
// imports only, so a `vi.mock` factory can load this without loading src.

import type { GlinerTokenizer, Word } from '../src/gliner-tokenizer.js';
import type { InferenceOutputs } from '../src/types/index.js';

type Encoding = Awaited<ReturnType<GlinerTokenizer['encode']>>;

/** A stub encoder's result that hands `words` to the model. */
export function stubEncoding(words: readonly Word[], truncated = false): Encoding {
  return {
    inputIds: BigInt64Array.from([0n]),
    attentionMask: BigInt64Array.from([1n]),
    wordsMask: BigInt64Array.from([0n]),
    numWords: words.length,
    words,
    seqLen: 1,
    truncated,
  };
}

/** A stub backend's result: no logits, so the model finds nothing. */
export function emptyInference(numClasses: number): InferenceOutputs {
  return { logits: new Float32Array(0), textLength: 0, maxWidth: 1, numClasses };
}
