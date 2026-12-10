// SPDX-License-Identifier: Apache-2.0

/** A labelled, scored, half-open char span inside the pipeline. */
export interface ScoredSpan {
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly score: number;
}
