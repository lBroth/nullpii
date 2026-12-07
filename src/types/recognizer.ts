// SPDX-License-Identifier: Apache-2.0

import type { PiiCategory } from './labels.js';

/** A regex pass after the model, for known formats it covers poorly. */
export interface Recognizer {
  /** Stable id, for debugging and opt-out. */
  readonly id: string;
  /** The full match is the span, unless `span` says otherwise. */
  readonly pattern: RegExp;
  /** The category of its matches. */
  readonly label: PiiCategory;
  /** In `[0, 1]`; the higher score wins on overlap. */
  readonly confidence: number;
  /** Drops matches that fail it (a Luhn or IBAN checksum). */
  readonly validate?: (match: string) => boolean;
  /** The part of `text` to mask for a match, or `null` to drop it. Must run in linear time. */
  readonly span?: (match: RegExpExecArray, text: string) => RecognizerSpan | null;
}

/** Half-open offsets into the scanned text. */
export interface RecognizerSpan {
  /** Inclusive start offset. */
  readonly start: number;
  /** Exclusive end offset. */
  readonly end: number;
}
