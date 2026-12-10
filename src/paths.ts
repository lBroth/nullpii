// SPDX-License-Identifier: Apache-2.0

import { constants, access } from 'node:fs/promises';
import { isAbsolute, normalize, relative, resolve } from 'node:path';
import { InvalidPathError } from './errors.js';

/** Other failures than a missing path are raised, so an unreadable model is not called missing. */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** Resolve `userPath` against `cwd`, refusing anything that ends up outside it.
 * @throws {InvalidPathError} if the path is unsafe. */
export function resolveSafePath(userPath: string, cwd: string = process.cwd()): string {
  const base = resolve(cwd);
  const candidate = isAbsolute(userPath) ? normalize(userPath) : resolve(base, userPath);
  // Not a prefix test: `/cache-evil` starts with `/cache`.
  const rel = relative(base, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new InvalidPathError(userPath);
  }
  return candidate;
}
