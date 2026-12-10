// SPDX-License-Identifier: Apache-2.0
// Replaces findings in the issue itself: Jira puts the summary and description in a Rovo
// agent's prompt before any action of this app runs.

import { type AdfNode, adfToText, redactAdf } from './adf.js';
import type { Finding } from './engine.js';
import {
  type FieldFindings,
  type IssueFindings,
  SCANNED_FIELDS,
  type ScannedField,
  addCounts,
  changingSpans,
  fieldFindings,
  placeholderCounts,
  placeholders,
  replaceSpansWithin,
} from './findings.js';
import {
  type EditResult,
  type Issue,
  type IssueEdit,
  type IssueText,
  JiraError,
  editIssue,
  issueText,
  readIssue,
  readIssueIfAny,
  readIssueRefIfAny,
} from './jira.js';
import { type OriginalsRecord, readOriginals, withRecord } from './originals.js';
import { readSettings, sameKinds, scansProject } from './settings.js';
import { forgetIssue, isIssueDeleted, saveOriginals } from './store.js';

const NOT_FOUND = 404;

type FieldMap<T> = { -readonly [F in ScannedField]: T };

/** Every finding of every field of a scan. */
export type Found = Readonly<Record<ScannedField, readonly Finding[]>>;

/** Jira's summary limit, in UTF-16 units. */
const MAX_SUMMARY_CHARS = 255;

interface RedactionPlan {
  readonly edit: IssueEdit;
  /** The same fields before the edit: what secret storage keeps. */
  readonly originals: OriginalsRecord['fields'];
  /** Placeholders per field that change the text and made it into the edit. */
  readonly counts: Partial<FieldMap<Readonly<Record<string, number>>>>;
  /** Part of a finding sits in text the app does not edit (a mention, a card). */
  readonly incomplete: Partial<FieldMap<boolean>>;
}

