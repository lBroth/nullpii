// SPDX-License-Identifier: Apache-2.0
//
// What the app keeps per issue in Forge's key-value store, keyed by issue id
// (a key changes when the issue moves project):
//
//   nullpii-state:<id>      the findings and the redaction counts: what the
//                           panel and the Rovo action trust. Only the app can
//                           write it; the issue property is a mirror anyone
//                           who can edit the issue can overwrite.
//   nullpii-lock:<id>       held while a scan of the issue runs
//   nullpii-queued:<id>     set when the panel queues a scan, so it queues one
//                           per stale state, not one per poll
//   nullpii-originals:<id>  the originals, a secret (see originals.ts)
//
// Counts and offsets only, outside the secret.

import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import type { IssueFindings } from './findings.js';
import { deleteOriginals } from './originals.js';

const stateKey = (issueId: string) => `nullpii-state:${issueId}`;
export const lockKey = (issueId: string) => `nullpii-lock:${issueId}`;
export const queuedKey = (issueId: string) => `nullpii-queued:${issueId}`;

export async function readState(issueId: string): Promise<IssueFindings | null> {
  return (await kvs.get<IssueFindings>(stateKey(issueId))) ?? null;
}

export async function writeState(issueId: string, value: IssueFindings): Promise<void> {
  await kvs.set(stateKey(issueId), value);
}

/** A key held until a time. */
interface Hold {
  readonly token: string;
  /** Epoch ms. */
  readonly until: number;
}

/** Takes `key` for `seconds`; the token to release it with, or `null` when
 * someone holds it.
 *
 * `FAIL_IF_EXISTS` makes taking a free key atomic. A key past its TTL may
 * still be read (and so still exist) for up to 48 hours
 * (https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-basic-api/),
 * so the expiry that counts is the one in the value; an expired hold is taken
 * over with an atomic swap, and given back if the swap shows someone else took
 * it over first. */
export async function acquire(key: string, seconds: number): Promise<string | null> {
  const hold: Hold = { token: randomUUID(), until: Date.now() + seconds * 1000 };
  const ttl = { value: seconds, unit: 'SECONDS' as const };
  try {
    await kvs.set(key, hold, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    return hold.token;
  } catch (err) {
    const held = await kvs.get<Hold>(key);
    // Not there: the write failed for another reason.
    if (held === undefined) throw err;
    if (held.until > Date.now()) return null;
    const swapped = await kvs.set<Hold>(key, hold, {
      keyPolicy: 'OVERRIDE',
      returnValue: 'PREVIOUS',
      ttl,
    });
    const previous = swapped?.value;
    if (previous === undefined || previous.token === held.token) return hold.token;
    const left = Math.ceil((previous.until - Date.now()) / 1000);
    if (left > 0) await kvs.set(key, previous, { ttl: { value: left, unit: 'SECONDS' } });
    return null;
  }
}

/** Lets go of `key` if `token` still holds it. */
export async function release(key: string, token: string): Promise<void> {
  const held = await kvs.get<Hold>(key);
  if (held?.token === token) await kvs.delete(key);
}

/** Clears the queued mark of an issue: its scan ran. */
export async function clearQueued(issueId: string): Promise<void> {
  await kvs.delete(queuedKey(issueId));
}

/** Everything the app keeps about an issue, the originals included. */
export async function forgetIssue(issueId: string): Promise<void> {
  await Promise.all([
    deleteOriginals(issueId),
    kvs.delete(stateKey(issueId)),
    kvs.delete(lockKey(issueId)),
    kvs.delete(queuedKey(issueId)),
  ]);
}
