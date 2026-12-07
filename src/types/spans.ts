// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';

/** A detected span; offsets are UTF-16 code units, half-open like `slice`. */
export interface PiiSpan {
  readonly start: number;
  readonly end: number;
  readonly label: Exclude<PiiLabel, 'O'>;
  /** In `[0, 1]`. */
  readonly score: number;
  readonly text: string;
}
