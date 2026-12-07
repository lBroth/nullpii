// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';

/** A placeholder and the value it replaced, held in memory only. */
export interface VaultToken {
  readonly placeholder: string;
  readonly label: Exclude<PiiLabel, 'O'>;
  /** Sensitive: never log. */
  readonly original: string;
}
