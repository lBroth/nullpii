// SPDX-License-Identifier: Apache-2.0
//
// What the app keeps per issue in Forge's key-value store, keyed by issue id
// (a key changes when the issue moves project):
//
//   nullpii-state:<id>      the findings and the redaction counts: what the
//                           panel and the Rovo action trust. Only the app can
//                           write it; the issue property is a mirror anyone
//                           who can edit the issue can overwrite.
//   nullpii-failed:<id>     the app gave up scanning the issue's text: a
//                           reason code and the hash of that text
//   nullpii-attempts:<id>   scans started on the issue's current text, counted
//                           before any work, so a scan killed by a timeout
//                           counts too
//   nullpii-lock:<id>       held while a scan of the issue runs
//   nullpii-queued:<id>     set when the panel queues a scan, so it queues one
//                           per stale state, not one per poll
//   nullpii-in:<project id>:<id>, nullpii-project-of:<id>
//                           the project the issue is in, both ways: Jira sends
//                           no issue events when a whole project is deleted,
//                           so this is how its issues are found
//   nullpii-deleted:<id>, nullpii-deleted-project:<project id>
//                           Jira said the issue or the project was deleted. A
//                           404 alone never means deleted: an issue security
//                           level also hides an issue from the app.
//   nullpii-originals:<id>  the originals, a secret (see originals.ts)
//
// Counts, offsets, ids, hashes and reason codes only, outside the secret.

import { randomUUID } from 'node:crypto';
import { WhereConditions, kvs } from '@forge/kvs';
import type { IssueFindings } from './findings.js';
import { type OriginalsRecord, deleteOriginals, writeOriginals } from './originals.js';

const stateKey = (issueId: string) => `nullpii-state:${issueId}`;
const failedKey = (issueId: string) => `nullpii-failed:${issueId}`;
const attemptsKey = (issueId: string) => `nullpii-attempts:${issueId}`;
export const lockKey = (issueId: string) => `nullpii-lock:${issueId}`;
export const queuedKey = (issueId: string) => `nullpii-queued:${issueId}`;
const projectPrefix = (projectId: string) => `nullpii-in:${projectId}:`;
export const indexKey = (projectId: string, issueId: string) =>
  `${projectPrefix(projectId)}${issueId}`;
const projectOfKey = (issueId: string) => `nullpii-project-of:${issueId}`;
const deletedKey = (issueId: string) => `nullpii-deleted:${issueId}`;
const deletedProjectKey = (projectId: string) => `nullpii-deleted-project:${projectId}`;

/** How long the app remembers that Jira deleted an issue or a project: long
 * past any scan or check that may still run on it. */
const TOMBSTONE_DAYS = 7;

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

/** Clears the queued mark of an issue: its scan ran, or was given up. */
export async function clearQueued(issueId: string): Promise<void> {
  await kvs.delete(queuedKey(issueId));
}

/** Why the app gave up scanning an issue: a short code, never text. */
export interface Failure {
  /** `jira-<status>` for a Jira refusal, `stopped` for scans killed before
   * they could fail (timeout, memory), `error` for anything else. */
  readonly reason: string;
  /** The hash of the issue's text it gave up on (`''` when the failure came
   * before the text was read): a new text is scanned anew. */
  readonly hash: string;
  readonly at: string;
}

export async function readFailure(issueId: string): Promise<Failure | null> {
  return (await kvs.get<Failure>(failedKey(issueId))) ?? null;
}

export async function writeFailure(issueId: string, reason: string, hash: string): Promise<void> {
  const failure: Failure = { reason, hash, at: new Date().toISOString() };
  await kvs.set(failedKey(issueId), failure);
}

export async function clearFailure(issueId: string): Promise<void> {
  await kvs.delete(failedKey(issueId));
}

/** Scans started on one text of an issue. */
interface Attempts {
  readonly hash: string;
  readonly count: number;
}

/** Counts a scan started on the text with `hash`, and returns its number:
 * 1 for the first scan of a text. The caller holds the issue's lock. */
