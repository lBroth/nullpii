// SPDX-License-Identifier: Apache-2.0

import type { Interval } from './iou.js';

// Under the default prompt the model files many credentials under `account_number` or
// `private_url`, so a policy leaving those readable would expose them. A second pass, prompted
// with only the masked labels, adds its `secret` spans where the first pass saw something: alone,
// `secret` flags words like `code`. Only `secret` is taken, since the narrower prompt moves other
// categories' values under the nearest label left (an email under `private_person`).

const SECRET = 'secret';

/** The secret pass's labels, or `null` when `secret` is readable or the first pass already
 * prompts exactly the masked labels. */
export function secretPassLabels(
  labels: readonly string[],
  prompted: readonly string[],
  disabled: ReadonlySet<string>,
): readonly string[] | null {
  if (disabled.has(SECRET)) return null;
  const masked = labels.filter((l) => !disabled.has(l));
  const same = masked.length === prompted.length && masked.every((l, i) => prompted[i] === l);
  return same ? null : masked;
}

/** The `secret` spans overlapping something the first pass saw (its spans, unread words and
 * recognizer matches), in the order of `spans`. */
export function secretsSeenByFirstPass<T extends Interval & { readonly label: string }>(
  spans: readonly T[],
  seen: readonly Interval[],
): T[] {
  const secrets = spans.filter((s) => s.label === SECRET);
  const overlapping = overlappingSeen(secrets, seen);
  return secrets.filter((s) => overlapping.has(s));
}

/** One sweep: with `spans` by end and `seen` by start, the ranges starting before a span ends are
 * a growing prefix. Touching is not overlapping. */
function overlappingSeen<T extends Interval>(
  spans: readonly T[],
  seen: readonly Interval[],
): Set<T> {
  const byEnd = [...spans].sort((a, b) => a.end - b.end);
  const byStart = [...seen].sort((a, b) => a.start - b.start);
  const out = new Set<T>();
  let next = 0;
  let furthestEnd = Number.NEGATIVE_INFINITY;
  for (const span of byEnd) {
    for (let r = byStart[next]; r !== undefined && r.start < span.end; r = byStart[++next]) {
      furthestEnd = Math.max(furthestEnd, r.end);
    }
    if (furthestEnd > span.start) out.add(span);
  }
  return out;
}
