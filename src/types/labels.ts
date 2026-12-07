// SPDX-License-Identifier: Apache-2.0

/** Every label; `'O'` (non-PII) is never emitted. `private_ip` and `private_mac` come only from
 * recognizers. */
export const PII_LABELS = [
  'O',
  'account_number',
  'private_address',
  'private_date',
  'private_demographic',
  'private_driver_license',
  'private_email',
  'private_geolocation',
  'private_ip',
  'private_mac',
  'private_occupation',
  'private_organization',
  'private_passport',
  'private_person',
  'private_phone',
  'private_sensitive',
  'private_title',
  'private_url',
  'private_vehicle_id',
  'secret',
] as const;

/** Every label, `'O'` included. */
export type PiiLabel = (typeof PII_LABELS)[number];

/** The user-visible categories: every label but `'O'`. */
export type PiiCategory = Exclude<PiiLabel, 'O'>;

/** The labels the GLiNER base model was trained on. */
export const GLINER_MODEL_CATEGORIES = [
  'account_number',
  'private_address',
  'private_date',
  'private_email',
  'private_person',
  'private_phone',
  'private_url',
  'secret',
] as const satisfies readonly PiiCategory[];

/** Prompted zero-shot: not in the trained set. */
export const GLINER_ZERO_SHOT_EXTRA = [
  'private_passport',
  'private_driver_license',
  'private_vehicle_id',
  'private_geolocation',
] as const satisfies readonly PiiCategory[];

/** Quasi-identifiers and GDPR Art. 9 data, off by default. Prompted after the labels above so
 * the established prompt prefix is unchanged. */
export const GLINER_EXTENDED_CATEGORIES = [
  'private_organization',
  'private_occupation',
  'private_demographic',
  'private_sensitive',
  'private_title',
] as const satisfies readonly PiiCategory[];
