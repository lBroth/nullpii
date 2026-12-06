// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { type AdfNode, adfToText } from '../src/adf.js';

const p = (...content: AdfNode[]): AdfNode => ({ type: 'paragraph', content });
const t = (text: string): AdfNode => ({ type: 'text', text });

describe('adfToText', () => {
  it('gives one line per block and keeps hard breaks', () => {
    const doc: AdfNode = {
      type: 'doc',
      content: [p(t('Call '), t('Mario')), p(t('line one'), { type: 'hardBreak' }, t('line two'))],
    };
    expect(adfToText(doc)).toBe('Call Mario\nline one\nline two');
  });

  it('reads the words a node keeps in its attributes', () => {
    const doc: AdfNode = {
      type: 'doc',
      content: [
        p(t('ask '), { type: 'mention', attrs: { id: 'x', text: '@Anna Bianchi' } }, t(' see '), {
          type: 'inlineCard',
          attrs: { url: 'https://acme.io/u/42' },
        }),
      ],
    };
    expect(adfToText(doc)).toBe('ask @Anna Bianchi see https://acme.io/u/42');
  });

  it('reads lists, tables and code blocks', () => {
    const doc: AdfNode = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [p(t('a'))] },
            { type: 'listItem', content: [p(t('b'))] },
          ],
        },
        { type: 'codeBlock', content: [t('export TOKEN=abc')] },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [p(t('x'))] },
                { type: 'tableCell', content: [p(t('y'))] },
              ],
            },
          ],
        },
      ],
    };
    expect(adfToText(doc)).toBe('a\nb\nexport TOKEN=abc\nx\ny');
  });

  it('gives an empty string for a missing field', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText(undefined)).toBe('');
  });
});
