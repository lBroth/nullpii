// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { DEFAULT_RECOGNIZERS, MAX_INPUT_CHARS } from '../src/defaults.js';
import { runRecognizers } from '../src/recognizers.js';

/** Repeated units that made unbounded quantifiers backtrack: separator
 * runs after a context keyword, local-part characters before an `@`,
 * and repeated PEM headers without an END line. */
const ADVERSARIAL_UNITS = [
  ' ',
  '.',
  '-',
  'a.',
  'a-',
  '%2',
  '1-',
  '1 ',
  'a ',
  '1.1.',
  // The lookbehinds of the userinfo, Basic and Bearer patterns.
  ':',
  'a://b:',
  'Basic ',
  'Bearer a1',
  'eyJ',
  // Base64 Docker configs wrapped at 76 and 64 characters.
  `eyJhdXRocyI6${'Q'.repeat(64)}\n`,
  `eyJhdXRocyI6${'Q'.repeat(52)}\n`,
  `${'Q'.repeat(76)}\n`,
  `eyJhdXRocyI6${'Q'.repeat(64)}\\n`,
  `    eyJhdXRocyI6${'Q'.repeat(64)}\n`,
  `\n    ${'Q'.repeat(76)}`,
  // The key words and separators of the field recognizers.
  'password',
  'password=',
  'password ',
  'password="\\',
  'password="\\"a',
  'a_',
  'token: ',
];
const SIZE = 100_000;
/** A quadratic pattern takes seconds at this size (certificate-context
 * took over 20 s at 10k characters); every linear one takes a few ms. */
const BUDGET_MS = 250;
/** The same at `MAX_INPUT_CHARS`, ten times the text: a quadratic pattern
 * would take minutes there, a linear one a few hundred ms on a shared CI
 * runner under coverage (250 ms was missed at 252 to 534 ms). */
const MAX_INPUT_BUDGET_MS = 2_000;

function timeMatch(pattern: RegExp, text: string): number {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
  );
  const t0 = performance.now();
  text.match(re);
  return performance.now() - t0;
}

describe('recognizer patterns run in linear time', () => {
  for (const unit of ADVERSARIAL_UNITS) {
    it(`every default recognizer on ${SIZE} characters of ${JSON.stringify(unit)}`, () => {
      const text = unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
      const slow = DEFAULT_RECOGNIZERS.map((r) => ({
        id: r.id,
        ms: timeMatch(r.pattern, text),
      })).filter((r) => r.ms > BUDGET_MS);
      expect(slow).toEqual([]);
    });
  }

  // At MAX_INPUT_CHARS, where a quadratic scan from each header takes
  // seconds; 100k characters took only ~20 ms even then. Headers are
  // built from parts so the source holds no PEM marker for the secret
  // scanner to flag.
  const begin = (label: string): string => `${'-'.repeat(5)}BEGIN ${label}${'-'.repeat(5)}`;
  for (const header of [
    `${begin('RSA PRIVATE KEY')}\n`,
    `${begin('PRIVATE KEY')}\n`,
    begin('PRIVATE KEY'),
    `${begin('PRIVATE KEY')}\n${'Q'.repeat(64)}\n`,
    `${begin('PGP PRIVATE KEY BLOCK')}\n`,
  ]) {
    it(`the PEM pattern on ${MAX_INPUT_CHARS} characters of ${JSON.stringify(header)}, no END line`, () => {
      const text = header
        .repeat(Math.ceil(MAX_INPUT_CHARS / header.length))
        .slice(0, MAX_INPUT_CHARS);
      const pem = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(pem).toBeDefined();
      if (pem) expect(timeMatch(pem.pattern, text)).toBeLessThan(MAX_INPUT_BUDGET_MS);
    });
  }
});

// The partial-PEM recognizer walks lines from each marker in a function
// (`pem-partial.ts`), so its time is the whole scan's, not the pattern's.
describe('the partial PEM walk runs in linear time', () => {
  const marker = (word: string, label: string): string =>
    `${'-'.repeat(5)}${word} ${label}${'-'.repeat(5)}`;
  const line = 'Q1'.repeat(32);
  const partial = DEFAULT_RECOGNIZERS.filter((r) => r.id === 'core:pem-private-key-partial');
  for (const [name, unit] of [
    ['headers', `${marker('BEGIN', 'PRIVATE KEY')}\n`],
    ['headers and lines', `${marker('BEGIN', 'PRIVATE KEY')}\n${line}\n`],
    ['headers, lines and short pieces', `${marker('BEGIN', 'PRIVATE KEY')}\n${line}\nQ1\n`],
    ['short pieces, lines and trailers', `Q1\n${line}\n${marker('END', 'PRIVATE KEY')}\n`],
    ['headers and spaced lines', `${marker('BEGIN', 'PRIVATE KEY')} ${line} `],
    ['headers and escaped lines', `${marker('BEGIN', 'PRIVATE KEY')}\\n${line}`],
    ['encryption headers', `${marker('BEGIN', 'RSA PRIVATE KEY')}\nProc-Type: 4,ENCRYPTED\n`],
    ['lines and trailers', `${line}\n${marker('END', 'PRIVATE KEY')}\n`],
    ['spaced lines and trailers', `${line} ${marker('END', 'PRIVATE KEY')} `],
    ['escaped lines and trailers', `${line}\\n${marker('END', 'PRIVATE KEY')}`],
    ['indented lines and trailers', `  ${line}\n  ${marker('END', 'PRIVATE KEY')}`],
    ['lines', `${line}\n`],
    ['spaced lines', `${line} `],
  ] as const) {
    it(`on ${MAX_INPUT_CHARS} characters of repeated ${name}`, () => {
      const text = unit.repeat(Math.ceil(MAX_INPUT_CHARS / unit.length)).slice(0, MAX_INPUT_CHARS);
      expect(partial).toHaveLength(1);
      const t0 = performance.now();
      runRecognizers(text, partial, []);
      expect(performance.now() - t0).toBeLessThan(MAX_INPUT_BUDGET_MS);
    });
  }
  it(`on one ${MAX_INPUT_CHARS}-character body between two markers`, () => {
    const body = `${line}\n`.repeat(Math.ceil(MAX_INPUT_CHARS / (line.length + 1)));
    const text = `${marker('BEGIN', 'PRIVATE KEY')}\n${body}${marker('END', 'EC PRIVATE KEY')}`;
    const t0 = performance.now();
    expect(runRecognizers(text, partial, [])).toHaveLength(2);
    expect(performance.now() - t0).toBeLessThan(MAX_INPUT_BUDGET_MS);
  });
});

