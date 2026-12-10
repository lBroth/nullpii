// SPDX-License-Identifier: Apache-2.0

import { appendAll } from './append-all.js';
import type { PiiSpan, Recognizer } from './types/index.js';

/** A passed checksum beats the GLiNER head's usual ~0.9999, so cross-label dedupe keeps the
 * checked label (a spaced IBAN the model calls an address). Stays below `BASE64_SCORE`. */
const VALIDATED_RECOGNIZER_SCORE = 0.99998;

/**
 * Run every recognizer over `text`; each must be linear-time. Patterns starting with a literal
 * (`\bghp_`) are found with `indexOf` and confirmed by a sticky regex, far cheaper than a full
 * regex pass each.
 */
export function runRecognizers(
  text: string,
  recognizers: readonly Recognizer[],
  existing: readonly PiiSpan[],
): PiiSpan[] {
  const out: PiiSpan[] = [];
  const { fast, slow } = partitionRecognizers(recognizers);
  if (fast.size > 0) {
    appendAll(out, matchAnchored(text, fast, existing));
  }
  for (const r of slow) {
    appendAll(out, matchOne(text, r, existing));
  }
  return filterNeverPii(out, text);
}

/** Drops reserved IPs, fictional 555-01XX phones and RFC 6761 domains. Mirrors `_is_never_pii`
 * in `packages/eval/src/nullpii_eval/adapters.py`. */
function filterNeverPii(spans: readonly PiiSpan[], text: string): PiiSpan[] {
  const out: PiiSpan[] = [];
  for (const s of spans) {
    const value = text.slice(s.start, s.end);
    if (isNeverPii(value, s.label)) continue;
    out.push(s);
  }
  return out;
}

const NANP_FICTIONAL_555 = /^\+?1?[\s\-.()]*[2-9]\d{2}[\s\-.()]*555[\s\-.]*0[01]\d{2}$/;
const RFC1918_PRIVATE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const IPV4_LOOPBACK = /^127\./;
const IPV4_LINK_LOCAL = /^169\.254\./;
const IPV4_MULTICAST = /^(?:22[4-9]|23\d)\./;
const IPV4_RFC5737_DOCS = /^(?:192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
const IPV4_UNSPECIFIED = /^0\.0\.0\.0$/;
const IPV6_DOCS = /^2001:0?db8:/i;
const IPV6_LOOPBACK = /^(?:::1|0{1,4}(?::0{1,4}){0,6}:0{0,3}1)$/i;
const IPV6_LINK_LOCAL = /^fe[89ab][0-9a-f]?:/i;
const RFC6761_RESERVED = /(?:^|[@.])(?:example\.(?:com|net|org)|test|invalid|localhost|local)$/i;
const ZERO_MAC = /^(?:[0:]{17}|(?:00[:-]){5}00)$/;

function isNeverPii(value: string, label: string): boolean {
  if (label === 'private_phone' && NANP_FICTIONAL_555.test(value)) return true;
  if (label === 'private_ip') {
    if (
      RFC1918_PRIVATE.test(value) ||
      IPV4_LOOPBACK.test(value) ||
      IPV4_LINK_LOCAL.test(value) ||
      IPV4_MULTICAST.test(value) ||
      IPV4_RFC5737_DOCS.test(value) ||
      IPV4_UNSPECIFIED.test(value)
    ) {
      return true;
    }
    if (IPV6_DOCS.test(value) || IPV6_LOOPBACK.test(value) || IPV6_LINK_LOCAL.test(value)) {
      return true;
    }
  }
  if (label === 'private_mac' && ZERO_MAC.test(value)) return true;
  if ((label === 'private_url' || label === 'private_email') && RFC6761_RESERVED.test(value)) {
    return true;
  }
  return false;
}

function matchOne(text: string, recognizer: Recognizer, existing: readonly PiiSpan[]): PiiSpan[] {
  const re = ensureGlobal(recognizer.pattern);
  const out: PiiSpan[] = [];
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    const span = matchSpan(m, text, recognizer, existing);
    if (span !== null) out.push(span);
    m = re.exec(text);
  }
  return out;
}

