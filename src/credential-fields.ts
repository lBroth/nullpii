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

/**
 * A literal after a credential-named key (`credential-keys.ts`): the
 * password in `db_password=…`, `"passwd": "…"`, `--password …`, the
 * token in `api_key: …`, `"user_token"=>"…"`, `jwt_secret=…`. Only the
 * value is masked; the key stays readable.
 *
 * Code names credentials far more often than it holds them, so the
 * value must be a literal: never a reference (`${DB_PASSWORD}`,
 * `$PASS`, `%(password)s`, `process.env.X`, `os.environ[…]`,
 * `config.password`, `request.form[`, `DB_PASSWORD`, a variable such as
 * `hashedPassword`), a call (`getpass()`), a placeholder or a stand-in
 * (`<password>`, `⟦pw⟧`, `stand-in-values.ts`: `your_token_here`, `xxx`,
 * `****`, `string`, `null`, `changeme`), a path (`./secret.txt`,
 * `/run/secrets/db_password`), a URL, or a UUID (an id: `uuid-filter.ts`
 * keeps one after a credential key masked when the model flags it). A
 * password is at least {@link MIN_PASSWORD_CHARS} characters, a token at
 * least {@link MIN_TOKEN_CHARS} with a letter and a digit.
 */

/** Shortest literal taken for a password. */
const MIN_PASSWORD_CHARS = 6;
/** Shortest literal taken for a token, which also needs a letter and a digit. */
const MIN_TOKEN_CHARS = 16;
/** Longest key looked back for from its last word. */
const MAX_KEY_CHARS = 64;
/** A command-line flag's dashes. */
const FLAG_PREFIX = /^-{1,2}/;
const LONG_FLAG = '--';
/** A command-line flag: after a bare flag (`psql --password --username
 * admin`), the next flag, not a value. A dash and one letter (`-W`), or
 * two dashes and a lower-case word, with its value (`--dbname=mydb`); a
 * value such as `-Xy9secretQ` is not one. */
const NEXT_FLAG = /^(?:-[A-Za-z]|--[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:=\S*)?)$/;

/** Longest value taken. */
const MAX_VALUE_CHARS = 256;
/** Characters that end an unquoted value: blanks, quotes, and the
 * punctuation that ends a value in code and URLs. */
const UNQUOTED_VALUE_CHARS = '[^\\s"\'`,;&#)}\\]<>]';
/** A backslash and the character it escapes, such as `\"` in a JSON
 * string: inside a quoted value, an escaped quote does not close it.
 * A backslash cannot start a plain character, so each step of a value
 * has one reading and the match stays linear. */
const ESCAPED_CHAR = '\\\\\\S';
/** The quotes a value is written between, each with the name of the
 * pattern's group that holds a value between two of them. */
const DOUBLE_QUOTE = '"';
const QUOTED_VALUES = [
  { quote: '"', group: 'dq' },
  { quote: "'", group: 'sq' },
  { quote: '`', group: 'bq' },
] as const;

/** Regex source of a value written between `quote`s: every character up
 * to the closing one, blanks excepted (a quoted text with blanks is a
 * sentence or a message, and falls back to the unquoted reading). The
 * pattern counts an escape pair as one step; `fieldSpan` caps the value
 * at {@link MAX_VALUE_CHARS} characters. */
function quotedValueSource(quote: string, group: string): string {
  // A value between ' or ` ends at a raw ", which closes the JSON string
  // around it (`{"cmd":"--password='x","note":"it's"}`).
  const stop = quote === DOUBLE_QUOTE ? quote : `${quote}${DOUBLE_QUOTE}`;
  return `${quote}(?<${group}>(?:[^${stop}\\\\\\s]|${ESCAPED_CHAR}){1,${MAX_VALUE_CHARS}})${quote}`;
}

/**
 * The key's last words, an optional closing quote or bracket, the
 * separator (`=`, `:`, `:=`, `=>`, or blanks after a `--flag`) on the
 * same line, and the value: everything between an opening quote and its
 * closing one (`dq`, `sq`, `bq`), or, unquoted or with no closing quote,
 * up to a blank, quote, or the punctuation that ends a value in code and
 * URLs (`value`). The quoted value is read in a lookahead: the match
 * consumes only the unquoted run (`prefix` after an opening quote), so
 * the scan goes on inside the quotes, where a `key=value` pair of a URL
 * or a query string may follow (`"p2&token=…"`). Flag `d` gives the
 * groups' offsets.
 */
