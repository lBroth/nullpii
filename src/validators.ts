// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { isStandInValue } from './stand-in-values.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map<string, bigint>();
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  const ch = BASE58_ALPHABET[i];
  if (ch !== undefined) BASE58_INDEX.set(ch, BigInt(i));
}

/** Base58check (BIP-0013): the last 4 bytes must equal `SHA256(SHA256(payload))[:4]`. */
export function base58CheckValid(addr: string): boolean {
  if (addr.length < 25 || addr.length > 35) return false;
  let n = 0n;
  for (const ch of addr) {
    const idx = BASE58_INDEX.get(ch);
    if (idx === undefined) return false;
    n = n * 58n + idx;
  }
  const body: number[] = [];
  let v = n;
  while (v > 0n) {
    body.unshift(Number(v & 0xffn));
    v >>= 8n;
  }
  // Re-attach leading-zero bytes encoded as leading `1`s in base58.
  let leadingOnes = 0;
  for (const ch of addr) {
    if (ch === '1') leadingOnes++;
    else break;
  }
  const decoded = Buffer.from([...new Array(leadingOnes).fill(0), ...body]);
  if (decoded.length < 5) return false;
  const payload = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const expected = createHash('sha256')
    .update(createHash('sha256').update(payload).digest())
    .digest()
    .subarray(0, 4);
  return checksum.equals(expected);
}

