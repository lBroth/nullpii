// SPDX-License-Identifier: Apache-2.0

import { appendAll } from './append-all.js';
import { SessionMismatchError } from './errors.js';
import { sessionPrefixOf } from './session-prefix.js';
import type { RestoreOptions, RestoreResult } from './types/index.js';
import { PLACEHOLDER_REGEX } from './types/index.js';

/** `PiiVault` or `NullPii`. */
export interface RestoreCapable {
  /** Put the session's values back in place of its placeholders. */
  restore(text: string, sessionId: string, options?: RestoreOptions): RestoreResult;
}

/** ~4x a placeholder's length: a stray `{{` cannot grow the buffer without bound. */
const MAX_OPEN_BUFFER = 256;

/** Restore over a stream whose chunks may split a placeholder; `push()` never returns a prefix
 * that could continue in the next chunk. */
export class RestoreStream {
  private buffer = '';
  private totalReplacements = 0;
  private readonly totalByLabel: Partial<Record<string, number>> = {};
  private readonly unknownPlaceholders: string[] = [];
  private readonly foreignPlaceholders: string[] = [];

  constructor(
    private readonly vault: RestoreCapable,
    private readonly sessionId: string,
    private readonly options: RestoreOptions = {},
  ) {}

  /** Feed a chunk; returns the restored text that is safe to emit. */
  push(chunk: string): string {
    if (chunk.length === 0) return '';
    this.buffer += chunk;
    return this.drainSafe();
  }

  /** Drain the buffer and return the result for the whole stream. */
  end(): RestoreResult {
    const remaining = this.buffer;
    this.buffer = '';
    const result = this.restoreSafe(remaining);
    return {
      restored: result,
      replacements: this.totalReplacements,
      replacementsByLabel: { ...this.totalByLabel } as RestoreResult['replacementsByLabel'],
      unknownPlaceholders: [...this.unknownPlaceholders],
      foreignPlaceholders: [...this.foreignPlaceholders],
    };
  }

  private drainSafe(): string {
    const safePos = this.findSafeBoundary();
    if (safePos === 0) return '';
    const safeSlice = this.buffer.slice(0, safePos);
    this.buffer = this.buffer.slice(safePos);
    return this.restoreSafe(safeSlice);
  }

  private findSafeBoundary(): number {
    const lastOpen = this.buffer.lastIndexOf('{{');
    let pos = this.buffer.length;
    if (lastOpen !== -1) {
      const closeAfterOpen = this.buffer.indexOf('}}', lastOpen);
      if (closeAfterOpen === -1) {
        if (this.buffer.length - lastOpen > MAX_OPEN_BUFFER) {
          return this.buffer.length;
        }
        return lastOpen;
      }
    }
    // A trailing `{` may open `{{` with the next chunk.
    if (pos > 0 && this.buffer.charAt(pos - 1) === '{') {
      pos -= 1;
    }
    return pos;
  }

  private restoreSafe(slice: string): string {
    if (slice.length === 0) return '';
    const expectedPrefix = sessionPrefixOf(this.sessionId);
    const strict = this.options.strict === true;
    const re = new RegExp(PLACEHOLDER_REGEX.source, 'g');
    return slice.replace(re, (match, label: string, _idx, foundPrefix: string) => {
      if (foundPrefix !== expectedPrefix) {
        if (strict) {
          throw new SessionMismatchError(expectedPrefix, foundPrefix);
        }
        this.foreignPlaceholders.push(match);
        return match;
      }
      const r = this.vault.restore(match, this.sessionId, this.options);
      if (r.unknownPlaceholders.length > 0) {
        appendAll(this.unknownPlaceholders, r.unknownPlaceholders);
        return match;
      }
      this.totalReplacements += r.replacements;
      const lc = label.toLowerCase();
      this.totalByLabel[lc] = (this.totalByLabel[lc] ?? 0) + r.replacements;
      return r.restored;
    });
  }
}
