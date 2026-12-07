// SPDX-License-Identifier: Apache-2.0

// The credential-key vocabulary shared by the UUID filter and the field recognizers. A key names
// a credential when its last one or two words (split at `_`, `-`, `.` and camelCase) are listed.

export type CredentialValue = 'password' | 'token';

interface CredentialKeyWord {
  readonly words: readonly string[];
  /** `null`: UUID filter only, since a bare `key` names anything in a YAML file. */
  readonly value: CredentialValue | null;
  /** A UUID after it is a credential, not an id. */
  readonly uuid: boolean;
  /** For the UUID filter, words starting with it count too (`authorization`). */
  readonly stem?: true;
  /** Also counts at the end of a longer word (`adminpassword`). Only for words no common word
   * ends in: not `pass` (`compass`), `auth` (`oauth`) or `key` (`monkey`). */
  readonly runTogether?: true;
}

// A UUID after `session` is a session id and stays readable. `sid` is absent: Windows and
// Twilio SIDs are ids.
const CREDENTIAL_KEY_WORDS: readonly CredentialKeyWord[] = [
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

/** A pass/fail flag, Python's `pass`, the shell's working directory. Compared as written. */
const NOT_CREDENTIAL_KEYS: ReadonlySet<string> = new Set(['pass', 'Pass', 'PASS', 'PWD', 'OLDPWD']);

/** `label_new_password`: its value is a caption (`"Passwort"`), not the credential. */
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

/** `showPassword: visible` names a control, but `RESET_PASSWORD=…` holds a password: only a state
 * word is left readable. Not `new` or `confirm`, whose keys hold a password. */
const UI_ACTION_WORDS: ReadonlySet<string> = new Set([
  'change',
  'reset',
  'show',
  'hide',
  'toggle',
  'forgot',
  'forgotten',
]);

/** `next_page_token` fetches a page of results, it grants no access. */
const PAGINATION_WORDS: ReadonlySet<string> = new Set(['page', 'next', 'continuation', 'cursor']);

const KEY_WORD_BREAK = /[_.-]+|(?<=[a-z0-9])(?=[A-Z])/;

function wordsSource(entry: CredentialKeyWord): string {
  return entry.words.join('[_.\\-]?');
}

/** Longest first, so a match does not stop inside a longer word. */
export function credentialKeySource(value: CredentialValue): string {
  return CREDENTIAL_KEY_WORDS.filter((e) => e.value === value)
    .map(wordsSource)
    .sort((a, b) => b.length - a.length)
    .join('|');
}

/** A credential key, quote and separator ending the text before a value (`"client_secret": "`). */
export const CREDENTIAL_KEY_BEFORE = new RegExp(
  `(?:${CREDENTIAL_KEY_WORDS.filter((e) => e.uuid)
    .map((e) => (e.stem === true ? `${wordsSource(e)}\\w*` : wordsSource(e)))
    .join('|')})["']?\\s*(?::|=>?)?\\s*["']?$`,
  'i',
);

/** What value `key` (flag dashes removed) names, or `null` when none for the field recognizers. */
export function credentialKeyValue(key: string): CredentialValue | null {
  if (NOT_CREDENTIAL_KEYS.has(key)) return null;
  const words = keyWords(key);
  if (namesTextOrPage(words)) return null;
  const tail = credentialTail(words);
  if (tail === undefined) return runTogetherValue(words.at(-1) ?? '');
  return tail.value;
}

/** `change_password`, `showpassword`: the key may name a control. */
export function namesPasswordUiAction(key: string): boolean {
  const words = keyWords(key);
  const tail = credentialTail(words);
  if (tail !== undefined) {
    return namesUiAction(tail.value, words.at(-tail.words.length - 1) ?? '');
  }
  const found = runTogetherTail(words.at(-1) ?? '');
  return found !== undefined && namesUiAction(found.entry.value, found.before);
}

/** Reads a variable name passed as a value (`hashedPassword`). Run-together words do not count:
 * `supersecretpassword` is a literal. */
export function credentialNameValue(name: string): CredentialValue | null {
  if (NOT_CREDENTIAL_KEYS.has(name)) return null;
  const words = keyWords(name);
  if (namesTextOrPage(words)) return null;
  return credentialTail(words)?.value ?? null;
}

function credentialTail(words: readonly string[]): CredentialKeyWord | undefined {
  let best: CredentialKeyWord | undefined;
  for (const entry of CREDENTIAL_KEY_WORDS) {
    const tail = words.slice(-entry.words.length);
    if (tail.length !== entry.words.length || tail.some((w, i) => w !== entry.words[i])) continue;
    if (best === undefined || entry.words.length > best.words.length) best = entry;
  }
  return best;
}

function runTogetherValue(word: string): CredentialValue | null {
  const found = runTogetherTail(word);
  if (found === undefined) return null;
  return endsInTextOrPageWord(found.before) ? null : found.entry.value;
}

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

/** Only a password: `reset_token` and Laravel's `remember_token` are tokens. */
function namesUiAction(value: CredentialValue | null, before: string): boolean {
  return value === 'password' && UI_ACTION_WORDS.has(before);
}

/** Keys whose timestamp value says when a session started or a token expires. */
const TIMESTAMPED_KEY_WORDS: ReadonlySet<string> = new Set(['token', 'session']);

/** True when `key` ends in `token` or `session`, split or run together (`accesstoken`). */
export function endsInTokenOrSession(key: string): boolean {
  const last = keyWords(key).at(-1) ?? '';
  if (TIMESTAMPED_KEY_WORDS.has(last)) return true;
  const runTogether = runTogetherTail(last)?.entry.words.at(-1);
  return runTogether !== undefined && TIMESTAMPED_KEY_WORDS.has(runTogether);
}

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

function namesTextOrPage(words: readonly string[]): boolean {
  return words.some((w) => UI_TEXT_WORDS.has(w) || PAGINATION_WORDS.has(w));
}

/** `label_api_key`, `next_page_key`: interface text or a page of results, not a credential. */
export function namesInterfaceTextOrPage(key: string): boolean {
  return namesTextOrPage(keyWords(key));
}
