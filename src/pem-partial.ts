// SPDX-License-Identifier: Apache-2.0

import { isCharAt, mayBeCutPiece, onlyBlanksAfter, onlyBlanksBefore } from './text-edges.js';
import type { RecognizerSpan } from './types/index.js';

// A PEM key with only one marker in the text: walk the base64 lines from that marker. Lines are
// split by a newline, a literal `\n` (JSON, env files) or one space (flattened), the same
// throughout, at one indentation. The walk stops at the first other line, so it is linear.

/** A PEM line is 64 characters (OpenSSH 70, OpenPGP 76); a piece a window cut is still long. */
const MIN_LINE_CHARS = 16;

/** A run made only of letters is a word, not key material. */
const NON_LETTER_BASE64 = /[0-9+/]/;

/** RFC 1421 encapsulated headers and RFC 4880 armor headers. */
const HEADER_NAMES = [
  'Proc-Type',
  'DEK-Info',
  'Version',
  'Comment',
  'Hash',
  'Charset',
  'MessageID',
];
const HEADER_NAME_END = ': ';
const PADDING = '=';
const TRAILING_PADDING = /=+$/;
const STRING_QUOTES = '"\'`';
const MAX_PADDING = 2;

const DASHES = '-----';
const LF = '\n';
const CRLF = '\r\n';
const ESCAPED_LF = '\\n';
const ESCAPED_CRLF = '\\r\\n';
const SPACE = ' ';

type Separator = 'newline' | 'escaped' | 'space';
/** On a flattened key a short run shares its line with text, so only a marker next to it counts. */
const FLATTENED: Separator = 'space';

interface Walk {
  readonly start: number;
  readonly end: number;
  /** At least one long run, with a digit, `+` or `/` somewhere. */
  readonly keyMaterial: boolean;
  /** Both markers are there: the block is `core:pem-private-key`'s. */
  readonly complete: boolean;
}

/** The marker `m` and the body lines on its open side, or `null` when there is no body or the
 * block is whole. */
export function partialPemKeySpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  const [marker, side, label] = m;
  if (side === undefined || label === undefined) return null;
  const markerEnd = m.index + marker.length;
  if (side === 'BEGIN') {
    const walk = walkForward(text, markerEnd, `${DASHES}END ${label}${DASHES}`);
    if (walk === null || !walk.keyMaterial || walk.complete) return null;
    return { start: m.index, end: walk.end };
  }
  const walk = walkBackward(text, m.index, `${DASHES}BEGIN ${label}${DASHES}`);
  if (walk === null || !walk.keyMaterial || walk.complete) return null;
  return { start: walk.start, end: markerEnd };
}

function walkForward(text: string, from: number, trailer: string): Walk | null {
  const kind = separatorKindAt(text, from);
  if (kind === null) return null;
  let pos = from;
  let end = from;
  let depth: string | null = null;
  let headers = kind !== 'space';
  let keyMaterial = false;
  let sawKeyChar = false;
  for (;;) {
    const sep = separatorAt(text, pos, kind);
    if (sep === 0) break;
    const lineStart = pos + sep;
    const indent = kind === 'space' ? '' : text.slice(lineStart, indentEnd(text, lineStart));
    const content = lineStart + indent.length;
    if (headers && separatorAt(text, content, kind) > 0) {
      // OpenPGP armor has this blank line even with no headers.
      pos = content;
      headers = false;
      continue;
    }
    depth ??= indent;
    if (indent !== depth) break;
    if (headers && isHeaderLine(text, content)) {
      pos = lineEnd(text, content, kind);
      continue;
    }
    headers = false;
    const run = text.slice(content, base64RunEnd(text, content));
    const padded = run.endsWith(PADDING);
    const long = run.replace(TRAILING_PADDING, '').length >= MIN_LINE_CHARS;
    const short = !long && !padded;
    if (short && !(keyMaterial && isLastPiece(text, content, run, depth, kind, trailer))) break;
    if (long) keyMaterial = true;
    if (NON_LETTER_BASE64.test(run)) sawKeyChar = true;
    pos = content + run.length;
    end = pos;
    if (padded || short) break;
  }
  return {
    start: from,
    end,
    keyMaterial: keyMaterial && sawKeyChar,
    complete: trailerAt(text, end, kind, trailer),
  };
}

