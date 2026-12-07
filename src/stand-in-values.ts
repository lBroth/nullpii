// SPDX-License-Identifier: Apache-2.0

// Words written where a credential goes but standing in for one (`xxx`, `your_password`,
// `string`, `changeme`), shared by every recognizer that finds a credential by its place.

const MASK = /^[xX*.#_-]+$/;
const PLACEHOLDER_OPENER = /^(?:your|my|the|some)/i;
/** A `-` past the opener (`my-super-secret`) makes a passphrase, not a placeholder. */
const PLACEHOLDER_SHAPE = /^(?:your|my|the|some)[_-]?\w*$/i;
const HERE_SUFFIX = /_here$/i;
const PLACEHOLDER_WORD_BREAK = /[_-]+|(?<=[a-z0-9])(?=[A-Z])/;
const LOWER_START = /^[a-z0-9]/;
const SEPARATOR_START = /^[_-]/;
const UPPER_END = /[A-Z]$/;
const PLACEHOLDER_CREDENTIAL_WORDS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'passphrase',
  'pass',
  'pwd',
  'secret',
  'token',
  'key',
  'credentials',
  'credential',
  'auth',
  'apikey',
]);
/** Only these count run onto the opener, so `somekey` or `mypass` reads as a password. */
const JOINED_CREDENTIAL_WORDS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'credentials',
  'credential',
  'apikey',
]);
/** A closed list, so `my-old-pass` or `mydog1990x` reads as a password. */
const PLACEHOLDER_WORDS: ReadonlySet<string> = new Set([
  'own',
  'real',
  'actual',
  'secret',
  'super',
  'api',
  'db',
  'database',
  'app',
  'admin',
  'root',
  'user',
  'service',
  'access',
  'client',
  'private',
  'auth',
  'smtp',
  'email',
  'account',
]);
/** `the_secret_here`, `your_token_goes_here`. */
const PLACEHOLDER_ENDINGS: ReadonlySet<string> = new Set(['here', 'goes', 'value']);

/** An opener, listed filler words and a credential word (`your_db_password`, `yourApiKey`), or
 * anything ending in `_here`. */
function isPlaceholder(value: string): boolean {
  if (HERE_SUFFIX.test(value)) return true;
  const opener = PLACEHOLDER_OPENER.exec(value)?.[0];
  if (opener === undefined || !PLACEHOLDER_SHAPE.test(value)) return false;
  const rest = value.slice(opener.length);
  const joined = LOWER_START.test(rest) || (UPPER_END.test(opener) && !SEPARATOR_START.test(rest));
  const words = rest
    .split(PLACEHOLDER_WORD_BREAK)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
  while (words.length > 0 && PLACEHOLDER_ENDINGS.has(words.at(-1) ?? '')) words.pop();
  const last = words.pop();
  if (last === undefined || !PLACEHOLDER_CREDENTIAL_WORDS.has(last)) return false;
  if (joined && words.length === 0 && !JOINED_CREDENTIAL_WORDS.has(last)) return false;
  return words.every((w) => PLACEHOLDER_WORDS.has(w));
}

/** `string?`, `bool!`. */
const TYPE_SUFFIX = /[?!]+$/;
const TYPE_WORDS: ReadonlySet<string> = new Set([
  'string',
  'str',
  'bytes',
  'number',
  'int',
  'integer',
  'boolean',
  'bool',
  'none',
  'null',
  'nil',
  'true',
  'false',
  'undefined',
  'required',
  'optional',
  'any',
  'object',
  'secretstr',
  'text',
  'varchar',
  'password',
  'token',
  'secret',
  'hidden',
  'redacted',
  'masked',
  'changeme',
  'example',
  'value',
  'env',
  'type',
  'char',
  'function',
  'func',
  'lambda',
  'self',
  'this',
  'new',
  'await',
  'return',
  'get',
  'set',
  'default',
  'buffer',
  'uuid',
  'date',
  'datetime',
  'list',
  'dict',
]);

export function isStandInValue(value: string): boolean {
  if (MASK.test(value) || isPlaceholder(value)) return true;
  return TYPE_WORDS.has(value.toLowerCase().replace(TYPE_SUFFIX, ''));
}
