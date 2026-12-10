// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_RECOGNIZERS } from '../src/defaults.js';
import {
  GLINER_EXTENDED_CATEGORIES,
  GLINER_MODEL_CATEGORIES,
  GLINER_ZERO_SHOT_EXTRA,
  type PiiSpan,
  type Recognizer,
} from '../src/types/index.js';

/** Classes the model emits per span with the default config: one per
 * prompted label. Mock backends must return logits of this width. */
export const PROMPT_LABEL_COUNT =
  GLINER_MODEL_CATEGORIES.length +
  GLINER_ZERO_SHOT_EXTRA.length +
  GLINER_EXTENDED_CATEGORIES.length;

export function span(label: PiiSpan['label'], start: number, end: number, text: string): PiiSpan {
  return { label, start, end, text, score: 1.0 };
}

/** The default recognizer with this id; throws when there is none. */
export function defaultRecognizer(id: string): Recognizer {
  const r = DEFAULT_RECOGNIZERS.find((x) => x.id === id);
  if (r === undefined) throw new Error(`no default recognizer ${id}`);
  return r;
}

/** A PEM marker line, built from parts so the source never holds one for
 * the secret scanner to flag. */
export function pemMarker(word: 'BEGIN' | 'END', label: string): string {
  return `${'-'.repeat(5)}${word} ${label}${'-'.repeat(5)}`;
}
