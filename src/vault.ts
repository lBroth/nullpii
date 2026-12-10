// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { SessionMismatchError, SessionNotFoundError, UnknownPlaceholderError } from './errors.js';
import { logf } from './log.js';
import { sessionPrefixOf } from './session-prefix.js';
import {
  type MaskResult,
  PLACEHOLDER_REGEX,
  PLACEHOLDER_TEMPLATE,
  type PiiLabel,
  type PiiSpan,
  type RestoreOptions,
  type RestoreResult,
} from './types/index.js';

const LOG_SCOPE = 'nullpii:vault';

interface Session {
  /** placeholder → original value. */
  readonly entries: Map<string, string>;
  /** label → next index. */
  readonly counters: Map<string, number>;
  /** A recurring value gets the same placeholder. Keyed on the exact value: folding case would
   * restore every occurrence with the first one's spelling. */
  readonly byValue: Map<string, KnownValue>;
}

interface KnownValue {
  readonly label: PiiSpan['label'];
  readonly text: string;
  readonly placeholder: string;
}

const VALUE_KEY_SEPARATOR = '\u0000';
/** Shorter values (`Li`, `12`) would mask unrelated text too often. */
const MIN_KNOWN_VALUE_LENGTH = 3;
const KNOWN_VALUE_SCORE = 1;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** In-memory reversible vault. Placeholders carry their session's prefix, so one session's
 * placeholder is never restored with another's value. Contents never leave memory or reach logs. */
export class PiiVault {
  private readonly sessions = new Map<string, Session>();

  /** A new session id (UUID v4). */
  createSession(): string {
    const id = randomUUID();
    this.sessions.set(id, { entries: new Map(), counters: new Map(), byValue: new Map() });
    logf(LOG_SCOPE, 'session.created', { sessions: this.sessions.size });
    return id;
  }

  /**
   * Replace each span with a placeholder. Values earlier calls on the session masked are masked
   * again as whole words, since the detector can miss one echoed back in a tool result. Values
   * found in `text` itself are not searched for again.
   * @throws {SessionNotFoundError} if `sessionId` is unknown.
   */
  sanitize(text: string, spans: readonly PiiSpan[], sessionId: string): MaskResult {
    const session = this.requireSession(sessionId);
    const known = knownValueSpans(text, [...session.byValue.values()]);
    if (spans.length === 0 && known.length === 0) {
      return { sessionId, sanitized: text, spans: [] };
    }
    const sessionPrefix = sessionPrefixOf(sessionId);
    // Replacing two spans that share characters would corrupt the round-trip.
    const ordered = mergeOverlappingSpans(text, [...spans, ...known]);
    if (known.length > 0) logf(LOG_SCOPE, 'sanitize.known', { spans: known.length });
    if (ordered.length < spans.length + known.length) {
      logf(LOG_SCOPE, 'sanitize.merged', {
        spans: ordered.length,
        dropped: spans.length + known.length - ordered.length,
      });
    }
    const placeholders = ordered.map((span) => this.allocPlaceholder(session, span, sessionPrefix));
    const pieces: string[] = [];
    let at = 0;
    ordered.forEach((span, i) => {
      const placeholder = placeholders[i];
      if (placeholder === undefined) throw new Error('vault: a span has no placeholder');
      pieces.push(text.slice(at, span.start), placeholder);
      at = span.end;
    });
    pieces.push(text.slice(at));
    const out = pieces.join('');
    logf(LOG_SCOPE, 'sanitize', { spans: ordered.length, session: sessionPrefix });
    return { sessionId, sanitized: out, spans: ordered };
  }

