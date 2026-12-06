// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { fieldFindings, labelName, maskWithFindings } from '../src/findings.js';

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
