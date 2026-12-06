// SPDX-License-Identifier: Apache-2.0
//
// The text the app replaced in an issue, kept in Forge's encrypted secret
// storage (`kvs.setSecret`), one key per issue. Read back only by the panel's
// `reveal` resolver, for a project admin. Never logged, never in a property.

import { kvs } from '@forge/kvs';
import { type AdfNode, adfToText } from './adf.js';
import type { ScannedField } from './findings.js';

/** One redaction: the fields as they were just before the app rewrote them. */
export interface OriginalsRecord {
  /** When the redaction was made (ISO 8601). */
  readonly at: string;
  readonly fields: {
    readonly summary?: string;
    /** The description as ADF, or as plain text when the ADF is too large to
     * keep (see {@link withRecord}). */
    readonly description?: AdfNode | string;
  };
}

/** The value stored under {@link originalsKey}. */
interface StoredOriginals {
  readonly records: readonly OriginalsRecord[];
}

/** A secret's value may be up to 128 KiB of JSON ("persisted JSON values may
 * be up to 128 KiB in size", https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-secret/;
 * the general KVS limits page says 240 KiB, the smaller figure wins). The
 * list stops at 120 KiB, leaving room for the storage's own encoding. */
export const MAX_ORIGINALS_BYTES = 120 * 1024;

/** By issue id, not key: a key changes when the issue moves project. */
export function originalsKey(issueId: string): string {
  return `nullpii-originals:${issueId}`;
}

function size(records: readonly OriginalsRecord[]): number {
  return Buffer.byteLength(JSON.stringify({ records } satisfies StoredOriginals), 'utf8');
}

/** `records` with `next` added at the end, within {@link MAX_ORIGINALS_BYTES};
 * `null` when `next` alone does not fit, even with its description as plain
 * text. To make room, the OLDEST records are dropped: their originals are then
 * gone for good.
 *
 * As ADF, a description can outgrow the limit (every node and mark is JSON).
 * As plain text it rarely can: a Jira description holds at most 32,767
 * characters, about 96 KiB even at 3 bytes a character. It overflows only
 * when JSON escapes much of it: a control character takes 6 bytes (`\u0001`). */
export function withRecord(
  records: readonly OriginalsRecord[],
  next: OriginalsRecord,
): OriginalsRecord[] | null {
  const candidates = [next];
  const description = next.fields.description;
  if (description !== undefined && typeof description !== 'string') {
    candidates.push({ ...next, fields: { ...next.fields, description: adfToText(description) } });
  }
  for (const record of candidates) {
    if (size([record]) > MAX_ORIGINALS_BYTES) continue;
    const list = [...records, record];
    while (size(list) > MAX_ORIGINALS_BYTES) list.shift();
    return list;
  }
  return null;
}

export async function readOriginals(issueId: string): Promise<OriginalsRecord[]> {
  const stored = await kvs.getSecret<StoredOriginals>(originalsKey(issueId));
  return stored === undefined ? [] : [...stored.records];
}

/** Stores `records` as the originals of the issue; an empty list deletes
 * them. */
export async function writeOriginals(
  issueId: string,
  records: readonly OriginalsRecord[],
): Promise<void> {
  if (records.length === 0) await kvs.deleteSecret(originalsKey(issueId));
  else await kvs.setSecret(originalsKey(issueId), { records } satisfies StoredOriginals);
}

export async function deleteOriginals(issueId: string): Promise<void> {
  await kvs.deleteSecret(originalsKey(issueId));
}

/** A record as the panel shows it: every field as plain text. */
export type OriginalsText = {
  readonly at: string;
  readonly fields: Readonly<Partial<Record<ScannedField, string>>>;
};

export function originalsText(record: OriginalsRecord): OriginalsText {
  const { summary, description } = record.fields;
  return {
    at: record.at,
    fields: {
      ...(summary === undefined ? {} : { summary }),
      ...(description === undefined
        ? {}
        : { description: typeof description === 'string' ? description : adfToText(description) }),
    },
  };
}
