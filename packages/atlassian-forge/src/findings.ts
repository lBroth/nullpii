// SPDX-License-Identifier: Apache-2.0
// What a scan keeps per field: the text's hash, finding offsets and redaction counts, never text.

import { createHash } from 'node:crypto';
import type { Replacement } from './adf.js';
import type { Finding } from './engine.js';

/** The issue fields the app reads. */
export const SCANNED_FIELDS = ['summary', 'description'] as const;
/** One of {@link SCANNED_FIELDS}. */
export type ScannedField = (typeof SCANNED_FIELDS)[number];

/** The issue property the findings are stored in. */
export const FINDINGS_PROPERTY = 'nullpii-findings';

/** Keeps both fields well under the 32,768-character limit of a Jira issue property. */
const MAX_FINDINGS_PER_FIELD = 300;

/** One field's findings, compact: `[label, start, end]`. */
export interface FieldFindings {
  /** SHA-256 of the scanned text: the offsets apply only while it matches. */
  readonly hash: string;
  readonly findings: ReadonlyArray<readonly [Finding['label'], number, number]>;
  /** More findings than were kept. */
  readonly truncated: boolean;
  /** Placeholders put in the field so far, per label name; absent when none. */
  readonly redacted?: Readonly<Record<string, number>>;
}

/** The value of {@link FINDINGS_PROPERTY}. */
export interface IssueFindings {
  /** The nullpii version that scanned. */
  readonly engine: string;
  /** The kinds the scan kept, in settings order; records from before the settings lack it: stale. */
  readonly kinds?: readonly string[];
  readonly scannedAt: string;
  /** When the app last replaced findings in the issue's text. */
  readonly redactedAt?: string;
  readonly fields: Readonly<Partial<Record<ScannedField, FieldFindings>>>;
}

/** The SHA-256 of a text, in hex. */
export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** One hash for all the text the app scans in an issue. */
export function issueTextHash(text: Readonly<Record<ScannedField, string>>): string {
  return textHash(JSON.stringify(SCANNED_FIELDS.map((f) => text[f])));
}

/** A field's findings in compact form, capped, with the hash of its text. */
export function fieldFindings(text: string, findings: readonly Finding[]): FieldFindings {
  return {
    hash: textHash(text),
    findings: findings
      .slice(0, MAX_FINDINGS_PER_FIELD)
      .map((f) => [f.label, f.start, f.end] as const),
    truncated: findings.length > MAX_FINDINGS_PER_FIELD,
  };
}

/** The name a reader sees for a label: `private_person` → `PERSON`. */
export function labelName(label: string): string {
  return label.replace(/^private_/, '').toUpperCase();
}

/** Sorted `[LABEL]` spans; overlaps merge into one so no part of either stays readable. */
export function placeholders(findings: readonly Finding[]): Replacement[] {
  const out: Array<{ start: number; end: number; with: string }> = [];
  for (const { label, start, end } of [...findings].sort((a, b) => a.start - b.start)) {
    if (end <= start) continue;
    const last = out.at(-1);
    if (last !== undefined && start < last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end, with: `[${labelName(label)}]` });
  }
  return out;
}

/** `text` with the spans replaced. */
export function replaceSpans(text: string, spans: readonly Replacement[]): string {
  let out = '';
  let at = 0;
  for (const { start, end, with: by } of spans) {
    out += text.slice(at, start) + by;
    at = end;
  }
  return out + text.slice(at);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** The first `max` UTF-16 units of `text`, never half a character. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max > 0 && isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max);
}

/** `text` with spans replaced, cut to `max` UTF-16 units before a placeholder that won't fit. */
export function replaceSpansWithin(
  text: string,
  spans: readonly Replacement[],
  max: number,
): { readonly text: string; readonly applied: readonly Replacement[] } {
  let out = '';
  let at = 0;
  const applied: Replacement[] = [];
  for (const span of spans) {
    const before = text.slice(at, span.start);
    if (out.length + before.length + span.with.length > max) {
      return { text: out + cut(before, max - out.length), applied };
    }
    out += before + span.with;
    applied.push(span);
    at = span.end;
  }
  return { text: out + cut(text.slice(at), max - out.length), applied };
}

/** The spans whose placeholder differs from the text it replaces. */
export function changingSpans(text: string, spans: readonly Replacement[]): Replacement[] {
  return spans.filter((s) => text.slice(s.start, s.end) !== s.with);
}

/** `text` with every finding replaced by `[LABEL]`. */
export function maskText(text: string, findings: readonly Finding[]): string {
  return replaceSpans(text, placeholders(findings));
}

/** How many of each placeholder `spans` hold, e.g. `{ PERSON: 2 }`. */
export function placeholderCounts(spans: readonly Replacement[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { with: by } of spans) {
    const name = by.slice(1, -1);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** The sum of two sets of counts. */
export function addCounts(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = { ...a };
  for (const [name, n] of Object.entries(b)) out[name] = (out[name] ?? 0) + n;
  return out;
}

/** `text` masked from stored findings; `null` if the text changed or findings were truncated:
 * a partial mask would leave the rest readable. */
export function maskWithFindings(text: string, stored: FieldFindings): string | null {
  if (stored.truncated || textHash(text) !== stored.hash) return null;
  return maskText(
    text,
    stored.findings.map(([label, start, end]) => ({ label, start, end })),
  );
}
