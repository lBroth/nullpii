// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';

/** A placeholder and the value it replaced, held in memory only. */
export interface VaultToken {
  /** The placeholder as it appears in the sanitized text. */
  readonly placeholder: string;
  /** The label of the original span; never `'O'`. */
  readonly label: Exclude<PiiLabel, 'O'>;
  /** Sensitive: never log. */
  readonly original: string;
}
