// SPDX-License-Identifier: Apache-2.0
//
// What the app keeps per issue in Forge's key-value store, keyed by issue id
// (a key changes when the issue moves project):
//
//   nullpii-state:<id>      the findings and the redaction counts: what the
//                           panel and the Rovo action trust. Only the app can
//                           write it; the issue property is a mirror anyone
//                           who can edit the issue can overwrite.
//   nullpii-failed:<id>     the app gave up scanning the issue: a reason code
//   nullpii-lock:<id>       held while a scan of the issue runs
//   nullpii-queued:<id>     set when the panel queues a scan, so it queues one
//                           per stale state, not one per poll
//   nullpii-in:<project id>:<id>
//                           the issue was in that project when last scanned:
//                           Jira sends no issue events when a whole project
//                           is deleted, so this is how its issues are found
//   nullpii-originals:<id>  the originals, a secret (see originals.ts)
//
// Counts, offsets, ids and reason codes only, outside the secret.

import { randomUUID } from 'node:crypto';
import { WhereConditions, kvs } from '@forge/kvs';
import type { IssueFindings } from './findings.js';
import { deleteOriginals } from './originals.js';

const stateKey = (issueId: string) => `nullpii-state:${issueId}`;
export const lockKey = (issueId: string) => `nullpii-lock:${issueId}`;
export const queuedKey = (issueId: string) => `nullpii-queued:${issueId}`;
const failedKey = (issueId: string) => `nullpii-failed:${issueId}`;
const projectPrefix = (projectId: string) => `nullpii-in:${projectId}:`;
export const indexKey = (projectId: string, issueId: string) =>
  `${projectPrefix(projectId)}${issueId}`;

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
 * over with an atomic swap. When the swap shows someone else took it over
 * first, the hold just written is let go and nothing is written back: a hold
 * written back could belong to an owner that already finished, and would
 * block the key until it expires. The key may then be free while that other
 * owner runs; the scan queue's concurrency key still runs one scan at a time. */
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
    await release(key, hold.token);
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

/** Why the app gave up scanning an issue: a short code, never text. */
export interface Failure {
  /** `jira-<status>` for a Jira refusal, `error` for anything else. */
  readonly reason: string;
  readonly at: string;
}

export async function readFailure(issueId: string): Promise<Failure | null> {
  return (await kvs.get<Failure>(failedKey(issueId))) ?? null;
}

export async function writeFailure(issueId: string, reason: string): Promise<void> {
  await kvs.set(failedKey(issueId), { reason, at: new Date().toISOString() } satisfies Failure);
}

export async function clearFailure(issueId: string): Promise<void> {
  await kvs.delete(failedKey(issueId));
}

/** Notes that the issue is in the project. */
export async function indexIssue(projectId: string, issueId: string): Promise<void> {
  if (projectId !== '') await kvs.set(indexKey(projectId, issueId), issueId);
}

/** The most keys one query returns. */
const QUERY_LIMIT = 100;

/** The issues noted in the project: `[index key, issue id]`. */
export async function indexedIssues(projectId: string): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  let cursor: string | undefined;
  do {
    let query = kvs
      .query()
      .where('key', WhereConditions.beginsWith(projectPrefix(projectId)))
      .limit(QUERY_LIMIT);
    if (cursor !== undefined) query = query.cursor(cursor);
    const page = await query.getMany<string>();
    for (const { key, value } of page.results) out.push([key, value]);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return out;
}

export async function dropIndexKey(key: string): Promise<void> {
  await kvs.delete(key);
}

/** Everything the app keeps about an issue, the originals included. */
export async function forgetIssue(issueId: string, projectId = ''): Promise<void> {
  await Promise.all([
    deleteOriginals(issueId),
    kvs.delete(stateKey(issueId)),
    kvs.delete(lockKey(issueId)),
    kvs.delete(queuedKey(issueId)),
    kvs.delete(failedKey(issueId)),
    ...(projectId === '' ? [] : [kvs.delete(indexKey(projectId, issueId))]),
  ]);
}
