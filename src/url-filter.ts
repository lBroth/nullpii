// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_URL_RELEASES } from './defaults.js';
import { InvalidConfigError } from './errors.js';
import type { PiiSpan, UrlAllowlistConfig, UrlRelease } from './types/index.js';

export type UrlPolicy = (host: string) => UrlRelease;

const HOST_KEY = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const RELEASES: ReadonlySet<string> = new Set<UrlRelease>(['full', 'host', 'mask']);

/** Throws on a malformed key or release, so a typo never silently releases or masks a host. */
export function urlPolicy(config: UrlAllowlistConfig = {}): UrlPolicy {
  const hosts = config.hosts ?? {};
  for (const [key, release] of Object.entries(hosts)) {
    if (!HOST_KEY.test(key)) {
      throw new InvalidConfigError(
        `urlAllowlist.hosts key ${JSON.stringify(key)} is not a lowercase host or *.domain`,
      );
    }
    if (!RELEASES.has(release)) {
      throw new InvalidConfigError(
        `urlAllowlist.hosts[${JSON.stringify(key)}] must be 'full', 'host' or 'mask', got ${JSON.stringify(release)}`,
      );
    }
  }
  const table = new Map(
    Object.entries(config.replaceDefaults === true ? hosts : { ...DEFAULT_URL_RELEASES, ...hosts }),
  );
  return (host) => releaseFor(table, host);
}

/** The exact host, then `*.` keys up through its parent domains; `www.` is ignored. */
function releaseFor(table: ReadonlyMap<string, UrlRelease>, host: string): UrlRelease {
  const lower = host.toLowerCase();
  const bare = lower.startsWith('www.') ? lower.slice(4) : lower;
  const exact = table.get(bare);
  if (exact !== undefined) return exact;
  for (let domain = bare; domain.includes('.'); domain = domain.slice(domain.indexOf('.') + 1)) {
    const wildcard = table.get(`*.${domain}`);
    if (wildcard !== undefined) return wildcard;
  }
  return 'mask';
}

/** `'mask'` on malformed input or several schemes: over-redact rather than under-redact. */
export function urlRelease(urlText: string, policy: UrlPolicy): UrlRelease {
  // Greedy `core:url` can join `https://github.com/foo,https://acme.io/internal` into one span,
  // which must not be released on the first URL's host.
  if ((urlText.match(SCHEME_PATTERN) ?? []).length > 1) return 'mask';
  const host = extractHost(urlText);
  return host === null ? 'mask' : policy(host);
}

const SCHEME_PATTERN = /https?:\/\//gi;

/**
 * Release `private_url` spans on allowlisted hosts that hold no other PII. Must run before
 * dedupe: it deletes spans nested in a URL, so `https://github.com/a,AKIA…` would leak the key.
 */
export function dropCleanPublicUrlSpans(spans: readonly PiiSpan[], policy: UrlPolicy): PiiSpan[] {
  const dropped: PiiSpan[] = [];
  const kept: PiiSpan[] = [];
  const touchesPii = otherPiiIndex(spans);
  for (const s of spans) {
    const parts = splitAtSchemes(s);
    const cuts = parts.map((p) => publicPrefixLength(p, touchesPii, policy));
    if (cuts.every((n) => n === 0)) {
      kept.push(s);
      continue;
    }
    parts.forEach((p, i) => {
      const n = cuts[i] ?? 0;
      if (n > 0) dropped.push(slice(p, 0, n));
      if (n < p.text.length) kept.push(slice(p, n, p.text.length));
    });
  }
  if (dropped.length === 0) return [...spans];
  // A URL span inside a dropped range is a model fragment of the same URL (`https:/`); with its
  // parent gone it would survive and split the URL.
  const inside = (s: PiiSpan) => dropped.some((d) => s.start >= d.start && s.end <= d.end);
  return kept.filter((s) => !(s.label === 'private_url' && inside(s)));
}

