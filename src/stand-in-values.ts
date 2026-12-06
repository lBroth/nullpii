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
/** Words that open a placeholder: `your_password`, `my-token`. */
const PLACEHOLDER_OPENERS = ['your', 'my', 'the', 'some'];
/** Credential words a placeholder ends in: `your_password`, `my-token`,
 * `yourApiKey`, `the_secret`, `some_key`, `your_db_password`. A closed
 * list, so a password that only starts like one (`mydog1990x`,
 * `Theodore1987`) is not taken for a placeholder. */
const PLACEHOLDER_CREDENTIAL_WORDS = [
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
];
/** Longest stretch between a placeholder's opener and its credential
 * word (`your_github_personal_access_token`). */
const MAX_PLACEHOLDER_MIDDLE_CHARS = 64;
/** A placeholder: an opener, words, then a credential word with an
 * optional `here` (`your_password`, `my-token`, `yourApiKey`,
 * `your_token_here`), or anything ending in `_here` (`api_key_here`). */
const PLACEHOLDER = new RegExp(
  `^(?:${PLACEHOLDER_OPENERS.join('|')})[\\w-]{0,${MAX_PLACEHOLDER_MIDDLE_CHARS}}(?:${PLACEHOLDER_CREDENTIAL_WORDS.join('|')})(?:[_-]?here)?$|_here$`,
  'i',
);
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
  if (MASK.test(value) || PLACEHOLDER.test(value)) return true;
  return TYPE_WORDS.has(value.toLowerCase().replace(TYPE_SUFFIX, ''));
}
