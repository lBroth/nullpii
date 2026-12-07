// SPDX-License-Identifier: Apache-2.0

export interface Segment {
  readonly start: number;
  readonly end: number;
}

const LINE_BREAK = '\n';
const WHITESPACE = /\s/;
/** A window's end moves back at most a quarter of the window to reach a line break or blank. */
const CUT_SEARCH_FRACTION = 4;

/**
 * Windows of at most `maxChars` that overlap by at least `overlap`, cut after a line break or
 * blank where possible. A run with no blank (a base64 blob) cut in the middle starts the next
 * window, so an encoded secret longer than `overlap` (up to half a window) is not split either.
 */
export function segmentWindows(text: string, maxChars: number, overlap: number): Segment[] {
  if (!(overlap > 0 && overlap * CUT_SEARCH_FRACTION <= maxChars)) {
    throw new RangeError(
      `overlap ${overlap} must be positive and at most a quarter of ${maxChars}`,
    );
  }
  const out: Segment[] = [];
  let start = 0;
  for (;;) {
    const limit = start + maxChars;
    if (limit >= text.length) {
      out.push({ start, end: text.length });
      return out;
    }
    const end = cutBefore(text, limit, limit - Math.floor(maxChars / CUT_SEARCH_FRACTION));
    out.push({ start, end });
    const next = cutBefore(text, end - overlap, end - 2 * overlap);
    // A cut inside a run: restart at the run, if that still moves on.
    const run = runStartAt(text, end);
    const moved = start + Math.floor(maxChars / CUT_SEARCH_FRACTION);
    start = run !== null && run >= moved ? Math.min(run, next) : next;
  }
}

function runStartAt(text: string, offset: number): number | null {
  const inRun = (i: number) => i >= 0 && i < text.length && !WHITESPACE.test(text.charAt(i));
  if (!inRun(offset - 1) || !inRun(offset)) return null;
  let i = offset - 1;
  while (inRun(i - 1)) i--;
  return i;
}

function cutBefore(text: string, limit: number, floor: number): number {
  const lineBreak = text.lastIndexOf(LINE_BREAK, limit - 1);
  if (lineBreak >= floor) return lineBreak + 1;
  for (let i = limit - 1; i >= floor; i--) {
    if (WHITESPACE.test(text.charAt(i))) return i + 1;
  }
  return outsideSurrogatePair(text, limit);
}

function outsideSurrogatePair(text: string, offset: number): number {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? offset - 1 : offset;
}
