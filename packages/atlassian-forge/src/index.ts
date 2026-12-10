// SPDX-License-Identifier: Apache-2.0
// The Forge function handlers named in manifest.yml.

import ResolverModule from '@forge/resolver';
import { type IssueEvent, giveUpCheck, runCheck, runProjectPage } from './cleanup.js';
import { type Finding, scanText } from './engine.js';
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
  listProjects,
  readIssue,
  readIssueRefIfAny,
  userHasPermission,
  writeFindings,
} from './jira.js';
import { type OriginalsText, originalsText, readOriginals } from './originals.js';
import { type QueueBody, queueScan } from './queue.js';
import { type Found, KINDS_CHANGED, NOT_SCANNED, findingsAfter, redactIssue } from './redact.js';
import {
  KIND_NAMES,
  type Kind,
  type OriginalsAccess,
  type Settings,
  parseSettings,
  readSettings,
  readSettingsToEdit,
  sameKinds,
  scansProject,
  writeSettings,
} from './settings.js';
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

/** The bundle is CommonJS; the deployed model/ and wasm/ directories sit beside it. */
const ROOT = __dirname;

/** Outlives the consumer's 900 s timeout, so a running scan never loses its lock. */
const LOCK_SECONDS = 960;
const QUEUED_SECONDS = 900;
const BUSY_DELAY_SECONDS = 60;
/** The queue would otherwise retry for a day, loading the model each time. */
const MAX_ATTEMPTS = 3;
/** 400 and 403 never change on retry; a 401 may be a token that expired mid-run. */
const PERMANENT_STATUSES: ReadonlySet<number> = new Set([400, 403]);
const NOT_FOUND = 404;
const PROJECT_FIELD = 'project';

/** Notes the issue's project, then queues a scan when the issue is created or its summary or
 * description changed, in a project the settings scan. */
export async function onIssueEvent(event: IssueEvent): Promise<void> {
  const issueKey = event.issue?.key;
  const issueId = event.issue?.id;
  const projectId = event.issue?.fields?.project?.id;
  const items = event.changelog?.items;
  if (issueId !== undefined && projectId !== undefined) {
    // A move is noted even before the first scan, which leaves an existing note alone.
    const moved = items?.some((i) => i.field?.toLowerCase() === PROJECT_FIELD) === true;
    await (moved ? indexIssue : reindexIfKnown)(String(projectId), issueId);
  }
  if (issueKey === undefined) return;
  if (items !== undefined && !items.some((i) => SCANNED_FIELDS.includes(i.field as ScannedField))) {
    return;
  }
  if (!scansProject(await readSettings(), String(projectId ?? ''))) return;
  await queueScan(issueKey, issueId);
  console.info(`queued a scan of ${issueKey} (${event.eventType ?? 'event'})`);
}

/** The findings of the kinds the admin chose. */
async function findIn(text: string, kinds: readonly Kind[]): Promise<readonly Finding[]> {
  return (await scanText(ROOT, text, kinds)).findings;
}

async function scanFields(
  text: Readonly<Record<ScannedField, string>>,
  kinds: readonly Kind[],
): Promise<Found> {
  const found: Partial<Record<ScannedField, Found[ScannedField]>> = {};
  for (const field of SCANNED_FIELDS) found[field] = await findIn(text[field], kinds);
  return found as Found;
}

interface Progress {
  attempt: number;
  hash: string;
}

/** The issue property is only a mirror for other tools: a refused write does not fail the scan. */
async function mirrorFindings(issueKey: string, state: Parameters<typeof writeFindings>[1]) {
  try {
    await writeFindings(issueKey, state);
  } catch (err) {
    if (!(err instanceof JiraError)) throw err;
    console.info(`scanned ${issueKey}: the issue property was not written (${err.status})`);
  }
}

/** The failure hash when the issue's text was never read. */
const BEFORE_TEXT = '';

/** ` (status)` for a Jira error, else empty: for log lines, which never carry issue text. */
const statusOf = (err: unknown) => (err instanceof JiraError ? ` (${err.status})` : '');

