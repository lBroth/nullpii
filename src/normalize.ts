// SPDX-License-Identifier: Apache-2.0

import anyAscii from 'any-ascii';
import { MAX_INPUT_CHARS } from './defaults.js';
import { PLACEHOLDER_SENTINEL_LEFT, PLACEHOLDER_SENTINEL_RIGHT } from './placeholder-escape.js';

export interface NormalizeResult {
  readonly normalized: string;
  /** Original index of each normalised char, plus a final entry equal to the original length. */
  readonly normToOrig: readonly number[];
}

const ZERO_WIDTH_CHARS = new Set([
  '​', // ZERO WIDTH SPACE
  '‌', // ZERO WIDTH NON-JOINER
  '‍', // ZERO WIDTH JOINER
  '﻿', // ZERO WIDTH NO-BREAK SPACE / BOM
  '⁠', // WORD JOINER
  '­', // SOFT HYPHEN
  // The model tags the escape sentinels as `private_person`, corrupting the user's `{{` on restore.
  PLACEHOLDER_SENTINEL_LEFT,
  PLACEHOLDER_SENTINEL_RIGHT,
]);

/** Same as the eval kit's `_SPACED_PII_RE`. */
const SPACED_PII_RE = /(?<!\w)(?:[\w@.+\-:/]\s+){3,}[\w@.+\-:/]/g;

const URL_PERCENT_RE = /^%([0-9a-fA-F]{2})/;

