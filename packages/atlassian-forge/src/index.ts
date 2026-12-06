// SPDX-License-Identifier: Apache-2.0
//
// The app's function handlers (CommonJS once bundled, as Forge requires).
//
//   onIssueEvent  issue created or its text edited → queue a scan
//   scanIssue     the queue's consumer: scan the text, replace each finding in
//                 the issue with a placeholder, keep the originals in secret
//                 storage, store the counts
//   panel         the issue panel's resolver: the counts and the text; the
//                 originals for a project admin
//   maskedIssue   Rovo action: the issue's text with every finding masked
//
// Scans run in the consumer (up to 900 s); the panel's resolver (25 s) and the
// Rovo action (55 s) mask from stored findings and scan inline only when the
// text changed after the last scan.
//
// Redacting at the source is what keeps personal data from an agent: when a
// user starts a Rovo agent on an issue, Jira itself puts the summary and the
// description in the prompt, before any action of this app is called.

import { Queue } from '@forge/events';
import ResolverModule from '@forge/resolver';
import { type AdfNode, adfToText, redactAdf } from './adf.js';
import { type Finding, scanText } from './engine.js';
import {
  type FieldFindings,
  type IssueFindings,
  SCANNED_FIELDS,
  type ScannedField,
  addCounts,
  fieldFindings,
  labelName,
  maskText,
  maskWithFindings,
  placeholderCounts,
  placeholders,
  replaceSpans,
  textHash,
} from './findings.js';
import {
  type EditResult,
  type Issue,
  type IssueEdit,
  type IssueText,
  editIssue,
  issueText,
  readFindings,
  readIssue,
  readIssueText,
  userAdministersProject,
  writeFindings,
} from './jira.js';
import { scanStdin } from './local.js';
import {
  type OriginalsRecord,
  type OriginalsText,
  originalsText,
  readOriginals,
  withRecord,
  writeOriginals,
} from './originals.js';

/** Set at build time (scripts/package.mjs). */
declare const __NULLPII_VERSION__: string;

/** The directory the bundle runs from: the app's deployed files sit beside it. */
const ROOT = __dirname;

const SCAN_QUEUE = 'nullpii-scan';
const queue = new Queue({ key: SCAN_QUEUE });

/** The body of a queued scan: the key only, the text is read when it runs. */
interface ScanRequest {
  readonly issueKey: string;
}

/** The part of a Jira issue event the app reads. */
interface IssueEvent {
  readonly eventType?: string;
  readonly issue?: { readonly key?: string };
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
  await queue.push({ body: { issueKey } satisfies ScanRequest });
  console.info(`queued a scan of ${issueKey} (${event.eventType ?? 'event'})`);
}

type FieldMap<T> = { -readonly [F in ScannedField]: T };

/** Every finding of every field: all of them, not the ones a property keeps. */
async function scanFields(text: IssueText): Promise<FieldMap<readonly Finding[]>> {
  const found: Partial<FieldMap<readonly Finding[]>> = {};
  for (const field of SCANNED_FIELDS) found[field] = (await scanText(ROOT, text[field])).findings;
  return found as FieldMap<readonly Finding[]>;
}

/** Jira refuses a summary longer than this. */
const MAX_SUMMARY_CHARS = 255;

/** What a redaction changes. */
interface RedactionPlan {
  /** The fields to write, each with its findings replaced. */
  readonly edit: IssueEdit;
  /** The same fields as they are now: what secret storage keeps. */
  readonly originals: OriginalsRecord['fields'];
  /** Placeholders put in each field, by label name. */
  readonly counts: Partial<FieldMap<Readonly<Record<string, number>>>>;
  /** Fields where part of a finding is outside the text the app can edit (a
   * mention, a card): still there after the edit. */
  readonly incomplete: Partial<FieldMap<boolean>>;
}

/** The redaction of `issue`, or `null` when no field would change (nothing
 * found, or only text the app does not edit, or text already redacted). */
