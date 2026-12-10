// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  addCounts,
  fieldFindings,
  labelName,
  maskText,
  maskWithFindings,
  placeholderCounts,
  placeholders,
  replaceSpansWithin,
} from '../src/findings.js';
import { KIND_NAMES } from '../src/settings.js';

const TEXT = 'Call Mario Rossi at mario@acme.io';

describe('stored findings', () => {
  const stored = fieldFindings(TEXT, [
    { label: 'private_email', start: 20, end: 33 },
    { label: 'private_person', start: 5, end: 16 },
  ]);

  it('keep no text, only labels and offsets', () => {
    expect(JSON.stringify(stored)).not.toContain('Mario');
    expect(JSON.stringify(stored)).not.toContain('acme');
  });

  it('mask the text they were found in', () => {
    expect(maskWithFindings(TEXT, stored)).toBe('Call [PERSON] at [EMAIL]');
  });

  it('do not apply once the text changed', () => {
    expect(maskWithFindings(`${TEXT}.`, stored)).toBeNull();
  });

  it('do not mask a field they hold only part of', () => {
    expect(maskWithFindings(TEXT, { ...stored, truncated: true })).toBeNull();
  });

  it('say when a field had more than they keep', () => {
    // The longest label at six-digit offsets: the largest a property gets.
    const many = Array.from({ length: 301 }, (_, i) => ({
      label: 'private_driver_license' as const,
      start: 100_000 + i,
      end: 900_000 + i,
    }));
    const kept = fieldFindings('x', many);
    expect(kept.findings).toHaveLength(300);
    expect(kept.truncated).toBe(true);
    expect(
      JSON.stringify({
        engine: '0.6.0',
        kinds: Object.keys(KIND_NAMES),
        scannedAt: new Date().toISOString(),
        fields: { summary: kept, description: kept },
      }).length,
    ).toBeLessThan(32_768);
  });

  it('name labels as a reader sees them', () => {
    expect(labelName('private_driver_license')).toBe('DRIVER_LICENSE');
    expect(labelName('secret')).toBe('SECRET');
  });
});

describe('placeholders', () => {
  it('merge overlapping findings, so no part of either stays readable', () => {
    const text = 'key sk-live-abcdef0123 end';
    const spans = placeholders([
      { label: 'secret', start: 4, end: 15 },
      { label: 'private_person', start: 10, end: 22 },
      { label: 'private_email', start: 0, end: 0 },
    ]);
    expect(spans).toEqual([{ start: 4, end: 22, with: '[SECRET]' }]);
    expect(
      maskText(text, [
        { label: 'secret', start: 4, end: 15 },
        { label: 'private_person', start: 10, end: 22 },
      ]),
    ).toBe('key [SECRET] end');
  });

  it('count by label name, and add up', () => {
    const counts = placeholderCounts(
      placeholders([
        { label: 'private_person', start: 0, end: 1 },
        { label: 'private_person', start: 2, end: 3 },
        { label: 'secret', start: 4, end: 5 },
      ]),
    );
    expect(counts).toEqual({ PERSON: 2, SECRET: 1 });
    expect(addCounts({ PERSON: 1, EMAIL: 1 }, counts)).toEqual({ PERSON: 3, EMAIL: 1, SECRET: 1 });
    expect(addCounts(undefined, counts)).toEqual(counts);
  });
});

describe('replaceSpansWithin', () => {
  const span = (start: number, end: number) => ({ start, end, with: '[PERSON]' });

  it('keeps a text that fits as it is, spans replaced', () => {
    expect(replaceSpansWithin('hi Al!', [span(3, 5)], 255)).toEqual({
      text: 'hi [PERSON]!',
      applied: [span(3, 5)],
    });
  });

  it('drops a placeholder that would not fit whole, and the rest after it', () => {
    expect(replaceSpansWithin('abcd Al tail', [span(5, 7)], 10)).toEqual({
      text: 'abcd ',
      applied: [],
    });
  });

  it('never cuts a character in two', () => {
    // An emoji is two UTF-16 units; the cut would fall between them.
    const out = replaceSpansWithin('abc\u{1F600}def', [], 4);
    expect(out.text).toBe('abc');
    const after = replaceSpansWithin('Al \u{1F600}x', [span(0, 2)], 10);
    expect(after.text).toBe('[PERSON] ');
  });
});
