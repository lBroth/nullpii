// SPDX-License-Identifier: Apache-2.0

import type { RecognizerSpan } from './types/index.js';

const MAX_ARN_PREFIX_CHARS = 96;

export const AWS_PARTITION = 'aws(?:-cn|-us-gov|-iso(?:-[bef])?|-eusc)?';

/** An ARN prefix (`arn:aws:s3::`) reads as compressed IPv6: empty fields leave `::` and service
 * names such as `ec2` are hex. */
const ARN_PREFIX_END = new RegExp(`\\barn:${AWS_PARTITION}(?::[a-z0-9-]{0,32}){0,3}:?$`);

/** `null` for an IPv6 match inside an AWS ARN's prefix. Reads a bounded window, so the cost is
 * per match. */
export function notInArnSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  const before = text.slice(Math.max(0, m.index - MAX_ARN_PREFIX_CHARS), m.index);
  if (ARN_PREFIX_END.test(before)) return null;
  return { start: m.index, end: m.index + m[0].length };
}
