// SPDX-License-Identifier: Apache-2.0
//
// The app's function handlers (CommonJS once bundled, as Forge requires).
//
//   onIssueEvent  issue created or its text edited → queue a scan
//   scanIssue     the queue's consumer: scan the text, store the findings
//   panel         the issue panel's resolver: read the findings, mask from them
//   maskedIssue   Rovo action: the issue's text with every finding masked
//
// Scans run in the consumer (up to 900 s); the panel's resolver (25 s) and the
// Rovo action (55 s) mask from stored findings and scan inline only when the
// text changed after the last scan.

import { Queue } from '@forge/events';
import ResolverModule from '@forge/resolver';
import { scanText } from './engine.js';
import {
  type IssueFindings,
  SCANNED_FIELDS,
  type ScannedField,
  fieldFindings,
  labelName,
  maskText,
  maskWithFindings,
  textHash,
} from './findings.js';
import { type IssueText, readFindings, readIssueText, writeFindings } from './jira.js';
import { scanStdin } from './local.js';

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

async function scanIssueText(text: IssueText): Promise<IssueFindings> {
  const fields: { -readonly [F in keyof IssueFindings['fields']]: IssueFindings['fields'][F] } = {};
  for (const field of SCANNED_FIELDS) {
    const { findings } = await scanText(ROOT, text[field]);
    fields[field] = fieldFindings(text[field], findings);
  }
  return { engine: __NULLPII_VERSION__, scannedAt: new Date().toISOString(), fields };
}

/** The queue's consumer. */
export async function scanIssue(event: { readonly body: ScanRequest }): Promise<void> {
  const { issueKey } = event.body;
  const started = Date.now();
  const text = await readIssueText(issueKey);
  const findings = await scanIssueText(text);
  await writeFindings(issueKey, findings);
  // Counts and sizes only: never the text or what was found in it.
  const chars = SCANNED_FIELDS.reduce((n, f) => n + text[f].length, 0);
  const found = SCANNED_FIELDS.reduce((n, f) => n + (findings.fields[f]?.findings.length ?? 0), 0);
  const rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
  console.info(
    `scanned ${issueKey}: ${chars} chars, ${found} findings, ${Date.now() - started} ms, rss ${rssMb} MB`,
  );
}

/** One field as the panel shows it. */
export interface PanelField {
  readonly field: ScannedField;
  /** Count per label name, e.g. `{ PERSON: 2 }`. */
  readonly counts: Readonly<Record<string, number>>;
  /** The field's text with the findings masked; `null` while a scan is due. */
  readonly masked: string | null;
  readonly truncated: boolean;
}

export interface PanelState {
  readonly status: 'scanned' | 'scanning';
  readonly scannedAt: string | null;
  readonly fields: readonly PanelField[];
}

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
    return { field, counts, masked, truncated: found?.truncated ?? false };
  });
  if (stale) await queue.push({ body: { issueKey } satisfies ScanRequest });
  return {
    status: stale ? 'scanning' : 'scanned',
    scannedAt: stored?.scannedAt ?? null,
    fields,
  };
}

/** The `extension` context of a Jira issue module. */
interface IssueContext {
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

const resolver = new Resolver();
resolver.define('getState', ({ context }) => panelState(contextIssueKey(context as IssueContext)));
resolver.define('rescan', async ({ context }) => {
  await queue.push({ body: { issueKey: contextIssueKey(context as IssueContext) } });
  return { queued: true };
});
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
