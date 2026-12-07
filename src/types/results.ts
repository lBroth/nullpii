// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';
import type { PiiSpan } from './spans.js';

/** What `PiiVault.sanitize` returns; pass `sessionId` to `restore()`. */
export interface MaskResult {
  readonly sessionId: string;
  readonly sanitized: string;
  /** In document order. */
  readonly spans: readonly PiiSpan[];
}

export interface SanitizeResult extends MaskResult {
  /** Words longer, alone, than the model's subword budget (minified code, blobs); the recognizers
   * still scanned them. Usually 0. */
  readonly modelUnscannedWords: number;
}

export interface RestoreResult {
  /** Foreign and unknown placeholders are left literal. */
  readonly restored: string;
  readonly replacements: number;
  /** `replacements`, per label. */
  readonly replacementsByLabel: Readonly<Partial<Record<PiiLabel, number>>>;
  /** This session's prefix but no vault entry: usually invented by the model. */
  readonly unknownPlaceholders: readonly string[];
  /** Minted by another session. */
  readonly foreignPlaceholders: readonly string[];
}

export interface RestoreOptions {
  /** Throw on the first foreign or unknown placeholder instead of listing them.
   * Default `false`. */
  readonly strict?: boolean;
  /** Added to this call's log lines. */
  readonly traceId?: string;
}

export interface SanitizeOptions {
  /** Added to this call's log lines. */
  readonly traceId?: string;
}
