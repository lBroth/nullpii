// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../src/adf.js';
import {
  MAX_ORIGINALS_BYTES,
  type OriginalsRecord,
  originalsText,
  withRecord,
} from '../src/originals.js';

vi.mock('@forge/kvs', () => ({ kvs: {} }));

const bytes = (records: unknown) => Buffer.byteLength(JSON.stringify({ records }), 'utf8');
const record = (at: string, summary: string): OriginalsRecord => ({ at, fields: { summary } });
const adf = (text: string): AdfNode => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('the originals kept for an issue', () => {
  it('add a redaction after the ones before it', () => {
    const list = withRecord([record('1', 'a')], record('2', 'b'));
    expect(list?.map((r) => r.at)).toEqual(['1', '2']);
  });

  it('drop the oldest redactions to stay under the secret size limit', () => {
    const big = 'x'.repeat(35 * 1024);
    let list: OriginalsRecord[] = [];
    for (const at of ['1', '2', '3', '4']) list = withRecord(list, record(at, big)) ?? [];
    expect(list.map((r) => r.at)).toEqual(['2', '3', '4']);
    expect(bytes(list)).toBeLessThanOrEqual(MAX_ORIGINALS_BYTES);
  });

  it('keep a description too large as ADF as plain text', () => {
    // Many small nodes: ADF several times the size of its text.
    const doc: AdfNode = {
      type: 'doc',
      content: Array.from({ length: 6000 }, () => ({
        type: 'paragraph',
        content: [{ type: 'text', text: 'abc', marks: [{ type: 'strong' }] }],
      })),
    };
    expect(bytes([{ at: '1', fields: { description: doc } }])).toBeGreaterThan(MAX_ORIGINALS_BYTES);
    const list = withRecord([], { at: '1', fields: { description: doc } });
    expect(typeof list?.[0]?.fields.description).toBe('string');
  });

  it('refuse a redaction whose originals cannot fit at all', () => {
    expect(withRecord([], record('1', 'é'.repeat(70 * 1024)))).toBeNull();
  });

  it('show every field as text', () => {
    expect(originalsText({ at: '1', fields: { summary: 's', description: adf('d') } })).toEqual({
      at: '1',
      fields: { summary: 's', description: 'd' },
    });
  });
});
