// SPDX-License-Identifier: Apache-2.0
// The real engine behind scanText, on a model that finds nothing: only the recognizers report.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const ENT = 1;
const VOCAB: Record<string, number> = {
  '[UNK]': 0,
  '<<ENT>>': ENT,
  '<<SEP>>': 2,
  '[CLS]': 3,
  '[SEP]': 4,
};

vi.mock('@huggingface/tokenizers', () => ({
  Tokenizer: class {
    token_to_id = (token: string) => VOCAB[token];
    encode = (text: string) => ({ ids: [VOCAB[text] ?? 0] });
  },
}));

/** Scores every span far below any threshold. */
vi.mock('onnxruntime-web', () => {
  class Tensor {
    constructor(
      readonly type: string,
      readonly data: BigInt64Array | Uint8Array,
      readonly dims: readonly number[],
    ) {}
  }
  const session = {
    outputNames: ['logits'],
    release: async () => {},
    run: async (feeds: Record<string, Tensor>) => {
      const classes = (feeds.input_ids?.data as BigInt64Array).filter((id) => id === 1n).length;
      const words = Number((feeds.text_lengths?.data as BigInt64Array)[0]);
      const spans = feeds.span_mask?.dims[1] ?? 0;
      return {
        logits: {
          data: new Float32Array(spans * classes).fill(-20),
          dims: [1, words, spans / Math.max(1, words), classes],
        },
      };
    },
  };
  return { Tensor, env: { wasm: {} }, InferenceSession: { create: async () => session } };
});

const { scanText } = await import('../src/engine.js');

const root = mkdtempSync(join(tmpdir(), 'nullpii-forge-'));
mkdirSync(join(root, 'model'));
writeFileSync(join(root, 'model', 'tokenizer.json'), JSON.stringify({ model: { vocab: VOCAB } }));
writeFileSync(join(root, 'model', 'model.onnx'), '');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = 'AKIAIOSFODNN7EXAMPLE';
const TEXT = `See https://python.org/a,${KEY} now`;
const labels = async (kinds: readonly string[]) =>
  (await scanText(root, TEXT, kinds)).findings.map((f) => [f.label, TEXT.slice(f.start, f.end)]);

describe('scanText', () => {
  it('drops a kind not chosen before overlaps merge, so a nested kept one stays', async () => {
    expect(await labels(['private_url', 'secret'])).toEqual([
      ['private_url', `https://python.org/a,${KEY}`],
    ]);
    expect(await labels(['secret'])).toEqual([['secret', KEY]]);
  });

  it('keeps each concurrent scan to its own kinds', async () => {
    const sequential = [await labels(['private_url', 'secret']), await labels(['secret'])];
    expect(await Promise.all([labels(['private_url', 'secret']), labels(['secret'])])).toEqual(
      sequential,
    );
  });
});
