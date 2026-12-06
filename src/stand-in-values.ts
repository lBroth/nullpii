// SPDX-License-Identifier: Apache-2.0

/**
 * Words written where a credential goes but standing in for one: masks
 * (`xxx`, `****`), placeholders (`your_password`, `api_key_here`), type
 * names and keywords (`string`, `null`), and stand-in words (`password`,
 * `changeme`). One list for every recognizer that masks a credential by
 * its place rather than its shape: the password in a URL's userinfo
 * (`core:url-userinfo-password`) and the value after a credential-named
 * key (`credential-fields.ts`).
 */

/** A mask or a filler: `xxx`, `****`, `...`, `___`, `###`. */
const MASK = /^[xX*.#_-]+$/;
/** The word that opens a placeholder: `your_password`, `my-token`. */
const PLACEHOLDER_OPENER = /^(?:your|my|the|some)/i;
/** The shape of a placeholder: the opener, at most one `_` or `-`, then
 * word characters only (`my_db_password`, `yourApiKey`, `my-token`).
 * A `-` further on (`my-super-secret`) makes a passphrase, not a
 * placeholder. */
const PLACEHOLDER_SHAPE = /^(?:your|my|the|some)[_-]?\w*$/i;
/** Anything ending in `_here`: `api_key_here`, `insert_token_here`. */
const HERE_SUFFIX = /_here$/i;
/** Separators and camelCase humps between a placeholder's words. */
const PLACEHOLDER_WORD_BREAK = /[_-]+|(?<=[a-z0-9])(?=[A-Z])/;
/** How the words after the opener start: run onto it in lower case
 * (`mypassword`), after a separator (`my_password`), or, after an upper-
 * case opener, run onto it (`YOURPASSWORD`) or not. */
const LOWER_START = /^[a-z0-9]/;
const SEPARATOR_START = /^[_-]/;
const UPPER_END = /[A-Z]$/;
/** Credential words a placeholder ends in: `your_password`, `my-token`,
 * `yourApiKey`, `the_secret`, `some_key`. */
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
/** Those that also count run onto the opener (`mypassword`, `yourtoken`):
 * the longer ones, so `somekey` or `mypass` reads as a password. */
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
/** Words a placeholder may hold between its opener and its credential
 * word: `your_db_password`, `my_api_key`, `your-own-secret`. A closed
 * list, so `my-old-pass` or `mydog1990x` reads as a password. */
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
/** Words a placeholder may end in: `the_secret_here`, `your_token_goes_here`. */
const PLACEHOLDER_ENDINGS: ReadonlySet<string> = new Set(['here', 'goes', 'value']);

/**
 * True when `value` is a placeholder: an opener (`your`, `my`, `the`,
 * `some`), words of {@link PLACEHOLDER_WORDS}, then a credential word,
 * with an optional `here` (`your_password`, `my-token`, `yourApiKey`,
 * `mypassword`, `your_db_password`, `the_secret_here`); or anything
 * ending in `_here`. Words are split at `_`, `-` and camelCase humps; a
 * word run onto the opener counts only if it is a long credential word.
 */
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

/** Trailing `?` or `!` of a type or a keyword (`string?`, `bool!`). */
const TYPE_SUFFIX = /[?!]+$/;
/** Type names, keywords and stand-ins written where a value goes. */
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

/** True when `value` is a mask, a placeholder, a type name, a keyword or
 * a stand-in word, not a credential. */
export function isStandInValue(value: string): boolean {
  if (MASK.test(value) || isPlaceholder(value)) return true;
  return TYPE_WORDS.has(value.toLowerCase().replace(TYPE_SUFFIX, ''));
}