export async function countAttempt(issueId: string, hash: string): Promise<number> {
  const before = await kvs.get<Attempts>(attemptsKey(issueId));
  const count = before?.hash === hash ? before.count + 1 : 1;
  await kvs.set(attemptsKey(issueId), { hash, count } satisfies Attempts);
  return count;
}

export async function clearAttempts(issueId: string): Promise<void> {
  await kvs.delete(attemptsKey(issueId));
}

/** Notes that the issue is in the project, and no longer in the one it was
 * noted in before. */
export async function indexIssue(projectId: string, issueId: string): Promise<void> {
  if (projectId === '') return;
  const before = await kvs.get<string>(projectOfKey(issueId));
  if (before !== undefined && before !== projectId) await kvs.delete(indexKey(before, issueId));
  await kvs.set(indexKey(projectId, issueId), issueId);
  if (before !== projectId) await kvs.set(projectOfKey(issueId), projectId);
}

/** Moves the note of an issue the app keeps something about to its project
 * now; an issue it knows nothing of is left to its first scan. */
export async function reindexIfKnown(projectId: string, issueId: string): Promise<void> {
  const before = await kvs.get<string>(projectOfKey(issueId));
  if (before !== undefined && before !== projectId) await indexIssue(projectId, issueId);
}

/** Up to `limit` issues noted in the project: `[index key, issue id]`. Always
 * the first page: query cursors may not be stable, so the caller removes the
 * notes it has dealt with and asks again. */
export async function indexPage(
  projectId: string,
  limit: number,
): Promise<Array<[string, string]>> {
  const page = await kvs
    .query()
    .where('key', WhereConditions.beginsWith(projectPrefix(projectId)))
    .limit(limit)
    .getMany<string>();
  return page.results.map(({ key, value }) => [key, value]);
}

export async function dropIndexKey(key: string): Promise<void> {
  await kvs.delete(key);
}

/** A mark that something was deleted, until a time. */
interface Tombstone {
  /** Epoch ms. */
  readonly until: number;
}

async function mark(key: string): Promise<void> {
  const until = Date.now() + TOMBSTONE_DAYS * 24 * 3600 * 1000;
  await kvs.set(key, { until } satisfies Tombstone, {
    ttl: { value: TOMBSTONE_DAYS, unit: 'DAYS' },
  });
}

/** A key past its TTL may still be read for a while: the time in the value
 * is the one that counts. */
async function marked(key: string): Promise<boolean> {
  const value = await kvs.get<Tombstone>(key);
  return value !== undefined && value.until > Date.now();
}

export const markIssueDeleted = (issueId: string) => mark(deletedKey(issueId));
export const isIssueDeleted = (issueId: string) => marked(deletedKey(issueId));
export const markProjectDeleted = (projectId: string) => mark(deletedProjectKey(projectId));
export const isProjectDeleted = (projectId: string) => marked(deletedProjectKey(projectId));

/** Stores the originals of an issue, unless Jira deleted it. The mark is read
 * again after the write: a deletion that cleared the issue meanwhile would
 * otherwise miss the secret written after it. `false` when refused. */
export async function saveOriginals(
  issueId: string,
  records: readonly OriginalsRecord[],
): Promise<boolean> {
  if (await isIssueDeleted(issueId)) return false;
  await writeOriginals(issueId, records);
  if (!(await isIssueDeleted(issueId))) return true;
  await deleteOriginals(issueId);
  return false;
}

/** Everything the app keeps about an issue, the originals included. Only for
 * an issue Jira said it deleted. */
export async function forgetIssue(issueId: string): Promise<void> {
  const projectId = await kvs.get<string>(projectOfKey(issueId));
  await Promise.all([
    deleteOriginals(issueId),
    kvs.delete(stateKey(issueId)),
    kvs.delete(lockKey(issueId)),
    kvs.delete(queuedKey(issueId)),
    kvs.delete(failedKey(issueId)),
    kvs.delete(attemptsKey(issueId)),
    kvs.delete(projectOfKey(issueId)),
    ...(projectId === undefined ? [] : [kvs.delete(indexKey(projectId, issueId))]),
  ]);
}
