// SPDX-License-Identifier: Apache-2.0

import { onlyBlanksAfter } from './text-edges.js';
import type { RecognizerSpan } from './types/index.js';

/**
 * A base64 Docker registry config (`.dockerconfigjson` of a Kubernetes
 * secret, a CI variable holding `~/.docker/config.json`), which holds
 * each registry's `auth`: on one line, or wrapped as `base64` (76
 * characters a line) and `openssl base64` (64) print it, the lines
 * apart by newlines (indented alike in a YAML block scalar) or by a
 * literal `\n` (a JSON string, an env file).
 *
 * The pattern takes the wrapped lines after a first run of exactly a
 * wrap width: lines of that width, then a last line of at most the
 * width. {@link dockerConfigSpan} keeps that last line only when it
 * reads as the end of the base64: it is padded, of the full width, or
 * the whole decodes to JSON that closes, or it ends the text (blanks
 * aside), where a cut can leave any piece. A word on the next line
 * (`done`) is not taken.
 */

/** A base64 character, and the edges of a base64 run. */
const BASE64_CHAR = '[A-Za-z0-9+/]';
const NOT_BASE64_BEFORE = '(?<![A-Za-z0-9+/=])';
/** Longest env variable name before a config's `=`. */
const MAX_ENV_NAME_CHARS = 128;
/** An env variable's name and its `=` (`DOCKER_AUTH_CONFIG=`): base64
 * padding comes after base64, never after such a name, so the config
 * starts there. */
const AFTER_ENV_NAME = `(?<=(?:^|[^A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]{0,${MAX_ENV_NAME_CHARS - 1}}=)`;
/** Where a config's base64 starts: not inside a base64 run, or right
 * after an env variable's `=`. */
const CONFIG_START = `(?:${NOT_BASE64_BEFORE}|${AFTER_ENV_NAME})`;
const NOT_BASE64_AFTER = '(?![A-Za-z0-9+/=])';
/** Line widths base64 encoders wrap at: 76 (GNU `base64`, Python's
 * `base64.encodebytes`, MIME) and 64 (`openssl base64`, PEM). */
const BASE64_WRAP_WIDTHS = [76, 64] as const;
/** Most blanks that indent a wrapped line (a YAML block scalar). */
const MAX_INDENT_CHARS = 32;
/** What separates two wrapped lines: a newline and the indentation, or
 * a literal `\n` (`\r\n`) of a JSON string or an env file. */
const LINE_BREAK_SOURCE = `(?:\\r?\\n[ \\t]{0,${MAX_INDENT_CHARS}}|(?:\\\\r)?\\\\n)`;
/** The encodings of `{"auths":` that open a base64 Docker registry
 * config: compact JSON, with a space, or pretty-printed with 2 or 4
 * spaces or a tab. */
const DOCKER_CONFIG_OPENINGS = [
  'eyJhdXRocyI6',
  'eyAiYXV0aHMi',
  'ewogICJhdXRocyI6',
  'ewoJImF1dGhz',
  'ewogICAgImF1dGhz',
];

/** Regex source of the lines that continue a base64 run wrapped at
 * `width`, after a first run of exactly that width: lines of the width,
 * then a last line of at most the width, with its padding. */
function wrappedLinesSource(width: number): string {
  const full = `${LINE_BREAK_SOURCE}${BASE64_CHAR}{${width}}${NOT_BASE64_AFTER}`;
  const last = `${LINE_BREAK_SOURCE}${BASE64_CHAR}{1,${width}}={0,2}${NOT_BASE64_AFTER}`;
  return `(?<=${CONFIG_START}${BASE64_CHAR}{${width}})(?:${full})*(?:${last})?`;
}

/** Pattern of `core:docker-config-auth`. Each line is read once and the
 * wrapped lines backtrack by one line at most, so the scan is linear. */
export const DOCKER_CONFIG_AUTH_PATTERN = new RegExp(
  `${CONFIG_START}(?:${DOCKER_CONFIG_OPENINGS.join('|')})${BASE64_CHAR}*(?:${BASE64_WRAP_WIDTHS.map(wrappedLinesSource).join('|')}|={0,2})`,
  'g',
);

const PADDING = '=';
const BACKSLASH = '\\';
const ESCAPED_LF = '\\n';
const ESCAPED_CR = '\\r';
const LF = '\n';
const CR = '\r';
/** Line breaks and indentation, raw or escaped, between wrapped lines. */
const LINE_BREAKS = /\\[rn]|\s/g;
/** JSON that closes, with the whitespace an encoder may add after it. */
const CLOSING_JSON = /\}\s*$/;

/**
 * `Recognizer.span` hook of `core:docker-config-auth`: the whole match,
 * or the match without its last line when that line does not read as
 * the end of the base64 (not padded, shorter than the first line, the
 * whole does not decode to JSON that closes, and it does not end the
 * text).
 *
 * @param m - a match of {@link DOCKER_CONFIG_AUTH_PATTERN}
 * @param text - the text `m` was found in
 */
export function dockerConfigSpan(m: RegExpExecArray, text: string): RecognizerSpan {
  const match = m[0];
  const start = m.index;
  const whole = { start, end: start + match.length };
  const lastStart = lastLineStart(match);
  if (lastStart === 0) return whole;
  const last = match.slice(lastStart);
  if (last.endsWith(PADDING) || last.length >= base64RunEnd(match)) return whole;
  if (closesJson(match) || onlyBlanksAfter(text, whole.end)) return whole;
  return { start, end: start + lineBreakStart(match, lastStart) };
}

/** Where the last line of `match` starts, 0 when it has one line. */
function lastLineStart(match: string): number {
  let i = match.length;
  while (i > 0 && isBase64OrPadding(match.charCodeAt(i - 1))) i--;
  // The `n` of a literal `\n` is a base64 character, not the line's.
  return i > 0 && match.charAt(i - 1) === BACKSLASH ? i + 1 : i;
}

/** Where the line break before the line at `lineStart` starts. */
function lineBreakStart(match: string, lineStart: number): number {
  let i = lineStart;
  if (match.endsWith(ESCAPED_LF, i)) {
    i -= ESCAPED_LF.length;
    return match.endsWith(ESCAPED_CR, i) ? i - ESCAPED_CR.length : i;
  }
  while (match.charAt(i - 1) === ' ' || match.charAt(i - 1) === '\t') i--;
  if (match.charAt(i - 1) === LF) i--;
  return match.charAt(i - 1) === CR ? i - 1 : i;
}

/** End of the base64 run, padding included, that starts `s`. */
function base64RunEnd(s: string): number {
  let i = 0;
  while (i < s.length && isBase64OrPadding(s.charCodeAt(i))) i++;
  return i;
}

/** True when the base64 of `match`, line breaks removed, decodes to JSON that closes. */
function closesJson(match: string): boolean {
  const decoded = Buffer.from(match.replace(LINE_BREAKS, ''), 'base64').toString('utf8');
  return CLOSING_JSON.test(decoded);
}

/** `[A-Za-z0-9+/=]` */
function isBase64OrPadding(c: number): boolean {
  return (
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2b ||
    c === 0x2f ||
    c === 0x3d
  );
}
