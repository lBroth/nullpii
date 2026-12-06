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
//   nullpii-checking:<project id>:<id>
//                           an issue of a deleted project whose check is
//                           queued
//   nullpii-kept:<project id>:<0|1>:<id>
//                           an issue a deleted project still held when it was
//                           checked, valued with the pass that kept it: the
//                           next pass checks it again. Passes
//                           take turns between the two, so the checks of a
//                           pass never add to the notes it goes through.
//   nullpii-deleted:<id>, nullpii-deleted-project:<project id>
//                           Jira said the issue or the project was deleted. A
//                           404 alone never means deleted: an issue security
//                           level also hides an issue from the app. A
//                           project's mark also says when its kept issues are
//                           checked again.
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
const checkingKey = (projectId: string, issueId: string) =>
  `nullpii-checking:${projectId}:${issueId}`;
/** The two turns of the notes passes over a deleted project keep. */
const KEPT_SLOTS = [0, 1] as const;
const keptPrefix = (projectId: string, slot: number) => `nullpii-kept:${projectId}:${slot}:`;
/** Where pass `pass` over a deleted project keeps issues, */
const keptSlot = (pass: number) => pass % KEPT_SLOTS.length;
/** and the notes it goes through: the issues of the project for the first
 * pass, then what the pass before kept. */
const passPrefix = (projectId: string, pass: number) =>
  pass === 0 ? projectPrefix(projectId) : keptPrefix(projectId, keptSlot(pass - 1));
const deletedKey = (issueId: string) => `nullpii-deleted:${issueId}`;
const DELETED_PROJECT_PREFIX = 'nullpii-deleted-project:';
const deletedProjectKey = (projectId: string) => `${DELETED_PROJECT_PREFIX}${projectId}`;

/** How long the app remembers that Jira deleted an issue or a project: long
 * past any scan or check that may still run on it. */
const TOMBSTONE_DAYS = 7;
const TOMBSTONE_MS = TOMBSTONE_DAYS * 24 * 3600 * 1000;
/** How often the issues a deleted project still holds are checked again. */
export const RECHECK_EVERY_MS = 6 * 3600 * 1000;
/** Marks read per query: the most Forge returns. */
const QUERY_LIMIT = 100;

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

/** Notes the project of an issue the app has not noted yet. A note already
 * there is left alone: issue events keep it current, and the project this
 * scan read may be older than a move an event already noted. */