const HTML_ENTITY_RE = /^(?:&#(\d+);|&#x([0-9a-fA-F]+);)/;

const ASCII_DIGIT_RE = /\d/;
const ASCII_ALPHA_RE = /[A-Za-z]/;

/** Two rounds undo the practical double encoding (`%2540` → `%40` → `@`) and bound the work. */
const URL_DECODE_MAX_DEPTH = 2;
/** `&#x26;#64;` → `&#64;` → `@`. */
const HTML_DECODE_MAX_DEPTH = 2;

const URL_PERCENT_LEN = 3;
/** `&#x`, up to 7 hex digits and `;`: the longest legal entity, read in O(1). */
const HTML_ENTITY_MAX_LEN = 12;

/** Undo adversarial encodings (spaced-out PII, `%XX`, HTML entities, zero-width chars, NFKC,
 * transliteration) with a map back to the original offsets. */
export function normalizeForDetection(text: string): NormalizeResult {
  // The despace regex and per-char loops are quadratic on adversarial input: past the cap, skip.
  if (text.length > MAX_INPUT_CHARS || isPureAsciiNoDecodeNeeded(text)) {
    return passthroughResult(text);
  }

  const out: string[] = [];
  const normToOrig: number[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const consumed =
      tryDespace(text, i, out, normToOrig) ||
      tryUrlDecode(text, i, out, normToOrig) ||
      tryHtmlDecode(text, i, out, normToOrig);
    if (consumed > 0) {
      i += consumed;
      continue;
    }
    transcodeChar(text, i, out, normToOrig);
    i += 1;
  }
  normToOrig.push(n);
  return { normalized: out.join(''), normToOrig };
}

function passthroughResult(text: string): NormalizeResult {
  const normToOrig: number[] = [];
  for (let i = 0; i <= text.length; i++) normToOrig.push(i);
  return { normalized: text, normToOrig };
}

/** Collapse spaced-out PII (4+ digits, or `@` and a letter); returns the characters consumed. */
function tryDespace(text: string, i: number, out: string[], normToOrig: number[]): number {
  const spacedRun = matchSpacedPii(text, i);
  if (spacedRun === null) return 0;
  let digitCount = 0;
  let hasAt = false;
  let hasAlpha = false;
  for (const ch of spacedRun) {
    if (ASCII_DIGIT_RE.test(ch)) digitCount++;
    else if (ch === '@') hasAt = true;
    else if (ASCII_ALPHA_RE.test(ch)) hasAlpha = true;
  }
  if (!(digitCount >= 4 || (hasAt && hasAlpha))) return 0;
  for (let j = 0; j < spacedRun.length; j++) {
    const ch = spacedRun[j];
    if (ch === undefined) continue;
    if (/\s/.test(ch)) continue;
    out.push(ch);
    normToOrig.push(i + j);
  }
  return spacedRun.length;
}

/** Decodes `@` and `.` too: `john%40acme%2Ecom` only matches the email recognizer decoded. */
function tryUrlDecode(text: string, i: number, out: string[], normToOrig: number[]): number {
  let consumed = 0;
  let decoded: string | null = null;
  // A decoded `%` starts the next round's triplet: `%25` + `40` reads as `%40`.
  let carried = '';
  for (let depth = 0; depth < URL_DECODE_MAX_DEPTH; depth++) {
    const start = i + consumed;
    const innerMatch = URL_PERCENT_RE.exec(
      carried + text.slice(start, start + URL_PERCENT_LEN - carried.length),
    );
    if (innerMatch === null || innerMatch[1] === undefined) break;
    const code = Number.parseInt(innerMatch[1], 16);
    if (!Number.isFinite(code)) break;
    decoded = String.fromCharCode(code);
    consumed += URL_PERCENT_LEN - carried.length;
    if (decoded !== '%') break;
    carried = decoded;
    decoded = null;
  }
  if (decoded === null || consumed === 0) return 0;
  out.push(decoded);
  // Mapped to the escape's start, so a span starting on it covers the whole escape.
  normToOrig.push(i);
  return consumed;
}

function tryHtmlDecode(text: string, i: number, out: string[], normToOrig: number[]): number {
  let consumed = 0;
  let decoded: string | null = null;
  let carried = '';
  for (let depth = 0; depth < HTML_DECODE_MAX_DEPTH; depth++) {
    const start = i + consumed;
    const slice = carried + text.slice(start, start + HTML_ENTITY_MAX_LEN - carried.length);
    const inner = HTML_ENTITY_RE.exec(slice);
    if (inner === null) break;
    const dec = inner[1];
    const hex = inner[2];
    let code = Number.NaN;
    if (dec !== undefined) code = Number.parseInt(dec, 10);
    else if (hex !== undefined) code = Number.parseInt(hex, 16);
    if (!Number.isFinite(code)) break;
    decoded = String.fromCodePoint(code);
    consumed += inner[0].length - carried.length;
    if (decoded !== '&') break;
    carried = decoded;
    decoded = null;
  }
  if (decoded === null || consumed === 0) return 0;
  // One entry per UTF-16 unit: an astral code point (`&#x1F600;`) is two.
  for (let k = 0; k < decoded.length; k++) {
    out.push(decoded.charAt(k));
    normToOrig.push(i);
  }
  return consumed;
}

function transcodeChar(text: string, i: number, out: string[], normToOrig: number[]): void {
  const ch = text[i];
  if (ch === undefined) return;
  if (ZERO_WIDTH_CHARS.has(ch)) return;
  const nfkc = ch.normalize('NFKC');
  if (containsNonAscii(nfkc)) {
    const transliterated = anyAscii(nfkc);
    if (transliterated.length > 0) {
      for (const tc of transliterated) {
        out.push(tc);
        normToOrig.push(i);
      }
      return;
    }
  }
  for (const nc of nfkc) {
    out.push(nc);
    normToOrig.push(i);
  }
}

/** Map `[start, end)` from normalised offsets back to the original text. Mirrors `_remap_span`
 * in the eval kit: the final entry is a valid end, so clamp with `min`, never `>=`. */
export function remapSpan(
  normStart: number,
  normEnd: number,
  normToOrig: readonly number[],
): [number, number] {
  const maxIdx = normToOrig.length - 1;
  const ns = Math.max(0, Math.min(normStart, maxIdx));
  const ne = Math.max(0, Math.min(normEnd, maxIdx));
  const origStart = normToOrig[ns];
  const origEnd = normToOrig[ne];
  if (origStart === undefined || origEnd === undefined) {
    throw new RangeError('remapSpan: index out of bounds');
  }
  return [origStart, origEnd];
}

function isPureAsciiNoDecodeNeeded(text: string): boolean {
  if (text.includes('&#') || text.includes('%')) return false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return false;
  }
  return !/(?:[\w@.+\-:/]\s+){3,}[\w@.+\-:/]/.test(text);
}

function containsNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

function matchSpacedPii(text: string, start: number): string | null {
  // Sticky on the full text, not a slice, so the `(?<!\w)` lookbehind sees the previous char.
  const re = new RegExp(SPACED_PII_RE.source, 'y');
  re.lastIndex = start;
  const m = re.exec(text);
  return m !== null && m.index === start ? m[0] : null;
}
