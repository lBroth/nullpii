// SPDX-License-Identifier: Apache-2.0
// The model files the app ships must be the ones nano-model.json pins (shrink_model.py builds them).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** nano-model.json, next to this package's package.json. */
export const NANO_PINS = new URL('../nano-model.json', import.meta.url);

/** The pinned files: name → { bytes, sha256 }. */
export function pinnedFiles(pinsPath = NANO_PINS) {
  return JSON.parse(readFileSync(pinsPath, 'utf8')).files;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Why `path` is not the pinned file, or null when it is. */
function mismatch(path, pin) {
  if (!existsSync(path)) return 'missing';
  const bytes = statSync(path).size;
  if (bytes !== pin.bytes) return `${bytes} bytes, pinned ${pin.bytes}`;
  const digest = sha256(path);
  return digest === pin.sha256
    ? null
    : `SHA-256 ${digest.slice(0, 12)}…, pinned ${pin.sha256.slice(0, 12)}…`;
}

/** Throws naming every file of `dir` that is not the pinned one. */
export function checkModelDir(dir, files = pinnedFiles()) {
  const wrong = Object.entries(files)
    .map(([name, pin]) => [name, mismatch(join(dir, name), pin)])
    .filter(([, why]) => why !== null);
  if (wrong.length > 0) {
    const lines = wrong.map(([name, why]) => `  ${name}: ${why}`).join('\n');
    throw new Error(`${dir} is not the model nano-model.json pins:\n${lines}`);
  }
}