function fieldPattern(value: CredentialValue): RegExp {
  const quoted = QUOTED_VALUES.map((q) => quotedValueSource(q.quote, q.group));
  return new RegExp(
    `(?<key>${credentialKeySource(value)})["'\`]?\\]?(?<sep>[ \\t]{0,16}(?::=|=>|=|:)[ \\t]{0,16}|[ \\t]{1,16})(?:(?=${quoted.join('|')})["'\`](?<prefix>${UNQUOTED_VALUE_CHARS}{0,${MAX_VALUE_CHARS}})|["'\`]?(?<value>${UNQUOTED_VALUE_CHARS}{1,${MAX_VALUE_CHARS}}))`,
    'dgi',
  );
}

/** Pattern of `core:password-field`: a value after a password-named key. */
export const PASSWORD_FIELD_PATTERN = fieldPattern('password');
/** Pattern of `core:token-field`: a value after a token-named key. */
export const TOKEN_FIELD_PATTERN = fieldPattern('token');
/** The field patterns, to test a quoted value for a pair inside it. */
const FIELD_PAIR_PATTERNS = [PASSWORD_FIELD_PATTERN, TOKEN_FIELD_PATTERN].map(
  (pattern) => new RegExp(pattern.source, 'i'),
);

/** Starts of a value that is not a literal: references and templates
 * (`$`, `%`, `{`, the `⟦` of a template slot), calls and groupings, tags
 * and placeholders (`<`, `[`, `!` of a YAML tag), masks (`*`),
 * decorators and handles (`@`). */
