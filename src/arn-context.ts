// SPDX-License-Identifier: Apache-2.0

import type { RecognizerSpan } from './types/index.js';

/** Most characters of an ARN's prefix before a match: `arn:`, the
 * partition (`aws-us-gov`), the service, the region and the account. */
const MAX_ARN_PREFIX_CHARS = 96;

/** The AWS partitions an ARN names: `aws`, `aws-cn`, `aws-us-gov`,
 * `aws-iso`, `aws-iso-b`, `aws-iso-e`, `aws-iso-f`, `aws-eusc`. */
export const AWS_PARTITION = 'aws(?:-cn|-us-gov|-iso(?:-[bef])?|-eusc)?';

/** The end of an AWS ARN's prefix (`arn:aws:iam::123456789012:`,
 * `arn:aws:s3::`, `arn:aws:`), in one of {@link AWS_PARTITION}: its empty region and account leave `::`
 * runs, and service names such as `ec2` are hex, which read as a
 * compressed IPv6 address. */
const ARN_PREFIX_END = new RegExp(`\\barn:${AWS_PARTITION}(?::[a-z0-9-]{0,32}){0,3}:?$`);

/**
 * `Recognizer.span` hook of the IPv6 recognizers: the match, or `null`
 * when it starts inside an AWS ARN's prefix, where an address never
 * sits. It reads at most {@link MAX_ARN_PREFIX_CHARS} characters before
 * the match, so the cost is per match, not per character of the text.
 *
 * @param m - a match of an IPv6 pattern
 * @param text - the text `m` was found in
 */
export function notInArnSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  const before = text.slice(Math.max(0, m.index - MAX_ARN_PREFIX_CHARS), m.index);
  if (ARN_PREFIX_END.test(before)) return null;
  return { start: m.index, end: m.index + m[0].length };
}
