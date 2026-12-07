// SPDX-License-Identifier: Apache-2.0

/** Subword tokens per forward pass, prompt included (`max_len` in `gliner_config.json`). */
export const MAX_SEQUENCE_LENGTH = 384;

/** Longest wait for one model file's download, per attempt, before it is aborted. */
export const MODEL_DOWNLOAD_TIMEOUT_MS = 300_000;

/** Hex chars of the session id in each placeholder, the only cross-session barrier in a process.
 * 64 bits keep the birthday-collision odds under 1 ppm up to ~6 million concurrent sessions. */
export const SESSION_PREFIX_LEN = 16;

/** Groups: label (upper case), index, session prefix. Mustache `{{…}}` had the best round-trip
 * rate of the formats tested: models are trained to leave template tokens untouched. */
export const PLACEHOLDER_REGEX = /\{\{PII_([A-Z_]+)_(\d+)_([0-9a-f]{16})\}\}/g;

/** `{{PII_<LABEL>_<index>_<sessionPrefix>}}`, label upper-cased. */
export function PLACEHOLDER_TEMPLATE(label: string, index: number, sessionPrefix: string): string {
  return `{{PII_${label.toUpperCase()}_${index}_${sessionPrefix}}}`;
}
