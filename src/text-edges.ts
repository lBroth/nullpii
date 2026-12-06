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