async function giveUp(
  issueKey: string,
  issueId: string,
  reason: string,
  hash: string,
  attempts: number,
): Promise<void> {
  // No failure is kept for an issue the settings no longer scan; when that cannot be checked, the
  // failure (a reason and a hash, never text) is kept so the panel can show it.
  const scanned = await stillScanned(issueKey).catch((err: unknown) => {
    console.info(`scan of ${issueKey}: project check before giving up failed${statusOf(err)}`);
    return true;
  });
  if (!scanned) {
    await skipScan(issueKey, issueId);
    return;
  }
  await writeFailure(issueId, reason, hash);
  await clearQueued(issueId);
  // A deletion before or during the write above may have cleared already: nothing is left behind.
  const deleted = await isIssueDeleted(issueId).catch((err: unknown) => {
    console.info(`scan of ${issueKey}: deletion check after giving up failed${statusOf(err)}`);
    return false;
  });
  if (deleted) {
    await forgetIssue(issueId);
    console.info(`scan of ${issueKey} dropped: Jira deleted the issue`);
    return;
  }
  console.info(`scan of ${issueKey} given up after ${attempts} attempts: ${reason}`);
}

/** Whether the issue is still in a project the settings scan, and in `projectId` when given; a
 * deleted one counts as scanned, for the caller's deletion check after its writes. */
async function stillScanned(issueKey: string, projectId?: string): Promise<boolean> {
  const [settings, ref] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
  if (ref === null) return true;
  return (
    (projectId === undefined || ref.projectId === projectId) &&
    scansProject(settings, ref.projectId)
  );
}

/** After a scan stopped because the issue moved or the settings changed while it ran: queues the
 * issue again where its current project is scanned (a move fires no scan of its own), else drops
 * the scan. */
async function afterStop(issueKey: string, issueId: string): Promise<void> {
  const [settings, ref] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
  if (ref === null) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  if (!scansProject(settings, ref.projectId)) {
    await skipScan(issueKey, issueId);
    return;
  }
  await clearAttempts(issueId);
  await queueScan(issueKey, issueId);
  console.info(`scan of ${issueKey} dropped: the issue or the settings changed, queued again`);
}

/** Drops a scan whose kinds an admin changed while it ran, and queues the issue again. */
async function requeueForKinds(issueKey: string, issueId: string): Promise<void> {
  await clearAttempts(issueId);
  await queueScan(issueKey, issueId);
  console.info(`scan of ${issueKey} dropped: kinds changed, queued again`);
}

/** Drops the scan of an issue in a project the settings do not scan. */
async function skipScan(issueKey: string, issueId: string): Promise<void> {
  await Promise.all([clearQueued(issueId), clearAttempts(issueId)]);
  console.info(`scan of ${issueKey} skipped: the settings do not scan it`);
}

/** Scans and redacts the issue; the caller holds its lock. */
async function scanLocked(
  issueKey: string,
  issueId: string,
  started: number,
  progress: Progress,
): Promise<void> {
  // Settings first, on the issue's current project: the text is read only where the app scans.
  const settings = await readSettings();
  const ref = await readIssueRefIfAny(issueKey);
  if (ref === null) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  if (!scansProject(settings, ref.projectId)) {
    await skipScan(issueKey, issueId);
    return;
  }
  // Read under the lock: no other scan of the issue edits it from here on.
  const issue = await readIssue(issueKey);
  if (!scansProject(settings, issue.projectId)) {
    await skipScan(issueKey, issueId);
    return;
  }
  const { kinds } = settings;
  const text = issueText(issue);
  progress.hash = issueTextHash(text);
  // Counted before any work: a run killed by a timeout never reaches catch or finally.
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
  const found = await scanFields(text, kinds);
  // The model may run for minutes: an admin may have changed the settings, or a user moved the
  // issue, meanwhile. Checked before the originals are saved.
  const [now, moved] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
  if (moved === null) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  if (moved.projectId !== issue.projectId || !scansProject(now, moved.projectId)) {
    await afterStop(issueKey, issueId);
    return;
  }
  if (!sameKinds(now.kinds, kinds)) {
    await requeueForKinds(issueKey, issueId);
    return;
  }
  const redacted = await redactIssue(issueKey, issue, text, found, kinds);
  if (redacted === KINDS_CHANGED) {
    await requeueForKinds(issueKey, issueId);
    return;
  }
  if (redacted === NOT_SCANNED) {
    await afterStop(issueKey, issueId);
    return;
  }
  const v = __NULLPII_VERSION__;
  // Counts first: a retry after a later failure finds nothing left to redact and would lose them.
  if (redacted !== null) {
    await writeState(issueId, await findingsAfter(v, kinds, text, found, previous, redacted, null));
  }
  const rescan = (t: string) => findIn(t, kinds);
  const state = await findingsAfter(v, kinds, text, found, previous, redacted, rescan);
  // The rescan above runs the model again: the issue may have moved since.
  if (!(await stillScanned(issueKey, issue.projectId))) {
    await afterStop(issueKey, issueId);
    return;
  }
  await writeState(issueId, state);
  await mirrorFindings(issueKey, state);
  await Promise.all([clearQueued(issueId), clearFailure(issueId), clearAttempts(issueId)]);
  // A deletion during the scan may have cleared before the writes above.
  if (await isIssueDeleted(issueId)) {
    await forgetIssue(issueId);
    console.info(`scan of ${issueKey} dropped: Jira deleted the issue`);
    return;
  }
  const chars = SCANNED_FIELDS.reduce((n, f) => n + text[f].length, 0);
  const total = SCANNED_FIELDS.reduce((n, f) => n + found[f].length, 0);
  const rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
  // Counts and sizes only: never the text or a finding.
  console.info(
    `scanned ${issueKey}: ${chars} chars, ${total} findings, ${Date.now() - started} ms, rss ${rssMb} MB`,
  );
}