const NOT_LITERAL_START = /^[$%{(<[*@!⟦]/;
/** A dotted reference: `config.password`, `settings.DB_PASS`, `process.env.TOKEN`. */
const DOTTED_REFERENCE = /^[A-Za-z_][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
/** A subscript: `request.form[`, `params[`, `data["`. */
const SUBSCRIPT = /^[A-Za-z_$][\w$.]*\[/;
/** A URL: the value is where a credential lives, not the credential
 * (one in the URL's userinfo is `core:url-userinfo-password`'s). */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
/** An identifier of words, as a variable is named: letters only, with
 * `_` between words or camelCase humps (a password mixes in digits). */
const WORD_IDENTIFIER = /^[A-Za-z]+(?:_[A-Za-z]+)*$/;
/** An environment lookup written without a call (`os.environ[`). */
const ENV_LOOKUP = /^(?:os\.environ|process\.env|ENV)\b/;
/** An environment variable's name: `DB_PASSWORD`, `API_TOKEN`. */
const ENV_NAME = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*$/;
/** A path: relative (`./`, `../`), home (`~/`) or a drive (`C:\`). */
const RELATIVE_PATH = /^(?:\.{1,2}|~)[/\\]|^[A-Za-z]:[/\\]/;
/** An absolute path of at least two segments. A leading `/` alone is
 * not a path: base64 can start with one. */
const ABSOLUTE_PATH = /^(?:\/[\w.-]+){2,}\/?$/;
/** A path segment as people name them: lowercase, Capitalised or
 * UPPERCASE words, digits, `.`, `_`, `-`; not random base64. */
const PATH_SEGMENT = /^(?:[a-z0-9_.-]+|[A-Z][a-z0-9_.-]*|[A-Z0-9_.-]+)$/;
/** A UUID, any version. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An ISO 8601 date or timestamp (`2024-01-01`, `2024-01-01T10:00:00Z`):
 * after a key whose last word is `token` or `session`, when a session
 * started or a token expires, not the credential. After any other
 * credential key (`password`, `secret`, `api_key`) it can be the
 * credential (a birth date), and stays masked. */
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
/** The name of a secret in Google Secret Manager,
 * `projects/<p>/secrets/<name>[/versions/<v>]`: where a secret lives,
 * not what it is. */
const GOOGLE_SECRET_NAME = /^projects\/[\w.-]+\/secrets\/[\w.-]+(?:\/versions\/[\w.-]+)?$/;
/** An AWS region, and the account an ARN names. */
const AWS_REGION = '[a-z]{2}(?:-[a-z]+){1,2}-\\d';
const AWS_ACCOUNT = '\\d{12}';
/** An AWS ARN with all its parts, where a resource lives, not what it
 * is: a real partition, a service, a real region or none (a global
 * service such as IAM), a 12-digit account and a resource
 * (`arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf`), or
 * an S3 bucket, which has neither region nor account
 * (`arn:aws:s3:::backups/db`). A value that only starts like one
 * (`arn:aws:x:y::Hunter2`) is still a secret. */
const AWS_ARN = new RegExp(
  `^arn:${AWS_PARTITION}:(?:s3:::[\\w.-]{3,63}(?:/\\S*)?|[a-z0-9-]{2,32}:(?:${AWS_REGION})?:${AWS_ACCOUNT}:[\\w./:+=@,*-]+)$`,
);

/** True when `value`, after a key of kind `kind`, names where a secret
 * lives (a Google Secret Manager name, an AWS ARN), not the secret.
 * Never after a password key: a password may be written in that shape
 * (`projects/p/secrets/Hunter22`). */
function namesSecretResource(kind: CredentialValue, value: string): boolean {
  if (kind === 'password') return false;
  return GOOGLE_SECRET_NAME.test(value) || AWS_ARN.test(value);
}
const LETTER = /[A-Za-z]/;
const DIGIT = /\d/;
/** Characters a key is written with. */
const KEY_CHAR = /[A-Za-z0-9_.-]/;

/** True when `value` is a literal, not a reference, call, placeholder,
 * type, path, URL or UUID. */
export function isCredentialLiteral(value: string): boolean {
  if (NOT_LITERAL_START.test(value) || value.includes('(')) return false;
  if (DOTTED_REFERENCE.test(value) || SUBSCRIPT.test(value) || URL_SCHEME.test(value)) return false;
  if (ENV_LOOKUP.test(value) || ENV_NAME.test(value) || isCredentialVariable(value)) return false;
  if (isStandInValue(value) || UUID.test(value)) return false;
  return !isPathShaped(value);
}

/** True when `value` is a variable named for a credential (`hashedPassword`,
 * `new_password`, `accessToken`): code passing one on, not its value. */
function isCredentialVariable(value: string): boolean {
  return WORD_IDENTIFIER.test(value) && credentialNameValue(value) !== null;
}

/** True when `value` reads as a file path: relative (`./`, `../`, `~/`),
 * on a drive (`C:\\`), or absolute with two or more named segments
 * (`/usr/local/bin/tool`; base64 can start with a `/`, but its segments
 * mix cases at random). */
function isPathShaped(value: string): boolean {
  if (RELATIVE_PATH.test(value)) return true;
  if (!ABSOLUTE_PATH.test(value)) return false;
  return value
    .split('/')
    .filter((s) => s.length > 0)
    .every((s) => PATH_SEGMENT.test(s));
}

/** True when `sep` separates the key `rawKey` from `value`: a separator
 * such as `=` or `:`, or blanks between a `--flag` and an argument that
 * is not the next flag (`psql --password --username admin`: `--password`
 * takes no value there). */
function separatesKeyAndValue(
  sep: string,
  rawKey: string,
  value: string,
  quoted: boolean,
): boolean {
  if (sep.trim() !== '') return true;
  // A quoted argument is a value, whatever it starts with.
  return rawKey.startsWith(LONG_FLAG) && (quoted || !NEXT_FLAG.test(value));
}

/** True when `value` is long enough, and varied enough, for a `kind` value. */
function fitsValue(kind: CredentialValue, value: string): boolean {
  if (kind === 'password') return value.length >= MIN_PASSWORD_CHARS;
  return value.length >= MIN_TOKEN_CHARS && LETTER.test(value) && DIGIT.test(value);
}

/** The whole key that ends with the words the pattern matched at `start`. */
function keyBefore(text: string, start: number, end: number): string {
  let i = start;
  while (i > 0 && end - i < MAX_KEY_CHARS && KEY_CHAR.test(text.charAt(i - 1))) i--;
  return text.slice(i, end);
}

/**
 * `Recognizer.span` hook of the field recognizers: the value of a match
 * of {@link fieldPattern}, or `null` when its key does not name a `kind`
 * credential, a blank separator follows anything but a `--flag` or
 * comes before the next flag, or the value is not a literal of that kind.
 */
function fieldSpan(kind: CredentialValue, m: RegExpExecArray, text: string): RecognizerSpan | null {
  const words = m.groups?.key;
  const sep = m.groups?.sep;
  if (words === undefined || sep === undefined) return null;
  const rawKey = keyBefore(text, m.index, m.index + words.length);
  const key = rawKey.replace(FLAG_PREFIX, '');
  if (credentialKeyValue(key) !== kind) return null;
  const field = { kind, key, rawKey, sep };
  const quoted = quotedValueAt(m);
  // An escaped character takes two characters: a quoted value longer than
  // MAX_VALUE_CHARS is read as an unquoted one, and so is one holding a
  // credential pair (`"Hunter22x&password=…"`), so that pair is masked
  // on its own, as before 0.6.0.
  const whole = quoted === undefined ? '' : text.slice(quoted[0], quoted[1]);
  if (quoted !== undefined && whole.length <= MAX_VALUE_CHARS && !holdsFieldPair(whole)) {
    const span = valueSpan(field, text, quoted[0], whole);
    if (span !== null) return span;
  }
  // Unquoted, or the whole quoted value is no credential
  // (`"Tr0ub4dor&(3)x"` reads as a call): the reading before 0.6.0, up to
  // the first character that ends an unquoted value.
  const run = m.indices?.groups?.prefix ?? m.indices?.groups?.value;
  if (run === undefined || run[1] === run[0]) return null;
  return valueSpan(field, text, run[0], text.slice(run[0], run[1]));
}

/** True when a field pattern matches inside `value`. */
function holdsFieldPair(value: string): boolean {
  return FIELD_PAIR_PATTERNS.some((pattern) => pattern.test(value));
}

/** Offsets of the value between quotes that a match of
 * {@link fieldPattern} read ahead, if any. */
function quotedValueAt(m: RegExpExecArray): [number, number] | undefined {
  for (const { group } of QUOTED_VALUES) {
    const at = m.indices?.groups?.[group];
    if (at !== undefined) return at;
  }
  return undefined;
}

/** A field's key as read: the kind of value it names, as written and
 * without a flag's dashes, and the separator before the value. */
interface FieldKey {
  readonly kind: CredentialValue;
  readonly key: string;
  readonly rawKey: string;
  readonly sep: string;
}

/** The span of `value`, at `start` after the key `field`, or `null`
 * when it is no credential for that key. */
function valueSpan(
  field: FieldKey,
  text: string,
  start: number,
  value: string,
): RecognizerSpan | null {
  const { kind, key, rawKey, sep } = field;
  const quoted = isCharAt(text, start - 1, QUOTES);
  if (!separatesKeyAndValue(sep, rawKey, value, quoted)) return null;
  if (!fitsValue(kind, value) || !isCredentialLiteral(value)) return null;
  if (namesSecretResource(kind, value)) return null;
  if (endsInTokenOrSession(key) && ISO_TIMESTAMP.test(value)) return null;
  if (namesPasswordUiAction(key) && readsAsInterfaceValue(text, start, value)) return null;
  return { start, end: start + value.length };
}

/** Values of a flag or a state, any case: after an interface-action
 * key (`showPassword: visible`), the state of a control, not a password. */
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
/** Longest caption read after an interface-action key. */
const MAX_CAPTION_CHARS = 128;
/** A caption: two words or more of letters only, any script, apart by
 * blanks, the last one may end in `?`, `.` or `!` (`Change password`,
 * `Forgot your password?`). A word with a digit or a symbol
 * (`Tr0ub4dor3x horse`), one word alone, or a blank before the closing
 * quote is not one. */
const CAPTION = /^\p{L}+(?:[ \t]+\p{L}+)+[?.!]?$/u;

/** True when `value`, at `start` after an interface-action key, cannot
 * be a password: a state word, or the first word of a quoted caption
 * (`"Change password"`). Anything else is masked. */
function readsAsInterfaceValue(text: string, start: number, value: string): boolean {
  if (UI_STATE_WORDS.has(value.toLowerCase())) return true;
  return isQuotedCaption(text, start);
}

/** True when a quote opens right before `start` and closes, within
 * {@link MAX_CAPTION_CHARS}, on a {@link CAPTION}. */
function isQuotedCaption(text: string, start: number): boolean {
  if (!isCharAt(text, start - 1, QUOTES)) return false;
  const quote = text.charAt(start - 1);
  const window = text.slice(start, start + MAX_CAPTION_CHARS + 1);
  const close = window.indexOf(quote);
  return close > 0 && CAPTION.test(window.slice(0, close));
}

/** `Recognizer.span` hook of `core:password-field`. */
export function passwordFieldSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  return fieldSpan('password', m, text);
}

/** `Recognizer.span` hook of `core:token-field`. */
export function tokenFieldSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  return fieldSpan('token', m, text);
}

/**
 * Pattern of `core:symmetric-key-field`: base64 after a key whose last
 * word is `key` (`--key=`, `encryption_key: `, `APP_KEY=base64:`,
 * `cipherKey = "`, `fernet_key=`). The key and the size are checked by
 * {@link symmetricKeyFieldSpan}. A value followed by `.` is a file name
 * (`client.key`), not a key.
 */
export const SYMMETRIC_KEY_FIELD_PATTERN =
  /(?<key>key|KEY|Key)["'`]?\]?(?<sep>[ \t]{0,16}(?::=|=>|=|:)[ \t]{0,16}|[ \t]{1,16})["'`]?(?<value>(?:base64:)?[A-Za-z0-9+/_-]{16,90}={0,2})(?![A-Za-z0-9+/=_.-])/g;

/** Byte lengths of a symmetric key: AES-128, -192 and -256, and a 512-bit HMAC key. */
const SYMMETRIC_KEY_BYTES = new Set([16, 24, 32, 64]);
/** The prefix Laravel writes before its base64 `APP_KEY`. */
const BASE64_PREFIX = 'base64:';
/** Base64 bits per character, bits per byte, and characters per padded quantum. */
const BASE64_CHAR_BITS = 6;
const BYTE_BITS = 8;
const BASE64_QUANTUM = 4;
const BASE64_PADDING = /=+$/;
/** The two alphabets: standard (`+`, `/`) and URL-safe (`-`, `_`). */
const BASE64_STANDARD_ONLY = /[+/]/;
const BASE64_URL_ONLY = /[-_]/;
/** `key` as the key's own last word: alone, after `_`, `.` or `-`, a
 * camelCase `Key` hump (`cipherKey`), or after an acronym (`AESKey`);
 * not the end of `monkey` or `turkey`. */
const KEY_LAST_WORD = /(?:^|[_.-])(?:key|KEY|Key)$|[a-z0-9]Key$|[A-Z]{2}Key$/;
/** Keys that name something other than a secret key: public halves,
 * database and cache keys, host, SSH and PGP keys (public, or a file's
 * name), and the WebSocket handshake's nonce (`Sec-WebSocket-Key`). */
const NOT_SECRET_KEY =
  /(?:public|pub|foreign|sort|partition|cache|idempotency|host|ssh|gpg|pgp|websocket)[ _.-]?key$/i;
/** The word before a key written with a blank (`public key:` of `wg show`). */
const WORD_BEFORE_BLANK = /([A-Za-z]{1,32}) $/;
/** Longest stretch looked back at for that word. */
const MAX_WORD_BEFORE_CHARS = 33;
/** Fewest `/`-separated parts of a value read as a path (`a/b/c`). */
const MIN_PATH_PARTS = 3;
const UPPER = /[A-Z]/;
const LOWER = /[a-z]/;

/** The number of bytes `value` decodes to, or `null` when it is not well-formed base64. */
function base64Bytes(value: string): number | null {
  const body = value.replace(BASE64_PADDING, '');
  if (body.length < value.length && value.length % BASE64_QUANTUM !== 0) return null;
  if (body.length % BASE64_QUANTUM === 1) return null;
  return Math.floor((body.length * BASE64_CHAR_BITS) / BYTE_BITS);
}

/** True when `value` reads as a random symmetric key: base64 of a key's
 * size in one alphabet, mixing upper case, lower case and digits (hex and
 * words do not). URL-safe base64 counts only padded (a Fernet key), since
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

/** True when `value` reads as a path of named parts (`uploads/2024/Q3/Report1`). */
function isNamedPath(value: string): boolean {
  const parts = value.split('/');
  return parts.length >= MIN_PATH_PARTS && parts.every((p) => p === '' || PATH_SEGMENT.test(p));
}

/** The key as read with the one word before it when they are written
 * apart (`public key` → `public_key`), else the key itself. */
function keyWithWordBefore(text: string, keyStart: number, key: string): string {
  const before = text.slice(Math.max(0, keyStart - MAX_WORD_BEFORE_CHARS), keyStart);
  const word = WORD_BEFORE_BLANK.exec(before)?.[1];
  return word === undefined ? key : `${word}_${key}`;
}

/**
 * `Recognizer.span` hook of `core:symmetric-key-field`: the value of a
 * match of {@link SYMMETRIC_KEY_FIELD_PATTERN}, or `null` when `key` is
 * not the key's own last word; the key, with the word before it when
 * written apart, names a public, database, cache, host, SSH, PGP or
 * WebSocket key, interface text or a page of results, or a credential
 * `core:token-field` takes (`api_key`, `secret_key`); a blank separator
 * follows anything but a `--flag` or comes before the next flag; or the
 * value is a path, or not base64
 * of 16, 24, 32 or 64 bytes. Laravel's `base64:` prefix stays readable.
 */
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
  const quoted = isCharAt(text, end - value.length - 1, QUOTES);
  if (!separatesKeyAndValue(sep, rawKey, value, quoted)) return null;
  if (isNamedPath(value) || !isSymmetricKey(value)) return null;
  const prefix = value.startsWith(BASE64_PREFIX) ? BASE64_PREFIX.length : 0;
  return { start: end - value.length + prefix, end };
}
