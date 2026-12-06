// SPDX-License-Identifier: Apache-2.0

/**
 * The closed list of words that make a key name a credential's: the one
 * vocabulary of the UUID filter (`uuid-filter.ts`, which keeps a UUID
 * after such a key masked) and of the field recognizers
 * (`credential-fields.ts`, which mask the literal after one).
 *
 * A key names a credential when its last word, or its last two, are on
 * the list: `db_password`, `DB_PASSWORD`, `dbPassword` and
 * `spring.datasource.password` end in `password`; `x-api-key` and
 * `apiKey` in `api key`. A key's words are split at `_`, `-`, `.` and
 * camelCase humps. A few words also count run together with the word
 * before them, in one case (`adminpassword`, `clientsecret`,
 * `accesstoken`): those no common word ends in.
 */

/** What the value after a credential key is, for the field recognizers. */
export type CredentialValue = 'password' | 'token';

interface CredentialKeyWord {
  /** The key's last words, lowercase. */
  readonly words: readonly string[];
  /** The value the field recognizers expect after it: a password, a
   * token, or none (the word marks a credential for the UUID filter
   * only: a bare `key` names anything in a YAML file). */
  readonly value: CredentialValue | null;
  /** A UUID after it is a credential, not an id. */
  readonly uuid: boolean;
  /** For the UUID filter, any word that starts with it counts too
   * (`authorization`, `authtoken`). */
  readonly stem?: true;
  /** For the field recognizers, the words also count run together and
   * at the end of a longer word (`adminpassword`, `clientsecret`,
   * `awsaccesskey`). Only for words no common word ends in: not `pass`
   * (`compass`, `bypass`), `pwd`, `auth` (`oauth`), `session` or `key`
   * (`monkey`). */
  readonly runTogether?: true;
}

/** The list. `session` names a session token for the field
 * recognizers, but a UUID after it is a session id, and stays readable.
 * `sid` is not on it: Windows SIDs and Twilio SIDs are ids. */
export const CREDENTIAL_KEY_WORDS: readonly CredentialKeyWord[] = [
  { words: ['password'], value: 'password', uuid: true, runTogether: true },
  { words: ['passwd'], value: 'password', uuid: true, runTogether: true },
  { words: ['pass'], value: 'password', uuid: true },
  { words: ['pwd'], value: 'password', uuid: true },
  { words: ['passphrase'], value: 'password', uuid: false, runTogether: true },
  { words: ['secret'], value: 'token', uuid: true, runTogether: true },
  { words: ['token'], value: 'token', uuid: true, runTogether: true },
  { words: ['credential'], value: 'token', uuid: true, runTogether: true },
  { words: ['credentials'], value: 'token', uuid: true, runTogether: true },
  { words: ['auth'], value: 'token', uuid: true, stem: true },
  { words: ['apikey'], value: 'token', uuid: true, runTogether: true },
  { words: ['api', 'key'], value: 'token', uuid: true },
  { words: ['access', 'key'], value: 'token', uuid: true, runTogether: true },
  { words: ['private', 'key'], value: 'token', uuid: true, runTogether: true },
  { words: ['secret', 'key'], value: 'token', uuid: true, runTogether: true },
  { words: ['session'], value: 'token', uuid: false },
  { words: ['sessionid'], value: 'token', uuid: false },
  { words: ['session', 'id'], value: 'token', uuid: false },
  { words: ['key'], value: null, uuid: true },
  { words: ['bearer'], value: null, uuid: true },
];

/** Keys that end in a password word and name something else: a bare
 * `pass` (a pass/fail flag, a Python statement), and the shell's working
 * directory. Compared as written. */
const NOT_CREDENTIAL_KEYS: ReadonlySet<string> = new Set(['pass', 'Pass', 'PASS', 'PWD', 'OLDPWD']);

/** Words that make a key name a piece of interface text about a
 * credential, not the credential: `label_new_password`,
 * `title_change_password`, `error_wrong_password`. Its value is a
 * translation or a caption (`"Passwort"`). */
const UI_TEXT_WORDS: ReadonlySet<string> = new Set([
  'label',
  'title',
  'placeholder',
  'hint',
  'prompt',
  'caption',
  'tooltip',
  'message',
  'msg',
  'text',
  'heading',
  'button',
  'error',
  'help',
  'description',
  'desc',
]);

