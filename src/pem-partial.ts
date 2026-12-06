// SPDX-License-Identifier: Apache-2.0

import { isCharAt, mayBeCutPiece, onlyBlanksAfter, onlyBlanksBefore } from './text-edges.js';
import type { RecognizerSpan } from './types/index.js';

/**
 * PEM private keys with only part of the block in the text: the header
 * and the base64 lines after it with no trailer (a paste or a log cut
 * short), or base64 lines and the trailer with no header (a window that
 * starts inside the block). `core:pem-private-key` needs both markers;
 * this walks the lines from the one marker there is.
 *
 * A body line is a base64 run (RFC 7468 §3, RFC 4716 §3, RFC 4880 §6.2)
 * of at least {@link MIN_LINE_CHARS} characters. Only the line that ends
 * the body may be shorter: the one before the trailer, one that ends in
 * `=` padding, or the piece of a line where the text cuts the block off
 * (see {@link isCutOffPiece}). Lines are separated by a newline, a
 * literal `\n` (a key in a JSON string or an env file), or a single space
 * (a key flattened onto one line), the same separator throughout the
 * block. Every line
 * has the indentation of the first one (a key in a YAML block scalar).
 * After a header, `Proc-Type:` and `DEK-Info:` lines (RFC 1421, legacy
 * encrypted OpenSSL keys) and OpenPGP armor headers (RFC 4880 §6.2) may
 * come before the body, with a blank line after them.
 *
 * The walk stops at the first line that is none of these, so it reads
 * each line at most once from each side: linear in the text.
 */

/** Shortest base64 run that counts as a body line, padding excluded:
 * a PEM line is 64 characters (OpenSSH 70, OpenPGP up to 76), and a
 * piece of one cut by a window is still long. */
const MIN_LINE_CHARS = 16;

/** A body holds at least one of these: a base64 run made only of letters
 * is a word, not key material. */
const NON_LETTER_BASE64 = /[0-9+/]/;

/** Header lines allowed between the BEGIN line and the body, each
 * `<name>: <value>`: RFC 1421 encapsulated headers and RFC 4880 armor
 * headers. */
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
/** Quotes that close a string holding a key (`"-----BEGIN …\\n…"`). */
const STRING_QUOTES = '"\'`';
/** Most `=` a base64 run ends in. */
const MAX_PADDING = 2;

const DASHES = '-----';
const LF = '\n';
const CRLF = '\r\n';
const ESCAPED_LF = '\\n';
const ESCAPED_CRLF = '\\r\\n';
const SPACE = ' ';

type Separator = 'newline' | 'escaped' | 'space';
/** The separator of a key flattened onto one line: a short run there
 * shares its line with the key or with text, so only a marker next to
 * it makes it the key's. */
const FLATTENED: Separator = 'space';

/** What a forward or backward walk found: where the body starts and
 * ends, and whether it is a block the full-block recognizer matches. */
interface Walk {
  /** Offsets of the body runs walked, `start` of the first and `end` of the last. */
  readonly start: number;
  readonly end: number;
  /** At least one long run, with a digit, `+` or `/` somewhere. */
  readonly keyMaterial: boolean;
  /** The other marker, with the same label, closes the block. */
  readonly complete: boolean;
}

/**
 * `Recognizer.span` hook of `core:pem-private-key-partial`: the span of
 * a PEM private key block from the marker `m` matched, through the body
 * lines on its open side, or `null` when no body is there or the block
 * is whole (`core:pem-private-key` masks it).
 *
 * @param m - a match of `-----(BEGIN|END) (<label>)-----`
 * @param text - the text the match indexes into
 */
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

/** The body lines after a BEGIN marker that ends at `from`. */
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
      // The blank line that closes the headers (OpenPGP armor has one
      // even with no headers).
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
    // Padding, or a short line, ends the body.
    if (padded || short) break;
  }
  return {
    start: from,
    end,
    keyMaterial: keyMaterial && sawKeyChar,
    complete: trailerAt(text, end, kind, trailer),
  };
}

/** The body lines before an END marker that starts at `to`. */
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
    // Only the line right before the trailer may be padded; it, and the
    // first line of a block cut off before it, may be short.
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

/**
 * True when `run`, a base64 run shorter than a body line that starts at
 * `from` after body lines indented by `depth`, is the body's last line:
 * the trailer follows it, or it is the piece of a line where the text
 * cuts the block off (see {@link isCutOffPiece}).
 */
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