  /**
   * Put the session's values back in place of its placeholders; unknown and foreign ones are
   * left literal and listed, or thrown on with `strict`.
   * @throws {SessionNotFoundError} if `sessionId` is unknown.
   * @throws {SessionMismatchError} when `strict` and a foreign-prefix placeholder is found.
   * @throws {UnknownPlaceholderError} when `strict` and a same-prefix placeholder is unknown.
   */
  restore(text: string, sessionId: string, options: RestoreOptions = {}): RestoreResult {
    const session = this.requireSession(sessionId);
    const expectedPrefix = sessionPrefixOf(sessionId);
    const strict = options.strict === true;
    let replacements = 0;
    const replacementsByLabel: Partial<Record<string, number>> = {};
    const unknownPlaceholders: string[] = [];
    const foreignPlaceholders: string[] = [];
    let strictError: SessionMismatchError | UnknownPlaceholderError | null = null;
    const re = new RegExp(PLACEHOLDER_REGEX.source, 'g');
    const restored = text.replace(re, (match, label: string, _idx, foundPrefix: string) => {
      if (foundPrefix !== expectedPrefix) {
        if (strict && strictError === null) {
          strictError = new SessionMismatchError(expectedPrefix, foundPrefix);
        }
        foreignPlaceholders.push(match);
        return match;
      }
      const original = session.entries.get(match);
      if (original === undefined) {
        if (strict && strictError === null) {
          strictError = new UnknownPlaceholderError(match);
        }
        unknownPlaceholders.push(match);
        return match;
      }
      replacements += 1;
      const lc = label.toLowerCase();
      replacementsByLabel[lc] = (replacementsByLabel[lc] ?? 0) + 1;
      return original;
    });
    if (strictError !== null) {
      throw strictError;
    }
    logf(LOG_SCOPE, 'restore', {
      replacements,
      unknown: unknownPlaceholders.length,
      foreign: foreignPlaceholders.length,
      session: expectedPrefix,
      ...(options.traceId !== undefined && { traceId: options.traceId }),
    });
    return {
      restored,
      replacements,
      replacementsByLabel: replacementsByLabel as Readonly<Partial<Record<PiiLabel, number>>>,
      unknownPlaceholders,
      foreignPlaceholders,
    };
  }

  /** Wipe `sessionId`; a no-op for unknown ids. Later calls on it throw `SessionNotFoundError`. */
  destroySession(sessionId: string): void {
    const existed = this.sessions.delete(sessionId);
    if (existed) logf(LOG_SCOPE, 'session.destroyed', { session: sessionPrefixOf(sessionId) });
  }

  /** Drop every session. */
  clear(): void {
    const n = this.sessions.size;
    this.sessions.clear();
    if (n > 0) logf(LOG_SCOPE, 'vault.cleared', { dropped: n });
  }

  /** Active sessions; diagnostic only, never their contents. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  private requireSession(sessionId: string): Session {
    const s = this.sessions.get(sessionId);
    if (s === undefined) throw new SessionNotFoundError(sessionId);
    return s;
  }

  private allocPlaceholder(session: Session, span: PiiSpan, sessionPrefix: string): string {
    const key = `${span.label}${VALUE_KEY_SEPARATOR}${span.text}`;
    const existing = session.byValue.get(key);
    if (existing !== undefined) return existing.placeholder;
    const idx = session.counters.get(span.label) ?? 0;
    session.counters.set(span.label, idx + 1);
    const placeholder = PLACEHOLDER_TEMPLATE(span.label, idx, sessionPrefix);
    session.entries.set(placeholder, span.text);
    session.byValue.set(key, { label: span.label, text: span.text, placeholder });
    return placeholder;
  }
}

function knownValueSpans(
  text: string,
  values: ReadonlyArray<Pick<PiiSpan, 'label' | 'text'>>,
): PiiSpan[] {
  const out: PiiSpan[] = [];
  const seen = new Set<string>();
  for (const { label, text: value } of values) {
    if (value.length < MIN_KNOWN_VALUE_LENGTH || seen.has(value)) continue;
    seen.add(value);
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      const end = at + value.length;
      if (!isWholeWord(text, at, end)) continue;
      out.push({ label, start: at, end, score: KNOWN_VALUE_SCORE, text: value });
    }
  }
  return out;
}

/** `Ann` in `Annual` is part of a longer word, not the value. */
function isWholeWord(text: string, start: number, end: number): boolean {
  const joins = (inside: string | undefined, outside: string | undefined) =>
    inside !== undefined &&
    outside !== undefined &&
    WORD_CHAR.test(inside) &&
    WORD_CHAR.test(outside);
  return !joins(text[start], text[start - 1]) && !joins(text[end - 1], text[end]);
}

/** Merge spans sharing a character into their union (fail-safe), keeping the top score's label. */
function mergeOverlappingSpans(text: string, spans: readonly PiiSpan[]): PiiSpan[] {
  const clamped = spans
    .map((s) => ({ ...s, start: Math.max(0, s.start), end: Math.min(text.length, s.end) }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  // `text` is re-sliced whenever offsets move: restore puts back `span.text`.
  const merged: PiiSpan[] = [];
  for (const span of clamped) {
    const last = merged[merged.length - 1];
    if (last === undefined || span.start >= last.end) {
      merged.push({ ...span, text: text.slice(span.start, span.end) });
      continue;
    }
    const end = Math.max(last.end, span.end);
    const winner = span.score > last.score ? span : last;
    merged[merged.length - 1] = {
      ...winner,
      start: last.start,
      end,
      text: text.slice(last.start, end),
    };
  }
  return merged;
}