function walkBackward(text: string, to: number, header: string): Walk | null {
  const beforeSpace = text.charCodeAt(to - 2);
  const spaced =
    separatorBefore(text, to, 'space') > 0 &&
    (isBase64Char(beforeSpace) || text[to - 2] === PADDING);
  let kind: Separator | null = spaced ? 'space' : null;
  let pos = to;
  if (kind === null) {
    while (pos > 0 && (text[pos - 1] === ' ' || text[pos - 1] === '\t')) pos--;
    kind = separatorBefore(text, pos, 'newline') > 0 ? 'newline' : null;
    kind ??= separatorBefore(text, pos, 'escaped') > 0 ? 'escaped' : null;
  }
  if (kind === null) return null;
  const depth = text.slice(pos, to);
  let start = to;
  let first = true;
  let keyMaterial = false;
  let sawKeyChar = false;
  for (;;) {
    const sep = separatorBefore(text, pos, kind);
    if (sep === 0) break;
    const runEnd = pos - sep;
    const runStart = base64RunStartBefore(text, runEnd, kind);
    const run = text.slice(runStart, runEnd);
    const data = run.replace(TRAILING_PADDING, '');
    const long = data.length >= MIN_LINE_CHARS;
    // Only the line right before the trailer may be padded.
    if (data.length === 0 || (!first && data.length !== run.length)) break;
    const short = !first && !long;
    if (short && !(keyMaterial && isFirstPiece(text, runStart, run, depth, kind, header))) break;
    if (long) keyMaterial = true;
    if (NON_LETTER_BASE64.test(run)) sawKeyChar = true;
    start = runStart;
    first = false;
    if (runStart < depth.length || text.slice(runStart - depth.length, runStart) !== depth) break;
    pos = runStart - depth.length;
    if (short) break;
  }
  const complete = text.endsWith(header, pos - separatorBefore(text, pos, kind));
  return { start, end: to, keyMaterial: keyMaterial && sawKeyChar, complete };
}

/** True when the short `run` ends the body: the trailer follows, or the text cuts the block off. */
function isLastPiece(
  text: string,
  from: number,
  run: string,
  depth: string,
  kind: Separator,
  trailer: string,
): boolean {
  const end = from + run.length;
  if (run.length === 0) return false;
  if (trailerAt(text, end, kind, trailer)) return true;
  if (kind === FLATTENED) return false;
  if (onlyBlanksAfter(text, end)) return mayBeCutPiece(run);
  const edge = endsString(text, end) || endsIndentedBlock(text, end, depth, kind);
  return edge && isCutOffPiece(run);
}

/** A quote, possibly after a literal `\\n` (`…\\nAb3\\n"}`). */
function endsString(text: string, end: number): boolean {
  for (const lineBreak of ['', ESCAPED_LF, ESCAPED_CRLF]) {
    if (text.startsWith(lineBreak, end) && isCharAt(text, end + lineBreak.length, STRING_QUOTES)) {
      return true;
    }
  }
  return false;
}

/** True when the short `run` starts the body: the header precedes it, or the text starts inside. */
function isFirstPiece(
  text: string,
  start: number,
  run: string,
  depth: string,
  kind: Separator,
  header: string,
): boolean {
  const lineStart = text.endsWith(depth, start) ? start - depth.length : start;
  const sep = separatorBefore(text, lineStart, kind);
  if (sep > 0 && text.endsWith(header, lineStart - sep)) return true;
  if (kind === FLATTENED) return false;
  if (onlyBlanksBefore(text, lineStart)) return mayBeCutPiece(run);
  const edge =
    isCharAt(text, start - 1, STRING_QUOTES) ||
    (lineStart < start && startsIndentedBlock(text, lineStart - sep, depth, kind, sep));
  return edge && isCutOffPiece(run);
}