function planRedaction(
  issue: Issue,
  text: IssueText,
  found: Readonly<Record<ScannedField, readonly Finding[]>>,
): RedactionPlan | null {
  const edit: { summary?: string; description?: AdfNode } = {};
  const originals: { summary?: string; description?: AdfNode } = {};
  const counts: Partial<FieldMap<Readonly<Record<string, number>>>> = {};
  const incomplete: Partial<FieldMap<boolean>> = {};
  const summarySpans = placeholders(found.summary);
  // A placeholder can be longer than what it replaces; past Jira's limit the
  // tail goes, rather than the whole edit.
  const summary = replaceSpans(text.summary, summarySpans).slice(0, MAX_SUMMARY_CHARS);
  if (summary !== text.summary) {
    edit.summary = summary;
    originals.summary = issue.summary;
    counts.summary = placeholderCounts(summarySpans);
  }
  if (issue.description !== null) {
    const out = redactAdf(issue.description, placeholders(found.description));
    // Text equal to its placeholder (`[PERSON]` found as a person) changes
    // nothing: no edit, so no loop of edits.
    if (out.applied.length > 0 && adfToText(out.doc) !== text.description) {
      edit.description = out.doc;
      originals.description = issue.description;
      counts.description = placeholderCounts(out.applied);
      incomplete.description = out.incomplete;
    }
  }
  if (Object.keys(edit).length === 0) return null;
  return { edit, originals, counts, incomplete };
}

/** Whether every field `edit` sets still reads as `before` in `issue`. */
function unchanged(issue: Issue, edit: IssueEdit, before: IssueText): boolean {
  const after = issueText(issue);
  return SCANNED_FIELDS.every((f) => edit[f] === undefined || after[f] === before[f]);
}

/** Writes the redacted fields, asking Jira not to email the watchers the
 * change. Jira grants that only to a caller that administers the project or
 * Jira, and refuses it (400 or 403) or, as its docs put it, ignores the
 * request otherwise: then the edit is made again, with the usual email. */
async function writeRedaction(
  issueKey: string,
  edit: IssueEdit,
  before: IssueText,
): Promise<EditResult> {
  const quiet = await editIssue(issueKey, edit, false);
  if (quiet.issue !== null && !unchanged(quiet.issue, edit, before)) return quiet;
  if (quiet.issue === null && quiet.status !== 400 && quiet.status !== 403) return quiet;
  return editIssue(issueKey, edit, true);
}

/** A redaction made. */
interface Redacted {
  readonly plan: RedactionPlan;
  /** The issue as Jira stored it after the edit. */
  readonly issue: Issue;
  readonly at: string;
}

/** Replaces the findings in the issue itself, the originals first saved in
 * secret storage. `null` when nothing was replaced; then the issue is as the
 * scan read it, or a user changed it meanwhile (and that edit queued a scan). */
async function redactIssue(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  found: Readonly<Record<ScannedField, readonly Finding[]>>,
): Promise<Redacted | null> {
  const started = Date.now();
  const plan = planRedaction(issue, text, found);
  if (plan === null) return null;
  // Jira has no conditional edit: this narrows the window, it cannot close it.
  const now = issueText(await readIssue(issueKey));
  if (SCANNED_FIELDS.some((f) => textHash(now[f]) !== textHash(text[f]))) {
    console.info(`not redacted ${issueKey}: the text changed during the scan`);
    return null;
  }
  const at = new Date().toISOString();
  const records = withRecord(await readOriginals(issue.id), { at, fields: plan.originals });
  if (records === null) {
    console.info(`not redacted ${issueKey}: the originals are too large to keep`);
    return null;
  }
  // The originals first: an edit that then fails leaves a record of text
  // that is still in the issue, which harms nothing.
  await writeOriginals(issue.id, records);
  const result = await writeRedaction(issueKey, plan.edit, text);
  if (result.issue === null) {
    console.info(`not redacted ${issueKey}: Jira refused the edit (${result.status})`);
    return null;
  }
  if (unchanged(result.issue, plan.edit, text)) {
    console.info(`not redacted ${issueKey}: Jira ignored the edit (${result.status})`);
    return null;
  }
  const placed = SCANNED_FIELDS.map((f) => {
    const n = Object.values(plan.counts[f] ?? {}).reduce((a, b) => a + b, 0);
    return `${f} ${n}`;
  }).join(', ');
  console.info(`redacted ${issueKey}: ${placed} placeholders, ${Date.now() - started} ms`);
  return { plan, issue: result.issue, at };
}

