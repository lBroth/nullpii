// SPDX-License-Identifier: Apache-2.0
//
// The app's function handlers (CommonJS once bundled, as Forge requires).
//
//   onIssueEvent    issue created or its text edited → queue a scan
//   onIssueDeleted  issue deleted → forget all the app kept about it
//   scanIssue       the queue's consumer: scan the text, replace each finding
//                   in the issue with a placeholder (redact.ts), keep the
//                   originals in secret storage, store the counts
//   panel           the issue panel's resolver: the counts and the text; the
//                   originals for a project admin
//   maskedIssue     Rovo action: the issue's text with every finding masked
//
// Scans run in the consumer (up to 900 s), one at a time per issue; the
// panel's resolver (25 s) and the Rovo action (55 s) mask from the stored
// findings and scan inline only when the text changed after the last scan.

import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import ResolverModule from '@forge/resolver';
import { scanText } from './engine.js';
import {
  SCANNED_FIELDS,
  type ScannedField,
  labelName,
  maskText,
  maskWithFindings,
  textHash,
} from './findings.js';
import { issueText, readIssue, readIssueIfAny, userHasPermission, writeFindings } from './jira.js';
import { scanStdin } from './local.js';
import { type OriginalsText, originalsText, readOriginals } from './originals.js';
import { type Found, findingsAfter, redactIssue } from './redact.js';
import {
  acquire,
  clearQueued,
  forgetIssue,
  lockKey,
  queuedKey,
  readState,
  release,
  writeState,
} from './store.js';

/** Set at build time (scripts/package.mjs). */
declare const __NULLPII_VERSION__: string;

/** The directory the bundle runs from: the app's deployed files sit beside it. */
const ROOT = __dirname;

const SCAN_QUEUE = 'nullpii-scan';
const queue = new Queue({ key: SCAN_QUEUE });

/** The scan lock outlives the consumer's 900 s timeout, so a running scan
 * never loses it. */
const LOCK_SECONDS = 960;
/** How long a scan the panel queued keeps it from queueing another. */
const QUEUED_SECONDS = 900;
/** When a scan of the same issue runs, try again after this. */
const BUSY_RETRY_SECONDS = 60;

/** The body of a queued scan: the key only, the text is read when it runs. */
interface ScanRequest {
  readonly issueKey: string;
}

/** Queues a scan of the issue. The queue runs one scan of an issue at a
 * time; the lock in {@link scanIssue} holds whatever the queue does. */
async function queueScan(issueKey: string): Promise<void> {
  await queue.push({
    body: { issueKey } satisfies ScanRequest,
    concurrency: { key: `nullpii-scan-${issueKey}`, limit: 1 },
  });
}

/** The part of a Jira issue event the app reads. */
interface IssueEvent {
  readonly eventType?: string;
  readonly issue?: { readonly id?: string; readonly key?: string };
  readonly changelog?: { readonly items?: ReadonlyArray<{ readonly field?: string }> };
}

/** Queue a scan when an issue is created or its summary or description changes. */
export async function onIssueEvent(event: IssueEvent): Promise<void> {
  const issueKey = event.issue?.key;
  if (issueKey === undefined) return;
  const items = event.changelog?.items;
  if (items !== undefined && !items.some((i) => SCANNED_FIELDS.includes(i.field as ScannedField))) {
    return;
  }
  await queueScan(issueKey);
  console.info(`queued a scan of ${issueKey} (${event.eventType ?? 'event'})`);
}

/** Forget an issue when it is deleted: its originals above all. */
export async function onIssueDeleted(event: IssueEvent): Promise<void> {
  const issueId = event.issue?.id;
  if (issueId === undefined) {
    console.info('issue deleted: no id in the event, nothing cleared');
    return;
  }
  await forgetIssue(issueId);
  console.info(`issue ${issueId} deleted: cleared its originals and state`);
}

/** Every finding of every field: all of them, not the ones the state keeps. */
async function scanFields(text: Readonly<Record<ScannedField, string>>): Promise<Found> {
  const found: Partial<Record<ScannedField, Found[ScannedField]>> = {};
  for (const field of SCANNED_FIELDS) found[field] = (await scanText(ROOT, text[field])).findings;
  return found as Found;
}

/** Scans the issue and redacts it; the caller holds its lock. */
async function scanLocked(issueKey: string, issueId: string, started: number): Promise<void> {
  // Read under the lock: no other scan of the issue edits it from here on.
  const issue = await readIssue(issueKey);
  const previous = await readState(issueId);
  const text = issueText(issue);
  const found = await scanFields(text);
  const redacted = await redactIssue(issueKey, issue, text, found);
  const state = await findingsAfter(
    __NULLPII_VERSION__,
    text,
    found,
    previous,
    redacted,
    async (t) => (await scanText(ROOT, t)).findings,
  );
  await writeState(issueId, state);
  await writeFindings(issueKey, state);
  await clearQueued(issueId);
  // Counts and sizes only: never the text or what was found in it.
  const chars = SCANNED_FIELDS.reduce((n, f) => n + text[f].length, 0);
  const total = SCANNED_FIELDS.reduce((n, f) => n + found[f].length, 0);
  const rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
  console.info(
    `scanned ${issueKey}: ${chars} chars, ${total} findings, ${Date.now() - started} ms, rss ${rssMb} MB`,
  );
}

/** The queue's consumer. When a scan of the same issue runs, asks the queue
 * to deliver the event again later. */
export async function scanIssue(event: {
  readonly body: ScanRequest;
}): Promise<InvocationError | undefined> {
  const { issueKey } = event.body;
  const started = Date.now();
  const found = await readIssueIfAny(issueKey);
  // Deleted before its scan ran: nothing to scan, and no reason to retry.
  if (found === null) {
    console.info(`scan of ${issueKey} dropped: the issue is gone`);
    return undefined;
  }
  const { id } = found;
  const token = await acquire(lockKey(id), LOCK_SECONDS);
  if (token === null) {
    console.info(`scan of ${issueKey} waits: another scan of it runs`);
    return new InvocationError({
      retryAfter: BUSY_RETRY_SECONDS,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    });
  }
  try {
    await scanLocked(issueKey, id, started);
  } finally {
    await release(lockKey(id), token);
  }
  return undefined;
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
  readonly status: 'scanned' | 'scanning';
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
  if ((await acquire(queuedKey(issueId), QUEUED_SECONDS)) === null) return;
  await queueScan(issueKey);
}

async function panelState(issueKey: string): Promise<PanelState> {
  const issue = await readIssue(issueKey);
  const text = issueText(issue);
  const [stored, originals] = await Promise.all([readState(issue.id), readOriginals(issue.id)]);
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
  if (stale) await queueOnce(issueKey, issue.id);
  return {
    status: stale ? 'scanning' : 'scanned',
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
  await queueScan(contextIssueKey(context as IssueContext));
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
