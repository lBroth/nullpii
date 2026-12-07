// SPDX-License-Identifier: Apache-2.0

import { mayBeCutPiece, onlyBlanksAfter } from './text-edges.js';
import type { RecognizerSpan } from './types/index.js';

// A base64 Docker registry config, which holds each registry's `auth`: on one line, or wrapped as
// `base64` and `openssl base64` print it, split by newlines or a literal `\n`.

const BASE64_CHAR = '[A-Za-z0-9+/]';
const NOT_BASE64_BEFORE = '(?<![A-Za-z0-9+/=])';
const MAX_ENV_NAME_CHARS = 128;
/** `DOCKER_AUTH_CONFIG=`: padding never follows a name, so the config starts after the `=`. */
const AFTER_ENV_NAME = `(?<=(?:^|[^A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]{0,${MAX_ENV_NAME_CHARS - 1}}=)`;
const CONFIG_START = `(?:${NOT_BASE64_BEFORE}|${AFTER_ENV_NAME})`;
const NOT_BASE64_AFTER = '(?![A-Za-z0-9+/=])';
/** GNU `base64` and MIME wrap at 76, `openssl base64` and PEM at 64. */
const BASE64_WRAP_WIDTHS = [76, 64] as const;
const MAX_INDENT_CHARS = 32;
const LINE_BREAK_SOURCE = `(?:\\r?\\n[ \\t]{0,${MAX_INDENT_CHARS}}|(?:\\\\r)?\\\\n)`;
/** `{"auths":` encoded compact, with a space, or pretty-printed with 2 or 4 spaces or a tab. */
const DOCKER_CONFIG_OPENINGS = [
  'eyJhdXRocyI6',
  'eyAiYXV0aHMi',
  'ewogICJhdXRocyI6',
  'ewoJImF1dGhz',
  'ewogICAgImF1dGhz',
];

function wrappedLinesSource(width: number): string {
  const full = `${LINE_BREAK_SOURCE}${BASE64_CHAR}{${width}}${NOT_BASE64_AFTER}`;
  const last = `${LINE_BREAK_SOURCE}${BASE64_CHAR}{1,${width}}={0,2}${NOT_BASE64_AFTER}`;
  return `(?<=${CONFIG_START}${BASE64_CHAR}{${width}})(?:${full})*(?:${last})?`;
}

// Wrapped lines backtrack by one line at most, so the scan stays linear.
export const DOCKER_CONFIG_AUTH_PATTERN = new RegExp(
  `${CONFIG_START}(?:${DOCKER_CONFIG_OPENINGS.join('|')})${BASE64_CHAR}*(?:${BASE64_WRAP_WIDTHS.map(wrappedLinesSource).join('|')}|={0,2})`,
  'g',
);

const PADDING = '=';
const BASE64_OR_PADDING = /[A-Za-z0-9+/=]/;
const BACKSLASH = '\\';
const ESCAPED_LF = '\\n';
const ESCAPED_CR = '\\r';
const LF = '\n';
const CR = '\r';
const LINE_BREAKS = /\\[rn]|\s/g;
const CLOSING_JSON = /\}\s*$/;

/** The match, without its last line unless that line reads as the end of the base64, so a word
 * on the next line (`done`) is not taken. */
export function dockerConfigSpan(m: RegExpExecArray, text: string): RecognizerSpan {
  const match = m[0];
  const start = m.index;
  const whole = { start, end: start + match.length };
  const lastStart = lastLineStart(match);
  if (lastStart === 0) return whole;
  const last = match.slice(lastStart);
  if (last.endsWith(PADDING) || last.length >= base64RunEnd(match)) return whole;
  if (closesJson(match)) return whole;
  if (onlyBlanksAfter(text, whole.end) && mayBeCutPiece(last)) return whole;
  return { start, end: start + lineBreakStart(match, lastStart) };
}

function lastLineStart(match: string): number {
  let i = match.length;
  while (i > 0 && BASE64_OR_PADDING.test(match.charAt(i - 1))) i--;
  // The `n` of a literal `\n` is a base64 character, not the line's.
  return i > 0 && match.charAt(i - 1) === BACKSLASH ? i + 1 : i;
}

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

function base64RunEnd(s: string): number {
  let i = 0;
  while (i < s.length && BASE64_OR_PADDING.test(s.charAt(i))) i++;
  return i;
}

function closesJson(match: string): boolean {
  const decoded = Buffer.from(match.replace(LINE_BREAKS, ''), 'base64').toString('utf8');
  return CLOSING_JSON.test(decoded);
}
