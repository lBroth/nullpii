// SPDX-License-Identifier: Apache-2.0
//
// The app's function handlers (CommonJS once bundled, as Forge requires).
//
//   onIssueEvent      issue created or its text edited → queue a scan; any
//                     issue event notes the issue's project (it may have moved)
//   onIssueDeleted    issue deleted → forget all the app kept about it
//   onProjectDeleted  project deleted → queue forgetting each of its issues
//                     (cleanup.ts)
//   scanIssue         the queue's consumer: scan the text, replace each
//                     finding in the issue with a placeholder (redact.ts),
//                     keep the originals in secret storage, store the counts;
//                     and the clearing jobs of a deleted project
//   panel             the issue panel's resolver: the counts and the text;
//                     the originals for a project admin
//   maskedIssue       Rovo action: the issue's text with every finding masked
//
// Scans run in the consumer (up to 900 s), one at a time per issue; the
// panel's resolver (25 s) and the Rovo action (55 s) mask from the stored
// findings and scan inline only when the text changed after the last scan.

import ResolverModule from '@forge/resolver';
import { type IssueEvent, giveUpCheck, runCheck, runProjectPage } from './cleanup.js';
import { scanText } from './engine.js';
import {
  SCANNED_FIELDS,
  type ScannedField,
  issueTextHash,
  labelName,
  maskText,
  maskWithFindings,
  textHash,
} from './findings.js';
import {
  JiraError,
  issueText,
  readIssue,
  readIssueIfAny,
  userHasPermission,
  writeFindings,
} from './jira.js';
import { scanStdin } from './local.js';
import { type OriginalsText, originalsText, readOriginals } from './originals.js';
import { type QueueBody, queueScan } from './queue.js';
import { type Found, findingsAfter, redactIssue } from './redact.js';
import {
  acquire,
  clearAttempts,
  clearFailure,
  clearQueued,
  countAttempt,
  forgetIssue,
  indexIssue,
  isIssueDeleted,
  lockKey,
  noteNewIssue,
  queuedKey,
  readFailure,
  readState,
  reindexIfKnown,
  release,
  writeFailure,
  writeState,
} from './store.js';

export { onIssueDeleted, onProjectDeleted, recheckDeletedProjects } from './cleanup.js';

/** Set at build time (scripts/package.mjs). */
declare const __NULLPII_VERSION__: string;

/** The directory the bundle runs from: the app's deployed files sit beside it. */
const ROOT = __dirname;

/** The scan lock outlives the consumer's 900 s timeout, so a running scan
 * never loses it. */
const LOCK_SECONDS = 960;
/** How long a scan the panel queued keeps it from queueing another. */
const QUEUED_SECONDS = 900;
/** When a scan of the same issue runs, try again after this. */
const BUSY_DELAY_SECONDS = 60;
/** Scans of one text started this many times, or a job failing this many
 * times, are given up: the queue would retry for a day or more, and a scan
 * loads the model each time. */
const MAX_ATTEMPTS = 3;
/** Jira refusals no retry changes: bad request, forbidden. A 401 may be a
 * token that expired mid-run, and counts as an attempt. */
const PERMANENT_STATUSES: ReadonlySet<number> = new Set([400, 403]);
const NOT_FOUND = 404;
/** The changelog field of a move to another project. */
const PROJECT_FIELD = 'project';

/** Queue a scan when an issue is created or its summary or description
 * changes. Every issue event first notes the project the issue is in now: a
 * move changes it and sends no text change. A move is noted even for an
 * issue the app has not noted yet: its first scan may have read the project
 * before the move, and leaves a note already there alone. */
