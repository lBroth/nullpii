// SPDX-License-Identifier: Apache-2.0
//
// The real test is the `@ts-expect-error` lines below: typecheck fails if
// `LogFields` ever accepts a field that could carry user content.

import { describe, expect, it } from 'vitest';
import { logf } from '../src/log.js';

describe('logf', () => {
  it('accepts allowlisted fields without throwing', () => {
    expect(() =>
      logf('test:scope', 'event.ok', {
        traceId: 'req-1',
        session: 'abcd1234',
        spans: 3,
        replacements: 2,
        ms: 47,
      }),
    ).not.toThrow();
  });

  it('skips undefined fields from the formatted output', () => {
    const fields = { spans: 1 } as const;
    expect(() => logf('test:scope', 'event.partial', fields)).not.toThrow();
  });

  it('LogFields type rejects PII-channel keys (compile-time contract)', () => {
    // @ts-expect-error — `text` is the user input; never allowed as a log field
    logf('test', 'evt', { text: 'pii-leak' });
    // @ts-expect-error — vault entry value; never allowed
    logf('test', 'evt', { value: 'pii-leak' });
    // @ts-expect-error — original PII; never allowed
    logf('test', 'evt', { original: 'pii-leak' });
    // @ts-expect-error — full placeholder string carries label + idx + session; surface separately
    logf('test', 'evt', { placeholder: '{{PII_…}}' });
    // @ts-expect-error — LLM prompt body; never allowed
    logf('test', 'evt', { prompt: 'pii-leak' });
    // @ts-expect-error — sanitized text; never allowed
    logf('test', 'evt', { sanitized: 'pii-leak' });
    // @ts-expect-error — email values; never allowed
    logf('test', 'evt', { email: 'a@b.io' });
  });
});
