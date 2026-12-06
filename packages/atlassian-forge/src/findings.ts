// SPDX-License-Identifier: Apache-2.0
//
// What a scan of an issue keeps: for each text field, the hash of the text it
// read and where each finding is. Never the text, never a finding's content.

import { createHash } from 'node:crypto';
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
}

/** The value of {@link FINDINGS_PROPERTY}. */
export interface IssueFindings {
  /** The nullpii version that scanned. */
  readonly engine: string;
  readonly scannedAt: string;
  readonly fields: Readonly<Partial<Record<ScannedField, FieldFindings>>>;
}

export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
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

/** `text` with every finding replaced by `[LABEL]`. */
export function maskText(text: string, findings: readonly Finding[]): string {
  let out = '';
  let at = 0;
  for (const { label, start, end } of [...findings].sort((a, b) => a.start - b.start)) {
    if (start < at) continue;
    out += `${text.slice(at, start)}[${labelName(label)}]`;
    at = end;
  }
  return out + text.slice(at);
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