export async function onIssueEvent(event: IssueEvent): Promise<void> {
  const issueKey = event.issue?.key;
  const issueId = event.issue?.id;
  const projectId = event.issue?.fields?.project?.id;
  const items = event.changelog?.items;
  if (issueId !== undefined && projectId !== undefined) {
    const moved = items?.some((i) => i.field?.toLowerCase() === PROJECT_FIELD) === true;
    await (moved ? indexIssue : reindexIfKnown)(String(projectId), issueId);
  }
  if (issueKey === undefined) return;
  if (items !== undefined && !items.some((i) => SCANNED_FIELDS.includes(i.field as ScannedField))) {
    return;
  }
  await queueScan(issueKey, issueId);
  console.info(`queued a scan of ${issueKey} (${event.eventType ?? 'event'})`);
}

/** Every finding of every field: all of them, not the ones the state keeps. */
async function scanFields(text: Readonly<Record<ScannedField, string>>): Promise<Found> {
  const found: Partial<Record<ScannedField, Found[ScannedField]>> = {};
  for (const field of SCANNED_FIELDS) found[field] = (await scanText(ROOT, text[field])).findings;
  return found as Found;
}

const rescan = async (t: string) => (await scanText(ROOT, t)).findings;

/** How far a scan got: its attempt number on the text it read, once read. */
interface Progress {
  attempt: number;
  hash: string;
}

/** Copies the counts to the issue property. A mirror: when Jira refuses it,
 * the scan still stands. */
async function mirrorFindings(issueKey: string, state: Parameters<typeof writeFindings>[1]) {
  try {
    await writeFindings(issueKey, state);
  } catch (err) {
    if (!(err instanceof JiraError)) throw err;
    console.info(`scanned ${issueKey}: the issue property was not written (${err.status})`);
  }
}

/** The text hash of a failure before the issue's text was read. */
const BEFORE_TEXT = '';

/** Gives up scanning an issue's text: records why, as a code, and the hash
 * of the text, so a new text is scanned anew. */
async function giveUp(
  issueKey: string,
  issueId: string,
  reason: string,
  hash: string,
  attempts: number,
): Promise<void> {
  await writeFailure(issueId, reason, hash);
  await clearQueued(issueId);
  console.info(`scan of ${issueKey} given up after ${attempts} attempts: ${reason}`);
}

/** Scans the issue and redacts it; the caller holds its lock. The attempt is
 * counted before any work: a run killed by a timeout or out of memory never
 * reaches a `catch` or a `finally`, and must still count. */
async function scanLocked(
  issueKey: string,
  issueId: string,
  started: number,
  progress: Progress,
): Promise<void> {
  // Read under the lock: no other scan of the issue edits it from here on.
  const issue = await readIssue(issueKey);
  const text = issueText(issue);
  progress.hash = issueTextHash(text);
  progress.attempt = await countAttempt(issueId, progress.hash);
  if (progress.attempt > MAX_ATTEMPTS) {
    const failure = await readFailure(issueId);
    if (failure?.hash === progress.hash) {
      console.info(`scan of ${issueKey} skipped: given up on this text`);
      return;
    }
    await giveUp(issueKey, issueId, 'stopped', progress.hash, MAX_ATTEMPTS);
    return;
  }
  await noteNewIssue(issue.projectId, issueId);
  const previous = await readState(issueId);
  const found = await scanFields(text);
  const redacted = await redactIssue(issueKey, issue, text, found);
  const v = __NULLPII_VERSION__;
  // The counts first, before anything else can fail: a retry would find
  // nothing left to redact, and the counts would never reach the state.
  if (redacted !== null) {
    await writeState(issueId, await findingsAfter(v, text, found, previous, redacted, null));
  }
  const state = await findingsAfter(v, text, found, previous, redacted, rescan);
  await writeState(issueId, state);
  await mirrorFindings(issueKey, state);
  await Promise.all([clearQueued(issueId), clearFailure(issueId), clearAttempts(issueId)]);
  // Deleted while the model ran or the state was written: the deletion may
  // have cleared it before the writes above, and nothing of it is to be kept.
  if (await isIssueDeleted(issueId)) {
    await forgetIssue(issueId);
    console.info(`scan of ${issueKey} dropped: Jira deleted the issue`);
    return;
  }
  // Counts and sizes only: never the text or what was found in it.
  const chars = SCANNED_FIELDS.reduce((n, f) => n + text[f].length, 0);
  const total = SCANNED_FIELDS.reduce((n, f) => n + found[f].length, 0);
  const rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
  console.info(
    `scanned ${issueKey}: ${chars} chars, ${total} findings, ${Date.now() - started} ms, rss ${rssMb} MB`,
  );
}

