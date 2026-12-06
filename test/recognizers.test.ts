// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { runRecognizers } from '../src/recognizers.js';
import type { PiiSpan, Recognizer } from '../src/types/index.js';

const awsKey: Recognizer = {
  id: 'aws-access-key',
  pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  label: 'secret',
  confidence: 0.99,
};

const luhnCard: Recognizer = {
  id: 'credit-card',
  pattern: /\b\d{16}\b/g,
  label: 'account_number',
  confidence: 0.95,
  validate: (m) => luhn(m),
};

function luhn(num: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let n = Number(num[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

describe('runRecognizers', () => {
  it('finds matches and tags them with the recognizer label', () => {
    const text = 'leak: AKIAIOSFODNN7EXAMPLE rotate now';
    const spans = runRecognizers(text, [awsKey], []);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe('secret');
    expect(spans[0]?.text).toBe('AKIAIOSFODNN7EXAMPLE');
  });

  it('high-confidence recognizers (≥0.9) emit even when overlapping ML output', () => {
    // ML mislabels (e.g., narrative adapter classifies an AWS key as
    // `account_number`); the regex's `secret` label at 0.99 must still
    // be emitted so cross-label dedupe in `nullpii.ts` can pick the
    // correct label.
    const text = 'AKIAIOSFODNN7EXAMPLE';
    const existing: PiiSpan[] = [
      { label: 'account_number', start: 0, end: 20, score: 0.6, text: 'AKIAIOSFODNN7EXAMPLE' },
    ];
    const spans = runRecognizers(text, [awsKey], existing);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe('secret');
  });

  it('low-confidence recognizers still defer to ML on overlap', () => {
    const text = 'foo bar baz';
    const lowConf: Recognizer = {
      id: 'noise',
      pattern: /bar/g,
      label: 'private_person',
      confidence: 0.5,
    };
    const existing: PiiSpan[] = [
      { label: 'private_person', start: 4, end: 7, score: 0.8, text: 'bar' },
    ];
    expect(runRecognizers(text, [lowConf], existing)).toHaveLength(0);
  });

  it('honours validate() — Luhn rejects an invalid 16-digit string', () => {
    const text = 'card 1234567812345678 charged';
    expect(luhn('1234567812345678')).toBe(false);
    expect(runRecognizers(text, [luhnCard], [])).toHaveLength(0);
  });

  it('honours validate() — Luhn accepts a valid 16-digit string', () => {
    const text = 'card 4242424242424242 charged';
    expect(luhn('4242424242424242')).toBe(true);
    const spans = runRecognizers(text, [luhnCard], []);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe('account_number');
  });

  it('finds multiple non-overlapping matches in one pass', () => {
    const text = 'AKIAIOSFODNN7EXAMPLE and AKIAIOSFODNN7EXAMPLB rotate';
    const spans = runRecognizers(text, [awsKey], []);
    expect(spans).toHaveLength(2);
  });

  it('auto-adds the global flag if missing', () => {
    const reco: Recognizer = { id: 'x', pattern: /foo/, label: 'secret', confidence: 0.5 };
    const spans = runRecognizers('foo foo foo', [reco], []);
    expect(spans).toHaveLength(3);
  });

  // Validator-passing matches emit a score above plausible ML softmax
  // (~0.99998 for GLiNER) so cross-label IoU dedupe in nullpii.ts picks
  // the recognizer's label, not an ML mislabel (e.g. spaced IBAN tagged
  // `private_address`).
  it('boosts emitted score above ML softmax for validator-passing matches', () => {
    const validatedReco: Recognizer = {
      id: 'validated',
      pattern: /\b1234\b/g,
      label: 'account_number',
      confidence: 0.95,
      validate: () => true,
    };
    const spans = runRecognizers('seq 1234 end', [validatedReco], []);
    expect(spans).toHaveLength(1);
    const s = spans[0];
    expect(s?.score).toBeGreaterThan(0.9999);
    expect(s?.score).toBeGreaterThan(validatedReco.confidence);
  });

  it('leaves emitted score at recognizer.confidence when no validator set', () => {
    const unvalidatedReco: Recognizer = {
      id: 'plain',
      pattern: /\b1234\b/g,
      label: 'account_number',
      confidence: 0.95,
    };
    const spans = runRecognizers('seq 1234 end', [unvalidatedReco], []);
    expect(spans[0]?.score).toBe(0.95);
  });

  // Fast-path (indexOf prefix scan) must emit the same span set as the
  // pure-regex slow path across DEFAULT_RECOGNIZERS.
  it('fast-path and slow-path produce identical spans across DEFAULT_RECOGNIZERS', async () => {
    const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
    // Curated corpus exercising both anchored prefixes and structural
    // patterns; mix in negatives + noise to flush boundary handling.
    const corpus = [
      'leak: AKIAIOSFODNN7EXAMPLE rotate now',
      'token: ghp_AbCdEfGhIjKlMnOpQrStUvWxYz1234567890',
      `sk-ant-api03-${'a'.repeat(93)}AA in note`,
      'STRIPE=sk_live_aBcDeFgHiJkLmNoPqRsTuVwX trailing',
      'google api AIzaSyA0123456789ABCDEFGHIJklmnoPQRSTUV0',
      'slack xoxb-1234567890-abcdefghijklmn',
      'gitlab glpat-abcdefghij1234567890',
      'npm token npm_abcdefghijklmnopqrstuvwxyz0123456789',
      'huggingface hf_abcdefghijklmnopqrstuvwxyz01234567ZZ',
      'IBAN GB29 NWBK 6016 1331 9268 19 ok',
      'visa 4242 4242 4242 4242 charged',
      'IPv4 8.8.8.8 reachable',
      'private 10.0.0.1 (RFC1918) and 224.0.0.1 (multicast)',
      'email john@acme.io and 12345 67890 noise',
      'no PII here just words and numbers 99999999',
      // boundary stress: prefix appears mid-word (should NOT trigger)
      'mid-word XAKIAIOSFODNN7EXAMPLE',
      // adjacent placeholders
      'AKIAIOSFODNN7EXAMPLE and AKIAIOSFODNN7EXAMPLB rotate',
    ].join('\n\n');

    // Slow-path reference: run each recognizer independently.
    const referenceSpans: PiiSpan[] = [];
    for (const r of DEFAULT_RECOGNIZERS) {
      referenceSpans.push(...runRecognizers(corpus, [r], []));
    }

    // Fast + slow combined (current implementation):
    const actualSpans = runRecognizers(corpus, DEFAULT_RECOGNIZERS, []);

    // Sort by (start, end, label) for stable comparison.
    const sort = (arr: PiiSpan[]) =>
      [...arr].sort(
        (a, b) =>
          a.start - b.start || a.end - b.end || a.label.localeCompare(b.label) || a.score - b.score,
      );
    expect(sort(actualSpans)).toEqual(sort(referenceSpans));
  });

  // F-28 regression. MAC addresses used to ride on the `private_ip` label
  // even though they identify hardware, not network endpoints. The
  // dedicated `private_mac` label keeps grouping accurate for consumers
  // that bucket spans by label.
  it('emits the core:mac recognizer span with the private_mac label', async () => {
    const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
    const mac = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:mac');
    expect(mac).toBeDefined();
    expect(mac?.label).toBe('private_mac');
    const spans = runRecognizers('mac 01:23:45:67:89:ab end', mac ? [mac] : [], []);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.label).toBe('private_mac');
  });

  it('catches an omocodic or lowercase codice fiscale, not a camelCase identifier', async () => {
    const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
    const cf = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:cf-italy');
    expect(cf).toBeDefined();
    const run = (text: string) => runRecognizers(text, cf ? [cf] : [], []);
    expect(run('codice fiscale RSSMRA85T10A56NH, grazie')).toHaveLength(1);
    expect(run('cf: rssmra85t10a562s')).toHaveLength(1);
    expect(run('const RssMra85T10a562S = 1')).toHaveLength(0);
  });

  it('catches a Partita IVA after its keyword or with the IT prefix, never bare digits', async () => {
    const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
    const piva = DEFAULT_RECOGNIZERS.filter((r) => r.id.startsWith('core:piva-italy'));
    expect(piva).toHaveLength(2);
    const run = (text: string) => runRecognizers(text, piva, []);
    for (const text of [
      'P.IVA 12345670017',
      'Partita IVA: 07654320881',
      'p. iva n° 12345670017',
      'VAT number IT 07654320881',
      'fattura a IT12345670017 entro marzo',
    ]) {
      const spans = run(text);
      expect(spans.length).toBeGreaterThanOrEqual(1);
      expect(spans.every((s) => s.label === 'account_number')).toBe(true);
    }
    expect(run('order 12345670017 shipped')).toHaveLength(0);
    expect(run('P.IVA 12345670018')).toHaveLength(0);
  });

  describe('credential recognizers (cloud / payments / chat)', () => {
    it('catches an AWS secret access key only when canonically hinted', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:aws-secret-key-hinted');
      expect(r).toBeDefined();
      const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
      const hinted = `config: aws_secret_access_key=${key} done`;
      const unhinted = `random base64 ${key} no anchor`;
      expect(runRecognizers(hinted, r ? [r] : [], []).length).toBeGreaterThanOrEqual(1);
      expect(runRecognizers(unhinted, r ? [r] : [], []).length).toBe(0);
    });

    it('catches an Azure storage AccountKey fragment', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:azure-connection-string');
      expect(r).toBeDefined();
      const conn =
        'DefaultEndpointsProtocol=https;AccountName=foo;AccountKey=' +
        'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN12==;EndpointSuffix=core.windows.net';
      const spans = runRecognizers(conn, r ? [r] : [], []);
      expect(spans).toHaveLength(1);
      expect(spans[0]?.label).toBe('secret');
    });

    it('catches a Stripe live secret key, ignores a test key', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:stripe-live-key');
      expect(r).toBeDefined();
      const live = 'sk_live_aBcDeFgHiJkLmNoPqRsTuVwXyZ';
      const test = 'sk_test_aBcDeFgHiJkLmNoPqRsTuVwXyZ';
      expect(runRecognizers(`KEY=${live} ok`, r ? [r] : [], [])).toHaveLength(1);
      expect(runRecognizers(`KEY=${test} ok`, r ? [r] : [], [])).toHaveLength(0);
    });

    // Markers and blocks are built from parts so the source never holds a
    // PEM marker (the secret scanner would flag it); the body is a fixed fake.
    const pemMarker = (word: 'BEGIN' | 'END', label: string): string =>
      `${'-'.repeat(5)}${word} ${label}${'-'.repeat(5)}`;
    const pemBlock = (label: string, footLabel = label): string =>
      [
        pemMarker('BEGIN', label),
        'Q'.repeat(64),
        'Q'.repeat(64),
        'QQQQ==',
        pemMarker('END', footLabel),
      ].join('\n');

    it('catches a PEM private key block whatever its key type', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(r).toBeDefined();
      for (const label of [
        'PRIVATE KEY',
        'ENCRYPTED PRIVATE KEY',
        'RSA PRIVATE KEY',
        'DSA PRIVATE KEY',
        'EC PRIVATE KEY',
        'OPENSSH PRIVATE KEY',
        'PGP PRIVATE KEY',
        'PGP PRIVATE KEY BLOCK',
        'TSS2 PRIVATE KEY',
      ]) {
        const block = pemBlock(label);
        const spans = runRecognizers(`key:\n${block}\nend`, r ? [r] : [], []);
        expect(
          spans.map((s) => [s.label, s.text]),
          label,
        ).toEqual([['secret', block]]);
      }
    });

    it('leaves a PEM header alone when its END line does not match', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(r).toBeDefined();
      for (const [head, foot] of [
        ['PRIVATE KEY', 'RSA PRIVATE KEY'],
        ['RSA PRIVATE KEY', 'PRIVATE KEY'],
        ['PRIVATE KEY', 'PUBLIC KEY'],
        ['PUBLIC KEY', 'PUBLIC KEY'],
        ['CERTIFICATE', 'CERTIFICATE'],
      ] satisfies [string, string][]) {
        const text = pemBlock(head, foot);
        expect(runRecognizers(text, r ? [r] : [], []), `${head} / ${foot}`).toHaveLength(0);
      }
    });

    it('matches each PEM block on its own, never the text between two', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(r).toBeDefined();
      const first = pemBlock('PRIVATE KEY');
      const second = pemBlock('PRIVATE KEY');
      const text = `${first}\nthen mail bob@acme-mail.io the second:\n${second}`;
      const spans = runRecognizers(text, r ? [r] : [], []);
      expect(spans.map((s) => [s.start, s.text])).toEqual([
        [0, first],
        [text.length - second.length, second],
      ]);
    });

    it('a truncated PEM header takes no later block or text with it', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(r).toBeDefined();
      const block = pemBlock('PRIVATE KEY');
      const text = `${pemMarker('BEGIN', 'PRIVATE KEY')}\n${'Q'.repeat(40)}\n\nsorry, cut. Again:\n${block}`;
      const spans = runRecognizers(text, r ? [r] : [], []);
      expect(spans.map((s) => [s.start, s.text])).toEqual([[text.length - block.length, block]]);
    });

    it('leaves text that only names the PEM markers readable', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:pem-private-key');
      expect(r).toBeDefined();
      const head = pemMarker('BEGIN', 'PRIVATE KEY');
      const foot = pemMarker('END', 'PRIVATE KEY');
      for (const text of [
        `Paste the key between ${head} and ${foot} lines.`,
        `const HEAD = "${head}";\nconst user = "alice";\nconst FOOT = "${foot}";`,
      ]) {
        expect(runRecognizers(text, r ? [r] : [], []), text).toHaveLength(0);
      }
    });

    // A partial block: a fake 64-character body line with digits, built
    // like the markers above.
    const pemLine = 'Q1'.repeat(32);
    const partial = async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:pem-private-key-partial');
      expect(r).toBeDefined();
      return (text: string) => runRecognizers(text, r ? [r] : [], []).map((s) => s.text);
    };

    it('catches a PEM header and the body lines after it when the trailer is cut off', async () => {
      const run = await partial();
      const head = pemMarker('BEGIN', 'RSA PRIVATE KEY');
      for (const sep of ['\n', '\r\n', '\\n', ' ']) {
        const block = [head, pemLine, pemLine, pemLine.slice(0, 20)].join(sep);
        expect(run(`key = "${block}`), JSON.stringify(sep)).toEqual([block]);
      }
      // A short last line counts only when its padding ends the body.
      const padded = [head, pemLine, 'QQ=='].join('\n');
      expect(run(`${padded}\nnext`)).toEqual([padded]);
      const heredoc = [head, pemLine, pemLine].join('\n');
      expect(run(`cat > id <<EOF\n${heredoc}\nEOF\nchmod 600 id\n`)).toEqual([heredoc]);
    });

    it('catches PEM body lines and the trailer when the header is cut off', async () => {
      const run = await partial();
      const foot = pemMarker('END', 'PRIVATE KEY');
      for (const sep of ['\n', '\r\n', '\\n', ' ']) {
        const block = [pemLine.slice(30), pemLine, 'QQQ', foot].join(sep);
        expect(run(`${block}${sep}tail`), JSON.stringify(sep)).toEqual([block]);
      }
      // The first visible line can follow other text on its line.
      const block = [pemLine, pemLine, foot].join('\n');
      expect(run(`  "private_key": "${block}`)).toEqual([block]);
    });

    it('masks the short piece of a line where the text cuts a PEM block off', async () => {
      const run = await partial();
      const head = pemMarker('BEGIN', 'PRIVATE KEY');
      const foot = pemMarker('END', 'PRIVATE KEY');
      // Trailer cut off: the last piece ends the text, the string or the
      // indented block holding the key.
      for (const piece of ['Q1w', 'QQQQQQQQQQQQQqQ', 'a+b/9', 'aBc', 'Ab3dE']) {
        const block = [head, pemLine, pemLine, piece].join('\n');
        expect(run(block), piece).toEqual([block]);
      }
      // A final newline still ends the text.
      for (const end of ['\n', '\r\n', '\n  \n']) {
        const block = [head, pemLine, 'Ab3'].join('\n');
        expect(run(`${block}${end}`), JSON.stringify(end)).toEqual([block]);
        const tail = ['Ab3', pemLine, foot].join('\n');
        expect(run(`${end}${tail}`), JSON.stringify(end)).toEqual([tail]);
      }
      const escaped = [head, pemLine, 'Q1w'].join('\\n');
      expect(run(`{"key": "${escaped}"}`)).toEqual([escaped]);
      // A literal line break before the closing quote still ends the string.
      for (const lineBreak of ['\\n', '\\r\\n']) {
        expect(run(`{"key": "${escaped}${lineBreak}"}`), lineBreak).toEqual([escaped]);
      }
      const yamlEnd = [`  ${head}`, `  ${pemLine}`, '  Ab1/c'].join('\n');
      expect(run(`key: |\n${yamlEnd}\nnext: x`)).toEqual([yamlEnd.trimStart()]);
      // Header cut off: the first piece starts the text, the string or the
      // indented block holding the key.
      for (const piece of ['w9X', 'qQQQQQQQQQQQQQQ', '+b/']) {
        const block = [piece, pemLine, foot].join('\n');
        expect(run(block), piece).toEqual([block]);
      }
      const indented = ['  Ab1', `  ${pemLine}`, `  ${foot}`].join('\n');
      expect(run(`key: |\n${indented}`)).toEqual([indented.trimStart()]);
      const atEdge = ['  bCd', `  ${pemLine}`, `  ${foot}`].join('\n');
      expect(run(atEdge)).toEqual([atEdge.trimStart()]);
    });

    it('leaves a short line or word next to a cut-off PEM block readable', async () => {
      const run = await partial();
      const head = pemMarker('BEGIN', 'PRIVATE KEY');
      const foot = pemMarker('END', 'PRIVATE KEY');
      const body = [head, pemLine, pemLine].join('\n');
      expect(run(`${body}\nEOF\nls`)).toEqual([body]);
      expect(run(`cat > k <<EOF2\n${body}\nEOF2\nls`)).toEqual([body]);
      expect(run(`${body}\n2024-01-01 10:00 next`)).toEqual([body]);
      // A piece followed by other lines is not told from text: left in clear.
      expect(run(`${body}\nAb1/cd\n[log truncated]`)).toEqual([body]);
      const flat = [head, pemLine, pemLine].join(' ');
      expect(run(`${flat} v2 is the key`)).toEqual([flat]);
      // Nor a word on the line of a flattened key, at the edge of the text too.
      for (const word of ['ok', 'v2', 'ok\n']) {
        expect(run(`${flat} ${word}`), word).toEqual([flat]);
      }
      const flatTail = [pemLine, pemLine, foot].join(' ');
      expect(run(`ok ${flatTail}`)).toEqual([flatTail]);
      expect(run(`${[head, pemLine, 'Ab3', foot].join(' ')}`).length).toBe(0);
      const tail = [pemLine, foot].join('\n');
      expect(run(`Build OK\nDone\n${tail}`)).toEqual([tail]);
      expect(run(`ls -la\nv2\n${tail}`)).toEqual([tail]);
      // At the edge of the text, a word of one case or a capitalised one
      // is text too.
      for (const word of ['done', 'Yes', 'Next', 'The']) {
        expect(run(`${word}\n${tail}`), word).toEqual([tail]);
        expect(run(`${body}\n${word}`), word).toEqual([body]);
      }
      // A version tag, or a piece of one or two characters, is text there too.
      for (const word of ['v2', 'v1.2', 'V10', '12', 'ok']) {
        expect(run(`${word}\n${tail}`), word).toEqual([tail]);
      }
      expect(run(`${body}\ndone\n`)).toEqual([body]);
      expect(run(`${body}\nEOF`)).toEqual([body]);
      expect(run(`at 10:00:01\n${tail}`)).toEqual([tail]);
    });

    it('walks an indented block, its encryption headers and an armor blank line', async () => {
      const run = await partial();
      const encrypted = [
        pemMarker('BEGIN', 'RSA PRIVATE KEY'),
        'Proc-Type: 4,ENCRYPTED',
        'DEK-Info: AES-128-CBC,00112233445566778899AABBCCDDEEFF',
        '',
        pemLine,
        pemLine,
      ];
      const yaml = encrypted.map((l) => (l === '' ? l : `    ${l}`)).join('\n');
      const text = `tls:\n  key: |\n${yaml}\n  cert: ${pemLine}\n`;
      expect(run(text)).toEqual([yaml.trimStart()]);
      const armor = [pemMarker('BEGIN', 'PGP PRIVATE KEY BLOCK'), '', pemLine, pemLine].join('\n');
      expect(run(armor)).toEqual([armor]);
    });

    it('leaves a whole PEM block to the full-block recognizer', async () => {
      const run = await partial();
      for (const sep of ['\n', '\\n', ' ']) {
        const block = [
          pemMarker('BEGIN', 'EC PRIVATE KEY'),
          pemLine,
          'QQ==',
          pemMarker('END', 'EC PRIVATE KEY'),
        ].join(sep);
        expect(run(`k: ${block}`), JSON.stringify(sep)).toEqual([]);
      }
    });

    it('leaves PEM markers with no key material after or before them readable', async () => {
      const run = await partial();
      const head = pemMarker('BEGIN', 'PRIVATE KEY');
      const foot = pemMarker('END', 'PRIVATE KEY');
      for (const text of [
        `Paste the key between ${head} and ${foot} lines.`,
        `${head}\n...\n${foot}`,
        `const pem = \`${head}\n\${body}\n${foot}\`;`,
        `The file ends with internationalization ${foot}`,
        `${head}\nQQQQQQQQQQQQQQQQQQQQQQQQ\n`,
        `${pemMarker('BEGIN', 'CERTIFICATE')}\n${pemLine}\n${pemLine}`,
      ]) {
        expect(run(text), text).toEqual([]);
      }
    });

    it('catches a Slack token (xoxa / xoxb / xoxp / xoxr / xoxs)', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((r) => r.id === 'core:slack-token');
      expect(r).toBeDefined();
      const corpus = 'bot xoxb-1234567890-abcdefghijklmn user xoxp-1234567890-abcdef';
      const spans = runRecognizers(corpus, r ? [r] : [], []);
      expect(spans.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('credentials in HTTP headers and URLs', () => {
    // Fake values, built from parts so the source holds no credential
    // for the secret scanner to flag.
    const password = ['hunter', '2-', 'Fake9'].join('');
    const token = ['fakeTok', '0123456789', 'abcdefXYZ'].join('');
    const only = async (id: string) => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === id);
      expect(r).toBeDefined();
      return (text: string) => runRecognizers(text, r ? [r] : [], []).map((s) => s.text);
    };

    it('masks only the password of a URL userinfo, whatever the scheme', async () => {
      const run = await only('core:url-userinfo-password');
      for (const url of [
        `postgres://app:${password}@db.example:5432/app`,
        `nats-route://route:${password}@nats.example:6222`,
        `redis://:${password}@cache.example:6379/0`,
        `https://deploy:${password}@git.example/org/repo.git`,
      ]) {
        expect(run(`DATABASE_URL=${url} # prod`), url).toEqual([password]);
      }
    });

    it('masks a userinfo password that only starts like a placeholder', async () => {
      const run = await only('core:url-userinfo-password');
      for (const value of ['mydog1990x', 'Theodore1987', 'some1-pass2x', 'mymonkey', 'TheBypass']) {
        expect(run(`postgres://app:${value}@db.example/app`), value).toEqual([value]);
      }
    });

    it('masks a userinfo password up to the last @ before the host', async () => {
      const run = await only('core:url-userinfo-password');
      const withAt = ['p', '@', 'ssw0rd-Fake9'].join('');
      const twoAts = ['ab', '@', 'cd#ef', '@', 'gh1'].join('');
      expect(run(`postgres://app:${withAt}@db.internal/x`)).toEqual([withAt]);
      expect(run(`amqp://bus:${twoAts}@mq.example:5672`)).toEqual([twoAts]);
      expect(run(`redis://:${withAt}@cache.example?mail=ops@team.example`)).toEqual([withAt]);
      expect(run(`ftp://app:${password}@files.example/inbox@2024`)).toEqual([password]);
      // An @ then a host and a : ends the userinfo there: the first @ does, as before.
      expect(run('amqp://bus:ab@cd:ef@gh1@mq.example')).toEqual(['ab']);
      const pw = ['Xy9Kq2', 'Lm'].join('');
      expect(run(`git+ssh://u:${pw}@host:repo@v1.2`)).toEqual([pw]);
      // When the password read is no literal, the one up to the first @ is.
      expect(run(`pg://u:${pw}@your_password_here@db.example/x`)).toEqual([pw]);
      // A user name may hold # or ?, as before.
      for (const user of ['user#1', 'us?er']) {
        expect(run(`ftp://${user}:${pw}@host.example/x`), user).toEqual([pw]);
      }
      // Markup or a pipe after the host ends the authority.
      const at = ['Pa', '@', 'ss'].join('');
      for (const text of [
        `[db](pg://u:${at}@db.example.com)`,
        `(pg://u:${at}@db.example.com)`,
        `pg://u:${at}@db.example.com|grep x`,
        `pg://u:${at}@db.example.com&next`,
      ]) {
        expect(run(text), text).toEqual([at]);
      }
      // Never across a blank, real or escaped.
      expect(run(`postgres://u:${pw}@db\tother@x.example`)).toEqual([pw]);
      expect(run(`postgres://u:${pw}@db\\tother@x.example`)).toEqual([pw]);
    });

    it('masks a userinfo password with an unencoded # or ?, and no query after a host', async () => {
      const run = await only('core:url-userinfo-password');
      const hash = ['Tr0ub', '4dor#', '3Fake'].join('');
      const question = ['abc', '?', '123xyz'].join('');
      const both = ['S3cr', '#t?', 'Pw'].join('');
      expect(run(`DATABASE_URL=postgres://u:${hash}@db/app`)).toEqual([hash]);
      expect(run(`mysql://root:${question}@localhost/db`)).toEqual([question]);
      expect(run(`redis://:${both}@cache:6379`)).toEqual([both]);
      expect(run(`postgres://u:${hash}@db.example?to=ops@team.example`)).toEqual([hash]);
      const amp = ['p', '@', 'ss#word9'].join('');
      expect(run(`postgres://u:${amp}@db.example/x`)).toEqual([amp]);
      for (const url of [
        'https://host.example/p?email=a@b.example',
        'https://user@host.example?x=y:z@w.example',
      ]) {
        expect(run(url), url).toEqual([]);
      }
      // A port then a query reads as a password, as before 0.6.0: digits then
      // `?` cannot be told from one (`app:12345?a=Hunter2@db`).
      expect(run('https://host.example:8080?email=a@b.example')).toEqual(['8080?email=a']);
      for (const pw of [
        ['12345', '?a=Hunter2'],
        ['2024', '?Spring!'],
        ['123', '#Abc'],
        ['12345', '?xyzXYZ'],
        ['8443', '#frag'],
      ].map((parts) => parts.join(''))) {
        expect(run(`postgres://app:${pw}@db.example/app`), pw).toEqual([pw]);
      }
    });

    it('ends a userinfo password at a host and what ends an authority, however far the text runs', async () => {
      const run = await only('core:url-userinfo-password');
      const pw = ['s3cret', 'Pw9'].join('');
      expect(run(`redis://:${pw}@cache:6379,${'a'.repeat(260)}`)).toEqual([pw]);
      const env = `REDIS=redis://:${pw}@cache:6379${'\\nKEY_AAAA=valuevaluevalue'.repeat(14)}\\nEND`;
      expect(run(env)).toEqual([pw]);
      expect(run(`postgres://u:${pw}@db,user=bob@corp.example end`)).toEqual([pw]);
      expect(run(`"env":"DB=postgres://u:${pw}@db\\nADMIN=ops@corp.example\\nX=1"`)).toEqual([pw]);
      expect(run(`postgres://u:${pw}@host.example?to=a@b.example`)).toEqual([pw]);
      expect(run(`postgres://u:${pw}@[::1]:5432/app`)).toEqual([pw]);
      // With no host after any @ in reach, the first @ ends it, as before.
      const comma = ['p,ss', 'Word9'].join('');
      expect(run(`postgres://u:${comma}@db`)).toEqual([comma]);
      // With no host after an @ in reach, the reading before 0.6.0 applies,
      // escaped line breaks included: a password may hold a literal \n.
      expect(run(`postgres://u:${pw}\\nX=a@b.example`)).toEqual([`${pw}\\nX=a`]);
      for (const raw of [
        ['p', '\\n', 'ass99'],
        ['pa', '\\r', 'ss99'],
        ['a', '\\\\n', 'b12'],
      ]) {
        const value = raw.join('');
        expect(run(`postgres://app:${value}@db.example.com/x`), value).toEqual([value]);
      }
    });

    it('leaves a userinfo password that is a reference or a mask readable', async () => {
      const run = await only('core:url-userinfo-password');
      for (const url of [
        'postgres://app:${DB_PASSWORD}@db.example/app',
        'postgres://app:$PGPASSWORD@db.example/app',
        'mysql://%(user)s:%(password)s@db.example/app',
        'amqp://guest:****@mq.example',
        'amqp://guest:xxx@mq.example',
        'postgres://user:password@localhost:5432/app',
        'redis://:changeme@cache.example:6379',
        'mongodb://admin:your_password@db.example',
        'git@github.com:org/repo.git',
        'https://db.example:5432/path@v2',
      ]) {
        expect(run(url), url).toEqual([]);
      }
    });

    it('masks a Basic credential only when it decodes to user:password', async () => {
      const run = await only('core:basic-auth');
      const basic = Buffer.from(`alice:${password}`).toString('base64');
      expect(run(`Authorization: Basic ${basic}`)).toEqual([basic]);
      expect(run(`-H 'authorization: basic ${basic}'`)).toEqual([basic]);
      const noColon = Buffer.from('alicewonderland').toString('base64');
      for (const text of [
        `Authorization: Basic ${noColon}`,
        'Basic authentication is disabled',
        'Authorization: Basic ${CREDENTIALS}',
        'a basic example of the feature',
      ]) {
        expect(run(text), text).toEqual([]);
      }
    });

    it('masks a Bearer token, a path-shaped one included, not a word or a template', async () => {
      const run = await only('core:bearer-token');
      expect(run(`Authorization: Bearer ${token}`)).toEqual([token]);
      expect(run(`curl -H "authorization: bearer ${token}=" ...`)).toEqual([`${token}=`]);
      for (const text of [
        'Authorization: Bearer ${GITHUB_TOKEN}',
        'Authorization: Bearer <token>',
        'Authorization: Bearer $(gcloud auth print-access-token)',
        'pass it as a Bearer authenticationheader',
        '`Bearer ` + token',
      ]) {
        expect(run(text), text).toEqual([]);
      }
      // A token's characters include /: a value shaped like a path is masked.
      const slashed = ['/Ab1cdefghijk', 'lmnop/Qr'].join('');
      expect(run(`Authorization: Bearer ${slashed}`)).toEqual([slashed]);
    });

    it('masks an unsigned or signature-less JWT', async () => {
      const run = await only('core:jwt-unsigned');
      const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const jwt = `${b64url({ alg: 'none' })}.${b64url({ sub: 'user-1', iat: 1 })}`;
      expect(run(`token=${jwt}.`)).toEqual([`${jwt}.`]);
      expect(run(`Bearer ${jwt}`)).toEqual([jwt]);
      expect(run('eyJhbGciOiJub25lIn0 alone')).toEqual([]);
    });

    it('masks a base64 Docker registry config', async () => {
      const run = await only('core:docker-config-auth');
      const auth = Buffer.from(`ci:${password}`).toString('base64');
      const auths = { auths: { 'registry.example': { auth } } };
      for (const json of [
        JSON.stringify(auths),
        JSON.stringify(auths, null, 2),
        JSON.stringify(auths, null, 4),
        JSON.stringify(auths, null, '\t'),
      ]) {
        const blob = Buffer.from(json).toString('base64');
        expect(run(`  .dockerconfigjson: ${blob}\n`)).toEqual([blob]);
      }
      // Right after an env variable's =, on one line or wrapped.
      const blob = Buffer.from(JSON.stringify(auths)).toString('base64');
      expect(run(`DOCKER_AUTH_CONFIG=${blob}`)).toEqual([blob]);
      expect(run(`export DOCKER_AUTH_CONFIG=${blob}\n`)).toEqual([blob]);
      const wrapped = (blob.match(/.{1,76}/g) ?? []).join('\n');
      expect(run(`DOCKER_AUTH_CONFIG=${wrapped}\nnext`)).toEqual([wrapped]);
      // Not right after base64 padding.
      expect(run(`QUJDRA==${blob}`)).toEqual([]);
      const other = Buffer.from(JSON.stringify({ name: 'x' })).toString('base64');
      expect(run(`config: ${other}`)).toEqual([]);
    });

    it('masks a base64 Docker registry config wrapped at 76 or 64 characters, every line', async () => {
      const run = await only('core:docker-config-auth');
      const auth = Buffer.from(`ci:${password}`).toString('base64');
      const auths = { auths: { 'registry.example': { auth }, 'mirror.example': { auth } } };
      const blob = Buffer.from(JSON.stringify(auths, null, 2)).toString('base64');
      const lines = (b64: string, width: number): string[] =>
        b64.match(new RegExp(`.{1,${width}}`, 'g')) ?? [];
      for (const width of [76, 64]) {
        for (const eol of ['\n', '\r\n']) {
          const wrapped = lines(blob, width).join(eol);
          expect(wrapped.split(eol).length).toBeGreaterThan(2);
          expect(run(`$ base64 config.json${eol}${wrapped}${eol}$ next`), `${width}`).toEqual([
            wrapped,
          ]);
        }
      }
      // Indented alike in a YAML block scalar, or apart by a literal \n in a JSON string.
      const yaml = lines(blob, 76).join('\n    ');
      expect(run(`data:\n  .dockerconfigjson: |\n    ${yaml}\n  kind: x`)).toEqual([yaml]);
      for (const escaped of ['\\n', '\\r\\n']) {
        const json = lines(blob, 76).join(escaped);
        expect(run(`{"config":"${json}"}`), escaped).toEqual([json]);
      }
      // A first line of another width is a whole config: the next line is not taken.
      const oneLine = Buffer.from(JSON.stringify(auths)).toString('base64');
      expect(run(`${oneLine}\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=`)).toEqual([oneLine]);
    });

    it('finds no IPv6 address inside an AWS ARN, and still finds one elsewhere', async () => {
      const compressed = await only('core:ipv6-compressed');
      const full = await only('core:ipv6-full');
      for (const arn of [
        'arn:aws:iam::123456789012:role/x',
        'arn:aws:s3:::bucket',
        'arn:aws:ec2::123456789012:x',
        'secret: arn:aws:x::123456789012:Zq8Xk2',
        'arn:aws-cn:ec2:cn-north-1:123456789012:instance/i-1',
      ]) {
        expect(compressed(arn), arn).toEqual([]);
      }
      expect(full('arn:aws:svc:region:1:2:3:4:5:6:7:8')).toEqual([]);
      // Not a partition: read as before.
      expect(compressed('arn:awsx:iam::cafe::1')).toEqual(['::cafe']);
      // Loopback, link-local and documentation addresses still match the
      // pattern (a later filter leaves them readable, as before).
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const pattern = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:ipv6-compressed')?.pattern;
      expect(pattern).toBeDefined();
      const raw = (text: string) => (pattern ? text.match(pattern) : null);
      expect(raw('host ::1 up')).toEqual(['::1']);
      expect(raw('addr fe80::1 up')).toEqual(['fe80::']);
      expect(raw('addr 2001:db8::1 up')).toEqual(['2001:db8::']);
      expect(compressed('see arn:aws:iam::123456789012:role/x from 2a00:1450::1')).toEqual([
        '2a00:1450::',
      ]);
      expect(full('x 2a00:1450:0:0:0:0:0:1 y')).toEqual(['2a00:1450:0:0:0:0:0:1']);
    });

    it('takes a short last line of a wrapped Docker config only when it ends the base64', async () => {
      const run = await only('core:docker-config-auth');
      const auth = Buffer.from(`ci:${password}`).toString('base64');
      const json = (pad: string) =>
        JSON.stringify({ auths: { 'registry.example': { auth, email: `ci${pad}@ops.example` } } });
      // A word on the line after the config is not taken, whatever the width.
      // 57 bytes encode to one 76-character line, with no padding.
      const pads = Array.from({ length: 57 }, (_, n) => 'a'.repeat(n));
      const exact = pads
        .map((pad) => Buffer.from(json(pad)).toString('base64'))
        .find((b) => b.length % 76 === 0);
      expect(exact).toBeDefined();
      const block = (exact?.match(/.{76}/g) ?? []).join('\n');
      expect(run(`cat <<EOF | base64 -d\n${block}\nEOF\necho done`)).toEqual([block]);
      const first = block.slice(0, 76);
      expect(run(`${first}\ndone\n$ ls`)).toEqual([first]);
      // At the end of the text too: a word of one case is not a cut piece.
      expect(run(`X=${first}\ndone\n`)).toEqual([first]);
      expect(run(`${first}\nEOF`)).toEqual([first]);
      // Nor a capitalised word; a lower-case letter then an upper-case one is.
      for (const word of ['Yes', 'Next', 'Done']) {
        expect(run(`${first}\n${word}`), word).toEqual([first]);
      }
      expect(run(`${first}\naBc`)).toEqual([`${first}\naBc`]);
      // An unpadded last line that closes the JSON is the config's.
      const unpadded = pads
        .map((pad) => Buffer.from(json(pad)).toString('base64'))
        .find((b) => !b.endsWith('=') && b.length % 76 !== 0);
      expect(unpadded).toBeDefined();
      const wrapped = (unpadded?.match(/.{1,76}/g) ?? []).join('\n');
      expect(run(`${wrapped}\nnext`)).toEqual([wrapped]);
      // At the end of the text, a cut can leave any piece of the last line.
      const cut = wrapped.slice(0, wrapped.lastIndexOf('\n') + 4);
      expect(run(`${cut}\nnext`)).toEqual([cut.slice(0, -4)]);
      for (const end of ['', '\n', '\r\n']) {
        expect(run(`${cut}${end}`), JSON.stringify(end)).toEqual([cut]);
      }
    });
  });

  describe('passport recognizers (context-anchored, v0.3)', () => {
    it('US passport REQUIRES context — bare letter+8-digits does not match', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const ids = DEFAULT_RECOGNIZERS.map((x) => x.id);
      expect(ids).not.toContain('core:passport-us');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:passport-us-context');
      expect(r).toBeDefined();
      // Bare letter+8-digit collides with id_card / license numbers.
      expect(runRecognizers('order A12345678 shipped', r ? [r] : [], [])).toHaveLength(0);
      const ok = runRecognizers('passport: A12345678 issued 2024', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('private_passport');
    });

    it('UK passport REQUIRES context — 9 bare digits do not match', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:passport-uk-context');
      expect(r).toBeDefined();
      expect(runRecognizers('order 123456789 received', r ? [r] : [], [])).toHaveLength(0);
      const ok = runRecognizers('passport no. 123456789', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('private_passport');
    });

    it('Italian passport — context-anchored only (uncontexted variant removed)', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const idsByLabel = DEFAULT_RECOGNIZERS.filter((x) => x.label === 'private_passport').map(
        (x) => x.id,
      );
      expect(idsByLabel).not.toContain('core:passport-it');
      expect(idsByLabel).toContain('core:passport-it-context');
      expect(idsByLabel).not.toContain('core:passport-de');
      expect(idsByLabel).toContain('core:passport-de-context');
      expect(idsByLabel).not.toContain('core:passport-es');
      expect(idsByLabel).toContain('core:passport-es-context');
    });

    it('generic passport fallback catches multilingual context (passnummer / passeport / pasaporte)', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:passport-generic-context');
      expect(r).toBeDefined();
      for (const corpus of [
        'passnummer: XY7654321',
        'passeport n°: 12AB34567',
        'pasaporte: ABC123456',
      ]) {
        const spans = runRecognizers(corpus, r ? [r] : [], []);
        expect(spans.length).toBeGreaterThanOrEqual(1);
        expect(spans[0]?.label).toBe('private_passport');
      }
    });
  });

  describe('driver licence recognizers (all context-anchored)', () => {
    it('California DL pattern matches under DL: / driver license: anchor', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:driver-license-ca-context');
      expect(r).toBeDefined();
      const ok = runRecognizers('DL: D1234567 expires 2027', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('private_driver_license');
      expect(runRecognizers('order D1234567 shipped', r ? [r] : [], [])).toHaveLength(0);
    });

    it('Italian patente — anchored on patente keyword', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:driver-license-it-context');
      expect(r).toBeDefined();
      const ok = runRecognizers('patente di guida: U1234567X', r ? [r] : [], []);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      expect(ok[0]?.label).toBe('private_driver_license');
    });

    it('generic DL fallback covers EU keywords (führerschein / permis / rijbewijs)', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:driver-license-generic-context');
      expect(r).toBeDefined();
      for (const corpus of [
        'führerschein: B123456789',
        'permis de conduire: 13AB12345',
        'rijbewijs: 5512345678',
      ]) {
        const spans = runRecognizers(corpus, r ? [r] : [], []);
        expect(spans.length).toBeGreaterThanOrEqual(1);
        expect(spans[0]?.label).toBe('private_driver_license');
      }
    });
  });

  describe('vehicle id recognizers (VIN ISO 3779 + plates)', () => {
    it('VIN validator drops invalid check digit', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:vin');
      expect(r).toBeDefined();
      // Valid VIN (computed check digit) vs intentionally broken.
      expect(runRecognizers('vehicle 1HGCM82633A004352 owner', r ? [r] : [], [])).toHaveLength(1);
      expect(runRecognizers('vehicle 1HGCM82633A004353 owner', r ? [r] : [], [])).toHaveLength(0);
    });

    it('Italian plate matches 2L+3D+2L format', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:plate-it');
      expect(r).toBeDefined();
      const spans = runRecognizers('targa AB 123 CD italiana', r ? [r] : [], []);
      expect(spans.length).toBeGreaterThanOrEqual(1);
      expect(spans[0]?.label).toBe('private_vehicle_id');
    });

    it('US plate REQUIRES context anchor', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:plate-us-context');
      expect(r).toBeDefined();
      expect(runRecognizers('item ABC1234 in stock', r ? [r] : [], [])).toHaveLength(0);
      const ok = runRecognizers('license plate: ABC1234 reg.', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('private_vehicle_id');
    });
  });

  describe('geolocation recognizers', () => {
    it('lat/lon decimal pair matches within bounds, rejects out-of-range', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:geo-latlon-decimal');
      expect(r).toBeDefined();
      const ok = runRecognizers('met at 41.9028, 12.4964 yesterday', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('private_geolocation');
      // Out of range — validator rejects.
      expect(
        runRecognizers('values 200.1234, 300.5678 spreadsheet', r ? [r] : [], []),
      ).toHaveLength(0);
      // (0, 0) sentinel rejected to avoid placeholders.
      expect(runRecognizers('default 0.0, 0.0 fallback', r ? [r] : [], [])).toHaveLength(0);
    });

    it('DMS notation with hemisphere letter matches', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:geo-dms');
      expect(r).toBeDefined();
      const spans = runRecognizers('hike at 41°54\'09"N landmark', r ? [r] : [], []);
      expect(spans.length).toBeGreaterThanOrEqual(1);
      expect(spans[0]?.label).toBe('private_geolocation');
    });

    it('context-anchored single decimal matches lat: / lon: / gps:', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:geo-context');
      expect(r).toBeDefined();
      const ok = runRecognizers('latitude: 41.9028 logged', r ? [r] : [], []);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      expect(ok[0]?.label).toBe('private_geolocation');
    });
  });

  describe('healthcare / device id recognizers (context-anchored)', () => {
    it('NPI REQUIRES anchor — bare 10-digit Luhn does not fire', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      // Old uncontexted core:npi-us removed; only context variant remains.
      const ids = DEFAULT_RECOGNIZERS.map((x) => x.id);
      expect(ids).not.toContain('core:npi-us');
      expect(ids).toContain('core:npi-us-context');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:npi-us-context');
      // 1234567897 = Luhn-valid 10-digit (passes the validator).
      expect(runRecognizers('called 1234567897 today', r ? [r] : [], [])).toHaveLength(0);
      const ok = runRecognizers('NPI: 1234567897 verified', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('account_number');
    });

    it('IMEI context-anchored — bare 15-digit Luhn does not fire', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const ids = DEFAULT_RECOGNIZERS.map((x) => x.id);
      expect(ids).not.toContain('core:imei');
      expect(ids).toContain('core:imei-context');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:imei-context');
      // 490154203237518 is the canonical Luhn-valid IMEI test number.
      expect(runRecognizers('txn 490154203237518 OK', r ? [r] : [], [])).toHaveLength(0);
      const ok = runRecognizers('IMEI: 490154203237518 cleared', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('account_number');
    });

    it('MBI matches structured 11-char pattern', async () => {
      const { DEFAULT_RECOGNIZERS } = await import('../src/defaults.js');
      const r = DEFAULT_RECOGNIZERS.find((x) => x.id === 'core:mbi-us');
      expect(r).toBeDefined();
      // Structure: D-L-D-LD-D-L-D-L-L-D-D (per CMS MBI spec).
      const ok = runRecognizers('MBI 1A2C3D4EF56 on file', r ? [r] : [], []);
      expect(ok).toHaveLength(1);
      expect(ok[0]?.label).toBe('account_number');
    });
  });
});
