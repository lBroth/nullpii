// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { type AdfNode, type Replacement, adfToText, redactAdf } from '../src/adf.js';
import { placeholders, replaceSpans } from '../src/findings.js';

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

const doc = (...content: AdfNode[]): AdfNode => ({ type: 'doc', version: 1, content }) as AdfNode;
const bold = (text: string): AdfNode => ({ type: 'text', text, marks: [{ type: 'strong' }] });
const person = (start: number, end: number) =>
  placeholders([{ label: 'private_person', start, end }]);

/** The spans at `words` in the flat text of `d`, as `[PERSON]`. */
function spansOf(d: AdfNode, ...words: string[]): Replacement[] {
  const text = adfToText(d);
  return placeholders(
    words.map((w) => {
      const start = text.indexOf(w);
      if (start < 0) throw new Error(`no ${w}`);
      return { label: 'private_person' as const, start, end: start + w.length };
    }),
  );
}

describe('redactAdf', () => {
  it('replaces a span inside one text node', () => {
    const d = doc(p(t('Call Mario Rossi now')));
    const out = redactAdf(d, spansOf(d, 'Mario Rossi'));
    expect(out.doc).toEqual(doc(p(t('Call [PERSON] now'))));
    expect(out.applied).toHaveLength(1);
    expect(out.incomplete).toBe(false);
  });

  it('puts a span over several nodes in the first one, marks kept', () => {
    const d = doc(p(t('Call Mario '), bold('Rossi'), t(' now')));
    const out = redactAdf(d, spansOf(d, 'Mario Rossi'));
    // `Rossi` alone filled its node, which goes: ADF has no empty text.
    expect(out.doc).toEqual(doc(p(t('Call [PERSON]'), t(' now'))));
  });

  it('keeps the marks of a node it edits', () => {
    const d = doc(p(t('Call '), bold('Mario Rossi now')));
    expect(redactAdf(d, spansOf(d, 'Mario Rossi')).doc).toEqual(
      doc(p(t('Call '), bold('[PERSON] now'))),
    );
  });

  it('replaces several spans in one node', () => {
    const d = doc(p(t('Mario Rossi and Anna Bianchi met')));
    const out = redactAdf(d, spansOf(d, 'Mario Rossi', 'Anna Bianchi'));
    expect(out.doc).toEqual(doc(p(t('[PERSON] and [PERSON] met'))));
    expect(out.applied).toHaveLength(2);
  });

  it('keeps hard breaks and paragraph ends inside a span', () => {
    const d = doc(p(t('Mario'), { type: 'hardBreak' }, t('Rossi wrote')), p(t('Anna'), t(' too')));
    expect(adfToText(d)).toBe('Mario\nRossi wrote\nAnna too');
    // `Mario\nRossi` over a hard break, `wrote\nAnna` over a paragraph end.
    const out = redactAdf(d, [...person(0, 11), ...person(12, 22)]);
    expect(out.doc).toEqual(
      doc(p(t('[PERSON]'), { type: 'hardBreak' }, t(' [PERSON]')), p(t(' too'))),
    );
    expect(out.applied).toHaveLength(2);
    expect(out.incomplete).toBe(false);
  });

  // A span over a block end is kept whole, even when it takes the next block's first word
  // ("whsec_…\nRotate"): which side holds the value cannot be told here, and cutting one off
  // left values readable (below). Fixing the span itself belongs to the library's secret pass.
  it.each([
    [
      'a value after its label',
      [p(t('Password:')), p(t('hunter2 is the new one'))],
      'Password:\nhunter2',
      'hunter2',
    ],
    [
      'a token wrapped over two paragraphs',
      [p(t('Bearer eyJhbGciOi')), p(t('JIUzI1NiJ9 rotate'))],
      'eyJhbGciOi\nJIUzI1NiJ9',
      'JIUzI1NiJ9',
    ],
    [
      'a span that starts before the block end',
      [p(t('token ')), p(t('ghp_abcdef123 rotated'))],
      ' \nghp_abcdef123',
      'ghp_',
    ],
    [
      'a name over two table cells',
      [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [p(t('Mario'))] },
                { type: 'tableCell', content: [p(t('Rossi, Milan'))] },
              ],
            },
          ],
        },
      ],
      'Mario\nRossi',
      'Rossi',
    ],
  ])('leaves no part of a span over a block end readable: %s', (_, content, value, part) => {
    const d = doc(...(content as AdfNode[]));
    const text = adfToText(d);
    const start = text.indexOf(value);
    const out = redactAdf(d, [{ start, end: start + value.length, with: '[SECRET]' }]);
    expect(adfToText(out.doc)).not.toContain(part);
    expect(out.applied).toHaveLength(1);
  });

  it('gives the same text as masking the flat text, for spans in text nodes', () => {
    const d = doc(
      p(t('ring Mario '), bold('Rossi on +39 333'), t(' 123 4567')),
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('mail a@b.it'))] }] },
      { type: 'codeBlock', content: [t('TOKEN=abc123')] },
    );
    const spans = spansOf(d, 'Mario Rossi', '+39 333 123 4567', 'a@b.it', 'abc123');
    expect(adfToText(redactAdf(d, spans).doc)).toBe(replaceSpans(adfToText(d), spans));
  });

  it('leaves mentions, cards and emoji as they are, and says so', () => {
    const mention: AdfNode = { type: 'mention', attrs: { id: 'x', text: '@Mario Rossi' } };
    const card: AdfNode = { type: 'inlineCard', attrs: { url: 'https://acme.io/u/mario' } };
    const d = doc(p(t('ask '), mention, t(' at '), card));
    const out = redactAdf(d, spansOf(d, 'Mario Rossi'));
    expect(out.doc).toBe(d);
    expect(out.applied).toEqual([]);
    expect(out.incomplete).toBe(true);
  });

  it('edits the text part of a span that runs into a mention, and says the rest is left', () => {
    const mention: AdfNode = { type: 'mention', attrs: { id: 'x', text: '@Anna' } };
    const d = doc(p(t('Mario Rossi'), mention));
    const out = redactAdf(d, person(0, 14));
    expect(out.doc).toEqual(doc(p(t('[PERSON]'), mention)));
    expect(out.incomplete).toBe(true);
  });

  it('drops the link of a node it edits: the address may hold what it replaced', () => {
    const link = { type: 'link', attrs: { href: 'mailto:mario@acme.io' } };
    const d = doc(p({ type: 'text', text: 'mario@acme.io', marks: [link, { type: 'em' }] }));
    const out = redactAdf(d, spansOf(d, 'mario@acme.io'));
    expect(out.doc).toEqual(doc(p({ type: 'text', text: '[PERSON]', marks: [{ type: 'em' }] })));
    expect(JSON.stringify(out.doc)).not.toContain('mario');
  });

  it('returns the same document when there is nothing to replace', () => {
    const d = doc(p(t('nothing here')));
    const out = redactAdf(d, []);
    expect(out.doc).toBe(d);
    expect(out.applied).toEqual([]);
    expect(out.incomplete).toBe(false);
  });

  it('does not change the document it is given', () => {
    const d = doc(p(t('Call Mario Rossi')));
    const before = JSON.stringify(d);
    redactAdf(d, spansOf(d, 'Mario Rossi'));
    expect(JSON.stringify(d)).toBe(before);
  });

  it('drops a link from every node with the address of a redacted one', () => {
    const link = (href: string) => ({ type: 'link', attrs: { href } });
    const mail = link('mailto:mario@acme.io');
    const other = link('https://acme.io');
    const d = doc(
      p(
        { type: 'text', text: 'Mario', marks: [mail] },
        { type: 'text', text: ' Rossi', marks: [mail] },
      ),
      p(
        { type: 'text', text: 'write', marks: [mail] },
        { type: 'text', text: ' site', marks: [other] },
      ),
    );
    const out = redactAdf(d, spansOf(d, 'Mario'));
    expect(JSON.stringify(out.doc)).not.toContain('mario@acme.io');
    expect(out.doc).toEqual(
      doc(
        p(t('[PERSON]'), t(' Rossi')),
        p(t('write'), { type: 'text', text: ' site', marks: [other] }),
      ),
    );
  });
});