/** True when the string holding a key closes at `end`: a quote, or a
 * literal `\\n` or `\\r\\n` then a quote (`…\\nAb3\\n"}`). */
function endsString(text: string, end: number): boolean {
  for (const lineBreak of ['', ESCAPED_LF, ESCAPED_CRLF]) {
    if (text.startsWith(lineBreak, end) && isCharAt(text, end + lineBreak.length, STRING_QUOTES)) {
      return true;
    }
  }
  return false;
}

/**
 * True when `run`, a base64 run shorter than a body line that starts at
 * `start` before body lines indented by `depth`, is the body's first
 * line: the header comes before it, or it is the piece of a line where
 * the text starts inside the block (see {@link isCutOffPiece}).
 */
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

/**
 * True when a short run next to body lines, away from the text's edge,
 * may be the piece of a key line that a cut left: it holds a digit, `+`
 * or `/`. The callers take it only where the string or the indented
 * block holding the key ends or starts (`…\\nAb3"`, a YAML block
 * scalar); a short line among other lines of the same indentation
 * (`EOF2` after a heredoc, `v2` before a block) stays readable, since
 * nothing tells it from text. At the very start or end of the text
 * (blanks and a final newline aside) a piece on a line of its own is
 * taken when {@link mayBeCutPiece} reads it as one, a word of one case
 * or a capitalised one (`done`, `EOF`, `Yes`) never; nor a word on the line of a key flattened onto
 * one line.
 */
function isCutOffPiece(run: string): boolean {
  return NON_LETTER_BASE64.test(run);
}

/** True when the indented block holding a body ends at the line break
 * at `end`: the next line is indented less than `depth`. */
function endsIndentedBlock(text: string, end: number, depth: string, kind: Separator): boolean {
  if (kind !== 'newline' || depth.length === 0) return false;
  const sep = separatorAt(text, end, kind);
  if (sep === 0) return false;
  const next = end + sep;
  return indentEnd(text, next) - next < depth.length;
}

/** True when the indented block holding a body starts after the line
 * that ends at `prevEnd` (before a separator of `sep` characters): that
 * line is indented less than `depth`. */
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

/** Which separator follows a BEGIN marker at `i`, if any. */
function separatorKindAt(text: string, i: number): Separator | null {
  for (const kind of ['newline', 'escaped', 'space'] as const) {
    if (separatorAt(text, i, kind) > 0) return kind;
  }
  return null;
}

/** Length of a `kind` separator starting at `i`, 0 when there is none. */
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

/** Length of a `kind` separator ending at `i`, 0 when there is none. */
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

/** Where the line that starts at `from` ends: at its `kind` separator, or the end of the text. */
function lineEnd(text: string, from: number, kind: Separator): number {
  const needle = kind === 'escaped' ? ESCAPED_LF : LF;
  const i = text.indexOf(needle, from);
  if (i === -1) return text.length;
  // A CRLF line ends before its CR, where `separatorAt` finds the separator.
  if (kind === 'newline' && text.endsWith('\r', i)) return i - 1;
  if (kind === 'escaped' && text.endsWith('\\r', i)) return i - 2;
  return i;
}

/** True when `trailer` closes the body that ends at `end`, on its own line or glued to it. */
function trailerAt(text: string, end: number, kind: Separator, trailer: string): boolean {
  let p = end + separatorAt(text, end, kind);
  if (kind !== 'space') p = indentEnd(text, p);
  return text.startsWith(trailer, p);
}

/** End of the base64 run, with its padding, that starts at `start`. */
function base64RunEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && isBase64Char(text.charCodeAt(i))) i++;
  if (i === start) return start;
  const runEnd = i;
  while (i < text.length && i - runEnd < MAX_PADDING && text[i] === PADDING) i++;
  return i;
}

/** Start of the base64 run, with its padding, that ends at `end`. A
 * literal `\n` before it is a separator, though its `n` is base64. */
function base64RunStartBefore(text: string, end: number, kind: Separator): number {
  let i = end;
  while (i > 0 && end - i < MAX_PADDING && text[i - 1] === PADDING) i--;
  while (i > 0 && isBase64Char(text.charCodeAt(i - 1))) {
    if (kind === 'escaped' && text.endsWith(ESCAPED_LF, i)) break;
    i--;
  }
  return i;
}

/** End of the spaces and tabs that start at `start`. */
function indentEnd(text: string, start: number): number {
  let i = start;
  while (text[i] === ' ' || text[i] === '\t') i++;
  return i;
}

/** True when a header line (`Proc-Type: …`) starts at `i`. */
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
