#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Builds the directory Forge uploads (manual packaging): one CommonJS bundle of
// the handlers with the engine inside, ONNX Runtime Web's WASM file, and the
// model. Forge does not run this; run it before `forge deploy`.
//
//   node scripts/package.mjs <model dir> [out dir, default: out]

import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const MODEL_FILES = ['model.onnx', 'tokenizer.json', 'tokenizer_config.json', 'gliner_config.json'];
/** ONNX Runtime Web's WASM build and the module that loads it. */
const WASM_FILES = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs'];
/** Forge's app size limit, in MB. */
const APP_LIMIT_MB = 100;

const [modelDir, outArg = 'out'] = process.argv.slice(2);
if (modelDir === undefined) {
  console.error('usage: package.mjs <model dir> [out dir]');
  process.exit(2);
}
const out = resolve(outArg);
const coreVersion = JSON.parse(readFileSync(resolve('../../package.json'), 'utf8')).version;

/** The engine reads its version from the package.json beside it, which the
 * bundle has not: the version is written in at build time instead. */
const fixedVersion = {
  name: 'nullpii-version',
  setup(b) {
    b.onLoad({ filter: /[\\/]package-version\.(ts|js)$/ }, () => ({
      contents: `export function nullpiiVersion() { return ${JSON.stringify(coreVersion)}; }`,
      loader: 'js',
    }));
  },
};
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'model'), { recursive: true });
mkdirSync(join(out, 'wasm'), { recursive: true });

await build({
  entryPoints: ['src/index.ts'],
  outfile: join(out, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  minify: true,
  legalComments: 'linked',
  // The native defaults the runtime overrides replace: never loaded on Forge.
  external: ['onnxruntime-node', 'tokenizers'],
  // onnxruntime-web's Node build, CommonJS.
  alias: { 'onnxruntime-web': resolve('node_modules/onnxruntime-web/dist/ort.node.min.js') },
  define: { __NULLPII_VERSION__: JSON.stringify(coreVersion) },
  plugins: [fixedVersion],
  logLevel: 'warning',
});

// The bundle is CommonJS whatever package.json encloses the output directory.
writeFileSync(join(out, 'package.json'), '{ "type": "commonjs" }\n');

for (const f of MODEL_FILES) cpSync(join(modelDir, f), join(out, 'model', f));
const ortDist = resolve('node_modules/onnxruntime-web');
for (const f of WASM_FILES) cpSync(join(ortDist, 'dist', f), join(out, 'wasm', f));

const sizes = [];
const walk = (d) => {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) walk(p);
    else sizes.push([p.slice(out.length + 1), statSync(p).size]);
  }
};
walk(out);
const total = sizes.reduce((a, [, s]) => a + s, 0) / 1e6;
for (const [p, s] of sizes.sort((a, b) => b[1] - a[1]))
  process.stdout.write(`${(s / 1e6).toFixed(1).padStart(7)} MB  ${p}\n`);
process.stdout.write(`${total.toFixed(1).padStart(7)} MB  total (limit ${APP_LIMIT_MB} MB)\n`);
if (total > APP_LIMIT_MB) process.exit(1);