/** `findings` with the redaction counts so far. */
function withRedacted(
  findings: FieldFindings,
  redacted: Readonly<Record<string, number>> | undefined,
): FieldFindings {
  return redacted === undefined ? findings : { ...findings, redacted };
}

/** The property after a scan: per field, the findings in the text as it now
 * stands and the counts redacted so far. */
async function findingsAfter(
  text: IssueText,
  found: Readonly<Record<ScannedField, readonly Finding[]>>,
  previous: IssueFindings | null,
  redacted: Redacted | null,
): Promise<IssueFindings> {
  const fields: Partial<FieldMap<FieldFindings>> = {};
  for (const field of SCANNED_FIELDS) {
    const before = previous?.fields[field]?.redacted;
    const counts = redacted?.plan.counts[field];
    const now = redacted === null ? text[field] : issueText(redacted.issue)[field];
    // A field the edit did not set, or that Jira left as it was.
    if (counts === undefined || now === text[field]) {
      fields[field] = withRedacted(fieldFindings(text[field], found[field]), before);
      continue;
    }
    // What the edit could not reach is found again, at its new offsets.
    const left = redacted?.plan.incomplete[field] ? (await scanText(ROOT, now)).findings : [];
    fields[field] = withRedacted(fieldFindings(now, left), addCounts(before, counts));
  }
  const redactedAt = redacted?.at ?? previous?.redactedAt;
  return {
    engine: __NULLPII_VERSION__,
    scannedAt: new Date().toISOString(),
    ...(redactedAt === undefined ? {} : { redactedAt }),
    fields,
  };
}

/** The queue's consumer. */
export async function scanIssue(event: { readonly body: ScanRequest }): Promise<void> {
  const { issueKey } = event.body;
  const started = Date.now();
  const [issue, previous] = await Promise.all([readIssue(issueKey), readFindings(issueKey)]);
  const text = issueText(issue);
  const found = await scanFields(text);
  const redacted = await redactIssue(issueKey, issue, text, found);
  await writeFindings(issueKey, await findingsAfter(text, found, previous, redacted));
  // Counts and sizes only: never the text or what was found in it.
  const chars = SCANNED_FIELDS.reduce((n, f) => n + text[f].length, 0);
  const total = SCANNED_FIELDS.reduce((n, f) => n + found[f].length, 0);
  const rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
  console.info(
    `scanned ${issueKey}: ${chars} chars, ${total} findings, ${Date.now() - started} ms, rss ${rssMb} MB`,
  );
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
  readonly fields: readonly PanelField[];
}

/** What `reveal` returns: the originals, newest redaction first, or a refusal. */
export type RevealResult =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly records: readonly OriginalsText[] };

async function panelState(issueKey: string): Promise<PanelState> {
  const [text, stored] = await Promise.all([readIssueText(issueKey), readFindings(issueKey)]);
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
  if (stale) await queue.push({ body: { issueKey } satisfies ScanRequest });
  return {
    status: stale ? 'scanning' : 'scanned',
    scannedAt: stored?.scannedAt ?? null,
    redactedAt: stored?.redactedAt ?? null,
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
  if (context.accountId === undefined || !(await userAdministersProject(issueKey))) {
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
  await queue.push({ body: { issueKey: contextIssueKey(context as IssueContext) } });
  return { queued: true };
});
resolver.define('reveal', ({ context }) => reveal(context as IssueContext));
export const panel = resolver.getDefinitions();

/** The Rovo action's payload: the issue the agent is looking at. */
interface ActionPayload {
  readonly issueKey?: string;
  readonly context?: { readonly jira?: { readonly issueKey?: string } };
}

/** The issue's summary and description with every finding masked, for an
 * agent to read instead of the original. */
export async function maskedIssue(
  payload: ActionPayload,
): Promise<Readonly<Record<ScannedField, string>> | { readonly error: string }> {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  if (issueKey === undefined) return { error: 'No issue: pass issueKey.' };
  const [text, stored] = await Promise.all([readIssueText(issueKey), readFindings(issueKey)]);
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
