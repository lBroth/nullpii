// SPDX-License-Identifier: Apache-2.0

/** With the stray punctuation span boundaries carry. */
const IPV4_SHAPE = /^\W*\d{1,3}(?:\.\d{1,3}){3}\W*$/;

/** Drop model spans that are just an IPv4 address, whatever their label (the model guesses
 * `private_phone`, even `secret`), so `core:ipv4` decides instead of deferring to them. */
export function dropModelIpv4Spans<T extends { start: number; end: number }>(
  spans: T[],
  text: string,
): T[] {
  return spans.filter((s) => !IPV4_SHAPE.test(text.slice(s.start, s.end)));
}