interface RetryContext {
  readonly retryCount?: number;
}

/** A scan failure already counted by {@link afterFailure}, for the queue to retry. */
class RetryScan extends Error {
  constructor(readonly failure: unknown) {
    super('scan failed, to be retried');
  }
}

/** Throws for the queue to retry, or gives up on a permanent refusal or the last attempt. */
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
  // Failed before counting: the queue's retry count stands in.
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

/** Forgets the issue only if Jira said it deleted it: a security level also answers 404. */
async function dropNotFound(issueKey: string, issueId: string | undefined): Promise<void> {
  if (issueId !== undefined && (await isIssueDeleted(issueId))) {
    await forgetIssue(issueId);
    console.info(`scan of ${issueKey} dropped: Jira deleted the issue`);
    return;
  }
  console.info(`scan of ${issueKey} dropped: not found (${NOT_FOUND})`);
}

async function runScan(issueKey: string, issueId: string | undefined, retries: number) {
  const started = Date.now();
  // Id and project only: no text is read from an issue the settings no longer scan.
  const found = await readIssueRefIfAny(issueKey);
  if (found === null) {
    await dropNotFound(issueKey, issueId);
    return;
  }
  const { id } = found;
  if (!scansProject(await readSettings(), found.projectId)) {
    await skipScan(issueKey, id);
    return;
  }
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

async function run(body: QueueBody, retries: number): Promise<void> {
  if ('forgetProject' in body) return runProjectPage(body);
  if ('forgetIssueId' in body) return runCheck(body);
  return runScan(body.issueKey, body.issueId, retries);
}

/** Gives up a job that failed outside a counted scan, after {@link MAX_ATTEMPTS} runs. */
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

/** The queue's consumer: scans, project pages and checks of deleted projects' issues. */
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

/** One scanned field, as the issue panel shows it. */
export interface PanelField {
  readonly field: ScannedField;
  /** Findings still in the text, per label name. */
  readonly counts: Readonly<Record<string, number>>;
  /** Placeholders put in the field so far, per label name. */
  readonly redacted: Readonly<Record<string, number>>;
  /** The current text with findings masked; `null` while a scan is due. */
  readonly masked: string | null;
  /** More findings than the record holds, or a field an edit left unfinished: no mask. */
  readonly truncated: boolean;
}

/** What the issue panel shows while the app scans the issue's project. */
export interface ScanState {
  /** `failed`: the app gave up scanning the text as it stands. */
  readonly status: 'scanned' | 'scanning' | 'failed';
  /** Why, as a code (`jira-403`, `stopped`, `error`), when `failed`. */
  readonly failure: string | null;
  readonly scannedAt: string | null;
  readonly redactedAt: string | null;
  /** Secret storage holds originals of the issue. */
  readonly hasOriginals: boolean;
  readonly fields: readonly PanelField[];
}

/** What the issue panel shows when the app does not scan the issue's project. */
export interface OffState {
  readonly status: 'off';
  /** Kept from before scanning was turned off. */
  readonly hasOriginals: boolean;
  /** The viewer is a Jira admin, who can turn scanning on. */
  readonly canConfigure: boolean;
}

/** What the issue panel shows. */
export type PanelState = ScanState | OffState;

/** The originals, newest first, or a refusal naming who may see them. */
export type RevealResult =
  | { readonly allowed: false; readonly seenBy: OriginalsAccess }
  | { readonly allowed: true; readonly records: readonly OriginalsText[] };

/** Queues at most one scan per stale state: the panel asks on every poll, from every viewer. */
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

/** The panel's state; in a project the app does not scan, without reading the issue. */
async function panelState(context: IssueContext): Promise<PanelState> {
  const issueKey = contextIssueKey(context);
  const { issue: shown, project } = context.extension ?? {};
  if (shown?.id === undefined || project?.id === undefined) {
    throw new Error('no issue or project id in the context');
  }
  const settings = await readSettings();
  const off = async (): Promise<PanelState> => {
    const [originals, canConfigure] = await Promise.all([
      readOriginals(String(shown.id)),
      context.accountId !== undefined && userHasPermission(null, 'ADMINISTER'),
    ]);
    return { status: 'off', hasOriginals: originals.length > 0, canConfigure };
  };
  if (!scansProject(settings, String(project.id))) return off();
  // The context keeps the project the panel opened in: the issue may have moved since.
  const ref = await readIssueRefIfAny(issueKey);
  if (ref !== null && !scansProject(settings, ref.projectId)) return off();
  const issue = await readIssue(issueKey);
  if (!scansProject(settings, issue.projectId)) return off();
  const text = issueText(issue);
  const [stored, originals, failure] = await Promise.all([
    readState(issue.id),
    readOriginals(issue.id),
    readFailure(issue.id),
  ]);
  let stale = !sameKinds(stored?.kinds, settings.kinds);
  const fields = SCANNED_FIELDS.map((field): PanelField => {
    const found = stored?.fields[field];
    const current = found !== undefined && textHash(text[field]) === found.hash;
    if (!current) stale = true;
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
  // A failure on another text is past; one before any text was read holds until a scan works.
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

/** Set by Forge, not by the page, so it can be trusted for authorization. */
interface IssueContext {
  readonly accountId?: string;
  readonly extension?: {
    readonly issue?: { readonly key?: string; readonly id?: string };
    readonly project?: { readonly id?: string };
  };
}

function contextIssueKey(context: IssueContext): string {
  const key = context.extension?.issue?.key;
  if (key === undefined) throw new Error('no issue in the context');
  return key;
}

/** `@forge/resolver` is CommonJS: the bundle sees `module.exports`, TypeScript the class. */
const Resolver =
  (ResolverModule as unknown as { default?: typeof ResolverModule }).default ?? ResolverModule;

const ORIGINALS_PERMISSION = {
  'project-admins': { permission: 'ADMINISTER_PROJECTS', who: 'a project admin' },
  'jira-admins': { permission: 'ADMINISTER', who: 'a Jira admin' },
} as const satisfies Record<OriginalsAccess, object>;

/** The originals, only for whom the settings allow, checked here as the calling user. */
async function reveal(context: IssueContext): Promise<RevealResult> {
  const issueKey = contextIssueKey(context);
  const seenBy = (await readSettings()).originals;
  if (context.accountId === undefined) {
    console.info(`originals of ${issueKey}: refused, no user in the call`);
    return { allowed: false, seenBy };
  }
  const { permission, who } = ORIGINALS_PERMISSION[seenBy];
  if (!(await userHasPermission(issueKey, permission))) {
    console.info(`originals of ${issueKey}: refused, not ${who}`);
    return { allowed: false, seenBy };
  }
  // The panel's context names the issue; without it, the id alone is read, never the text.
  const id = context.extension?.issue?.id ?? (await readIssueRefIfAny(issueKey))?.id;
  const records = id === undefined ? [] : await readOriginals(String(id));
  console.info(`originals of ${issueKey}: shown, ${records.length} redactions`);
  return { allowed: true, records: records.map(originalsText).reverse() };
}

const resolver = new Resolver();
resolver.define('getState', ({ context }) => panelState(context as IssueContext));
resolver.define('rescan', async ({ context }) => {
  const issueContext = context as IssueContext;
  const issueKey = contextIssueKey(issueContext);
  // The panel hides the button where the app does not scan; a direct call there reads nothing
  // either. Then the issue's current project: it may have moved since the panel opened.
  const settings = await readSettings();
  const projectId = issueContext.extension?.project?.id;
  if (!scansProject(settings, String(projectId ?? ''))) return { queued: false };
  const ref = await readIssueRefIfAny(issueKey);
  if (ref === null || !scansProject(settings, ref.projectId)) return { queued: false };
  const id = issueContext.extension?.issue?.id ?? ref.id;
  await Promise.all([clearFailure(id), clearAttempts(id)]);
  await queueOnce(issueKey, id);
  return { queued: true };
});
resolver.define('reveal', ({ context }) => reveal(context as IssueContext));
/** The issue panel's resolver. */
export const panel = resolver.getDefinitions();

/** A choice on the settings page. */
export interface SettingsOption {
  readonly label: string;
  readonly value: string;
}

/** What the settings page shows: the settings and the choices they are made from. */
export interface SettingsPageData {
  readonly settings: Settings;
  /** The stored record could not be read: `settings` are the safe stand-in the app runs with
   * (scanning off, originals for Jira admins), and saving replaces the record. */
  readonly invalid: boolean;
  readonly kinds: readonly SettingsOption[];
  readonly projects: readonly SettingsOption[];
}

/** The settings, or why they were not saved. */
export type SaveResult = { readonly settings: Settings } | { readonly error: string };

/** Jira shows the admin page only to Jira admins, but anyone could call its resolver. */
async function assertJiraAdmin(): Promise<void> {
  if (!(await userHasPermission(null, 'ADMINISTER'))) {
    throw new Error('Only Jira admins can change these settings.');
  }
}

async function settingsPageData(): Promise<SettingsPageData> {
  await assertJiraAdmin();
  const [{ settings, invalid }, projects] = await Promise.all([
    readSettingsToEdit(),
    listProjects(),
  ]);
  return {
    settings,
    invalid,
    kinds: Object.entries(KIND_NAMES).map(([kind, name]) => ({
      label: `${name} [${labelName(kind)}]`,
      value: kind,
    })),
    projects: projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.id })),
  };
}

async function saveSettings(input: unknown): Promise<SaveResult> {
  await assertJiraAdmin();
  const parsed = parseSettings(input);
  if ('error' in parsed) return parsed;
  const { enabled, allProjects, projectIds, kinds, originals } = parsed.settings;
  await writeSettings(parsed.settings);
  const where = allProjects ? 'all projects' : `${projectIds.length} projects`;
  console.info(
    `settings saved: scanning ${enabled ? 'on' : 'off'}, ${where}, ${kinds.length} kinds, originals for ${originals}`,
  );
  return parsed;
}

const adminResolver = new Resolver();
adminResolver.define('getSettings', () => settingsPageData());
adminResolver.define('saveSettings', ({ payload }) => saveSettings(payload));
/** The admin page's resolver. */
export const settingsPage = adminResolver.getDefinitions();

interface ActionPayload {
  readonly issueKey?: string;
  readonly context?: { readonly jira?: { readonly issueKey?: string } };
}

/** The same answer for a missing issue and a hidden one, so it reveals nothing. */
const NO_SUCH_ISSUE = { error: 'No such issue, or you cannot see it.' } as const;

/** Rovo action: the issue's text masked, if the calling user can browse the issue. */
export async function maskedIssue(
  payload: ActionPayload,
): Promise<Readonly<Record<ScannedField, string>> | { readonly error: string }> {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  if (issueKey === undefined) return { error: 'No issue: pass issueKey.' };
  if (!(await userHasPermission(issueKey, 'BROWSE_PROJECTS'))) return NO_SUCH_ISSUE;
  const issue = await readIssue(issueKey);
  const text = issueText(issue);
  const [stored, { kinds }] = await Promise.all([readState(issue.id), readSettings()]);
  const current = sameKinds(stored?.kinds, kinds) ? stored : null;
  const out: Partial<Record<ScannedField, string>> = {};
  for (const field of SCANNED_FIELDS) {
    const found = current?.fields[field];
    out[field] =
      (found === undefined ? null : maskWithFindings(text[field], found)) ??
      maskText(text[field], await findIn(text[field], kinds));
  }
  return out as Record<ScannedField, string>;
}