/** Callers ask only where the string or indented block holding the key ends, so a short line
 * among same-indented text (`EOF2` after a heredoc) stays readable. */
function isCutOffPiece(run: string): boolean {
  return NON_LETTER_BASE64.test(run);
}

function endsIndentedBlock(text: string, end: number, depth: string, kind: Separator): boolean {
  if (kind !== 'newline' || depth.length === 0) return false;
  const sep = separatorAt(text, end, kind);
  if (sep === 0) return false;
  const next = end + sep;
  return indentEnd(text, next) - next < depth.length;
}

function startsIndentedBlock(
  text: string,
  prevEnd: number,
  depth: string,
  kind: Separator,
  sep: number,
): boolean {
  if (kind !== 'newline' || depth.length === 0 || sep === 0) return false;
  const prevStart = text.lastIndexOf(LF, prevEnd - 1) + 1;
  return indentEnd(text, prevStart) - prevStart < depth.length;
}

function separatorKindAt(text: string, i: number): Separator | null {
  for (const kind of ['newline', 'escaped', 'space'] as const) {
    if (separatorAt(text, i, kind) > 0) return kind;
  }
  return null;
}

function separatorAt(text: string, i: number, kind: Separator): number {
  if (kind === 'newline') {
    if (text.startsWith(LF, i)) return LF.length;
    return text.startsWith(CRLF, i) ? CRLF.length : 0;
  }
  if (kind === 'escaped') {
    if (text.startsWith(ESCAPED_LF, i)) return ESCAPED_LF.length;
    return text.startsWith(ESCAPED_CRLF, i) ? ESCAPED_CRLF.length : 0;
  }
  return text.startsWith(SPACE, i) ? SPACE.length : 0;
}

function separatorBefore(text: string, i: number, kind: Separator): number {
  if (kind === 'newline') {
    if (text.endsWith(CRLF, i)) return CRLF.length;
    return text.endsWith(LF, i) ? LF.length : 0;
  }
  if (kind === 'escaped') {
    if (text.endsWith(ESCAPED_CRLF, i)) return ESCAPED_CRLF.length;
    return text.endsWith(ESCAPED_LF, i) ? ESCAPED_LF.length : 0;
  }
  return text.endsWith(SPACE, i) ? SPACE.length : 0;
}

function lineEnd(text: string, from: number, kind: Separator): number {
  const needle = kind === 'escaped' ? ESCAPED_LF : LF;
  const i = text.indexOf(needle, from);
  if (i === -1) return text.length;
  if (kind === 'newline' && text.endsWith('\r', i)) return i - 1;
  if (kind === 'escaped' && text.endsWith('\\r', i)) return i - 2;
  return i;
}

function trailerAt(text: string, end: number, kind: Separator, trailer: string): boolean {
  let p = end + separatorAt(text, end, kind);
  if (kind !== 'space') p = indentEnd(text, p);
  return text.startsWith(trailer, p);
}

function base64RunEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && isBase64Char(text.charCodeAt(i))) i++;
  if (i === start) return start;
  const runEnd = i;
  while (i < text.length && i - runEnd < MAX_PADDING && text[i] === PADDING) i++;
  return i;
}

/** A literal `\n` before the run is a separator, though its `n` is base64. */
function base64RunStartBefore(text: string, end: number, kind: Separator): number {
  let i = end;
  while (i > 0 && end - i < MAX_PADDING && text[i - 1] === PADDING) i--;
  while (i > 0 && isBase64Char(text.charCodeAt(i - 1))) {
    if (kind === 'escaped' && text.endsWith(ESCAPED_LF, i)) break;
    i--;
  }
  return i;
}

function indentEnd(text: string, start: number): number {
  let i = start;
  while (text[i] === ' ' || text[i] === '\t') i++;
  return i;
}

function isHeaderLine(text: string, i: number): boolean {
  return HEADER_NAMES.some((name) => text.startsWith(`${name}${HEADER_NAME_END}`, i));
}

/** `[A-Za-z0-9+/]` */
function isBase64Char(c: number): boolean {
  return (
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2b ||
    c === 0x2f
  );
}
