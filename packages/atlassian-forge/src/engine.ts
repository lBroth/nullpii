// SPDX-License-Identifier: Apache-2.0
// One engine per function instance, loaded from the deployed `model/` and `wasm/` directories.

import { join } from 'node:path';
import { NullPii, PII_LABELS, type PiiCategory, type PiiSpan } from 'nullpii';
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

/** Every category but `kinds`. */
function allBut(kinds: readonly string[]): PiiCategory[] {
  return PII_LABELS.filter((l): l is PiiCategory => l !== 'O' && !kinds.includes(l));
}

/** The policy is engine-wide: scans run one after another so that each reads its own. Module state
 * against the repo rule, because the engine it guards is one per Forge function instance; a per-call
 * `disabledCategories` option on core's `sanitize()` would remove it. */
let lastScan: Promise<unknown> = Promise.resolve();

/** Finds and masks the PII and secrets of `kinds` in `text`. */
export function scanText(
  root: string,
  text: string,
  kinds: readonly string[],
): Promise<ScanResult> {
  const run = lastScan.then(() => scanOnce(root, text, kinds));
  // The caller gets the failure through `run`; the chain only waits for it.
  lastScan = run.catch(() => undefined);
  return run;
}

async function scanOnce(root: string, text: string, kinds: readonly string[]): Promise<ScanResult> {
  const np = getEngine(root);
  // The engine drops these before overlapping spans merge: a filter after the merge could drop a
  // span that swallowed a kept one.
  np.updatePolicy({ disabledCategories: allBut(kinds) });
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
