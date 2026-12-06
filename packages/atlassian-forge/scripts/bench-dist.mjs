#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Writes a dist directory the benchmark can run (`bench_pipeline.py capture
// --dist <out>`): the engine of <core dist>, with every NullPii built on the
// Forge runtime (ONNX Runtime Web + tokenizers.js). The whole pipeline runs,
// recognizers and filters included, as it would inside the app.
//
//   node scripts/bench-dist.mjs <core dist> <this package's dist> <out>

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [core, forge, out] = process.argv.slice(2).map((p) => resolve(p));
if (out === undefined) {
  console.error('usage: bench-dist.mjs <core dist> <forge dist> <out>');
  process.exit(2);
}
const coreIndex = pathToFileURL(`${core}/index.js`).href;
const runtime = pathToFileURL(`${forge}/runtime.js`).href;
mkdirSync(out, { recursive: true });
writeFileSync(
  `${out}/index.js`,
  `export * from ${JSON.stringify(coreIndex)};
import { NullPii as CoreNullPii } from ${JSON.stringify(coreIndex)};
import { wasmRuntime } from ${JSON.stringify(runtime)};
const runtime = wasmRuntime();
export class NullPii extends CoreNullPii {
  constructor(config = {}) {
    super({ ...config, runtime });
  }
}
`,
);
process.stdout.write(`${out}/index.js: the engine of ${core} on the Forge runtime\n`);
