// SPDX-License-Identifier: Apache-2.0
//
// `PiiVault.restore` substitutes every placeholder it knows and reports the
// rest (unknown index, foreign session prefix) instead of dropping its work;
// `{ strict: true }` throws on them instead.

import { describe, expect, it } from 'vitest';
import { SessionMismatchError, UnknownPlaceholderError } from '../src/errors.js';
import { sessionPrefixOf } from '../src/session-prefix.js';
import type { PiiSpan } from '../src/types/index.js';
import { PiiVault } from '../src/vault.js';
import { span } from './helpers.js';

/** A vault with sessions `a` and `b`, and `Hi John` sanitized under `a`. */
function johnUnderA() {
  const v = new PiiVault();
  const a = v.createSession();
  const b = v.createSession();
  const sanitized = v.sanitize('Hi John', [span('private_person', 3, 7, 'John')], a).sanitized;
  return { v, a, pA: sessionPrefixOf(a), pB: sessionPrefixOf(b), sanitized };
}

describe('an unknown placeholder (own prefix, no entry)', () => {
  it('is reported and left literal; the rest is restored', () => {
    const { v, a, pA, sanitized } = johnUnderA();
    const hallucinated = `{{PII_PRIVATE_PERSON_42_${pA}}}`;
    const r = v.restore(`${sanitized} and ${hallucinated}`, a);
    expect(r.restored).toContain('John');
    expect(r.replacements).toBe(1);
    expect(r.unknownPlaceholders).toEqual([hallucinated]);
    expect(r.restored).toContain(hallucinated);
    expect(r.foreignPlaceholders).toEqual([]);
  });

  it('strict: true throws UnknownPlaceholderError', () => {
    const { v, a, pA, sanitized } = johnUnderA();
    const reply = `${sanitized} and {{PII_PRIVATE_PERSON_42_${pA}}}`;
    expect(() => v.restore(reply, a, { strict: true })).toThrow(UnknownPlaceholderError);
  });
});

describe('a foreign-prefix placeholder', () => {
  it('is reported and left literal; the rest is restored', () => {
    const { v, a, pA, pB, sanitized } = johnUnderA();
    expect(pA).not.toBe(pB);
    const foreign = `{{PII_PRIVATE_PERSON_0_${pB}}}`;
    const r = v.restore(`${sanitized} and stray ${foreign}`, a);
    expect(r.restored).toContain('John');
    expect(r.replacements).toBe(1);
    expect(r.foreignPlaceholders).toEqual([foreign]);
    expect(r.restored).toContain(foreign);
    expect(r.unknownPlaceholders).toEqual([]);
  });

  it('strict: true throws SessionMismatchError', () => {
    const { v, a, pB, sanitized } = johnUnderA();
    const mixed = `${sanitized} stray {{PII_PRIVATE_PERSON_0_${pB}}}`;
    expect(() => v.restore(mixed, a, { strict: true })).toThrow(SessionMismatchError);
  });

  it('collects multiple foreign and unknown placeholders in one pass', () => {
    const { v, a, pA, pB, sanitized } = johnUnderA();
    const text =
      `${sanitized} ` +
      `stray-foreign-1 {{PII_PRIVATE_EMAIL_0_${pB}}} ` +
      `stray-foreign-2 {{PII_SECRET_5_${pB}}} ` +
      `hallucinated {{PII_PRIVATE_PERSON_99_${pA}}}`;
    const r = v.restore(text, a);
    expect(r.replacements).toBe(1);
    expect(r.foreignPlaceholders).toHaveLength(2);
    expect(r.unknownPlaceholders).toHaveLength(1);
    expect(r.restored).toContain('John');
  });
});

describe('RestoreResult.replacementsByLabel', () => {
  it('counts substitutions grouped by PII label', () => {
    const v = new PiiVault();
    const id = v.createSession();
    const text = 'Hi Alice, then Bob and email a@x.com or b@x.com';
    const spans: PiiSpan[] = [
      span('private_person', 3, 8, 'Alice'),
      span('private_person', 15, 18, 'Bob'),
      span('private_email', 29, 36, 'a@x.com'),
      span('private_email', 40, 47, 'b@x.com'),
    ];
    const r = v.restore(v.sanitize(text, spans, id).sanitized, id);
    expect(r.replacements).toBe(4);
    expect(r.replacementsByLabel).toEqual({ private_person: 2, private_email: 2 });
  });

  it('returns an empty object when nothing is restored', () => {
    const v = new PiiVault();
    const r = v.restore('plain text no placeholders', v.createSession());
    expect(r.replacements).toBe(0);
    expect(r.replacementsByLabel).toEqual({});
  });

  it('does not count anomalous (unknown/foreign) placeholders', () => {
    const { v, a, pB, sanitized } = johnUnderA();
    const r = v.restore(`${sanitized} stray-foreign {{PII_PRIVATE_EMAIL_0_${pB}}}`, a);
    expect(r.replacementsByLabel).toEqual({ private_person: 1 });
    expect(r.foreignPlaceholders).toHaveLength(1);
  });
});