export async function noteNewIssue(projectId: string, issueId: string): Promise<void> {
  if (projectId === '') return;
  // The project's note first: a run stopped between the two writes leaves
  // one more note to check, never an issue the project's notes miss.
  await kvs.set(indexKey(projectId, issueId), issueId);
  try {
    await kvs.set(projectOfKey(issueId), projectId, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch (err) {
    const noted = await kvs.get<string>(projectOfKey(issueId));
    // Not there: the write failed for another reason.
    if (noted === undefined) throw err;
    if (noted === projectId) return;
    // Read once more: a move event noting this very project may be between
    // its note and its record. Any later issue event or scan of the issue
    // writes the note again (reindexIfKnown, the first write above).
    if ((await kvs.get<string>(projectOfKey(issueId))) !== projectId) {
      await kvs.delete(indexKey(projectId, issueId));
    }
  }
}

/** Moves the note of an issue the app keeps something about to its project
 * now, or writes it again when the project is the same (a note a race took
 * away is back); an issue it knows nothing of is left to its first scan. */
export async function reindexIfKnown(projectId: string, issueId: string): Promise<void> {
  const before = await kvs.get<string>(projectOfKey(issueId));
  if (before === undefined) return;
  if (before === projectId) await kvs.set(indexKey(projectId, issueId), issueId);
  else await indexIssue(projectId, issueId);
}

/** Up to `limit` issues pass `pass` over a deleted project still has to go
 * through: `[note key, issue id]`. Always the first page: query cursors may
 * not be stable, so the caller moves the notes it has dealt with aside
 * ({@link startCheck}) and asks again. */
export async function passPage(
  projectId: string,
  pass: number,
  limit: number,
): Promise<Array<[string, string]>> {
  const page = await kvs
    .query()
    .where('key', WhereConditions.beginsWith(passPrefix(projectId, pass)))
    .limit(limit)
    .getMany<unknown>();
  // The id ends the key: a kept note's value is the pass that kept it.
  return page.results.map(({ key }) => [key, key.slice(key.lastIndexOf(':') + 1)]);
}

/** Takes an issue of a deleted project off the notes a pass goes through
 * while its check is queued; the check concludes it ({@link concludeCheck}).
 * The checks are queued first (a run stopped before would otherwise leave
 * notes no check ever concludes), so a check may already be over: its note
 * is then gone, and nothing is set aside. */
export async function startCheck(noteKey: string, projectId: string, issueId: string) {
  await kvs.set(checkingKey(projectId, issueId), issueId);
  // Gone: the check ended already, and the checking key just written would
  // stay. Read after the write, so a check ending in between is seen too.
  if ((await kvs.get(noteKey)) === undefined) await kvs.delete(checkingKey(projectId, issueId));
  else await kvs.delete(noteKey);
}

/** Ends the check of an issue of a deleted project, made by pass `pass`.
 * `kept`: Jira still has it in that project, or the check was given up, so
 * the next pass checks it again, if the app still knows the issue there;
 * not kept when it was forgotten or moved. */
export async function concludeCheck(
  projectId: string,
  issueId: string,
  pass: number,
  kept: boolean,
) {
  if (kept && (await kvs.get<string>(projectOfKey(issueId))) === projectId) {
    await kvs.set(`${keptPrefix(projectId, keptSlot(pass))}${issueId}`, pass);
  }
  // The note the pass went through too, should the check end before the
  // pass set it aside; only the one the pass before kept, not a newer one a
  // later pass wrote in the same place (a late duplicate check).
  const source = `${passPrefix(projectId, pass)}${issueId}`;
  if (pass === 0 || (await kvs.get<number>(source)) === pass - 1) await kvs.delete(source);
  await kvs.delete(checkingKey(projectId, issueId));
}

/** A mark that something was deleted, until a time. */
interface Tombstone {
  /** Epoch ms. */
  readonly until: number;
  /** Epoch ms, for a project: when its kept issues are next checked, */
  readonly recheckAt?: number;
  /** and the number of that pass (the first, on the event, is 0). */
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

/** A key past its TTL may still be read for a while: the time in the value
 * is the one that counts. */
async function marked(key: string): Promise<boolean> {
  const value = await kvs.get<Tombstone>(key);
  return value !== undefined && value.until > Date.now();
}

export const markIssueDeleted = (issueId: string) => mark(deletedKey(issueId), false);
export const isIssueDeleted = (issueId: string) => marked(deletedKey(issueId));
export const markProjectDeleted = (projectId: string) => mark(deletedProjectKey(projectId), true);
export const isProjectDeleted = (projectId: string) => marked(deletedProjectKey(projectId));

/** A pass over the issues a deleted project still holds. */
export interface Pass {
  readonly projectId: string;
  readonly pass: number;
}

/** Starts a pass over each deleted project whose kept issues are due to be
 * checked again, and sets the next one {@link RECHECK_EVERY_MS} later; the
 * number of passes started. Until the mark expires: past that, what is still
 * kept stays. A project whose last pass kept nothing waits for the next
 * time, without a pass (a late check may still keep an issue). Each pass is
 * started before its mark moves on: a run stopped between the two starts it
 * again next time, and a pass started twice does no harm. */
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
    ...(projectId === undefined
      ? []
      : [
          kvs.delete(indexKey(projectId, issueId)),
          kvs.delete(checkingKey(projectId, issueId)),
          ...KEPT_SLOTS.map((slot) => kvs.delete(`${keptPrefix(projectId, slot)}${issueId}`)),
        ]),
  ]);
}
