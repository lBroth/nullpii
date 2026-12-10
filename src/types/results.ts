// SPDX-License-Identifier: Apache-2.0

import type { PiiLabel } from './labels.js';
import type { PiiSpan } from './spans.js';

/** What `PiiVault.sanitize` returns; pass `sessionId` to `restore()`. */
export interface MaskResult {
  /** The in-memory vault session that owns the placeholders. */
  readonly sessionId: string;
  /** The input with every given span replaced by a placeholder. */
  readonly sanitized: string;
  /** In document order. */
  readonly spans: readonly PiiSpan[];
}

/** What `NullPii.sanitize` returns: the masked text, its spans and what the model did not read. */
export interface SanitizeResult extends MaskResult {
  /** Words longer, alone, than the model's subword budget; the recognizers still scanned them.
   * Usually 0. Over `MAX_INPUT_CHARS`, counted once per window: may exceed the real word count. */
  readonly modelUnscannedWords: number;
}

/** What `restore()` returns. */
export interface RestoreResult {
  /** Foreign and unknown placeholders are left literal. */
  readonly restored: string;
  /** Placeholders replaced by their original value. */
  readonly replacements: number;
  /** `replacements`, per label. */
  readonly replacementsByLabel: Readonly<Partial<Record<PiiLabel, number>>>;
  /** This session's prefix but no vault entry: usually invented by the model. */
  readonly unknownPlaceholders: readonly string[];
  /** Minted by another session. */
  readonly foreignPlaceholders: readonly string[];
}

/** Options of `restore()`. */
export interface RestoreOptions {
  /** Throw `SessionMismatchError` on the first foreign placeholder, or `UnknownPlaceholderError`
   * on the first unknown one, instead of listing them. Default `false`. */
  readonly strict?: boolean;
  /** Added to this call's log lines. */
  readonly traceId?: string;
}

/** Options of `sanitize()`. */
export interface SanitizeOptions {
  /** Added to this call's log lines. */
  readonly traceId?: string;
}