/** `null` when nothing would change, so the app's own edit never triggers another. */
function planRedaction(
  issue: Issue,
  text: IssueText,
  found: Found,
  fields: readonly ScannedField[] = SCANNED_FIELDS,
): RedactionPlan | null {
  const edit: { summary?: string; description?: AdfNode } = {};
  const originals: { summary?: string; description?: AdfNode } = {};
  const counts: Partial<FieldMap<Readonly<Record<string, number>>>> = {};
  const incomplete: Partial<FieldMap<boolean>> = {};
  if (fields.includes('summary')) {
    const spans = changingSpans(text.summary, placeholders(found.summary));
    const out = replaceSpansWithin(text.summary, spans, MAX_SUMMARY_CHARS);
    if (out.text !== text.summary) {
      edit.summary = out.text;
      originals.summary = issue.summary;
      counts.summary = placeholderCounts(out.applied);
    }
  }
  if (fields.includes('description') && issue.description !== null) {
    const spans = changingSpans(text.description, placeholders(found.description));
    const out = redactAdf(issue.description, spans);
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

/** JSON with sorted keys: Jira's key order varies. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Compares the whole description document, so a formatting-only edit is never overwritten. */
function sameContent(a: Issue, b: Issue): boolean {
  return a.summary === b.summary && canonical(a.description) === canonical(b.description);
}

/** Whether every field `edit` sets still reads as `before`: Jira ignored the edit. */
function unchanged(issue: Issue, edit: IssueEdit, before: IssueText): boolean {
  const after = issueText(issue);
  return SCANNED_FIELDS.every((f) => edit[f] === undefined || after[f] === before[f]);
}

/** Edits without emailing watchers; when Jira refuses or ignores that, edits again with email. */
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

interface Redacted {
  readonly plan: RedactionPlan;
  /** As Jira stored it after the edit. */
  readonly issue: Issue;
  readonly at: string;
}

/** The plan and its originals list; the description is left unredacted if they cannot fit. */
async function planWithRecords(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  found: Found,
  previous: readonly OriginalsRecord[],
  at: string,
): Promise<{ plan: RedactionPlan; records: OriginalsRecord[] } | null> {
  const plan = planRedaction(issue, text, found);
  if (plan === null) return null;
  const records = withRecord(previous, { at, fields: plan.originals });
  if (records !== null) return { plan, records };
  const summaryOnly = planRedaction(issue, text, found, ['summary']);
  const fallback =
    summaryOnly === null ? null : withRecord(previous, { at, fields: summaryOnly.originals });
  if (summaryOnly === null || fallback === null) {
    console.info(`not redacted ${issueKey}: the originals are too large to keep`);
    return null;
  }
  console.info(`description of ${issueKey} not redacted: its originals are too large to keep`);
  return { plan: summaryOnly, records: fallback };
}

/** {@link redactIssue}'s answer when an admin changed the kinds during the scan: nothing edited. */
export const KINDS_CHANGED = 'kinds-changed';
/** {@link redactIssue}'s answer when the issue left the projects the app scans during the scan
 * (moved, or the settings changed): nothing edited, and nothing about it may be written. */
export const NOT_SCANNED = 'not-scanned';

/** Saves the originals, then redacts the issue; `null` if nothing was replaced. The caller holds
 * the issue's lock: this is a read-modify-write of the originals. */
export async function redactIssue(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  found: Found,
  kinds: readonly string[],
): Promise<Redacted | typeof KINDS_CHANGED | typeof NOT_SCANNED | null> {
  const started = Date.now();
  const at = new Date().toISOString();
  const previous = await readOriginals(issue.id);
  const planned = await planWithRecords(issueKey, issue, text, found, previous, at);
  if (planned === null) return null;
  const { plan, records } = planned;
  if (!(await saveOriginals(issue.id, records))) {
    console.info(`not redacted ${issueKey}: Jira deleted the issue`);
    return null;
  }
  let result: EditResult | typeof KINDS_CHANGED | typeof NOT_SCANNED;
  try {
    result = await writeOnce(issueKey, issue, text, plan, previous, kinds);
  } catch (err) {
    await settleAfterError(issueKey, issue, previous);
    throw err;
  }
  if (result === KINDS_CHANGED || result === NOT_SCANNED) return result;
  if (result.issue === null) return null;
  const placed = SCANNED_FIELDS.map((f) => {
    const n = Object.values(plan.counts[f] ?? {}).reduce((a, b) => a + b, 0);
    return `${f} ${n}`;
  }).join(', ');
  console.info(`redacted ${issueKey}: ${placed} placeholders, ${Date.now() - started} ms`);
  return { plan, issue: result.issue, at };
}

/** Makes the edit; on `issue: null` nothing was edited and the originals are restored. */
async function writeOnce(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  plan: RedactionPlan,
  previous: readonly OriginalsRecord[],
  kinds: readonly string[],
): Promise<EditResult | typeof KINDS_CHANGED | typeof NOT_SCANNED> {
  // Jira has no conditional edit: reading late narrows the window for overwriting a user's edit.
  // The project and the settings come first, so the text is read only where the app still scans:
  // a move during the scan, or an admin's save, is never followed by an edit.
  const [settings, ref] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
  if (ref === null) throw new JiraError(`GET issue ${issueKey}`, NOT_FOUND);
  const stop =
    ref.projectId !== issue.projectId
      ? 'the issue moved during the scan'
      : !scansProject(settings, ref.projectId)
        ? 'the settings no longer scan it'
        : !sameKinds(settings.kinds, kinds)
          ? KINDS_CHANGED
          : !sameContent(await readIssue(issueKey), issue)
            ? 'the issue changed during the scan'
            : null;
  if (stop !== null) {
    await saveOriginals(issue.id, previous);
    if (stop === KINDS_CHANGED) return KINDS_CHANGED;
    console.info(`not redacted ${issueKey}: ${stop}`);
    return stop === 'the issue changed during the scan' ? { status: 0, issue: null } : NOT_SCANNED;
  }
  const result = await writeRedaction(issueKey, plan.edit, text);
  if (result.issue !== null && !unchanged(result.issue, plan.edit, text)) return result;
  // Making room for the record may have dropped older originals: put the list back.
  await saveOriginals(issue.id, previous);
  const why = result.issue === null ? 'refused' : 'ignored';
  console.info(`not redacted ${issueKey}: Jira ${why} the edit (${result.status})`);
  return { status: result.status, issue: null };
}

/** After a throw mid-edit: forget a deleted issue, restore the list if unchanged; keep the record
 * if it changed, moved out of the scanned projects or cannot be read (it may hold the app's
 * edit). */
async function settleAfterError(
  issueKey: string,
  issue: Issue,
  previous: readonly OriginalsRecord[],
): Promise<void> {
  try {
    // The project first: an issue no longer where the app scans keeps its record, unread.
    const [settings, ref] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
    const scanned = ref !== null && ref.projectId === issue.projectId;
    if (ref !== null && !(scanned && scansProject(settings, ref.projectId))) return;
    const now = ref === null ? null : await readIssueIfAny(issueKey);
    if (now === null && (await isIssueDeleted(issue.id))) {
      await forgetIssue(issue.id);
      console.info(
        `issue ${issue.id} deleted during its redaction: cleared its originals and state`,
      );
    } else if (now !== null && sameContent(now, issue)) {
      await saveOriginals(issue.id, previous);
    }
  } catch (err) {
    // Logged only: the caller rethrows the original error.
    const status = err instanceof JiraError ? ` (${err.status})` : '';
    console.info(`could not settle the originals of ${issueKey} after an error${status}`);
  }
}

function withRedacted(
  findings: FieldFindings,
  redacted: Readonly<Record<string, number>> | undefined,
): FieldFindings {
  return redacted === undefined ? findings : { ...findings, redacted };
}

/** The state after a scan; without `scan`, a field the edit left unfinished is marked truncated. */
export async function findingsAfter(
  engine: string,
  kinds: readonly string[],
  text: IssueText,
  found: Found,
  previous: IssueFindings | null,
  redacted: Redacted | null,
  scan: ((text: string) => Promise<readonly Finding[]>) | null,
): Promise<IssueFindings> {
  const fields: Partial<FieldMap<FieldFindings>> = {};
  for (const field of SCANNED_FIELDS) {
    const before = previous?.fields[field]?.redacted;
    const counts = redacted?.plan.counts[field];
    const now = redacted === null ? text[field] : issueText(redacted.issue)[field];
    if (counts === undefined || now === text[field]) {
      fields[field] = withRedacted(fieldFindings(text[field], found[field]), before);
      continue;
    }
    const incomplete = redacted?.plan.incomplete[field] === true;
    if (incomplete && scan === null) {
      const unknown = { ...fieldFindings(now, []), truncated: true };
      fields[field] = withRedacted(unknown, addCounts(before, counts));
      continue;
    }
    const left = incomplete && scan !== null ? await scan(now) : [];
    fields[field] = withRedacted(fieldFindings(now, left), addCounts(before, counts));
  }
  const redactedAt = redacted?.at ?? previous?.redactedAt;
  return {
    engine,
    kinds,
    scannedAt: new Date().toISOString(),
    ...(redactedAt === undefined ? {} : { redactedAt }),
    fields,
  };
}
