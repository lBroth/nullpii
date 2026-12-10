// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  base58CheckValid,
  basicCredentialsValid,
  codiceFiscaleValid,
  cpfValid,
  iban97Valid,
  latLonPairInRange,
  luhnValid,
  macAddressNonReserved,
  partitaIvaValid,
  userinfoPasswordLiteral,
  vinValid,
} from '../src/validators.js';

type Case = readonly [input: string, valid: boolean, what: string];

describe('base58CheckValid', () => {
  it.each<Case>([
    ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', true, 'the Genesis Block address'],
    ['3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', true, 'a P2SH address'],
    ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', false, 'a tampered last character'],
    ['1A2B3C4D5E6F7G8H9J1K2L3M4N', false, 'an order id of base58 shape'],
    ['1A1z', false, 'a too-short string'],
    ['1Oolong0NotBase58Address123Token', false, 'O, 0, I, l outside the alphabet'],
    ['', false, 'an empty string'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(base58CheckValid(input)).toBe(valid);
  });
});

describe('luhnValid', () => {
  it.each<Case>([
    ['4111 1111 1111 1111', true, 'a Visa test card'],
    ['5500-0000-0000-0004', true, 'a Mastercard test card with hyphens'],
    ['4111 1111 1111 1112', false, 'a tampered last digit'],
    ['1234567890123456', false, 'a 16-digit non-card number'],
    ['41111111', false, 'too short'],
    // Cards start at 13 digits; shorter Luhn-passing runs are phone numbers or ids.
    ['123456789012', false, '12 digits that pass mod 10'],
    ['4111 1111 ABCD 1111', false, 'non-numeric content'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(luhnValid(input)).toBe(valid);
  });
});

describe('macAddressNonReserved', () => {
  it.each<Case>([
    ['01:23:45:67:89:ab', true, 'unicast'],
    ['aa-bb-cc-dd-ee-ff', true, 'unicast with hyphens'],
    ['ff:ff:ff:ff:ff:ff', false, 'broadcast'],
    ['FF:FF:FF:FF:FF:FF', false, 'broadcast, upper case'],
    ['00:00:00:00:00:00', false, 'null'],
    ['01:00:5e:00:00:01', false, 'IPv4 multicast'],
    ['33:33:00:00:00:01', false, 'IPv6 multicast'],
    ['01:80:c2:00:00:00', false, 'STP'],
    ['not-a-mac', false, 'malformed'],
    ['01:23:45:67:89', false, 'five octets'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(macAddressNonReserved(input)).toBe(valid);
  });
});

describe('iban97Valid', () => {
  it.each<Case>([
    ['IT60X0542811101000000123456', true, 'an Italian IBAN'],
    ['DE89 3704 0044 0532 0130 00', true, 'a German IBAN with spaces'],
    ['IT61X0542811101000000123456', false, 'a tampered IBAN'],
    ['US12 3456 7890 1234 5678', false, 'a country-prefix-shaped non-IBAN'],
    ['IT60X', false, 'too short'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(iban97Valid(input)).toBe(valid);
  });
});

describe('cpfValid', () => {
  it.each<Case>([
    ['390.533.447-05', true, 'the Receita Federal example'],
    ['390.533.447-04', false, 'a tampered CPF'],
    ['000.000.000-00', false, 'all same digit'],
    ['111.111.111-11', false, 'all same digit'],
    ['390.533.447', false, 'too short'],
    ['abc.def.ghi-jk', false, 'non-digits'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(cpfValid(input)).toBe(valid);
  });
});

describe('codiceFiscaleValid', () => {
  // Omocodic check letters come from an independent implementation of the
  // official tables (DM 12/03/1974), not from this validator.
  it.each<Case>([
    ['RSSMRA80D15H501O', true, 'a valid code'],
    ['rssmra80d15h501o', true, 'lower case'],
    ['RSSMRA80D15H501Z', false, 'a tampered check letter'],
    ['RSSMRA80D15H501U', false, 'a tampered check letter'],
    ['RSSMRA80D15H501', false, 'too short'],
    ['RSSMRA80D15H501OA', false, 'too long'],
    ['RSSMRA80K15H501U', false, 'month letter K'],
    ['RSSMRA85T10A56NH', true, 'omocodic, one digit replaced'],
    ['RSSMRA85T10A5SNT', true, 'omocodic, two digits replaced'],
    ['RSSMRA85T10ARSNO', true, 'omocodic, three digits replaced'],
    ['RSSMRA85T1LARSNR', true, 'omocodic, four digits replaced'],
    ['RSSMRA85TMLARSNC', true, 'omocodic, five digits replaced'],
    ['RSSMRA8RTMLARSNO', true, 'omocodic, six digits replaced'],
    ['RSSMRAURTMLARSNL', true, 'omocodic, seven digits replaced'],
    ['RSSMRAU5T10A562P', false, 'a replaced year digit before later digits'],
    ['VRDLCU90A41H501M', true, "day 41-71: a woman's code"],
    ['RSSMRA85T32A562Y', false, 'day 32-40: impossible'],
    ['RSSMRA85T10A562S', true, 'upper case'],
    ['rssmra85t10a562s', true, 'lower case'],
    ['RssMra85T10a562S', false, 'mixed case, a code identifier'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(codiceFiscaleValid(input)).toBe(valid);
  });
});

// Check digits come from an independent implementation of the DPR 633/1972
// algorithm, not from this validator.
describe('partitaIvaValid', () => {
  it.each<Case>([
    ['12345670017', true, 'valid'],
    ['07654320881', true, 'valid'],
    ['00000011007', true, 'valid'],
    ['98765431204', true, 'valid'],
    ['IT12345670017', true, 'with the IT prefix'],
    ['it 07654320881', true, 'with a spaced lower-case prefix'],
    ['12345670018', false, 'a wrong check digit'],
    ['12345671502', false, 'office 150, which is never assigned'],
    ['1234567001', false, 'too short'],
    ['123456700177', false, 'too long'],
    ['1234567001X', false, 'a non-digit'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(partitaIvaValid(input)).toBe(valid);
  });
});

describe('vinValid', () => {
  it.each<Case>([
    ['1HGCM82633A004352', true, 'a valid check digit'],
    ['1hgcm82633a004352', true, 'lower case'],
    ['1HGCM82633A123456', false, 'a wrong check digit'],
    ['1HGCM82633A004353', false, 'a wrong check digit'],
    ['1HGCM8I633A004352', false, 'forbidden I'],
    ['1HGCM8O633A004352', false, 'forbidden O'],
    ['1HGCM8Q633A004352', false, 'forbidden Q'],
    ['1HGCM82633A00435', false, 'too short'],
    ['1HGCM82633A0043522', false, 'too long'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(vinValid(input)).toBe(valid);
  });
});

describe('latLonPairInRange', () => {
  it.each<Case>([
    ['41.9028, 12.4964', true, 'Rome'],
    ['-33.8688, 151.2093', true, 'Sydney'],
    ['90, 180', true, 'the upper bounds'],
    ['-90, -180', true, 'the lower bounds'],
    ['91.0, 0.0', false, 'latitude out of range'],
    ['0.0, 181.0', false, 'longitude out of range'],
    ['-90.1, 0.0', false, 'latitude out of range'],
    ['0, 0', false, 'null island'],
    ['0.0, 0.0', false, 'null island'],
    ['41.9028', false, 'one number'],
    ['41.9028, 12.4964, 100', false, 'three numbers'],
    ['lat, lon', false, 'not numbers'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(latLonPairInRange(input)).toBe(valid);
  });
});

describe('basicCredentialsValid', () => {
  const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

  it.each<Case>([
    [b64('alice:wonder land'), true, 'user:password'],
    [b64('ci:p').replace(/=+$/, ''), true, 'user:password unpadded'],
    [b64('alice'), false, 'no colon'],
    [b64(':password'), false, 'no user'],
    [b64('alice:'), false, 'no password'],
    [b64('{"a":1}'), false, 'JSON'],
    [b64('a b:c'), false, 'a blank in the user'],
    [b64('alice:pa\nss'), false, 'a line break'],
    [b64(Buffer.from([0x61, 0x3a, 0xff, 0xfe])), false, 'not UTF-8'],
    ['authentication', false, 'not base64'],
    ['YWxpY2U6cGFzcw=x', false, 'not canonical base64'],
  ])('%s → %s (%s)', (input, valid) => {
    expect(basicCredentialsValid(input)).toBe(valid);
  });
});

describe('userinfoPasswordLiteral', () => {
  it.each(['s3cr3t-Pa55', 'x1'])('accepts the literal %s', (v) => {
    expect(userinfoPasswordLiteral(v)).toBe(true);
  });

  it.each([
    ...['$PGPASSWORD', '$', '%(password)s', '****', 'xxx', 'XXXX', '...'],
    ...['password', 'PASSWORD', 'changeme', 'secret', 'your_password', 'pw_here'],
  ])('rejects the reference, mask or stand-in word %s', (v) => {
    expect(userinfoPasswordLiteral(v)).toBe(false);
  });
});
