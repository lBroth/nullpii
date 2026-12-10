// SPDX-License-Identifier: Apache-2.0

import { CREDENTIAL_KEY_BEFORE } from './credential-keys.js';

/** With the stray punctuation span boundaries carry. */
const UUID_SHAPE = /^\W*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\W*$/i;

const KEY_WINDOW_CHARS = 48;

const ACCOUNT_LABEL = 'account_number';
const SECRET_LABEL = 'secret';

/**
 * The model calls minted UUIDs (`/tmp/42721e36-…/out.log`) account numbers; masked, they break an
 * agent's paths and commands. Drop them, or relabel `secret` after a credential key (a Heroku
 * API key). Run before the recognizers see model spans, which they defer to.
 */
export function resolveUuidAccountNumbers<T extends { label: string; start: number; end: number }>(
  spans: T[],
  text: string,
): T[] {
  const out: T[] = [];
  for (const s of spans) {
    if (s.label !== ACCOUNT_LABEL || !UUID_SHAPE.test(text.slice(s.start, s.end))) {
      out.push(s);
    } else if (followsCredentialKey(text, s.start)) {
      out.push({ ...s, label: SECRET_LABEL });
    }
  }
  return out;
}

function followsCredentialKey(text: string, start: number): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const before = text.slice(Math.max(lineStart, start - KEY_WINDOW_CHARS), start);
  return CREDENTIAL_KEY_BEFORE.test(before);
}
