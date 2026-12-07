// SPDX-License-Identifier: Apache-2.0

import { type Word, splitWords } from './gliner-tokenizer.js';
import { type Interval, iou } from './iou.js';
import type { ScoredSpan } from './types/scored-span.js';

// The merged-LoRA ONNX graph crashes in ScatterND_1 at ~172-212 words depending on content;
// 140 held across the bench.
export const DEFAULT_MAX_WORDS_PER_CHUNK = 140;
export const DEFAULT_WORD_OVERLAP = 30;

/** One model window: a slice of the text and the number of words it spans. */
export interface WordWindow {
  readonly text: string;
  readonly offset: number;
  readonly wordCount: number;
}

/** Outcome of {@link forEachWindow}. */
export interface WindowWalk {
  readonly windows: number;
  /** Words no window could consume: each alone exceeds the encoder budget. */
  readonly unscannedWords: number;
  /** Those words' char ranges in the text, in order. */
  readonly unscanned: readonly Interval[];
}

function assertOverlap(maxWords: number, overlapWords: number): void {
  if (overlapWords >= maxWords) {
    throw new RangeError(`overlapWords (${overlapWords}) must be < maxWords (${maxWords})`);
  }
}

function windowAt(
  text: string,
  words: readonly Word[],
  cursor: number,
  maxWords: number,
): WordWindow {
  if (cursor === 0 && words.length <= maxWords) {
    return { text, offset: 0, wordCount: words.length };
  }
  const end = Math.min(cursor + maxWords, words.length);
  const start = words[cursor]?.charStart ?? text.length;
  const stop = end < words.length ? (words[end]?.charStart ?? text.length) : text.length;
  return { text: text.slice(start, stop), offset: start, wordCount: end - cursor };
}

/** The char range of `words[index]`, which must exist. */
function wordRange(words: readonly Word[], index: number): Interval {
  const word = words[index];
  if (word === undefined) {
    throw new RangeError(`word ${index} out of range (${words.length} words)`);
  }
  return { start: word.charStart, end: word.charEnd };
}

/** Where the next window starts after the encoder kept only `seen` of a window's words. */
function nextAfterCut(cursor: number, seen: number, overlapWords: number): number {
  if (seen > overlapWords) return cursor + seen - overlapWords;
  return cursor + Math.max(1, seen);
}

/**
 * Walk `text` in overlapping word windows. `visit` returns how many leading
 * words the encoder kept; after a cut the next window restarts `overlapWords`
 * before the last kept word. Only a word longer than the budget alone is
 * skipped (counted in `unscannedWords`).
 */
export async function forEachWindow(
  text: string,
  visit: (window: WordWindow) => Promise<number>,
  maxWords: number = DEFAULT_MAX_WORDS_PER_CHUNK,
  overlapWords: number = DEFAULT_WORD_OVERLAP,
): Promise<WindowWalk> {
  assertOverlap(maxWords, overlapWords);
  const words = splitWords(text);
  let cursor = 0;
  let windows = 0;
  const unscanned: Interval[] = [];
  for (;;) {
    const window = windowAt(text, words, cursor, maxWords);
    const seen = await visit(window);
    windows += 1;
    if (seen >= window.wordCount) {
      if (cursor + window.wordCount >= words.length) break;
      cursor += maxWords - overlapWords;
      continue;
    }
    if (seen === 0) unscanned.push(wordRange(words, cursor));
    cursor = nextAfterCut(cursor, seen, overlapWords);
    if (cursor >= words.length) break;
  }
  return { windows, unscannedWords: unscanned.length, unscanned };
}

/** Dedupe overlapping spans by IoU, keeping the highest score per cluster.
 * The kept span grows to the union of its duplicates so no covered text is
 * left unmasked; callers re-derive offset-based fields such as `text`. */
export function dedupeOverlappingSpans<T extends ScoredSpan>(
  spans: T[],
  iouThreshold = 0.5,
  options: { acrossLabels?: boolean } = {},
): T[] {
  if (spans.length <= 1) return [...spans];
  const acrossLabels = options.acrossLabels === true;
  // A span inside another is dropped whatever its score: the outer one carries the
  // richer pattern (a recognizer email around ML's partial-token guess).
  const survivors = removeContainedSpans(spans);
  const sorted = [...survivors].sort(
    (a, b) =>
      b.score - a.score || a.start - b.start || a.end - b.end || a.label.localeCompare(b.label),
  );
  const kept: T[] = [];
  const near = new SpanBuckets();
  const matches = (s: T) => (k: T) =>
    (acrossLabels || k.label === s.label) && iou(s, k) >= iouThreshold;
  for (const s of sorted) {
    // A positive threshold needs an overlap, so only kept spans near `s` can match.
    const i = iouThreshold > 0 ? near.firstIndex(s, kept, matches(s)) : kept.findIndex(matches(s));
    const keeper = kept[i];
    if (keeper === undefined) {
      kept.push(s);
      near.add(kept.length - 1, s);
      continue;
    }
    if (s.start < keeper.start || s.end > keeper.end) {
      kept[i] = {
        ...keeper,
        start: Math.min(keeper.start, s.start),
        end: Math.max(keeper.end, s.end),
      };
      near.add(i, kept[i] as T);
    }
  }
  return kept.sort((a, b) => a.start - b.start);
}

const BUCKET_CHARS = 1024;

/** Span indices by fixed-width char bucket, so overlap lookups skip a full scan.
 * A grown span is added again; its old buckets stay inside its range. */
class SpanBuckets {
  private readonly buckets = new Map<number, number[]>();

  add(index: number, span: Interval): void {
    for (let b = bucketOf(span.start); b <= bucketOf(span.end); b++) {
      const list = this.buckets.get(b);
      if (list === undefined) this.buckets.set(b, [index]);
      else list.push(index);
    }
  }

  /** Lowest index sharing a bucket with `span` that passes `test`, else -1. */
  firstIndex<T>(span: Interval, spans: readonly T[], test: (k: T) => boolean): number {
    let best = -1;
    for (let b = bucketOf(span.start); b <= bucketOf(span.end); b++) {
      for (const i of this.buckets.get(b) ?? []) {
        if ((best === -1 || i < best) && test(spans[i] as T)) best = i;
      }
    }
    return best;
  }
}

function bucketOf(offset: number): number {
  return Math.floor(offset / BUCKET_CHARS);
}

function removeContainedSpans<T extends ScoredSpan>(spans: T[]): T[] {
  // Equal bounds are not "contained": they fall through to the IoU pass, where score decides.
  const order = spans.map((_, i) => i);
  order.sort((x, y) => startOf(spans, x) - startOf(spans, y) || endOf(spans, y) - endOf(spans, x));
  const contained = new Uint8Array(spans.length);
  let maxEndBefore = Number.NEGATIVE_INFINITY;
  let groupStart = Number.NaN;
  let groupEnd = Number.NEGATIVE_INFINITY;
  for (const i of order) {
    const a = spans[i];
    if (!a) continue;
    if (a.start !== groupStart) {
      maxEndBefore = Math.max(maxEndBefore, groupEnd);
      groupStart = a.start;
      groupEnd = a.end;
    }
    if (maxEndBefore >= a.end || groupEnd > a.end) contained[i] = 1;
  }
  return spans.filter((a, i) => a !== undefined && contained[i] === 0);
}

function startOf(spans: readonly ScoredSpan[], i: number): number {
  return spans[i]?.start ?? 0;
}

function endOf(spans: readonly ScoredSpan[], i: number): number {
  return spans[i]?.end ?? 0;
}
