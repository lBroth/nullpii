// SPDX-License-Identifier: Apache-2.0
// Per-issue records in Forge's key-value store, keyed by issue id (a key changes on a move).
// Counts, offsets, ids, hashes and reason codes only: the originals live in secret storage.

import { randomUUID } from 'node:crypto';
import { WhereConditions, kvs } from '@forge/kvs';
import type { IssueFindings } from './findings.js';
import { type OriginalsRecord, deleteOriginals, writeOriginals } from './originals.js';

const stateKey = (issueId: string) => `nullpii-state:${issueId}`;
const failedKey = (issueId: string) => `nullpii-failed:${issueId}`;
const attemptsKey = (issueId: string) => `nullpii-attempts:${issueId}`;
/** The key of an issue's scan lock. */
export const lockKey = (issueId: string) => `nullpii-lock:${issueId}`;
/** The key that marks an issue's scan as queued. */
export const queuedKey = (issueId: string) => `nullpii-queued:${issueId}`;
// Jira sends no issue events when a project is deleted: these notes are how its issues are found.
const projectPrefix = (projectId: string) => `nullpii-in:${projectId}:`;
const indexKey = (projectId: string, issueId: string) => `${projectPrefix(projectId)}${issueId}`;
const projectOfKey = (issueId: string) => `nullpii-project-of:${issueId}`;
const checkingKey = (projectId: string, issueId: string) =>
  `nullpii-checking:${projectId}:${issueId}`;
// Passes over a deleted project alternate between two slots: a pass never adds to what it reads.
const KEPT_SLOTS = [0, 1] as const;
const keptPrefix = (projectId: string, slot: number) => `nullpii-kept:${projectId}:${slot}:`;
const keptSlot = (pass: number) => pass % KEPT_SLOTS.length;
const passPrefix = (projectId: string, pass: number) =>
  pass === 0 ? projectPrefix(projectId) : keptPrefix(projectId, keptSlot(pass - 1));
const deletedKey = (issueId: string) => `nullpii-deleted:${issueId}`;
const DELETED_PROJECT_PREFIX = 'nullpii-deleted-project:';
const deletedProjectKey = (projectId: string) => `${DELETED_PROJECT_PREFIX}${projectId}`;

/** Long past any scan or check that may still run on a deleted issue. */
const TOMBSTONE_DAYS = 7;
const TOMBSTONE_MS = TOMBSTONE_DAYS * 24 * 3600 * 1000;
const RECHECK_EVERY_MS = 6 * 3600 * 1000;
/** The most results Forge returns per query. */
const QUERY_LIMIT = 100;

/** The findings the app trusts: only the app writes them, unlike the issue property. */
export async function readState(issueId: string): Promise<IssueFindings | null> {
  return (await kvs.get<IssueFindings>(stateKey(issueId))) ?? null;
}

/** Stores the findings the app trusts (see {@link readState}). */
export async function writeState(issueId: string, value: IssueFindings): Promise<void> {
  await kvs.set(stateKey(issueId), value);
}

interface Hold {
  readonly token: string;
  readonly until: number;
}

