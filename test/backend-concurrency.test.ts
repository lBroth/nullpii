// SPDX-License-Identifier: Apache-2.0
//
// Concurrent `infer()` calls on one backend must not share input buffers:
// the stub session reads its inputs on entry and again after a yield, and a
// shared buffer would change in between.

import { describe, expect, it, vi } from 'vitest';

interface FeedSnapshot {
  readonly enterTextLength: bigint;
  readonly enterSpanMaskHash: number;
  readonly afterYieldTextLength: bigint;
  readonly afterYieldSpanMaskHash: number;
}

const { snapshots, maskHash } = vi.hoisted(() => {
  const snapshots: FeedSnapshot[] = [];
  const maskHash = (buf: Uint8Array): number => {
    let h = 0;
    for (let i = 0; i < buf.length; i++) h = (h * 31 + (buf[i] ?? 0)) | 0;
    return h;
  };
  return { snapshots, maskHash };
});

class StubTensor {
  constructor(
    public readonly type: string,
    public readonly data: BigInt64Array | Uint8Array | Float32Array,
    public readonly dims: readonly number[],
  ) {}
}

const stubSession = {
  outputNames: ['logits'],
  async run(feeds: Record<string, StubTensor>): Promise<Record<string, StubTensor>> {
    const textLengths = feeds.text_lengths?.data as BigInt64Array;
    const spanMask = feeds.span_mask?.data as Uint8Array;
    const enterTextLength = textLengths[0] ?? 0n;
    const enterSpanMaskHash = maskHash(spanMask);
    await new Promise((r) => setImmediate(r));
    const afterYieldTextLength = textLengths[0] ?? 0n;
    const afterYieldSpanMaskHash = maskHash(spanMask);
    snapshots.push({
      enterTextLength,
      enterSpanMaskHash,
      afterYieldTextLength,
      afterYieldSpanMaskHash,
    });
    return {
      logits: new StubTensor('float32', new Float32Array(1), [1, 1, 1, 1]),
    };
  },
  async release(): Promise<void> {},
};

const sessionLoads = { count: 0 };

const stubOrt = {
  Tensor: StubTensor,
  InferenceSession: {
    async create(): Promise<typeof stubSession> {
      sessionLoads.count += 1;
      // Yield like a real load, so a second first call can race this one.
      await new Promise((r) => setImmediate(r));
      return stubSession;
    },
  },
} as unknown as typeof import('onnxruntime-node');

vi.mock('../src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../src/paths.js')>('../src/paths.js');
  return { ...actual, fileExists: async () => true };
});

const { OrtBackend } = await import('../src/backend/backend.js');

function inputs(textLength: number, maskByte: number) {
  const numSpans = 4;
  return {
    inputIds: BigInt64Array.from([0n, 0n]),
    attentionMask: BigInt64Array.from([1n, 1n]),
    wordsMask: BigInt64Array.from([0n, 1n]),
    textLength,
    spanIdx: BigInt64Array.from([0n, 0n, 0n, 1n, 1n, 1n, 0n, 0n]),
    spanMask: BigInt64Array.from(Array.from({ length: numSpans }, () => BigInt(maskByte))),
    numSpans,
  };
}

describe('OrtBackend concurrency', () => {
  it('two concurrent infer() calls on the same backend see their own tensor data, not the pool', async () => {
    snapshots.length = 0;
    const backend = new OrtBackend('/fake', { ortLoader: async () => stubOrt });
    const callA = backend.infer(inputs(7, 1));
    const callB = backend.infer(inputs(42, 0));
    await Promise.all([callA, callB]);
    expect(snapshots).toHaveLength(2);
    for (const s of snapshots) {
      expect(s.afterYieldTextLength).toBe(s.enterTextLength);
      expect(s.afterYieldSpanMaskHash).toBe(s.enterSpanMaskHash);
    }
    const lengthsSeen = new Set(snapshots.map((s) => s.enterTextLength));
    expect(lengthsSeen.has(7n)).toBe(true);
    expect(lengthsSeen.has(42n)).toBe(true);
  });

  it('concurrent first infer() calls load one ORT session, not one each', async () => {
    sessionLoads.count = 0;
    const backend = new OrtBackend('/fake', { ortLoader: async () => stubOrt });
    await Promise.all([
      backend.infer(inputs(3, 1)),
      backend.infer(inputs(5, 0)),
      backend.infer(inputs(9, 1)),
    ]);
    expect(sessionLoads.count).toBe(1);
    await backend.dispose();
  });

  it('a failed load is retried by the next call', async () => {
    let fail = true;
    const flaky = {
      ...stubOrt,
      InferenceSession: {
        async create() {
          if (fail) throw new Error('load failed');
          return stubSession;
        },
      },
    } as unknown as typeof import('onnxruntime-node');
    const backend = new OrtBackend('/fake', { ortLoader: async () => flaky });
    await expect(backend.infer(inputs(3, 1))).rejects.toThrow('load failed');
    fail = false;
    await expect(backend.infer(inputs(3, 1))).resolves.toBeDefined();
    await backend.dispose();
  });
});
