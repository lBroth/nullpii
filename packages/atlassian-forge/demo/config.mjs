// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';

export const PROFILE_DIR = fileURLToPath(new URL('.profile/', import.meta.url));
export const RECORDINGS_DIR = fileURLToPath(new URL('recordings/', import.meta.url));
/** login.mjs's Chrome listens here (localhost only); record.mjs drives it. */
export const DEBUG_PORT = 9333;
export const PANEL_TITLE = 'Personal data and secrets';
export const AGENT_NAME = 'Privacy-safe issue reader';

/** The test site, e.g. https://example.atlassian.net. Never a customer's site. */
export function site() {
  const value = process.env.NULLPII_DEMO_SITE;
  if (!value?.startsWith('https://'))
    throw new Error('set NULLPII_DEMO_SITE=https://<site>.atlassian.net');
  return value.replace(/\/+$/, '');
}

/** The key of the project the demo scans and creates its issue in. */
export function project() {
  return process.env.NULLPII_DEMO_PROJECT ?? 'PAY';
}

/** The app's settings page, from the site root: /jira/settings/apps/<app id>/<environment id>. */
export function settingsPath() {
  const value = process.env.NULLPII_DEMO_SETTINGS;
  if (!value?.startsWith('/jira/settings/apps/'))
    throw new Error('set NULLPII_DEMO_SETTINGS=/jira/settings/apps/<app id>/<environment id>');
  return value;
}