describe('text in attributes', () => {
  const expand = (title: string, ...content: AdfNode[]): AdfNode => ({
    type: 'expand',
    attrs: { title },
    content,
  });
  const image = (alt: string): AdfNode => ({
    type: 'mediaSingle',
    content: [{ type: 'media', attrs: { id: 'm1', type: 'file', collection: 'c', alt } }],
  });

  const withAttrs = doc(
    expand('Mario Rossi home address', p(t('details'))),
    image('Anna Bianchi ID card'),
  );

  it('reads an expand title and an image alt text, each on its own line', () => {
    expect(adfToText(withAttrs)).toBe('Mario Rossi home address\ndetails\nAnna Bianchi ID card');
  });

  it('redacts an expand title and an image alt text in place', () => {
    const out = redactAdf(withAttrs, spansOf(withAttrs, 'Mario Rossi', 'Anna Bianchi'));
    expect(out.doc).toEqual(
      doc(expand('[PERSON] home address', p(t('details'))), image('[PERSON] ID card')),
    );
    expect(out.incomplete).toBe(false);
  });

  it.each([
    ['as the day it shows, not epoch milliseconds', '1700000000000', 'on 2023-11-14'],
    ['out of range as nothing, without throwing', '1e20', 'on '],
  ])('reads a date %s', (_, timestamp, text) => {
    expect(adfToText(doc(p(t('on '), { type: 'date', attrs: { timestamp } })))).toBe(text);
  });

  it('reads and redacts the alt text of an inline file', () => {
    const file = (alt: string): AdfNode => ({
      type: 'mediaInline',
      attrs: { id: 'f1', type: 'file', collection: 'c', alt },
    });
    const d = doc(p(t('see '), file('Mario Rossi payslip.pdf')));
    expect(adfToText(d)).toBe('see Mario Rossi payslip.pdf');
    expect(redactAdf(d, spansOf(d, 'Mario Rossi')).doc).toEqual(
      doc(p(t('see '), file('[PERSON] payslip.pdf'))),
    );
  });
});