/** What the queue's consumer is told of an event it has seen before. */
interface RetryContext {
  readonly retryCount?: number;
}

/** A scan failure the queue is to retry: past {@link afterFailure}'s count,
 * not to be counted again. */
class RetryScan extends Error {
  constructor(readonly failure: unknown) {
    super('scan failed, to be retried');
  }
}

/** After a failed scan: throws for the queue to retry, or gives up (a
 * refusal no retry changes, or the last attempt). Not found is never taken
 * for deleted: only an issue Jira said it deleted is forgotten. */
async function afterFailure(
  issueKey: string,
  issueId: string,
  err: unknown,
  progress: Progress,
  retries: number,
): Promise<void> {
  const status = err instanceof JiraError ? err.status : undefined;
  if (status === NOT_FOUND) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  // Failed before counting (reading the issue): the queue's count stands in.
  const attempt = progress.attempt > 0 ? progress.attempt : retries + 1;
  const permanent = status !== undefined && PERMANENT_STATUSES.has(status);
  if (!permanent && attempt < MAX_ATTEMPTS) throw new RetryScan(err);
  await giveUp(
    issueKey,
    issueId,
    status === undefined ? 'error' : `jira-${status}`,
    progress.hash,
    attempt,
  );
}

/** A scan of an issue the app cannot find: forgotten if Jira said it deleted
 * it, otherwise only dropped (an issue security level hides it, say). */
async function dropNotFound(issueKey: string, issueId: string | undefined): Promise<void> {
  if (issueId !== undefined && (await isIssueDeleted(issueId))) {
    await forgetIssue(issueId);
    console.info(`scan of ${issueKey} dropped: Jira deleted the issue`);
    return;
  }
  console.info(`scan of ${issueKey} dropped: not found (${NOT_FOUND})`);
}

/** One scan: the lock, the attempt, the scan. A scan of an issue another scan
 * holds is queued again, a little later. */
async function runScan(issueKey: string, issueId: string | undefined, retries: number) {
  const started = Date.now();
  const found = await readIssueIfAny(issueKey);
  if (found === null) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  const { id } = found;
  const token = await acquire(lockKey(id), LOCK_SECONDS);
  if (token === null) {
    console.info(`scan of ${issueKey} waits: another scan of it runs`);
    await queueScan(issueKey, id, BUSY_DELAY_SECONDS);
    return;
  }
  const progress: Progress = { attempt: 0, hash: '' };
  try {
    await scanLocked(issueKey, id, started, progress);
  } catch (err) {
    await afterFailure(issueKey, id, err, progress, retries);
  } finally {
    await release(lockKey(id), token);
  }
}

/** The work of one queued event. */
async function run(body: QueueBody, retries: number): Promise<void> {
  if ('forgetProject' in body) return runProjectPage(body);
  if ('forgetIssueId' in body) return runCheck(body);
  return runScan(body.issueKey, body.issueId, retries);
}

/** A failure outside a counted scan (reading the issue, the lock, a clearing
 * job): the queue retries it, up to {@link MAX_ATTEMPTS} runs of the event. */