/** Luhn checksum of a 13-19 digit card number; 12-digit runs are mostly phones and ids. */
export function luhnValid(value: string): boolean {
  const digits = value.replace(/[\s\-.]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = digits.charCodeAt(i) - 48;
    let x = d;
    if (alt) {
      x = x * 2;
      if (x > 9) x -= 9;
    }
    sum += x;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** IBAN mod-97 check (ISO 13616), ignoring whitespace separators. */
export function iban97Valid(value: string): boolean {
  const compact = value.replace(/\s+/g, '').toUpperCase();
  if (compact.length < 15 || compact.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(compact)) return false;
  const rotated = compact.slice(4) + compact.slice(0, 4);
  let buf = '';
  for (const ch of rotated) {
    if (ch >= '0' && ch <= '9') buf += ch;
    else buf += (ch.charCodeAt(0) - 55).toString(); // A=10..Z=35
  }
  // Chunked so the running number stays within double precision.
  let rem = 0;
  for (let i = 0; i < buf.length; i += 7) {
    rem = Number.parseInt(rem.toString() + buf.slice(i, i + 7), 10) % 97;
  }
  return rem === 1;
}

/** Brazilian CPF check digits; all-same-digit CPFs pass the formula but are invalid. */
export function cpfValid(value: string): boolean {
  const digits = value.replace(/[.\-]/g, '');
  if (digits.length !== 11) return false;
  if (!/^\d{11}$/.test(digits)) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;
  const calc = (slice: string, weight: number) => {
    let sum = 0;
    for (let i = 0; i < slice.length; i++) {
      sum += (slice.charCodeAt(i) - 48) * (weight - i);
    }
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  const d1 = calc(digits.slice(0, 9), 10);
  const d2 = calc(digits.slice(0, 10), 11);
  return d1 === Number(digits[9]) && d2 === Number(digits[10]);
}

const CF_ODD_VALUES: Record<string, number> = {
  '0': 1,
  '1': 0,
  '2': 5,
  '3': 7,
  '4': 9,
  '5': 13,
  '6': 15,
  '7': 17,
  '8': 19,
  '9': 21,
  A: 1,
  B: 0,
  C: 5,
  D: 7,
  E: 9,
  F: 13,
  G: 15,
  H: 17,
  I: 19,
  J: 21,
  K: 2,
  L: 4,
  M: 18,
  N: 20,
  O: 11,
  P: 3,
  Q: 6,
  R: 8,
  S: 12,
  T: 14,
  U: 16,
  V: 10,
  W: 22,
  X: 25,
  Y: 24,
  Z: 23,
};
const CF_EVEN_VALUES: Record<string, number> = {
  '0': 0,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  A: 0,
  B: 1,
  C: 2,
  D: 3,
  E: 4,
  F: 5,
  G: 6,
  H: 7,
  I: 8,
  J: 9,
  K: 10,
  L: 11,
  M: 12,
  N: 13,
  O: 14,
  P: 15,
  Q: 16,
  R: 17,
  S: 18,
  T: 19,
  U: 20,
  V: 21,
  W: 22,
  X: 23,
  Y: 24,
  Z: 25,
};
const CF_CHECK_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Omocodia: letters standing for 0-9 when the tax office splits two people with the same code. */
const CF_OMOCODIC_DIGITS = 'LMNPQRSTUV';
const CF_DIGIT_POSITIONS = [6, 7, 9, 10, 12, 13, 14] as const;
const CF_DAY_POSITION = 9;
const CF_FEMALE_DAY_OFFSET = 40;
const CF_MAX_DAY = 31;
const CF_SHAPE =
  /^[A-Z]{6}[\dLMNPQRSTUV]{2}[A-EHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]$/;

/** The office replaces digits from the right, so letters may only fill a suffix of the digits. */
function cfDecodeDigits(cf: string): string | undefined {
  const chars = [...cf];
  let inSuffix = false;
  for (const pos of CF_DIGIT_POSITIONS) {
    const digit = CF_OMOCODIC_DIGITS.indexOf(chars[pos] ?? '');
    if (digit >= 0) {
      inSuffix = true;
      chars[pos] = String(digit);
    } else if (inSuffix) {
      return undefined;
    }
  }
  return chars.join('');
}

/** Italian Codice Fiscale: shape, day of birth (41-71 for women) and control letter; omocodic
 * codes included. */
export function codiceFiscaleValid(value: string): boolean {
  const cf = value.toUpperCase();
  if (cf.length !== 16) return false;
  // People write a code in one case. Mixed case is a code identifier.
  if (value !== cf && value !== value.toLowerCase()) return false;
  if (!CF_SHAPE.test(cf)) return false;
  const decoded = cfDecodeDigits(cf);
  if (decoded === undefined) return false;
  const day = Number(decoded.slice(CF_DAY_POSITION, CF_DAY_POSITION + 2));
  const dayOfMonth = day > CF_FEMALE_DAY_OFFSET ? day - CF_FEMALE_DAY_OFFSET : day;
  if (dayOfMonth < 1 || dayOfMonth > CF_MAX_DAY) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const ch = cf[i];
    if (ch === undefined) return false;
    // The spec counts from 1, so its odd positions are even indices.
    const isOddPosition = i % 2 === 0;
    const value = isOddPosition ? CF_ODD_VALUES[ch] : CF_EVEN_VALUES[ch];
    if (value === undefined) return false;
    sum += value;
  }
  const expected = CF_CHECK_LETTERS[sum % 26];
  return expected !== undefined && expected === cf[15];
}

const PIVA_DIGITS = 11;
const PIVA_OFFICE_START = 7;
const PIVA_OFFICE_END = 10;
const PIVA_MAX_PROVINCE_OFFICE = 100;
/** Non-residents, non-commercial bodies, and the central office's own codes. */
const PIVA_SPECIAL_OFFICES: ReadonlySet<number> = new Set([120, 121, 888, 999]);
const PIVA_COUNTRY_PREFIX = /^IT\s?/i;

/** Italian Partita IVA, `IT` prefix optional: office code and DPR 633/1972 check digit. */
export function partitaIvaValid(value: string): boolean {
  const digits = value.replace(PIVA_COUNTRY_PREFIX, '');
  if (!/^\d{11}$/.test(digits)) return false;
  const office = Number(digits.slice(PIVA_OFFICE_START, PIVA_OFFICE_END));
  if ((office < 1 || office > PIVA_MAX_PROVINCE_OFFICE) && !PIVA_SPECIAL_OFFICES.has(office)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < PIVA_DIGITS - 1; i++) {
    let d = Number(digits[i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === Number(digits[PIVA_DIGITS - 1]);
}

/** False for broadcast, null and multicast MACs, which identify no device. */
export function macAddressNonReserved(value: string): boolean {
  const hex = value.replace(/[-:]/g, '').toLowerCase();
  if (hex.length !== 12 || !/^[0-9a-f]{12}$/.test(hex)) return false;
  if (hex === 'ffffffffffff') return false;
  if (hex === '000000000000') return false;
  if (hex.startsWith('01005e')) return false; // IPv4 multicast
  if (hex.startsWith('3333')) return false; // IPv6 multicast
  if (hex.startsWith('0180c2')) return false; // STP / bridge multicast
  return true;
}

const VIN_TRANSLIT: Record<string, number> = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  H: 8,
  J: 1,
  K: 2,
  L: 3,
  M: 4,
  N: 5,
  P: 7,
  R: 9,
  S: 2,
  T: 3,
  U: 4,
  V: 5,
  W: 6,
  X: 7,
  Y: 8,
  Z: 9,
  '0': 0,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
};
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** VIN check digit (ISO 3779). Pre-1981 and some non-North-American VINs have none and fail. */
export function vinValid(value: string): boolean {
  const vin = value.toUpperCase();
  if (vin.length !== 17) return false;
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = vin[i];
    if (ch === undefined) return false;
    const t = VIN_TRANSLIT[ch];
    if (t === undefined) return false;
    const w = VIN_WEIGHTS[i];
    if (w === undefined) return false;
    sum += t * w;
  }
  const remainder = sum % 11;
  const expected = remainder === 10 ? 'X' : String(remainder);
  return vin[8] === expected;
}

/** A `"<lat>, <lon>"` pair in range, except 0,0. */
export function latLonPairInRange(value: string): boolean {
  const parts = value.split(/[,\s]+/).filter((p) => p.length > 0);
  if (parts.length !== 2) return false;
  const lat = Number(parts[0]);
  const lon = Number(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < -90 || lat > 90) return false;
  if (lon < -180 || lon > 180) return false;
  // Null island is a sensor default or test value, not a location.
  if (lat === 0 && lon === 0) return false;
  return true;
}

const MAX_BASIC_USER_ID = 128;
const MAX_BASIC_PASSWORD = 256;
const UTF8_REPLACEMENT = '�';
const TRAILING_PADDING = /=+$/;
/** Rules out JSON and template fragments. */
const NOT_IN_BASIC_USER_ID = /[\s{}"]/;

/** Canonical base64 of `user:password` (RFC 7617), so a word after `basic` in prose fails. */
export function basicCredentialsValid(value: string): boolean {
  const bytes = Buffer.from(value, 'base64');
  const canonical = bytes.toString('base64').replace(TRAILING_PADDING, '');
  if (canonical !== value.replace(TRAILING_PADDING, '')) return false;
  const decoded = bytes.toString('utf8');
  if (decoded.includes(UTF8_REPLACEMENT)) return false;
  const colon = decoded.indexOf(':');
  if (colon < 1 || colon > MAX_BASIC_USER_ID) return false;
  const user = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  if (password.length === 0 || password.length > MAX_BASIC_PASSWORD) return false;
  return !NOT_IN_BASIC_USER_ID.test(user) && !hasControlChar(decoded);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/** `${DB_PASSWORD}`, `$PASS`, `%(password)s`. */
const USERINFO_PASSWORD_REFERENCE = /^(?:\$|%\()/;
/** A literal password in URL userinfo, not a reference or stand-in: what
 * `core:url-userinfo-password` keeps. */
export function userinfoPasswordLiteral(value: string): boolean {
  return !USERINFO_PASSWORD_REFERENCE.test(value) && !isStandInValue(value);
}

const ASCII_LETTER = /[A-Za-z]/;
const DIGIT = /\d/;

/** An ASCII letter and a digit: a token, not a word or a name. */
export function hasLetterAndDigit(value: string): boolean {
  return ASCII_LETTER.test(value) && DIGIT.test(value);
}
