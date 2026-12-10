// SPDX-License-Identifier: Apache-2.0

/** Inputs of the GLiNER span model (`UniEncoderSpanORTModel`), without the batch dimension.
 * `spanIdx` is `[numSpans, 2]` flattened as `[start0, end0, start1, end1, …]`. */
export interface InferenceInputs {
  /** `[seqLen]` subword ids, prompt included. */
  readonly inputIds: BigInt64Array;
  /** `[seqLen]`, 1 for a real token. */
  readonly attentionMask: BigInt64Array;
  /** `[seqLen]`, the 1-based word a token starts, else 0. */
  readonly wordsMask: BigInt64Array;
  /** Words in the text. */
  readonly textLength: number;
  /** `[numSpans, 2]` word offsets, flattened. */
  readonly spanIdx: BigInt64Array;
  /** `[numSpans]`, 1 for a span inside the text. */
  readonly spanMask: BigInt64Array;
  /** Candidate spans: `textLength * maxWidth`. */
  readonly numSpans: number;
}

/** `logits` is `[textLength, maxWidth, numClasses]` flattened row-major, before the sigmoid. */
export interface InferenceOutputs {
  /** Raw scores, one per word, span width and label. */
  readonly logits: Float32Array;
  /** Words in the text. */
  readonly textLength: number;
  /** Longest span, in words. */
  readonly maxWidth: number;
  /** Labels prompted. */
  readonly numClasses: number;
}
