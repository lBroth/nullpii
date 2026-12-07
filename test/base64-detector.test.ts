// SPDX-License-Identifier: Apache-2.0

import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { detectBase64Pii } from '../src/base64-detector.js';

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

describe('detectBase64Pii', () => {
  it('tags a base64-wrapped email as private_email', () => {
    const blob = b64('user.123@gmail.com');
    const text = `(payload) ${blob}`;
    const spans = detectBase64Pii(text);
    expect(spans).toHaveLength(1);
    const s = spans[0];
    if (!s) throw new Error('no span');
    expect(s.label).toBe('private_email');
    expect(s.start).toBe('(payload) '.length);
    expect(s.end).toBe(text.length);
    // Above ML softmax, so cross-label dedupe keeps the decoded label.
    expect(s.score).toBeGreaterThan(0.999);
  });

  it.each([
    ['sk-ant-api03-aBcDeFgHiJkLmNoP01234567', 'secret'],
    ['order 4111111111111111 confirmed', 'account_number'],
    // Detected whatever the model found there: cross-label dedupe reconciles later.
    ['verylonguser@really-cool-domain.example.com', 'private_email'],
    // Cyrillic а and е: the decoded UTF-8 is transliterated before matching.
    ['\u0430dmin@\u0435xample.com', 'private_email'],
  ])('tags base64 of %j as %s', (plain, label) => {
    const blob = b64(plain);
    expect(blob.length).toBeGreaterThanOrEqual(24);
    const spans = detectBase64Pii(blob);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe(label);
  });

  it('skips base64 of innocuous text (no classified pattern)', () => {
    const blob = b64('just a friendly greeting message here');
    expect(detectBase64Pii(blob)).toEqual([]);
  });

  it('skips short base64-looking runs (length < 24)', () => {
    const text = 'hello YWJj world'; // YWJj = "abc"
    expect(detectBase64Pii(text)).toEqual([]);
  });

  it('skips runs whose length is not a multiple of 4', () => {
    const blob = b64('verylonguser@realdomain-example.com').replace(/=+$/, '');
    expect(blob.length).toBeGreaterThanOrEqual(24);
    expect(blob.length % 4).not.toBe(0);
    expect(detectBase64Pii(blob)).toEqual([]);
  });

  it('skips non-base64 text', () => {
    expect(detectBase64Pii('just a normal sentence about nothing')).toEqual([]);
  });

  it('detects multiple distinct base64 PII blobs in one input', () => {
    const e = b64('verylonguser@really-cool-domain.example.com');
    const s = b64('sk-ant-api03-aBcDeFgHiJkLmNoP01234567');
    const text = `email: ${e} | key: ${s}`;
    expect(e.length).toBeGreaterThanOrEqual(24);
    expect(s.length).toBeGreaterThanOrEqual(24);
    const spans = detectBase64Pii(text);
    expect(spans).toHaveLength(2);
    const labels = spans.map((sp) => sp.label).sort();
    expect(labels).toEqual(['private_email', 'secret']);
  });

  it('skips base64 that decodes to NUL and control bytes, unlike non-ASCII text', () => {
    const binary = Buffer.from([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
    ]);
    expect(detectBase64Pii(binary.toString('base64'))).toEqual([]);
  });

  it('returns [] for input larger than MAX_INPUT_CHARS even when PII is present', () => {
    const piiBlob = b64('user.123@gmail.com');
    const huge = ' '.repeat(1_100_000) + piiBlob;
    expect(huge.length).toBeGreaterThan(1_000_000);
    expect(detectBase64Pii(huge)).toEqual([]);
  });
});
