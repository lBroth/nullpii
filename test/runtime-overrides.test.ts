// SPDX-License-Identifier: Apache-2.0
//
// `NullPiiConfig.runtime`: the engine runs on an ONNX Runtime module and a
// tokenizer the caller gives, and loads neither native default.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('onnxruntime-node', () => {
  throw new Error('onnxruntime-node must not load');
});
vi.mock('tokenizers', () => {
  throw new Error('tokenizers must not load');
});

const { NullPii } = await import('../src/nullpii.js');
type TextTokenizer = import('../src/types/config.js').TextTokenizer;

const ENT = 1;
const VOCAB: Record<string, number> = {
  '[UNK]': 0,
  '<<ENT>>': ENT,
  '<<SEP>>': 2,
  '[CLS]': 3,
  '[SEP]': 4,
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function modelDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nullpii-runtime-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'tokenizer.json'), JSON.stringify({ model: { vocab: VOCAB } }));
  writeFileSync(join(dir, 'model.onnx'), '');
  return dir;
}

/** Every subword is `[UNK]` except the special tokens. */
function tokenizer(json: string): TextTokenizer {
  const vocab = (JSON.parse(json) as { model: { vocab: Record<string, number> } }).model.vocab;
  return { tokenToId: (t) => vocab[t], encodeIds: (text) => [vocab[text] ?? 0] };
}

/** An ORT module whose model scores every span far below any threshold. */
function quietOrt(sessions: string[]): typeof import('onnxruntime-node') {
  class Tensor {
    constructor(
      readonly type: string,
      readonly data: BigInt64Array | Uint8Array,
      readonly dims: readonly number[],
    ) {}
  }
  return {
    Tensor,
    InferenceSession: {
      async create(path: string) {
        sessions.push(path);
        return {
          outputNames: ['logits'],
          release: async () => {},
          run: async (feeds: Record<string, Tensor>) => {
            const ids = feeds.input_ids?.data as BigInt64Array;
            const classes = ids.filter((id) => id === BigInt(ENT)).length;
            const words = Number((feeds.text_lengths?.data as BigInt64Array)[0]);
            const spans = feeds.span_mask?.dims[1] ?? 0;
            const width = spans / Math.max(1, words);
            return {
              logits: {
                data: new Float32Array(spans * classes).fill(-20),
                dims: [1, words, width, classes],
              },
            };
          },
        };
      },
    },
  } as unknown as typeof import('onnxruntime-node');
}

describe('NullPii runtime overrides', () => {
  it('runs the model on the given ORT module and tokenizer', async () => {
    const dir = modelDir();
    const sessions: string[] = [];
    const built: string[] = [];
    const n = new NullPii({
      modelDir: dir,
      backend: 'cpu',
      runtime: {
        onnxRuntime: async () => quietOrt(sessions),
        tokenizer: (json) => {
          built.push(json);
          return tokenizer(json);
        },
      },
    });
    const out = await n.sanitize('Send it to alice@acme.io today.');
    expect(sessions).toEqual([join(dir, 'model.onnx')]);
    expect(built).toHaveLength(1);
    // The model found nothing; the recognizer pack still masks the email.
    expect(out.spans.map((s) => s.text)).toEqual(['alice@acme.io']);
    await n.dispose();
  });
});