/** Actions of an interface on a password, written right before its
 * word: `change_password`, `resetPassword`, `showpassword`,
 * `forgot-password`. Such a key may name a control whose state is its
 * value (`showPassword: visible`), or hold a password
 * (`RESET_PASSWORD=…`): only a state word is left readable. Not `new`, `old`,
 * `current`, `confirm` or `remember`: `new_password`,
 * `confirm_password` and `remember_password` hold one. */
const UI_ACTION_WORDS: ReadonlySet<string> = new Set([
  'change',
  'reset',
  'show',
  'hide',
  'toggle',
  'forgot',
  'forgotten',
]);

/** Words that make a token key name a page of results, not access:
 * `next_page_token`, `pageToken`, `continuation_token`, `cursor_token`.
 * An API hands them out to fetch the next page. */
const PAGINATION_WORDS: ReadonlySet<string> = new Set(['page', 'next', 'continuation', 'cursor']);

/** Separators between a key's words, and camelCase humps. */
const KEY_WORD_BREAK = /[_.-]+|(?<=[a-z0-9])(?=[A-Z])/;

/** Regex source of a list entry's words as written in a key: joined by
 * an optional separator (`api_key`, `api-key`, `apiKey`, `apikey`). */
function wordsSource(entry: CredentialKeyWord): string {
  return entry.words.join('[_.\\-]?');
}

/**
 * Regex source of the words, any case, that end a key whose value is a
 * `value`: the alternation the field recognizers' patterns start with.
 * Longest first, so a match does not stop inside a longer word.
 */
export function credentialKeySource(value: CredentialValue): string {
  return CREDENTIAL_KEY_WORDS.filter((e) => e.value === value)
    .map(wordsSource)
    .sort((a, b) => b.length - a.length)
    .join('|');
}

/**
 * A credential-named key, with its quote and separator, right before a
 * value (`api_key=`, `"client_secret": "`, `X-Auth-Token: `, `Bearer `),
 * for the UUID filter: the text before the value ends in one of the
 * list's UUID words (or a word starting with a stem).
 */
export const CREDENTIAL_KEY_BEFORE = new RegExp(
  `(?:${CREDENTIAL_KEY_WORDS.filter((e) => e.uuid)
    .map((e) => (e.stem === true ? `${wordsSource(e)}\\w*` : wordsSource(e)))
    .join('|')})["']?\\s*(?::|=>?)?\\s*["']?$`,
  'i',
);

/**
 * What value the key `key` (as written, with any `-` or `--` of a
 * command-line flag already removed) names, by its last words, or by a
 * last word that ends in a word of the list run together with the one
 * before (`adminpassword`, `clientsecret`): `null` when it is not a
 * credential key, names one only for the UUID filter, or names
 * interface text about one or a page of results. A key naming an
 * interface action on a password (`change_password`) still names a
 * password: see {@link namesPasswordUiAction}.
 */
export function credentialKeyValue(key: string): CredentialValue | null {
  if (NOT_CREDENTIAL_KEYS.has(key)) return null;
  const words = keyWords(key);
  if (namesTextOrPage(words)) return null;
  const tail = credentialTail(words);
  if (tail === undefined) return runTogetherValue(words.at(-1) ?? '');
  return tail.value;
}

/**
 * True when the key `key` ends in a password word right after a word of
 * {@link UI_ACTION_WORDS}, split or run together (`change_password`,
 * `resetPassword`, `showpassword`): it may name a control, and the
 * field recognizers leave its value readable only when it is a state
 * word (`visible`, `off`).
 */
export function namesPasswordUiAction(key: string): boolean {
  const words = keyWords(key);
  const tail = credentialTail(words);
  if (tail !== undefined) {
    return namesUiAction(tail.value, words.at(-tail.words.length - 1) ?? '');
  }
  const found = runTogetherTail(words.at(-1) ?? '');
  return found !== undefined && namesUiAction(found.entry.value, found.before);
}

/**
 * What value the name `name` names by its last words alone, split at
 * `_`, `-`, `.` and camelCase humps (`hashedPassword`, `new_password`):
 * the reading of a variable passed as a value, where a lower-case word
 * run together (`supersecretpassword`) is a literal, not a name.
 */
