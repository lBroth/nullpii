// SPDX-License-Identifier: Apache-2.0

import type { MaskResult } from './types/index.js';

/** Tuned on the maintainers' round-trip measurements. It names the hex segment because models
 * otherwise trim it as noise, which breaks `restore()`'s session check. ~103 tokens per request. */
export const LLM_PRESERVATION_HINT =
  'IMPORTANT: Any text matching the pattern `{{PII_<TYPE>_<N>_<HEX>}}` is a ' +
  'privacy placeholder (e.g. `{{PII_PRIVATE_EMAIL_0_a1b2c3d4}}`). Preserve ' +
  'every such placeholder LITERALLY and IN FULL in your output — do not ' +
  'paraphrase, reformat, expand, escape, or substitute them with realistic-' +
  'looking values, and do not drop the trailing hex session segment. They ' +
  'will be programmatically replaced after your response.';

/** Prefix sanitized text with {@link LLM_PRESERVATION_HINT} and, if given, a task instruction. */
export function wrapForLLM(sanitized: MaskResult | string, task?: string): string {
  const body = typeof sanitized === 'string' ? sanitized : sanitized.sanitized;
  const trimmedTask = task?.trim();
  if (trimmedTask !== undefined && trimmedTask.length > 0) {
    return `${LLM_PRESERVATION_HINT}\n\n${trimmedTask}\n\n${body}`;
  }
  return `${LLM_PRESERVATION_HINT}\n\n${body}`;
}
