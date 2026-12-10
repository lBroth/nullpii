// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_WORDS_PER_CHUNK,
  DEFAULT_WORD_OVERLAP,
  dedupeOverlappingSpans,
  forEachWindow,
} from '../src/chunking.js';

/** The windows of a walk where the encoder keeps every word. */
async function uncutWindows(
  text: string,
  maxWords?: number,
  overlapWords?: number,
): Promise<Array<{ text: string; offset: number }>> {
  const windows: Array<{ text: string; offset: number }> = [];
  await forEachWindow(
    text,
    async (w) => {
      windows.push({ text: w.text, offset: w.offset });
      return w.wordCount;
    },
    maxWords,
    overlapWords,
  );
  return windows;
}

const LONG_TEXT = Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ');

describe('chunking', () => {
  it('returns single chunk when word count fits', async () => {
    expect(await uncutWindows('short text')).toEqual([{ text: 'short text', offset: 0 }]);
  });

  it('splits long text on word boundaries with overlap', async () => {
    const out = await uncutWindows(LONG_TEXT, 100, 20);
    expect(out.length).toBeGreaterThan(2);
    expect(out[0]?.offset).toBe(0);
    for (const chunk of out) {
      expect(chunk.text.charAt(0)).toMatch(/\S/);
    }
  });

  it('default constants leave headroom for the merged-LoRA ONNX cap', () => {
    expect(DEFAULT_MAX_WORDS_PER_CHUNK).toBe(140);
    expect(DEFAULT_WORD_OVERLAP).toBe(30);
  });

  it('preserves global offsets across chunks', async () => {
    for (const chunk of await uncutWindows(LONG_TEXT, 100, 20)) {
      expect(LONG_TEXT.slice(chunk.offset, chunk.offset + chunk.text.length)).toBe(chunk.text);
    }
  });
});

describe('dedupeOverlappingSpans', () => {
  it('keeps highest score across overlapping duplicates', () => {
    const spans = [
      { label: 'private_email', start: 0, end: 13, score: 0.8 },
      { label: 'private_email', start: 0, end: 13, score: 0.95 },
      { label: 'private_email', start: 0, end: 13, score: 0.7 },
    ];
    expect(dedupeOverlappingSpans(spans)).toEqual([
      { label: 'private_email', start: 0, end: 13, score: 0.95 },
    ]);
  });

  it('preserves non-overlapping spans', () => {
    const spans = [
      { label: 'private_email', start: 0, end: 13, score: 0.9 },
      { label: 'private_email', start: 100, end: 115, score: 0.8 },
    ];
    expect(dedupeOverlappingSpans(spans)).toHaveLength(2);
  });

  it('keeps spans with different labels at same offset', () => {
    const spans = [
      { label: 'private_person', start: 0, end: 10, score: 0.9 },
      { label: 'private_email', start: 0, end: 10, score: 0.8 },
    ];
    expect(dedupeOverlappingSpans(spans)).toHaveLength(2);
  });

  it('grows the kept span to absorb a partial duplicate, so no character is dropped', () => {
    const spans = [
      { label: 'private_person', start: 0, end: 10, score: 0.9 },
      { label: 'private_person', start: 2, end: 14, score: 0.6 },
    ];
    expect(dedupeOverlappingSpans(spans)).toEqual([
      { label: 'private_person', start: 0, end: 14, score: 0.9 },
    ]);
  });

  it('absorbs a cross-label duplicate under the higher-scoring label', () => {
    const spans = [
      { label: 'private_address', start: 5, end: 20, score: 0.7 },
      { label: 'private_person', start: 0, end: 15, score: 0.8 },
    ];
    expect(dedupeOverlappingSpans(spans, 0.5, { acrossLabels: true })).toEqual([
      { label: 'private_person', start: 0, end: 20, score: 0.8 },
    ]);
  });

  it('returns empty for empty input', () => {
    expect(dedupeOverlappingSpans([])).toEqual([]);
  });

  it('sorts output by start offset', () => {
    const spans = [
      { label: 'private_email', start: 100, end: 115, score: 0.7 },
      { label: 'private_email', start: 0, end: 13, score: 0.9 },
    ];
    const out = dedupeOverlappingSpans(spans);
    expect(out.map((s) => s.start)).toEqual([0, 100]);
  });
});
