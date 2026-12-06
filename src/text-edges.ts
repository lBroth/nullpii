// SPDX-License-Identifier: Apache-2.0

/** A blank or a line break. */
const BLANK = /\s/;

/**
 * True when only blanks and line breaks follow `i` in `text`: the end of
 * the text, a final newline included. A caller scans a stretch of
 * blanks of its own, so the scan stays linear.
 *
 * @param text - the text being scanned
 * @param i - the index right after the run being checked
 */
export function onlyBlanksAfter(text: string, i: number): boolean {
  let j = i;
  while (j < text.length && BLANK.test(text.charAt(j))) j++;
  return j === text.length;
}

/**
 * True when only blanks and line breaks come before `i` in `text`: the
 * start of the text.
 *
 * @param text - the text being scanned
 * @param i - the index where the run being checked starts
 */
export function onlyBlanksBefore(text: string, i: number): boolean {
  let j = i;
  while (j > 0 && BLANK.test(text.charAt(j - 1))) j--;
  return j === 0;
}

/** What a base64 piece holds and a word does not: a digit, `+` or `/`. */
const NON_LETTER_BASE64 = /[0-9+/]/;
const LOWER = /[a-z]/;
const UPPER = /[A-Z]/;

/**
 * True when `run`, a short base64 run at the edge of the text, may be
 * the piece of a key line that the edge cut: it holds a digit, `+` or
 * `/`, or mixes cases (`aFl`). A word of one case (`done`, `EOF`) is
 * text, and stays readable.
 *
 * @param run - the short run next to the key's lines
 */
export function mayBeCutPiece(run: string): boolean {
  return NON_LETTER_BASE64.test(run) || (LOWER.test(run) && UPPER.test(run));
}