async function giveUpJob(body: QueueBody, err: unknown, attempts: number): Promise<void> {
  const status = err instanceof JiraError ? ` (${err.status})` : '';
  if ('issueKey' in body && body.issueId !== undefined) {
    const reason = err instanceof JiraError ? `jira-${err.status}` : 'error';
    await giveUp(body.issueKey, body.issueId, reason, BEFORE_TEXT, attempts);
    return;
  }
  if ('forgetIssueId' in body) await giveUpCheck(body);
  const what =
    'forgetProject' in body
      ? `clearing of project ${body.forgetProject}`
      : 'forgetIssueId' in body
        ? `check of issue ${body.forgetIssueId}`
        : `scan of ${body.issueKey}`;
  console.info(`${what} given up after ${attempts} attempts${status}`);
}

/** The queue's consumer. */
export async function scanIssue(event: {
  readonly body: QueueBody;
  readonly retryContext?: RetryContext;
}): Promise<void> {
  const retries = event.retryContext?.retryCount ?? 0;
  try {
    await run(event.body, retries);
  } catch (err) {
    if (err instanceof RetryScan) throw err.failure;
    const permanent = err instanceof JiraError && PERMANENT_STATUSES.has(err.status);
    if (!permanent && retries + 1 < MAX_ATTEMPTS) throw err;
    await giveUpJob(event.body, err, retries + 1);
  }
}

/** One field as the panel shows it. */
export interface PanelField {
  readonly field: ScannedField;
  /** Findings still in the text, count per label name, e.g. `{ PERSON: 2 }`. */
  readonly counts: Readonly<Record<string, number>>;
  /** Placeholders the app put in the field so far, count per label name. */
  readonly redacted: Readonly<Record<string, number>>;
  /** The field's text as it stands, with any finding still in it masked;
   * `null` while a scan is due. */
  readonly masked: string | null;
  readonly truncated: boolean;
}

export interface PanelState {
  /** `failed`: the app gave up scanning the text as it stands. */
  readonly status: 'scanned' | 'scanning' | 'failed';
  /** Why, as a code (`jira-403`, `error`), when `failed`. */
  readonly failure: string | null;
  readonly scannedAt: string | null;
  readonly redactedAt: string | null;
  /** Secret storage holds originals of the issue (shown to project admins). */
  readonly hasOriginals: boolean;
  readonly fields: readonly PanelField[];
}

/** What `reveal` returns: the originals, newest redaction first, or a refusal. */
export type RevealResult =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly records: readonly OriginalsText[] };

/** Queues a scan unless one the panel queued is still due: the panel asks on
 * every poll, and several people may have it open. */
async function queueOnce(issueKey: string, issueId: string): Promise<void> {
  const token = await acquire(queuedKey(issueId), QUEUED_SECONDS);
  if (token === null) return;
  try {
    await queueScan(issueKey, issueId);
  } catch (err) {
    // Not queued: the next poll may try again.
    await release(queuedKey(issueId), token);
    throw err;
  }
}

