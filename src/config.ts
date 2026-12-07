// SPDX-License-Identifier: Apache-2.0

// Every environment variable nullpii reads is named here and read through `readEnvVar`.

export const XDG_CACHE_HOME = 'XDG_CACHE_HOME';
/** A pre-staged model directory; `NullPiiConfig.modelDir` wins over it. */
export const NULLPII_MODEL_DIR = 'NULLPII_MODEL_DIR';
export const XDG_CONFIG_HOME = 'XDG_CONFIG_HOME';
/** The masking-policy file; unlike the default location, it must exist. */
export const NULLPII_CONFIG = 'NULLPII_CONFIG';

/** `undefined` for an unset or empty variable. */
export function readEnvVar(name: string): string | undefined {
  const v = process.env[name];
  return v !== undefined && v !== '' ? v : undefined;
}
