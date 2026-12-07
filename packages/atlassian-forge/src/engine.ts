// SPDX-License-Identifier: Apache-2.0
// One engine per function instance, loaded from the deployed `model/` and `wasm/` directories.

import { join } from 'node:path';
import { NullPii, type PiiSpan } from 'nullpii';
import { wasmRuntime } from './runtime.js';

/** A span found in a text: where and what, never its content. */
export interface Finding {
  readonly label: PiiSpan['label'];
  readonly start: number;
  readonly end: number;
}

interface ScanResult {
  readonly masked: string;
  readonly findings: readonly Finding[];
}

let engine: NullPii | null = null;

function getEngine(root: string): NullPii {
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
    // No customer text may outlive the call.
    np.destroySession(out.sessionId);
  }
}