// The field recognizers look back for the whole key and check the value
// in a function (`credential-fields.ts`), on every key word they match.
describe('the field recognizers run in linear time', () => {
  const fields = DEFAULT_RECOGNIZERS.filter(
    (r) =>
      r.id === 'core:password-field' ||
      r.id === 'core:token-field' ||
      r.id === 'core:symmetric-key-field',
  );
  for (const unit of [
    'password=hunter22 ',
    'password=password=',
    '--password ',
    'a_password: ',
    `${'a_'.repeat(40)}token: ${'Ab1'.repeat(80)} `,
    'token: Ab1/Ab1/Ab1/Ab1/Ab1 ',
    'secret: x.y.z.w.v.u.t.s.r.q ',
    `${'a_'.repeat(40)}key: ${'Ab1'.repeat(30)} `,
    'key=key=key=',
    '--key Ab1Ab1Ab1Ab1Ab1Ab1A ',
  ]) {
    it(`on ${MAX_INPUT_CHARS} characters of ${JSON.stringify(unit.slice(0, 40))}`, () => {
      const text = unit.repeat(Math.ceil(MAX_INPUT_CHARS / unit.length)).slice(0, MAX_INPUT_CHARS);
      expect(fields).toHaveLength(3);
      const t0 = performance.now();
      runRecognizers(text, fields, []);
      expect(performance.now() - t0).toBeLessThan(MAX_INPUT_BUDGET_MS);
    });
  }
});

// A text with a match every few characters gives hundreds of thousands
// of spans: they must be gathered without spreading them into one call,
// which overflows the stack.
describe('all default recognizers on a text full of matches', () => {
  for (const unit of ['a::', '::1 ']) {
    it(`on ${MAX_INPUT_CHARS} characters of ${JSON.stringify(unit)}`, () => {
      const text = unit.repeat(Math.ceil(MAX_INPUT_CHARS / unit.length)).slice(0, MAX_INPUT_CHARS);
      const t0 = performance.now();
      expect(() => runRecognizers(text, DEFAULT_RECOGNIZERS, [])).not.toThrow();
      expect(performance.now() - t0).toBeLessThan(MAX_INPUT_BUDGET_MS);
    });
  }
});

// The fast path (`matchAnchored`) runs a pattern at each place its
// literal prefix occurs: from there, a pattern that is not sticky scans
// on to the end of the text, quadratic when the prefix repeats.
describe('the literal-prefix fast path runs in linear time', () => {
  const jwts = DEFAULT_RECOGNIZERS.filter(
    (r) => r.id === 'core:jwt' || r.id === 'core:jwt-unsigned',
  );
  for (const unit of ['eyJ ', 'eyJ', 'eyJaaaaaaaa.eyJ ']) {
    it(`on ${MAX_INPUT_CHARS} characters of ${JSON.stringify(unit)}`, () => {
      const text = unit.repeat(Math.ceil(MAX_INPUT_CHARS / unit.length)).slice(0, MAX_INPUT_CHARS);
      expect(jwts).toHaveLength(2);
      const t0 = performance.now();
      runRecognizers(text, jwts, []);
      expect(performance.now() - t0).toBeLessThan(MAX_INPUT_BUDGET_MS);
    });
  }
});

describe('runRecognizers', () => {
  it('scans text longer than the sanitize() input cap (normalised text can grow)', () => {
    const text = `${'word '.repeat(220_000)}contact john.doe@acme-mail.io`;
    expect(text.length).toBeGreaterThan(1_000_000);
    const spans = runRecognizers(text, DEFAULT_RECOGNIZERS, []);
    expect(
      spans.some((s) => s.label === 'private_email' && s.text === 'john.doe@acme-mail.io'),
    ).toBe(true);
  });

  // Reserved documentation domains (example.com, RFC 6761) are never PII,
  // so the fixtures use other hosts.
  it('still matches valid emails after bounding the local and domain parts', () => {
    const text = 'Write to first_last-99%tag@mail-server.acme.io or a+b@sub.domain.co.uk.';
    const emails = runRecognizers(text, DEFAULT_RECOGNIZERS, [])
      .filter((s) => s.label === 'private_email')
      .map((s) => s.text);
    expect(emails).toEqual(['first_last-99%tag@mail-server.acme.io', 'a+b@sub.domain.co.uk']);
  });
});
