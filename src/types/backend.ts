// SPDX-License-Identifier: Apache-2.0

/** Inputs of the GLiNER span model (`UniEncoderSpanORTModel`), without the batch dimension.
 * `spanIdx` is `[numSpans, 2]` flattened as `[start0, end0, start1, end1, …]`. */
export interface InferenceInputs {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly wordsMask: BigInt64Array;
  readonly textLength: number;
  readonly spanIdx: BigInt64Array;
  readonly spanMask: BigInt64Array;
  readonly numSpans: number;
}

/** `logits` is `[textLength, maxWidth, numClasses]` flattened row-major, before the sigmoid. */
export interface InferenceOutputs {
  readonly logits: Float32Array;
  readonly textLength: number;
  readonly maxWidth: number;
  readonly numClasses: number;
}