/** Stops at blanks, quotes, brackets, `,` and `;`, so what the model swept in is judged apart. */
const URL_TOKEN = /^(?:https?:\/\/|www\.)[^\s<>"'`()[\]{}|\\^,;]+/i;

/** Punctuation that may follow a released URL, like the `)](` between two badge links. */
const SEPARATOR_ONLY = /^[\s)\](\[,;:.!?'"`<>]*$/;

/** A URL with such a parameter is never released, even when no recognizer matched its value. */
const CREDENTIAL_PARAM =
  /[?&#;](?:(?:[a-z0-9]+[_-])+(?:token|secret|password|api[_-]?key)|access[_-]?token|auth[_-]?token|id[_-]?token|token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-credential|x-goog-signature|x-goog-credential|x-oss-signature|x-oss-credential|code|auth)=/i;

const URL_ORIGIN = /^(?:https?:\/\/|www\.)[^/?#]*/i;

const URL_PREFIX = /^(?:https?:\/\/|www\.)/i;

/** A second URL in a token's body: any scheme, or a `www.` past its own host. */
const NESTED_URL_START = /[a-z][a-z0-9+.-]*:\/\/|.www\./i;

/** How many leading characters of `part` may be unmasked. Text swept into a URL span is never
 * released on the strength of the URL's host. */
function publicPrefixLength(
  part: PiiSpan,
  touchesPii: (start: number, end: number) => boolean,
  policy: UrlPolicy,
): number {
  if (part.label !== 'private_url') return 0;
  const token = URL_TOKEN.exec(part.text)?.[0];
  if (token === undefined || NESTED_URL_START.test(token.replace(URL_PREFIX, ''))) return 0;
  const release = urlRelease(token, policy);
  if (release === 'mask' || hasCredentials(token) || CREDENTIAL_PARAM.test(token)) return 0;
  const origin = URL_ORIGIN.exec(token)?.[0].length ?? token.length;
  const rest = part.text.slice(token.length);
  const pathless = token.length - origin <= 1;
  let n: number;
  if (release === 'host' && !pathless) n = origin;
  else n = SEPARATOR_ONLY.test(rest) ? part.text.length : token.length;
  // Any other PII touching the part keeps all of it masked, URL included.
  return touchesPii(part.start, part.end) ? 0 : n;
}

/** Whether a non-URL span overlaps `[start, end)`, in O(log n) via a running max of ends. */
export function otherPiiIndex(spans: readonly PiiSpan[]): (start: number, end: number) => boolean {
  const others = spans.filter((t) => t.label !== 'private_url').sort((a, b) => a.start - b.start);
  const maxEnd: number[] = [];
  for (const t of others) maxEnd.push(Math.max(t.end, maxEnd.at(-1) ?? Number.NEGATIVE_INFINITY));
  return (start, end) => {
    let lo = 0;
    let hi = others.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((others[mid]?.start ?? 0) < end) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && (maxEnd[lo - 1] ?? Number.NEGATIVE_INFINITY) > start;
  };
}

/** A URL that does not parse counts as carrying credentials. */
function hasCredentials(token: string): boolean {
  try {
    const url = new URL(/^www\./i.test(token) ? `http://${token}` : token);
    return url.username !== '' || url.password !== '';
  } catch {
    return true;
  }
}

function slice(s: PiiSpan, from: number, to: number): PiiSpan {
  return { ...s, start: s.start + from, end: s.start + to, text: s.text.slice(from, to) };
}

/** One part per scheme: the model often draws one span across a README badge's two links. */
function splitAtSchemes(s: PiiSpan): PiiSpan[] {
  if (s.label !== 'private_url') return [s];
  const starts = [...s.text.matchAll(SCHEME_PATTERN)].map((m) => m.index);
  if (starts.length < 2) return [s];
  const ends = [...starts.slice(1), s.text.length];
  return [0, ...starts.slice(1)].map((from, i) => slice(s, from, ends[i] ?? s.text.length));
}

function extractHost(urlText: string): string | null {
  // `.hostname`, not `.host`: a port (`github.com:8443`) would miss every policy key.
  try {
    if (/^https?:\/\//i.test(urlText)) {
      return new URL(urlText).hostname;
    }
    if (/^www\./i.test(urlText)) {
      return new URL(`http://${urlText}`).hostname;
    }
  } catch {
    return null;
  }
  return null;
}