/** Takes `key` for `seconds`: the token to release it with, or `null` when it is held. */
export async function acquire(key: string, seconds: number): Promise<string | null> {
  const hold: Hold = { token: randomUUID(), until: Date.now() + seconds * 1000 };
  const ttl = { value: seconds, unit: 'SECONDS' as const };
  try {
    await kvs.set(key, hold, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    return hold.token;
  } catch (err) {
    const held = await kvs.get<Hold>(key);
    if (held === undefined) throw err;
    // Forge may serve a key up to 48 h past its TTL: the expiry in the value is what counts.
    // https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-basic-api/
    if (held.until > Date.now()) return null;
    const swapped = await kvs.set<Hold>(key, hold, {
      keyPolicy: 'OVERRIDE',
      returnValue: 'PREVIOUS',
      ttl,
    });
    const previous = swapped?.value;
    if (previous === undefined || previous.token === held.token) return hold.token;
    // Lost the takeover: writing the winner's hold back could block the key after it finished.
    // The key may be free while the winner runs; the queue's concurrency key keeps scans serial.
    await release(key, hold.token);
    return null;
  }
}

/** Lets go of `key` if `token` still holds it. */
export async function release(key: string, token: string): Promise<void> {
  const held = await kvs.get<Hold>(key);
  if (held?.token === token) await kvs.delete(key);
}

/** Clears an issue's queued mark: its scan ran, or was given up. */
export async function clearQueued(issueId: string): Promise<void> {
  await kvs.delete(queuedKey(issueId));
}

interface Failure {
  /** `jira-<status>`, `stopped` (killed by a timeout or out of memory) or `error`. */
  readonly reason: string;
  /** The hash of the text given up on; `''` when the text was never read. */
  readonly hash: string;
  readonly at: string;
}

/** Why the app last gave up on the issue, or `null`. */
export async function readFailure(issueId: string): Promise<Failure | null> {
  return (await kvs.get<Failure>(failedKey(issueId))) ?? null;
}

/** Records giving up on the issue's text with `hash`, and why. */
export async function writeFailure(issueId: string, reason: string, hash: string): Promise<void> {
  const failure: Failure = { reason, hash, at: new Date().toISOString() };
  await kvs.set(failedKey(issueId), failure);
}

/** Forgets the issue's last failure. */
export async function clearFailure(issueId: string): Promise<void> {
  await kvs.delete(failedKey(issueId));
}

interface Attempts {
  readonly hash: string;
  readonly count: number;
}

/** Counts a scan of the text with `hash` and returns its number; the caller holds the lock. */
export async function countAttempt(issueId: string, hash: string): Promise<number> {
  const before = await kvs.get<Attempts>(attemptsKey(issueId));
  const count = before?.hash === hash ? before.count + 1 : 1;
  await kvs.set(attemptsKey(issueId), { hash, count } satisfies Attempts);
  return count;
}

/** Resets the count of the issue's scan attempts. */
export async function clearAttempts(issueId: string): Promise<void> {
  await kvs.delete(attemptsKey(issueId));
}

/** Notes the issue under `projectId`, and drops the note under its previous project. */
export async function indexIssue(projectId: string, issueId: string): Promise<void> {
  if (projectId === '') return;
  const before = await kvs.get<string>(projectOfKey(issueId));
  if (before !== undefined && before !== projectId) await kvs.delete(indexKey(before, issueId));
  await kvs.set(indexKey(projectId, issueId), issueId);
  if (before !== projectId) await kvs.set(projectOfKey(issueId), projectId);
}

/** Notes the project of an issue not noted yet; an existing note (kept current by events) wins. */
export async function noteNewIssue(projectId: string, issueId: string): Promise<void> {
  if (projectId === '') return;
  // Project note first: a run stopped between the writes leaves an extra note, never a missing one.
  await kvs.set(indexKey(projectId, issueId), issueId);
  try {
    await kvs.set(projectOfKey(issueId), projectId, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch (err) {
    const noted = await kvs.get<string>(projectOfKey(issueId));
    if (noted === undefined) throw err;
    if (noted === projectId) return;
    // Read again: a move event to this project may be between its two writes.
    if ((await kvs.get<string>(projectOfKey(issueId))) !== projectId) {
      await kvs.delete(indexKey(projectId, issueId));
    }
  }
}

/** Re-notes an issue the app already knows under `projectId`; unknown issues wait for a scan. */
export async function reindexIfKnown(projectId: string, issueId: string): Promise<void> {
  const before = await kvs.get<string>(projectOfKey(issueId));
  if (before === undefined) return;
  if (before === projectId) await kvs.set(indexKey(projectId, issueId), issueId);
  else await indexIssue(projectId, issueId);
}

/** The first `limit` notes `pass` still has to check, as `[note key, issue id]`. */
export async function passPage(
  projectId: string,
  pass: number,
  limit: number,
): Promise<Array<[string, string]>> {
  // Always the first page: cursors may not be stable, so callers move handled notes aside.
  const page = await kvs
    .query()
    .where('key', WhereConditions.beginsWith(passPrefix(projectId, pass)))
    .limit(limit)
    .getMany<unknown>();
  // The id ends the key; a kept note's value is the pass that kept it.
  return page.results.map(({ key }) => [key, key.slice(key.lastIndexOf(':') + 1)]);
}

/** Moves a note aside while its check is queued; the check may already have concluded. */
export async function startCheck(noteKey: string, projectId: string, issueId: string) {
  await kvs.set(checkingKey(projectId, issueId), issueId);
  // Read after the write, so a check that ended in between is seen too.
  if ((await kvs.get(noteKey)) === undefined) await kvs.delete(checkingKey(projectId, issueId));
  else await kvs.delete(noteKey);
}

/** Ends a check made by `pass`; `kept` puts the issue on the next pass if still noted there. */
export async function concludeCheck(
  projectId: string,
  issueId: string,
  pass: number,
  kept: boolean,
) {
  if (kept && (await kvs.get<string>(projectOfKey(issueId))) === projectId) {
    await kvs.set(`${keptPrefix(projectId, keptSlot(pass))}${issueId}`, pass);
  }
  // Only the note the previous pass wrote: a later pass may reuse the slot (late duplicate check).
  const source = `${passPrefix(projectId, pass)}${issueId}`;
  if (pass === 0 || (await kvs.get<number>(source)) === pass - 1) await kvs.delete(source);
  await kvs.delete(checkingKey(projectId, issueId));
}

interface Tombstone {
  readonly until: number;
  /** Projects only: when the kept issues are next checked, and by which pass. */
  readonly recheckAt?: number;
  readonly pass?: number;
}

async function mark(key: string, recheck: boolean): Promise<void> {
  const now = Date.now();
  const value: Tombstone = {
    until: now + TOMBSTONE_MS,
    ...(recheck ? { recheckAt: now + RECHECK_EVERY_MS, pass: 0 } : {}),
  };
  await kvs.set(key, value, { ttl: { value: TOMBSTONE_DAYS, unit: 'DAYS' } });
}

/** Forge may serve a key up to 48 h past its TTL: the expiry in the value counts.
 * https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-basic-api/ */
async function marked(key: string): Promise<boolean> {
  const value = await kvs.get<Tombstone>(key);
  return value !== undefined && value.until > Date.now();
}

/** Only Jira's delete events mark an issue or project deleted: a 404 may be a security level. */
export const markIssueDeleted = (issueId: string) => mark(deletedKey(issueId), false);
/** Whether the issue was marked deleted in the last {@link TOMBSTONE_DAYS} days. */
export const isIssueDeleted = (issueId: string) => marked(deletedKey(issueId));
/** Marks a project deleted; passes over its kept issues follow every few hours. */
export const markProjectDeleted = (projectId: string) => mark(deletedProjectKey(projectId), true);
/** Whether the project was marked deleted in the last {@link TOMBSTONE_DAYS} days. */
export const isProjectDeleted = (projectId: string) => marked(deletedProjectKey(projectId));

interface Pass {
  readonly projectId: string;
  readonly pass: number;
}

/** Starts due passes over deleted projects' kept issues until each mark expires; how many. */
export async function startDuePasses(start: (pass: Pass) => Promise<void>): Promise<number> {
  let started = 0;
  const now = Date.now();
  let cursor: string | undefined;
  do {
    let query = kvs
      .query()
      .where('key', WhereConditions.beginsWith(DELETED_PROJECT_PREFIX))
      .limit(QUERY_LIMIT);
    if (cursor !== undefined) query = query.cursor(cursor);
    const page = await query.getMany<Tombstone>();
    for (const { key, value } of page.results) {
      if (value.until <= now || (value.recheckAt ?? 0) > now) continue;
      const ttl = { value: Math.ceil((value.until - now) / 1000), unit: 'SECONDS' as const };
      const projectId = key.slice(DELETED_PROJECT_PREFIX.length);
      const last = value.pass ?? 0;
      const kept = (await passPage(projectId, last + 1, 1)).length > 0;
      // No pass if the last kept nothing, yet the mark moves on: a late check may keep one later.
      // Start before the mark moves on: a run stopped in between starts it again, harmlessly.
      if (kept) {
        await start({ projectId, pass: last + 1 });
        started++;
      }
      const pass = kept ? last + 1 : last;
      await kvs.set(key, { ...value, recheckAt: now + RECHECK_EVERY_MS, pass }, { ttl });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return started;
}

/** Stores the originals unless Jira deleted the issue; `false` when refused. */
export async function saveOriginals(
  issueId: string,
  records: readonly OriginalsRecord[],
): Promise<boolean> {
  if (await isIssueDeleted(issueId)) return false;
  await writeOriginals(issueId, records);
  // Checked again: a deletion during the write would have cleared before the secret landed.
  if (!(await isIssueDeleted(issueId))) return true;
  await deleteOriginals(issueId);
  return false;
}

/** Deletes everything kept about an issue, originals included; only for one Jira deleted. */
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
    ...(projectId === undefined
      ? []
      : [
          kvs.delete(indexKey(projectId, issueId)),
          kvs.delete(checkingKey(projectId, issueId)),
          ...KEPT_SLOTS.map((slot) => kvs.delete(`${keptPrefix(projectId, slot)}${issueId}`)),
        ]),
  ]);
}