async function panelState(issueKey: string): Promise<PanelState> {
  const issue = await readIssue(issueKey);
  const text = issueText(issue);
  const [stored, originals, failure] = await Promise.all([
    readState(issue.id),
    readOriginals(issue.id),
    readFailure(issue.id),
  ]);
  let stale = stored === null;
  const fields = SCANNED_FIELDS.map((field): PanelField => {
    const found = stored?.fields[field];
    const current = found !== undefined && textHash(text[field]) === found.hash;
    if (!current) stale = true;
    // A field with more findings than were kept shows its counts, not a
    // preview that would leave the rest readable.
    const masked = current ? maskWithFindings(text[field], found) : null;
    const counts: Record<string, number> = {};
    for (const [label] of current ? found.findings : []) {
      const name = labelName(label);
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return {
      field,
      counts,
      redacted: found?.redacted ?? {},
      masked,
      truncated: found?.truncated ?? false,
    };
  });
  // Given up on this very text, or before any text was read: say so, and
  // queue nothing until a scan works or someone asks to scan again. A
  // failure on another text is past.
  const failedOn = failure?.hash;
  const failed =
    stale && (failedOn === BEFORE_TEXT || failedOn === issueTextHash(text)) ? failure : null;
  if (stale && failed === null) await queueOnce(issueKey, issue.id);
  return {
    status: failed !== null ? 'failed' : stale ? 'scanning' : 'scanned',
    failure: failed?.reason ?? null,
    scannedAt: stored?.scannedAt ?? null,
    redactedAt: stored?.redactedAt ?? null,
    hasOriginals: originals.length > 0,
    fields,
  };
}

/** The context of a Jira issue module's resolver: set by Forge, not by the
 * page, so it can be trusted for authorization. */
interface IssueContext {
  readonly accountId?: string;
  readonly extension?: { readonly issue?: { readonly key?: string } };
}

function contextIssueKey(context: IssueContext): string {
  const key = context.extension?.issue?.key;
  if (key === undefined) throw new Error('no issue in the context');
  return key;
}

/** `@forge/resolver` is CommonJS with a `default` export: Node's interop (and
 * the bundle's) hands this module the whole `module.exports`, TypeScript the
 * class. Either way, take the class. */
const Resolver =
  (ResolverModule as unknown as { default?: typeof ResolverModule }).default ?? ResolverModule;

/** The originals of the issue in `context`, only for a user who administers
 * its project. The check runs here, as that user, never in the page. */
async function reveal(context: IssueContext): Promise<RevealResult> {
  const issueKey = contextIssueKey(context);
  if (context.accountId === undefined) {
    console.info(`originals of ${issueKey}: refused, no user in the call`);
    return { allowed: false };
  }
  if (!(await userHasPermission(issueKey, 'ADMINISTER_PROJECTS'))) {
    console.info(`originals of ${issueKey}: refused, not a project admin`);
    return { allowed: false };
  }
  const { id } = await readIssue(issueKey);
  const records = await readOriginals(id);
  console.info(`originals of ${issueKey}: shown, ${records.length} redactions`);
  return { allowed: true, records: records.map(originalsText).reverse() };
}

const resolver = new Resolver();
resolver.define('getState', ({ context }) => panelState(contextIssueKey(context as IssueContext)));
resolver.define('rescan', async ({ context }) => {
  const issueKey = contextIssueKey(context as IssueContext);
  const { id } = await readIssue(issueKey);
  // Asked for: a scan given up is tried again, its attempts counted anew.
  await Promise.all([clearFailure(id), clearAttempts(id)]);
  await queueOnce(issueKey, id);
  return { queued: true };
});
resolver.define('reveal', ({ context }) => reveal(context as IssueContext));
export const panel = resolver.getDefinitions();

/** The Rovo action's payload: the issue the agent is looking at. */
interface ActionPayload {
  readonly issueKey?: string;
  readonly context?: { readonly jira?: { readonly issueKey?: string } };
}

/** The answer to a request for an issue the user cannot see, or that does
 * not exist: the same for both, so it tells nothing. */
const NO_SUCH_ISSUE = { error: 'No such issue, or you cannot see it.' } as const;

/** The issue's summary and description with every finding masked, for an
 * agent to read instead of the original. The issue key comes from the agent:
 * the user must be able to browse the issue, checked as that user, before
 * the app reads it. */
export async function maskedIssue(
  payload: ActionPayload,
): Promise<Readonly<Record<ScannedField, string>> | { readonly error: string }> {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  if (issueKey === undefined) return { error: 'No issue: pass issueKey.' };
  if (!(await userHasPermission(issueKey, 'BROWSE_PROJECTS'))) return NO_SUCH_ISSUE;
  const issue = await readIssue(issueKey);
  const text = issueText(issue);
  const stored = await readState(issue.id);
  const out: Partial<Record<ScannedField, string>> = {};
  for (const field of SCANNED_FIELDS) {
    const found = stored?.fields[field];
    out[field] =
      (found === undefined ? null : maskWithFindings(text[field], found)) ??
      maskText(text[field], (await scanText(ROOT, text[field])).findings);
  }
  return out as Record<ScannedField, string>;
}

if (require.main === module) {
  scanStdin(ROOT).catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
