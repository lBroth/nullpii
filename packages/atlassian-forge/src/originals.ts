// SPDX-License-Identifier: Apache-2.0
// The replaced text, in Forge's encrypted secret storage. Read back only for a project admin.

import { kvs } from '@forge/kvs';
import { type AdfNode, adfToText } from './adf.js';
import type { ScannedField } from './findings.js';

/** The fields just before one redaction. */
export interface OriginalsRecord {
  /** When the redaction was made (ISO 8601). */
  readonly at: string;
  readonly fields: {
    readonly summary?: string;
    /** Plain text when the ADF is too large to keep. */
    readonly description?: AdfNode | string;
  };
}

interface StoredOriginals {
  readonly records: readonly OriginalsRecord[];
}

/** Secrets hold up to 128 KiB of JSON (the general KVS page says 240 KiB; the smaller wins);
 * room left for the encoding.
 * https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-secret/ */
export const MAX_ORIGINALS_BYTES = 120 * 1024;

/** By issue id: a key changes when the issue moves project. */
function originalsKey(issueId: string): string {
  return `nullpii-originals:${issueId}`;
}

function size(records: readonly OriginalsRecord[]): number {
  return Buffer.byteLength(JSON.stringify({ records } satisfies StoredOriginals), 'utf8');
}

/** Appends `next`, dropping the oldest records to fit; `null` if it cannot fit even as text. */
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
  // Rare: as text, a description overflows only when JSON escapes much of it (`\u0001` is 6 bytes).
  return null;
}

/** The issue's stored originals, oldest first; empty when none. */
export async function readOriginals(issueId: string): Promise<OriginalsRecord[]> {
  const stored = await kvs.getSecret<StoredOriginals>(originalsKey(issueId));
  return stored === undefined ? [] : [...stored.records];
}

/** Stores the originals of the issue; an empty list deletes them. */
export async function writeOriginals(
  issueId: string,
  records: readonly OriginalsRecord[],
): Promise<void> {
  if (records.length === 0) await kvs.deleteSecret(originalsKey(issueId));
  else await kvs.setSecret(originalsKey(issueId), { records } satisfies StoredOriginals);
}

/** Deletes the issue's originals. */
export async function deleteOriginals(issueId: string): Promise<void> {
  await kvs.deleteSecret(originalsKey(issueId));
}

/** A record as the panel shows it: every field as plain text. */
export type OriginalsText = {
  readonly at: string;
  readonly fields: Readonly<Partial<Record<ScannedField, string>>>;
};

/** A record with its description as plain text, for the panel. */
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
