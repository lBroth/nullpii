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
/** A lower-case letter then an upper-case one (`aFl`), as base64 has at
 * random: a capitalised word (`Yes`, `Done`) has none. */
const LOWER_UPPER_HUMP = /[a-z][A-Z]/;
/** A version tag (`v2`, `v1.2.3`): text next to a key, not a piece. */
const VERSION_TAG = /^v\d+(?:\.\d+)*$/i;
/** Shortest piece taken at an edge: one or two characters (`ok`, `12`)
 * are text far more often than key, and leave little of it in clear. */
const MIN_EDGE_PIECE_CHARS = 3;

/**
 * True when `run`, a short base64 run at the edge of the text, may be
 * the piece of a key line that the edge cut: it holds a digit, `+` or
 * `/`, or a lower-case letter then an upper-case one (`aFl`), and is
 * neither a version tag (`v2`) nor shorter than
 * {@link MIN_EDGE_PIECE_CHARS}. A word of one case (`done`, `EOF`) or a
 * capitalised one (`Yes`, `Next`) is text, and stays readable.
 *
 * @param run - the short run next to the key's lines
 */
export function mayBeCutPiece(run: string): boolean {
  if (run.length < MIN_EDGE_PIECE_CHARS || VERSION_TAG.test(run)) return false;
  return NON_LETTER_BASE64.test(run) || LOWER_UPPER_HUMP.test(run);
}

/**
 * True when `text` has a character at `i` and it is one of `chars`.
 * `chars.includes(text.charAt(i))` is true out of range, where `charAt`
 * gives `''`, which every string includes.
 *
 * @param text - the text being scanned
 * @param i - the index to read, possibly out of range
 * @param chars - the characters looked for
 */
export function isCharAt(text: string, i: number, chars: string): boolean {
  return i >= 0 && i < text.length && chars.includes(text.charAt(i));
}