export function credentialNameValue(name: string): CredentialValue | null {
  if (NOT_CREDENTIAL_KEYS.has(name)) return null;
  const words = keyWords(name);
  if (namesTextOrPage(words)) return null;
  return credentialTail(words)?.value ?? null;
}

/** The list entry `words` end in, the longest when several do. */
function credentialTail(words: readonly string[]): CredentialKeyWord | undefined {
  let best: CredentialKeyWord | undefined;
  for (const entry of CREDENTIAL_KEY_WORDS) {
    const tail = words.slice(-entry.words.length);
    if (tail.length !== entry.words.length || tail.some((w, i) => w !== entry.words[i])) continue;
    if (best === undefined || entry.words.length > best.words.length) best = entry;
  }
  return best;
}

/** The value a lower-cased key word names when it ends in a run-together
 * word of the list after other letters (`adminpassword`, `awsaccesskey`),
 * the longest such word deciding; `null` when none, or when what comes
 * before it ends in a word of interface text or of a page of results
 * (`labelpassword`, `nextpagetoken`). */
function runTogetherValue(word: string): CredentialValue | null {
  const found = runTogetherTail(word);
  if (found === undefined) return null;
  return endsInTextOrPageWord(found.before) ? null : found.entry.value;
}

/** The longest run-together word of the list that `word` ends in after
 * other letters, and the letters before it. */
function runTogetherTail(word: string): { entry: CredentialKeyWord; before: string } | undefined {
  let best: CredentialKeyWord | undefined;
  for (const entry of CREDENTIAL_KEY_WORDS) {
    const joined = entry.words.join('');
    if (entry.runTogether !== true || word.length <= joined.length || !word.endsWith(joined)) {
      continue;
    }
    if (best === undefined || joined.length > best.words.join('').length) best = entry;
  }
  if (best === undefined) return undefined;
  return { entry: best, before: word.slice(0, word.length - best.words.join('').length) };
}

/** True when a key whose last word names a `value` credential, after
 * the word `before`, names an interface action on a password
 * (`change_password`, `showpassword`). Only a password: a token after
 * such a word is one (`reset_token`, Laravel's `remember_token`,
 * `hide_secret`), and so is `password_reset_token`, whose last word is
 * the token's. */
function namesUiAction(value: CredentialValue | null, before: string): boolean {
  return value === 'password' && UI_ACTION_WORDS.has(before);
}

/** Last words of a key whose date or timestamp value says when a
 * session started or a token expires: `session`, `access_token`,
 * `resetToken`. */
const TIMESTAMPED_KEY_WORDS: ReadonlySet<string> = new Set(['token', 'session']);

/**
 * True when the last word of `key`, split at `_`, `-`, `.` and camelCase
 * humps or run together with the one before as {@link credentialKeyValue}
 * reads it (`accesstoken`, `sessiontoken`), is `token` or `session`: the
 * one kind of credential key whose value may be a timestamp rather than
 * the credential.
 */
export function endsInTokenOrSession(key: string): boolean {
  const last = keyWords(key).at(-1) ?? '';
  if (TIMESTAMPED_KEY_WORDS.has(last)) return true;
  const runTogether = runTogetherTail(last)?.entry.words.at(-1);
  return runTogether !== undefined && TIMESTAMPED_KEY_WORDS.has(runTogether);
}

/** True when `prefix` ends in a word of interface text or of a page of results. */
function endsInTextOrPageWord(prefix: string): boolean {
  for (const w of [...UI_TEXT_WORDS, ...PAGINATION_WORDS]) {
    if (prefix.endsWith(w)) return true;
  }
  return false;
}

/** A key's words, lower case: `nextPageKey` → `next`, `page`, `key`. */
function keyWords(key: string): string[] {
  return key
    .split(KEY_WORD_BREAK)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
}

/** True when one of `words` makes a key name interface text or a page of results. */
function namesTextOrPage(words: readonly string[]): boolean {
  return words.some((w) => UI_TEXT_WORDS.has(w) || PAGINATION_WORDS.has(w));
}

/**
 * True when the key `key` names interface text about a credential
 * (`label_api_key`) or a page of results (`next_page_key`, `cursorKey`):
 * the words `credentialKeyValue` refuses a key for.
 */
export function namesInterfaceTextOrPage(key: string): boolean {
  return namesTextOrPage(keyWords(key));
}
