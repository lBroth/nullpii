// SPDX-License-Identifier: Apache-2.0

import { AWS_PARTITION } from './arn-context.js';
import {
  type CredentialValue,
  credentialKeySource,
  credentialKeyValue,
  credentialNameValue,
  endsInTokenOrSession,
  namesInterfaceTextOrPage,
  namesPasswordUiAction,
} from './credential-keys.js';
import { isStandInValue } from './stand-in-values.js';
import { isCharAt } from './text-edges.js';
import type { RecognizerSpan } from './types/index.js';

// The value after a credential-named key (`db_password=…`, `api_key: …`); the key stays.
// Code names credentials far more often than it holds them, so only literals count: never a
// reference, call, placeholder, stand-in, path, URL or UUID.

const MIN_PASSWORD_CHARS = 6;
const MIN_TOKEN_CHARS = 16;
const MAX_KEY_CHARS = 64;
const FLAG_PREFIX = /^-{1,2}/;
const LONG_FLAG = '--';
const MAX_VALUE_CHARS = 256;
const UNQUOTED_VALUE_CHARS = '[^\\s"\'`,;&#)}\\]<>]';

function fieldPattern(value: CredentialValue): RegExp {
  return new RegExp(
    `(?<key>${credentialKeySource(value)})["'\`]?\\]?(?<sep>[ \\t]{0,16}(?::=|=>|=|:)[ \\t]{0,16}|[ \\t]{1,16})["'\`]?(?<value>${UNQUOTED_VALUE_CHARS}{1,${MAX_VALUE_CHARS}})`,
    'gi',
  );
}

export const PASSWORD_FIELD_PATTERN = fieldPattern('password');
export const TOKEN_FIELD_PATTERN = fieldPattern('token');

