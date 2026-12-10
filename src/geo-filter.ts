// SPDX-License-Identifier: Apache-2.0

import { latLonPairInRange } from './validators.js';

// The zero-shot head tags place names and postcodes as `private_geolocation`, which here means a
// coordinate: on `isotonic-en-heldout` 70 of its 101 such spans were wrong, 42 of them addresses.

/** One component needs a decimal point, so `12, 34` (a date, a score) does not count. */
const DECIMAL_PAIR =
  /(-?\d{1,3}\.\d+)\s*[,;]\s*(-?\d{1,3}(?:\.\d+)?)|(-?\d{1,3}(?:\.\d+)?)\s*[,;]\s*(-?\d{1,3}\.\d+)/;

const DMS = /\d{1,3}\s*°\s*\d{1,2}\s*['′]/;

export function isCoordinateShaped(text: string): boolean {
  if (DMS.test(text)) return true;
  const m = DECIMAL_PAIR.exec(text);
  if (m === null) return false;
  const lat = m[1] ?? m[3];
  const lon = m[2] ?? m[4];
  if (lat === undefined || lon === undefined) return false;
  return latLonPairInRange(`${lat},${lon}`);
}

const IPV4_SHAPE = /^\W*\d{1,3}(?:\.\d{1,3}){3}\W*$/;

const ADDRESS_LABEL = 'private_address';

/**
 * Relabel non-coordinate `private_geolocation` model spans as `private_address` (dropping them
 * left places unmasked), and drop IPv4 ones for `core:ipv4`. Run before dedupe, so the model's
 * own address candidate does not lose the overlap to a wrong label.
 */
export function resolveNonCoordinateGeolocation<
  T extends { label: string; start: number; end: number },
>(spans: T[], text: string): T[] {
  const out: T[] = [];
  for (const s of spans) {
    const surface = text.slice(s.start, s.end);
    if (s.label !== 'private_geolocation' || isCoordinateShaped(surface)) {
      out.push(s);
    } else if (!IPV4_SHAPE.test(surface)) {
      out.push({ ...s, label: ADDRESS_LABEL });
    }
  }
  return out;
}
