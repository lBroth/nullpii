// SPDX-License-Identifier: Apache-2.0
//
// Redaction at the source: replace each finding in the issue itself with
// `[LABEL]`, the originals first saved in secret storage. Redacting the issue
// is what keeps personal data from an agent: when a user starts a Rovo agent
// on an issue, Jira itself puts the summary and the description in the
// prompt, before any action of this app is called.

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
} from './jira.js';
import { type OriginalsRecord, readOriginals, withRecord } from './originals.js';
import { forgetIssue, isIssueDeleted, saveOriginals } from './store.js';

type FieldMap<T> = { -readonly [F in ScannedField]: T };

/** Every finding of every field of a scan. */
export type Found = Readonly<Record<ScannedField, readonly Finding[]>>;

/** Jira refuses a summary longer than this, in UTF-16 units. */
const MAX_SUMMARY_CHARS = 255;

/** What a redaction changes. */
export interface RedactionPlan {
  /** The fields to write, each with its findings replaced. */
  readonly edit: IssueEdit;
  /** The same fields as they are now: what secret storage keeps. */
  readonly originals: OriginalsRecord['fields'];
  /** Placeholders put in each field, by label name: only those that change
   * the text and are in the field as written. */
  readonly counts: Partial<FieldMap<Readonly<Record<string, number>>>>;
  /** Fields where part of a finding is in text the app does not edit (a
   * mention, a card): still there after the edit. */
  readonly incomplete: Partial<FieldMap<boolean>>;
}

/** The redaction of `fields` of `issue`, or `null` when none would change
 * (nothing found, only text the app does not edit, or text that already is
 * its placeholder: so the app's own edit never leads to another). */
export function planRedaction(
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

/** `value` as JSON with the keys of every object sorted: equal for equal
 * content whatever order Jira lists the keys in. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Whether the issue's text fields are exactly as they were: the whole
 * description document, not only its text, so that an edit of formatting,
 * an image or a mention is never overwritten. */
function sameContent(a: Issue, b: Issue): boolean {
  return a.summary === b.summary && canonical(a.description) === canonical(b.description);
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
export interface Redacted {
  readonly plan: RedactionPlan;
  /** The issue as Jira stored it after the edit. */
  readonly issue: Issue;
  readonly at: string;
}

/** The plan and the originals list that keeps it; the description is left
 * out (and stays as it is) when its originals cannot be kept. */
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

/** Replaces the findings in the issue itself, the originals first saved in
 * secret storage. `null` when nothing was replaced: then the issue is as the
 * scan read it (and the originals as they were), or a user changed it
 * meanwhile (and that edit queued a scan). The caller holds the issue's lock:
 * no other scan reads or writes its originals meanwhile. */
export async function redactIssue(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  found: Found,
): Promise<Redacted | null> {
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
  let result: EditResult;
  try {
    result = await writeOnce(issueKey, issue, text, plan, previous);
  } catch (err) {
    await settleAfterError(issueKey, issue, previous);
    throw err;
  }
  if (result.issue === null) return null;
  const placed = SCANNED_FIELDS.map((f) => {
    const n = Object.values(plan.counts[f] ?? {}).reduce((a, b) => a + b, 0);
    return `${f} ${n}`;
  }).join(', ');
  console.info(`redacted ${issueKey}: ${placed} placeholders, ${Date.now() - started} ms`);
  return { plan, issue: result.issue, at };
}

/** The edit, the originals already saved. An `issue` of `null` in the result
 * means no edit was made, and the originals list is back as it was. */
async function writeOnce(
  issueKey: string,
  issue: Issue,
  text: IssueText,
  plan: RedactionPlan,
  previous: readonly OriginalsRecord[],
): Promise<EditResult> {
  // Read again as late as possible. Jira has no conditional edit: this
  // narrows the window in which a user's edit can be overwritten, it cannot
  // close it.
  if (!sameContent(await readIssue(issueKey), issue)) {
    await saveOriginals(issue.id, previous);
    console.info(`not redacted ${issueKey}: the issue changed during the scan`);
    return { status: 0, issue: null };
  }
  const result = await writeRedaction(issueKey, plan.edit, text);
  if (result.issue !== null && !unchanged(result.issue, plan.edit, text)) return result;
  // The record would stand for an edit that never happened, and making room
  // for it may have dropped older originals: put the list back.
  await saveOriginals(issue.id, previous);
  const why = result.issue === null ? 'refused' : 'ignored';
  console.info(`not redacted ${issueKey}: Jira ${why} the edit (${result.status})`);
  return { status: result.status, issue: null };
}

/** After a throw between saving the originals and the end of the edit: an
 * issue Jira deleted takes its originals with it; one still as the scan read
 * it was not edited, so the originals list goes back as it was; one that
 * changed may hold the app's edit, and one the app cannot read (not found:
 * deleted, or hidden by an issue security level) may too, so the record
 * stays. Failing here too is logged, and the first error is the one thrown. */
async function settleAfterError(
  issueKey: string,
  issue: Issue,
  previous: readonly OriginalsRecord[],
): Promise<void> {
  try {
    const now = await readIssueIfAny(issueKey);
    if (now === null && (await isIssueDeleted(issue.id))) {
      await forgetIssue(issue.id);
      console.info(
        `issue ${issue.id} deleted during its redaction: cleared its originals and state`,
      );
    } else if (now !== null && sameContent(now, issue)) {
      await saveOriginals(issue.id, previous);
    }
  } catch (err) {
    const status = err instanceof JiraError ? ` (${err.status})` : '';
    console.info(`could not settle the originals of ${issueKey} after an error${status}`);
  }
}

/** `findings` with the redaction counts so far. */
function withRedacted(
  findings: FieldFindings,
  redacted: Readonly<Record<string, number>> | undefined,
): FieldFindings {
  return redacted === undefined ? findings : { ...findings, redacted };
}

/** The state after a scan: per field, the findings in the text as it now
 * stands and the counts redacted so far. `scan` finds again what an edit
 * could not reach, at its new offsets; without it, such a field is marked
 * cut (`truncated`), so the panel shows no preview and the Rovo action scans
 * it again. */
export async function findingsAfter(
  engine: string,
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
    // A field the edit did not set, or that Jira left as it was.
    if (counts === undefined || now === text[field]) {
      fields[field] = withRedacted(fieldFindings(text[field], found[field]), before);
      continue;
    }
    const incomplete = redacted?.plan.incomplete[field] === true;
    if (incomplete && scan === null) {
      // Not scanned yet: marked cut, so nothing masks from it or shows it.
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
    scannedAt: new Date().toISOString(),
    ...(redactedAt === undefined ? {} : { redactedAt }),
    fields,
  };
}
