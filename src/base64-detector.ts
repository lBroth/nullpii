// SPDX-License-Identifier: Apache-2.0

import { Buffer } from 'node:buffer';
import { MAX_INPUT_CHARS } from './defaults.js';
import { normalizeForDetection } from './normalize.js';
import type { PiiCategory, PiiSpan } from './types/index.js';

const BASE64_RUN_RE = /[A-Za-z0-9+/]{24,}={0,2}/g;
const EMAIL_RE = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/;
const SECRET_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_\-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|xox[abp]-[A-Za-z0-9-]{10,}|ya29\.[A-Za-z0-9_\-]{20,})/;
const LONG_DIGITS_RE = /\d{13,19}/;

// Above the GLiNER head's ~0.99998 ceiling, so the decoded label (an email) beats the model's
// `secret` guess for the blob in cross-label dedupe.
const BASE64_SCORE = 0.99999;

const MIN_DECODED_LEN = 6;

interface DecodedHit {
  readonly label: PiiCategory;
}

/** No C0 controls but tab and line breaks; non-ASCII is fine, `classify` transliterates it. */
function isLikelyText(decoded: string): boolean {
  if (decoded.length === 0) return false;
  for (let i = 0; i < decoded.length; i++) {
    const c = decoded.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) {
      return false;
    }
  }
  return true;
}

/** Normalised first, to catch chained encodings such as `base64(url-encoded email)`. */
function classify(decoded: string): DecodedHit | null {
  const normalized = normalizeForDetection(decoded).normalized;
  if (EMAIL_RE.test(normalized)) return { label: 'private_email' };
  if (SECRET_PREFIX_RE.test(normalized)) return { label: 'secret' };
  if (LONG_DIGITS_RE.test(normalized)) return { label: 'account_number' };
  return null;
}

/** Defence in depth: `sanitize()` already passes at most `MAX_INPUT_CHARS`. */
const MAX_BASE64_BLOB_BYTES = 1_000_000;

/** Emails, key prefixes and long digit runs inside base64 runs, as spans over the encoded text.
 * No deferral to model spans: dedupe picks the label downstream. */
export function detectBase64Pii(text: string): PiiSpan[] {
  if (text.length > MAX_INPUT_CHARS) return [];
  const out: PiiSpan[] = [];
  const re = new RegExp(BASE64_RUN_RE.source, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const blob = m[0];
    const start = m.index;
    const end = start + blob.length;
    if (blob.length % 4 !== 0) continue;
    if (blob.length > MAX_BASE64_BLOB_BYTES) continue;
    let decoded: string;
    try {
      decoded = Buffer.from(blob, 'base64').toString('utf8');
    } catch {
      continue;
    }
    if (decoded.length < MIN_DECODED_LEN || !isLikelyText(decoded)) continue;
    const hit = classify(decoded);
    if (hit === null) continue;
    out.push({
      label: hit.label,
      start,
      end,
      score: BASE64_SCORE,
      text: blob,
    });
  }
  return out;
}
