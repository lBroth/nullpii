// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DecodedSpan } from '../src/gliner-decoder.js';
import { NullPii } from '../src/nullpii.js';

// A span the score thresholds drop must not first silence, absorb or
// outrank another span. The decoder is stubbed so each test controls
// exactly what the model proposes.
const model = vi.hoisted(() => ({
  spans: [] as DecodedSpan[],
  /** The per-label cut the engine handed the decoder on each call, in order. */
  cuts: [] as ((label: string) => number)[],
}));

vi.mock('../src/backend/backend.js', async () => {
  const { emptyInference } = await import('./stub-model.js');
  class OrtBackend {
    async infer() {
      return emptyInference(0);
    }
    async dispose(): Promise<void> {}
  }
  return { OrtBackend };
});

vi.mock('../src/gliner-tokenizer.js', async () => {
  const actual = await vi.importActual<typeof import('../src/gliner-tokenizer.js')>(
    '../src/gliner-tokenizer.js',
  );
  const { stubEncoding } = await import('./stub-model.js');
  class GlinerTokenizer {
    async encode(text: string) {
      return stubEncoding(actual.splitWords(text));
    }
  }
  return { ...actual, GlinerTokenizer };
});

vi.mock('../src/gliner-decoder.js', () => ({
  decodeGlinerLogits: (...args: unknown[]): DecodedSpan[] => {
    model.cuts.push(args[6] as (label: string) => number);
    return model.spans;
  },
}));

const MAC = '3c:22:fb:7a:10:4e';
const at = (text: string, value: string, label: string, score: number): DecodedSpan => {
  const start = text.indexOf(value);
  return { label, start, end: start + value.length, score };
};

describe('score thresholds run before dedupe and recognizer deferral', () => {
  afterEach(() => {
    model.spans = [];
    model.cuts = [];
  });

  it('a sub-threshold model span over a MAC does not silence core:mac', async () => {
    const text = `device ${MAC} joined`;
    // 0.06 clears the decode threshold (0.05) but not the date one (0.125).
    model.spans = [at(text, MAC, 'private_date', 0.06)];
    const n = new NullPii({ modelDir: '/fake', backend: 'cpu' });
    const out = await n.sanitize(text);
    expect(out.spans.map((s) => [s.label, s.text])).toEqual([['private_mac', MAC]]);
    expect(out.sanitized).not.toContain(MAC);
    await n.dispose();
  });

  it('a sub-threshold model span does not absorb a contained span', async () => {
    const text = 'owner Mario Rossi since May';
    model.spans = [
      at(text, 'Mario Rossi since May', 'private_date', 0.06),
      at(text, 'Mario Rossi', 'private_person', 0.9),
    ];
    const n = new NullPii({ modelDir: '/fake', backend: 'cpu' });
    const out = await n.sanitize(text);
    expect(out.spans.map((s) => [s.label, s.text])).toEqual([['private_person', 'Mario Rossi']]);
    await n.dispose();
  });

  it('a model span that clears its threshold still takes priority over core:mac', async () => {
    const text = `device ${MAC} joined`;
    model.spans = [at(text, MAC, 'private_date', 0.5)];
    const n = new NullPii({ modelDir: '/fake', backend: 'cpu', disabledCategories: [] });
    const out = await n.sanitize(text);
    expect(out.spans.map((s) => [s.label, s.text])).toEqual([['private_date', MAC]]);
    await n.dispose();
  });

  it('a label the policy leaves readable is never decoded, so it suppresses nothing', async () => {
    // A prompted but readable `account_number` must not outrank a `secret`
    // on the same characters: the decoder applies the cut before NMS.
    const n = new NullPii({
      modelDir: '/fake',
      backend: 'cpu',
      disabledCategories: ['account_number'],
    });
    // The email is for the recognizer pack: with nothing seen by the first
    // pass, the secret pass would not run.
    await n.sanitize('key sk-test-123 for mario.rossi@acme.io');
    // The first pass's masking cut, then the cut that sees every label
    // (what the first pass found, for the secret pass), then the secret
    // pass's own (`secret-pass.ts`).
    const [masking, seen, secretPass] = model.cuts;
    expect(model.cuts).toHaveLength(3);
    expect(masking?.('account_number')).toBe(Number.POSITIVE_INFINITY);
    expect(masking?.('secret')).toBeLessThan(1);
    expect(seen?.('account_number')).toBeLessThan(1);
    expect(secretPass?.('secret')).toBe(masking?.('secret'));
    await n.dispose();
  });
});
