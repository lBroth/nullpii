// SPDX-License-Identifier: Apache-2.0
//
// What a scan of an issue keeps: for each text field, the hash of the text it
// read, where each finding is and how many of each label were redacted. Never
// the text, never a finding's content.

import { createHash } from 'node:crypto';
import type { Replacement } from './adf.js';
import type { Finding } from './engine.js';

/** The issue fields the app reads. */
export const SCANNED_FIELDS = ['summary', 'description'] as const;
export type ScannedField = (typeof SCANNED_FIELDS)[number];

/** The issue property the findings are stored in. */
export const FINDINGS_PROPERTY = 'nullpii-findings';

/** A Jira issue property holds at most 32,768 characters; the findings of one
 * field stop well before, and say so. */
const MAX_FINDINGS_PER_FIELD = 300;

/** The findings of one field, compact: `[label, start, end]`. */
export interface FieldFindings {
  /** SHA-256 of the text scanned, to tell whether the findings still apply. */
  readonly hash: string;
  readonly findings: ReadonlyArray<readonly [Finding['label'], number, number]>;
  /** More findings than were kept. */
  readonly truncated: boolean;
  /** How many of each label the app replaced in this field so far, by label
   * name (`{ PERSON: 2 }`); absent when none. Counts only, never the values. */
  readonly redacted?: Readonly<Record<string, number>>;
}

/** The value of {@link FINDINGS_PROPERTY}. */
export interface IssueFindings {
  /** The nullpii version that scanned. */
  readonly engine: string;
  readonly scannedAt: string;
  /** When the app last replaced findings in the issue's text. */
  readonly redactedAt?: string;
  readonly fields: Readonly<Partial<Record<ScannedField, FieldFindings>>>;
}

export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** One hash for all the text the app scans in an issue. */
export function issueTextHash(text: Readonly<Record<ScannedField, string>>): string {
  return textHash(JSON.stringify(SCANNED_FIELDS.map((f) => text[f])));
}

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

/** The findings in order, as spans to replace with `[LABEL]`. Overlapping
 * findings become one span, under the first one's label, so no part of
 * either is left readable; empty ones are dropped. */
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

/** Whether `code` is the first half of a UTF-16 surrogate pair. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** The first `max` UTF-16 units of `text`, one less rather than half a
 * character. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max > 0 && isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max);
}

/** `text` with the spans replaced, at most `max` UTF-16 units long (Jira
 * counts a summary's length in them). The cut never falls inside a
 * placeholder or a character: a placeholder that would not fit goes, with
 * all that follows it. `applied` lists the spans whose placeholder is in. */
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

/** The spans whose placeholder differs from the text it replaces in `text`:
 * the ones that change something. */
export function changingSpans(text: string, spans: readonly Replacement[]): Replacement[] {
  return spans.filter((s) => text.slice(s.start, s.end) !== s.with);
}

/** `text` with every finding replaced by `[LABEL]`. */
export function maskText(text: string, findings: readonly Finding[]): string {
  return replaceSpans(text, placeholders(findings));
}

/** How many of each placeholder `spans` hold: `{ PERSON: 2 }`. */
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

/** `text` with every stored finding masked; `null` when the stored findings
 * do not cover it: the text changed since the scan (the offsets no longer
 * apply), or the scan found more than it kept. */
export function maskWithFindings(text: string, stored: FieldFindings): string | null {
  if (stored.truncated || textHash(text) !== stored.hash) return null;
  return maskText(
    text,
    stored.findings.map(([label, start, end]) => ({ label, start, end })),
  );
}
