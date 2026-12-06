// SPDX-License-Identifier: Apache-2.0
//
// One engine per function instance, loaded from the files deployed with the
// app: `model/` (the model) and `wasm/` (ONNX Runtime Web). Nothing is
// downloaded at runtime. No customer text outlives a call: each scan drops its
// vault session before it returns.

import { join } from 'node:path';
import { NullPii, type PiiSpan } from 'nullpii';
import { wasmRuntime } from './runtime.js';

/** A span found in a text: where it is and what it is, never its content. */
export interface Finding {
  readonly label: PiiSpan['label'];
  readonly start: number;
  readonly end: number;
}

/** The result of {@link scanText}. */
export interface ScanResult {
  /** The text with every finding replaced by a placeholder. */
  readonly masked: string;
  readonly findings: readonly Finding[];
}

let engine: NullPii | null = null;

/** The engine, built on first use. `root` is the directory the app's files
 * were deployed to. */
export function getEngine(root: string): NullPii {
  if (engine === null) {
    engine = new NullPii({
      modelDir: join(root, 'model'),
      backend: 'cpu',
      runtime: wasmRuntime({ wasmPaths: `${join(root, 'wasm')}/` }),
    });
  }
  return engine;
}

/** Finds and masks PII and secrets in `text`. */
export async function scanText(root: string, text: string): Promise<ScanResult> {
  const np = getEngine(root);
  const out = await np.sanitize(text);
  try {
    return {
      masked: out.sanitized,
      findings: out.spans.map(({ label, start, end }) => ({ label, start, end })),
    };
  } finally {
    np.destroySession(out.sessionId);
  }
}