function matchSpan(
  m: RegExpExecArray,
  text: string,
  recognizer: Recognizer,
  existing: readonly PiiSpan[],
): PiiSpan | null {
  if (!passesValidate(m[0], recognizer)) return null;
  const resolved =
    recognizer.span === undefined
      ? { start: m.index, end: m.index + m[0].length }
      : recognizer.span(m, text);
  if (resolved === null) return null;
  const { start, end } = resolved;
  // Below 0.9 a recognizer defers only to a model span covering the whole match: deferring on a
  // partial overlap once exposed 35 of an IPv6 address's 39 characters.
  const overrides = recognizer.confidence >= 0.9;
  if (!overrides && isCoveredBy(start, end, existing)) return null;
  const score =
    recognizer.validate !== undefined ? VALIDATED_RECOGNIZER_SCORE : recognizer.confidence;
  return { label: recognizer.label, start, end, score, text: text.slice(start, end) };
}

// Shared stateful regexes are safe: they are driven by synchronous `exec()`, never across an await.
const GLOBAL_REGEX_CACHE = new WeakMap<RegExp, RegExp>();

function ensureGlobal(re: RegExp): RegExp {
  let cached = GLOBAL_REGEX_CACHE.get(re);
  if (cached === undefined) {
    cached = re.flags.includes('g')
      ? new RegExp(re.source, re.flags)
      : new RegExp(re.source, `${re.flags}g`);
    GLOBAL_REGEX_CACHE.set(re, cached);
  }
  cached.lastIndex = 0;
  return cached;
}

/** Sticky, because a non-sticky `exec` at each candidate scans to the end of the text: quadratic
 * on repeated prefixes such as `eyJ `. */
const STICKY_REGEX_CACHE = new WeakMap<RegExp, RegExp>();
const STICKY_FLAG = 'y';

function ensureSticky(re: RegExp): RegExp {
  let cached = STICKY_REGEX_CACHE.get(re);
  if (cached === undefined) {
    const flags = re.flags.includes(STICKY_FLAG) ? re.flags : `${re.flags}${STICKY_FLAG}`;
    cached = new RegExp(re.source, flags);
    STICKY_REGEX_CACHE.set(re, cached);
  }
  return cached;
}

function isCoveredBy(start: number, end: number, spans: readonly PiiSpan[]): boolean {
  for (const s of spans) {
    if (s.start <= start && s.end >= end) return true;
  }
  return false;
}

function passesValidate(match: string, recognizer: Recognizer): boolean {
  return recognizer.validate === undefined || recognizer.validate(match);
}

const LITERAL_PREFIX_RE = /^\\b([A-Za-z0-9_-]{3,})/;
function extractLiteralPrefix(re: RegExp): string | null {
  const m = LITERAL_PREFIX_RE.exec(re.source);
  return m && typeof m[1] === 'string' ? m[1] : null;
}

const PREFIX_CACHE = new WeakMap<RegExp, string | null>();
function getLiteralPrefix(re: RegExp): string | null {
  const cached = PREFIX_CACHE.get(re);
  if (cached !== undefined) return cached;
  const prefix = extractLiteralPrefix(re);
  PREFIX_CACHE.set(re, prefix);
  return prefix;
}

interface PartitionedRecognizers {
  readonly fast: Map<string, Recognizer[]>;
  readonly slow: readonly Recognizer[];
}

function partitionRecognizers(recognizers: readonly Recognizer[]): PartitionedRecognizers {
  const fast = new Map<string, Recognizer[]>();
  const slow: Recognizer[] = [];
  for (const r of recognizers) {
    const prefix = getLiteralPrefix(r.pattern);
    if (prefix === null) {
      slow.push(r);
      continue;
    }
    const bucket = fast.get(prefix);
    if (bucket === undefined) fast.set(prefix, [r]);
    else bucket.push(r);
  }
  return { fast, slow };
}

/** True when no `\b` precedes `i`: `AKIA` inside `XAKIA…` is no candidate. */
function prevIsWordChar(text: string, i: number): boolean {
  if (i === 0) return false;
  const c = text.charCodeAt(i - 1);
  return (
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f
  );
}

function matchAnchored(
  text: string,
  fast: Map<string, Recognizer[]>,
  existing: readonly PiiSpan[],
): PiiSpan[] {
  const out: PiiSpan[] = [];
  for (const [prefix, recs] of fast) {
    let i = text.indexOf(prefix);
    while (i !== -1) {
      if (!prevIsWordChar(text, i)) {
        for (const r of recs) {
          const re = ensureSticky(r.pattern);
          re.lastIndex = i;
          const m = re.exec(text);
          if (m !== null) {
            const span = matchSpan(m, text, r, existing);
            if (span !== null) out.push(span);
          }
        }
      }
      // Step by one so overlapping prefixes (`AKIAAKIA…`) yield both candidates.
      i = text.indexOf(prefix, i + 1);
    }
  }
  return out;
}
