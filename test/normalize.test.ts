// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { normalizeForDetection, remapSpan } from '../src/normalize.js';
import { PLACEHOLDER_OPEN_ESCAPED, escapePlaceholders } from '../src/placeholder-escape.js';

describe('normalizeForDetection', () => {
  it('passes through ASCII unchanged, with an identity offset map', () => {
    const text = 'Plain ASCII text with john@example.com and SSN 123-45-6789.';
    const r = normalizeForDetection(text);
    expect(r.normalized).toBe(text);
    expect(r.normToOrig).toHaveLength(text.length + 1);
    for (let i = 0; i <= text.length; i++) {
      expect(r.normToOrig[i]).toBe(i);
    }
  });

  it('strips placeholder-escape PUA sentinels (U+E000 / U+E001)', () => {
    // Left in, the model tags the sentinel as a person and the user's
    // `{{...}}` template is corrupted on restore.
    const escaped = escapePlaceholders('{{name}}');
    const r = normalizeForDetection(escaped);
    expect(r.normalized).toBe('name}}');
    expect(remapSpan(0, 4, r.normToOrig)).toEqual([2, 6]);
  });

  it.each([
    ['a bare escape sentinel', `prefix${PLACEHOLDER_OPEN_ESCAPED}suffix`, 'prefixsuffix'],
    ['URL %XX escapes', 'My %53%53%4E is 123-45-6789', 'My SSN is 123-45-6789'],
    ['percent-encoded email anchors', 'john%40example%2Ecom', 'john@example.com'],
    ['percent-encoded + and - anchors', 'a%40b%2Bc%2Dd%2Ee', 'a@b+c-d.e'],
    ['HTML numeric entities for email anchors', 'user&#64;example&#46;com', 'user@example.com'],
    ['HTML numeric entities', '&#115;ecret &#x73;tring', 'secret string'],
    ['prose with sparse digits, left spaced', 'Mary J. Doe age 4 7', 'Mary J. Doe age 4 7'],
  ])('normalizes %s', (_what, text, normalized) => {
    expect(normalizeForDetection(text).normalized).toBe(normalized);
  });

  it.each([
    ['zero-width characters', 'john​@example.com', 'john@example.com'],
    ['Cyrillic homoglyphs', 'аdmin@еxample.com', 'admin@example.com'],
    ['a percent-encoded email', 'alice%40acme.com', 'alice@acme.com'],
    // The span must cover the first escape too, or `&#74;` (J) stays readable.
    ['a name whose first letters are entities', '&#74;&#111;hn Smith', 'John Smith'],
    ['a name whose first letters are %XX escapes', '%4A%6Fhn Smith', 'John Smith'],
    // `%25` decodes to `%`, which with the following `40` reads `%40`.
    ['a double %XX encoding', 'bob.jones%2540company.io', 'bob.jones@company.io'],
    ['a double entity encoding', 'bob.jones&#x26;#64;company.io', 'bob.jones@company.io'],
  ])('decodes %s and remaps the whole span to the whole source', (_what, text, normalized) => {
    const r = normalizeForDetection(text);
    expect(r.normalized).toBe(normalized);
    expect(remapSpan(0, r.normalized.length, r.normToOrig)).toEqual([0, text.length]);
  });

  it('remaps a span ending inside a run of escapes at the next escape', () => {
    const text = '&#74;&#111;&#104;&#110;';
    const r = normalizeForDetection(text);
    expect(r.normalized).toBe('John');
    expect(remapSpan(0, 2, r.normToOrig)).toEqual([0, text.indexOf('&#104;')]);
  });

  it('keeps offsets aligned after an entity that decodes to an astral code point', () => {
    const text = '&#x1F600; John';
    const r = normalizeForDetection(text);
    expect(r.normalized).toBe('\u{1F600} John');
    expect(r.normToOrig).toHaveLength(r.normalized.length + 1);
    const start = r.normalized.indexOf('John');
    expect(remapSpan(start, start + 4, r.normToOrig)).toEqual([text.indexOf('John'), text.length]);
  });

  it.each([
    ['a%252540b', 'a%252540b'],
    ['a%25%40b', 'a%25@b'],
    ['a%25 b', 'a%25 b'],
    ['a&#38; b', 'a&#38; b'],
  ])('stops after two rounds and leaves an escaped lone introducer: %s', (text, normalized) => {
    expect(normalizeForDetection(text).normalized).toBe(normalized);
  });

  it('despaces whitespace-obfuscated phone (≥4 digits gate)', () => {
    const r = normalizeForDetection('Call me at + 4 9 1 7 6 5 4 3 today');
    expect(r.normalized).toContain('+4917654');
  });

  it('1 MB cap returns identity passthrough', () => {
    const big = 'a'.repeat(1_500_000);
    const r = normalizeForDetection(big);
    expect(r.normalized).toBe(big);
    expect(r.normToOrig).toHaveLength(big.length + 1);
  });
});

describe('remapSpan', () => {
  it.each([
    ['maps identity for ASCII passthrough', 'hello world', 6, 11, [6, 11]],
    ['keeps the last character when end is the text length', 'abc', 0, 3, [0, 3]],
    ['clamps negative inputs to 0', 'abc', -5, 1, [0, 1]],
    // One past the last index: an explicit empty span, never an out-of-bounds read.
    ['clamps a start past the map to the last index', 'abc', 4, 4, [3, 3]],
  ])('%s', (_what, text, start, end, expected) => {
    const r = normalizeForDetection(text);
    expect(remapSpan(start, end, r.normToOrig)).toEqual(expected);
  });
});
