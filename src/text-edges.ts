// SPDX-License-Identifier: Apache-2.0

const BLANK = /\s/;

/** True when only whitespace follows `i`; linear, as each caller scans only its own blanks. */
export function onlyBlanksAfter(text: string, i: number): boolean {
  let j = i;
  while (j < text.length && BLANK.test(text.charAt(j))) j++;
  return j === text.length;
}

/** True when only whitespace precedes `i`; linear, as each caller scans only its own blanks. */
export function onlyBlanksBefore(text: string, i: number): boolean {
  let j = i;
  while (j > 0 && BLANK.test(text.charAt(j - 1))) j--;
  return j === 0;
}

const NON_LETTER_BASE64 = /[0-9+/]/;
/** Random base64 has these humps (`aFl`); a capitalised word (`Done`) has none. */
const LOWER_UPPER_HUMP = /[a-z][A-Z]/;
const VERSION_TAG = /^v\d+(?:\.\d+)*$/i;
/** One or two characters (`ok`, `12`) are text far more often than key. */
const MIN_EDGE_PIECE_CHARS = 3;

/** True when a short base64 run at the text's edge may be a key line the edge cut, not a word
 * (`done`, `EOF`, `Yes`) or a version tag. */
export function mayBeCutPiece(run: string): boolean {
  if (run.length < MIN_EDGE_PIECE_CHARS || VERSION_TAG.test(run)) return false;
  return NON_LETTER_BASE64.test(run) || LOWER_UPPER_HUMP.test(run);
}

/** Out of range, `charAt` gives `''`, which `chars.includes` accepts; hence the bounds check. */
export function isCharAt(text: string, i: number, chars: string): boolean {
  return i >= 0 && i < text.length && chars.includes(text.charAt(i));
}
