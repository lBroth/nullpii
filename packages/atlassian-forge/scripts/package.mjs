#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Builds the directory Forge uploads (manual packaging); run it before `forge deploy`.
//   node scripts/package.mjs <model dir> [out dir, default: out]
// The model dir must hold the files nano-model.json pins, each byte for byte.

import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { checkModelDir, pinnedFiles } from './nano-pins.mjs';

const MODEL_FILES = Object.keys(pinnedFiles());
const WASM_FILES = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs'];
/** Forge's app size limit, in MB. */
const APP_LIMIT_MB = 100;
/** v4.4.4's MIT text for iframe-resizer 4.4.5 (it ships none), pinned so it never covers another release. */
const KEPT_LICENSES = { 'iframe-resizer@4.4.5': 'iframe-resizer-LICENSE.txt' };

const [modelDir, outArg = 'out'] = process.argv.slice(2);
if (modelDir === undefined) {
  console.error('usage: package.mjs <model dir> [out dir]');
  process.exit(2);
}
// Before anything is written: a model that is not the pinned one is never packaged.
checkModelDir(modelDir);
const out = resolve(outArg);
const coreVersion = JSON.parse(readFileSync(resolve('../../package.json'), 'utf8')).version;

/** The bundle has no package.json to read the engine version from: inline it. */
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

const { metafile } = await build({
  entryPoints: ['src/index.ts'],
  outfile: join(out, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  minify: true,
  legalComments: 'linked',
  // Native defaults the runtime overrides replace; never loaded on Forge.
  external: ['onnxruntime-node', 'tokenizers'],
  // onnxruntime-web's Node build, CommonJS.
  alias: { 'onnxruntime-web': resolve('node_modules/onnxruntime-web/dist/ort.node.min.js') },
  define: { __NULLPII_VERSION__: JSON.stringify(coreVersion) },
  plugins: [fixedVersion],
  metafile: true,
  logLevel: 'warning',
});

// Keeps the bundle CommonJS whatever package.json encloses the output directory.
writeFileSync(join(out, 'package.json'), '{ "type": "commonjs" }\n');

for (const f of MODEL_FILES) cpSync(join(modelDir, f), join(out, 'model', f));
const ortDist = resolve('node_modules/onnxruntime-web');
for (const f of WASM_FILES) cpSync(join(ortDist, 'dist', f), join(out, 'wasm', f));

// Forge builds the UI itself from src/frontend; this pass only lists the packages that build ships.
const ui = await build({
  entryPoints: ['src/frontend/index.tsx', 'src/frontend/settings.tsx'],
  outdir: join(out, 'ui'),
  bundle: true,
  platform: 'browser',
  jsx: 'automatic',
  write: false,
  metafile: true,
  logLevel: 'warning',
});

cpSync(resolve('../../LICENSE'), join(out, 'LICENSE'));
cpSync('NOTICE', join(out, 'NOTICE'));
writeFileSync(
  join(out, 'THIRD_PARTY_LICENSES.txt'),
  thirdPartyLicenses([...Object.keys(metafile.inputs), ...Object.keys(ui.metafile.inputs)]),
);

/** The licence text of every npm package in the bundles, by name, then ONNX Runtime's (its npm
 * package ships none). */
function thirdPartyLicenses(inputs) {
  const roots = new Set();
  for (const input of inputs) {
    const m = resolve(input).match(/^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)/);
    if (m) roots.add(m[1]);
  }
  const parts = new Set();
  for (const root of roots) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const files = readdirSync(root).filter((f) => /^(licen[cs]e|copying)/i.test(f));
    if (files.length > 0) {
      const texts = files.map((f) => readFileSync(join(root, f), 'utf8').trim());
      parts.add(`${pkg.name} ${pkg.version} (${pkg.license})\n\n${texts.join('\n\n')}`);
    } else if (`${pkg.name}@${pkg.version}` in KEPT_LICENSES) {
      const kept = KEPT_LICENSES[`${pkg.name}@${pkg.version}`];
      const text = readFileSync(join('licenses', kept), 'utf8').trim();
      parts.add(`${pkg.name} ${pkg.version} (${pkg.license})\n\n${text}`);
    } else if (pkg.name.startsWith('onnxruntime-')) {
      parts.add(
        `${pkg.name} ${pkg.version} (${pkg.license}): ONNX Runtime's licence, at the end of this file.`,
      );
    } else {
      throw new Error(`no licence file in ${relative('.', root)}`);
    }
  }
  // Each entry starts with the package's name and version: sorting the texts sorts by those.
  const sorted = [...parts].sort();
  for (const f of ['onnxruntime-LICENSE.txt', 'onnxruntime-ThirdPartyNotices.txt'])
    sorted.push(readFileSync(join('licenses', f), 'utf8').trim());
  return `${sorted.join(`\n\n${'='.repeat(72)}\n\n`)}\n`;
}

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