/** References, templates, calls, tags, masks and handles (`$`, `{`, `⟦`, `<`, `!`, `*`, `@`). */
const NOT_LITERAL_START = /^[$%{(<[*@!⟦]/;
const DOTTED_REFERENCE = /^[A-Za-z_][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
const SUBSCRIPT = /^[A-Za-z_$][\w$.]*\[/;
// A URL says where a credential lives; its userinfo is `core:url-userinfo-password`'s.
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
/** Letters only, as a variable is named; a password mixes in digits. */
const WORD_IDENTIFIER = /^[A-Za-z]+(?:_[A-Za-z]+)*$/;
const ENV_LOOKUP = /^(?:os\.environ|process\.env|ENV)\b/;
const ENV_NAME = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*$/;
const RELATIVE_PATH = /^(?:\.{1,2}|~)[/\\]|^[A-Za-z]:[/\\]/;
/** Two segments at least: base64 can start with a `/`. */
const ABSOLUTE_PATH = /^(?:\/[\w.-]+){2,}\/?$/;
/** Lower-case, Capitalised or UPPER-case segments, as people name them; not random base64. */
const PATH_SEGMENT = /^(?:[a-z0-9_.-]+|[A-Z][a-z0-9_.-]*|[A-Z0-9_.-]+)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** After a `token` or `session` key this is an expiry, not the credential; after `password` it
 * can be the credential (a birth date). */
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const GOOGLE_SECRET_NAME = /^projects\/[\w.-]+\/secrets\/[\w.-]+(?:\/versions\/[\w.-]+)?$/;
const AWS_REGION = '[a-z]{2}(?:-[a-z]+){1,2}-\\d';
const AWS_ACCOUNT = '\\d{12}';
/** Complete ARNs only: a value that merely starts like one (`arn:aws:x:y::Hunter2`) is secret. */
const AWS_ARN = new RegExp(
  `^arn:${AWS_PARTITION}:(?:s3:::[\\w.-]{3,63}(?:/\\S*)?|[a-z0-9-]{2,32}:(?:${AWS_REGION})?:${AWS_ACCOUNT}:[\\w./:+=@,*-]+)$`,
);

/** Never after a password key: a password may have that shape (`projects/p/secrets/Hunter22`). */
function namesSecretResource(kind: CredentialValue, value: string): boolean {
  if (kind === 'password') return false;
  return GOOGLE_SECRET_NAME.test(value) || AWS_ARN.test(value);
}
const LETTER = /[A-Za-z]/;
const DIGIT = /\d/;
const KEY_CHAR = /[A-Za-z0-9_.-]/;

export function isCredentialLiteral(value: string): boolean {
  if (NOT_LITERAL_START.test(value) || value.includes('(')) return false;
  if (DOTTED_REFERENCE.test(value) || SUBSCRIPT.test(value) || URL_SCHEME.test(value)) return false;
  if (ENV_LOOKUP.test(value) || ENV_NAME.test(value) || isCredentialVariable(value)) return false;
  if (isStandInValue(value) || UUID.test(value)) return false;
  return !isPathShaped(value);
}

/** `hashedPassword`, `accessToken`: code passing a credential on, not its value. */
function isCredentialVariable(value: string): boolean {
  return WORD_IDENTIFIER.test(value) && credentialNameValue(value) !== null;
}

function isPathShaped(value: string): boolean {
  if (RELATIVE_PATH.test(value)) return true;
  if (!ABSOLUTE_PATH.test(value)) return false;
  return value
    .split('/')
    .filter((s) => s.length > 0)
    .every((s) => PATH_SEGMENT.test(s));
}

/** Blanks separate a key from its value only after a `--flag`. */
function separatesKeyAndValue(sep: string, rawKey: string): boolean {
  return sep.trim() !== '' || rawKey.startsWith(LONG_FLAG);
}

function fitsValue(kind: CredentialValue, value: string): boolean {
  if (kind === 'password') return value.length >= MIN_PASSWORD_CHARS;
  return value.length >= MIN_TOKEN_CHARS && LETTER.test(value) && DIGIT.test(value);
}

function keyBefore(text: string, start: number, end: number): string {
  let i = start;
  while (i > 0 && end - i < MAX_KEY_CHARS && KEY_CHAR.test(text.charAt(i - 1))) i--;
  return text.slice(i, end);
}

function fieldSpan(kind: CredentialValue, m: RegExpExecArray, text: string): RecognizerSpan | null {
  const words = m.groups?.key;
  const sep = m.groups?.sep;
  const value = m.groups?.value;
  if (words === undefined || sep === undefined || value === undefined) return null;
  const rawKey = keyBefore(text, m.index, m.index + words.length);
  const key = rawKey.replace(FLAG_PREFIX, '');
  if (credentialKeyValue(key) !== kind) return null;
  const end = m.index + m[0].length;
  return valueSpan({ kind, key, rawKey, sep }, text, end - value.length, value);
}

interface FieldKey {
  readonly kind: CredentialValue;
  readonly key: string;
  readonly rawKey: string;
  readonly sep: string;
}

function valueSpan(
  field: FieldKey,
  text: string,
  start: number,
  value: string,
): RecognizerSpan | null {
  const { kind, key, rawKey, sep } = field;
  const quoted = isCharAt(text, start - 1, QUOTES);
  if (!separatesKeyAndValue(sep, rawKey)) return null;
  if (!fitsValue(kind, value) || !isCredentialLiteral(value)) return null;
  const judged = quoted ? quotedContent(text, start, value) : value;
  if (namesSecretResource(kind, judged)) return null;
  if (endsInTokenOrSession(key) && ISO_TIMESTAMP.test(judged)) return null;
  if (namesPasswordUiAction(key) && UI_STATE_WORDS.has(judged.toLowerCase())) return null;
  return { start, end: start + value.length };
}

/** The whole quoted value, so its shape is judged on all of it: `"visible&x=…"` is no state. */
function quotedContent(text: string, start: number, value: string): string {
  const quote = text.charAt(start - 1);
  const close = text.slice(start, start + MAX_VALUE_CHARS + 1).indexOf(quote);
  return close < 0 ? value : text.slice(start, start + close);
}

/** After a UI-action key (`showPassword: visible`) these are a control's state, not a password. */
const UI_STATE_WORDS: ReadonlySet<string> = new Set([
  'true',
  'false',
  'yes',
  'no',
  'on',
  'off',
  'visible',
  'hidden',
  'enabled',
  'disabled',
  'show',
  'hide',
  '0',
  '1',
]);
const QUOTES = '"\'`';

export function passwordFieldSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  return fieldSpan('password', m, text);
}

export function tokenFieldSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  return fieldSpan('token', m, text);
}

// A value followed by `.` is a file name (`client.key`), not a key.
export const SYMMETRIC_KEY_FIELD_PATTERN =
  /(?<key>key|KEY|Key)["'`]?\]?(?<sep>[ \t]{0,16}(?::=|=>|=|:)[ \t]{0,16}|[ \t]{1,16})["'`]?(?<value>(?:base64:)?[A-Za-z0-9+/_-]{16,90}={0,2})(?![A-Za-z0-9+/=_.-])/g;

/** AES-128, -192 and -256, and a 512-bit HMAC key. */
const SYMMETRIC_KEY_BYTES = new Set([16, 24, 32, 64]);
/** Laravel's `APP_KEY` prefix. */
const BASE64_PREFIX = 'base64:';
const BASE64_CHAR_BITS = 6;
const BYTE_BITS = 8;
const BASE64_QUANTUM = 4;
const BASE64_PADDING = /=+$/;
const BASE64_STANDARD_ONLY = /[+/]/;
const BASE64_URL_ONLY = /[-_]/;
/** `key` as the last word (`cipher_key`, `cipherKey`, `AESKey`), not the end of `monkey`. */
const KEY_LAST_WORD = /(?:^|[_.-])(?:key|KEY|Key)$|[a-z0-9]Key$|[A-Z]{2}Key$/;
const NOT_SECRET_KEY =
  /(?:public|pub|foreign|sort|partition|cache|idempotency|host|ssh|gpg|pgp|websocket)[ _.-]?key$/i;
/** `public key:` as `wg show` writes it. */
const WORD_BEFORE_BLANK = /([A-Za-z]{1,32}) $/;
const MAX_WORD_BEFORE_CHARS = 33;
const MIN_PATH_PARTS = 3;
const UPPER = /[A-Z]/;
const LOWER = /[a-z]/;

/** `null` when `value` is not well-formed base64. */
function base64Bytes(value: string): number | null {
  const body = value.replace(BASE64_PADDING, '');
  if (body.length < value.length && value.length % BASE64_QUANTUM !== 0) return null;
  if (body.length % BASE64_QUANTUM === 1) return null;
  return Math.floor((body.length * BASE64_CHAR_BITS) / BYTE_BITS);
}

/** Mixed case and digits rule out hex and words. URL-safe base64 counts only padded (Fernet):
 * names joined by `-` and `_` can have a key's length too. */
function isSymmetricKey(value: string): boolean {
  const body = value.startsWith(BASE64_PREFIX) ? value.slice(BASE64_PREFIX.length) : value;
  if (!UPPER.test(body) || !LOWER.test(body) || !DIGIT.test(body)) return false;
  if (BASE64_URL_ONLY.test(body) && (BASE64_STANDARD_ONLY.test(body) || !body.endsWith('='))) {
    return false;
  }
  const bytes = base64Bytes(body);
  return bytes !== null && SYMMETRIC_KEY_BYTES.has(bytes);
}

function isNamedPath(value: string): boolean {
  const parts = value.split('/');
  return parts.length >= MIN_PATH_PARTS && parts.every((p) => p === '' || PATH_SEGMENT.test(p));
}

/** `public key` reads as `public_key`. */
function keyWithWordBefore(text: string, keyStart: number, key: string): string {
  const before = text.slice(Math.max(0, keyStart - MAX_WORD_BEFORE_CHARS), keyStart);
  const word = WORD_BEFORE_BLANK.exec(before)?.[1];
  return word === undefined ? key : `${word}_${key}`;
}

/** Keys `core:token-field` takes (`api_key`, `secret_key`) are left to it. Laravel's `base64:`
 * prefix stays readable. */
export function symmetricKeyFieldSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  const word = m.groups?.key;
  const sep = m.groups?.sep;
  const value = m.groups?.value;
  if (word === undefined || sep === undefined || value === undefined) return null;
  const keyEnd = m.index + word.length;
  const rawKey = keyBefore(text, m.index, keyEnd);
  const key = rawKey.replace(FLAG_PREFIX, '');
  if (!KEY_LAST_WORD.test(key)) return null;
  const named = keyWithWordBefore(text, keyEnd - rawKey.length, key);
  if (NOT_SECRET_KEY.test(named) || namesInterfaceTextOrPage(named)) return null;
  if (credentialKeyValue(key) !== null) return null;
  const end = m.index + m[0].length;
  if (!separatesKeyAndValue(sep, rawKey)) return null;
  if (isNamedPath(value) || !isSymmetricKey(value)) return null;
  const prefix = value.startsWith(BASE64_PREFIX) ? BASE64_PREFIX.length : 0;
  return { start: end - value.length + prefix, end };
}
