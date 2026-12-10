// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';

/** A detected span; offsets are UTF-16 code units, half-open like `slice`. */
export interface PiiSpan {
  /** Inclusive start offset into the input. */
  readonly start: number;
  /** Exclusive end offset into the input. */
  readonly end: number;
  /** Never `'O'`. */
  readonly label: Exclude<PiiLabel, 'O'>;
  /** In `[0, 1]`. */
  readonly score: number;
  /** `input.slice(start, end)`. */
  readonly text: string;
}
