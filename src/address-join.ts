// SPDX-License-Identifier: Apache-2.0

import type { PiiSpan } from './types/index.js';

const ADDRESS_LABEL = 'private_address';

/** A semicolon or line break usually separates two addresses, so neither joins. */
const ADDRESS_GAP = /^[ \t,/\-–—]{1,3}$/;

/** Join address parts the model split around a separator (`Via Roma 1, 20121 Milano`), so the
 * address is masked as one value. */
export function joinAddressParts(text: string, spans: readonly PiiSpan[]): PiiSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: PiiSpan[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev !== undefined && joins(text, prev, s)) {
      out[out.length - 1] = {
        ...prev,
        end: s.end,
        score: Math.max(prev.score, s.score),
        text: text.slice(prev.start, s.end),
      };
      continue;
    }
    out.push(s);
  }
  return out;
}

function joins(text: string, a: PiiSpan, b: PiiSpan): boolean {
  if (a.label !== ADDRESS_LABEL || b.label !== ADDRESS_LABEL || a.end > b.start) return false;
  return ADDRESS_GAP.test(text.slice(a.end, b.start));
}
