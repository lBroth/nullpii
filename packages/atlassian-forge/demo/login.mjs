// SPDX-License-Identifier: Apache-2.0
// Opens plain Chrome on the test site with the demo's own profile (.profile/, git-ignored), so a
// person can sign in by hand: Google refuses sign-in in a browser Playwright launched. Leave that
// Chrome open: record.mjs drives it through the DevTools port, and quitting it ends the Atlassian
// session, whose cookies Chrome does not keep.
//   NULLPII_DEMO_SITE=https://<site>.atlassian.net node login.mjs
import { spawn } from 'node:child_process';
import { DEBUG_PORT, PROFILE_DIR, site } from './config.mjs';

/** Chrome on macOS; set NULLPII_DEMO_CHROME elsewhere. */
const CHROME =
  process.env.NULLPII_DEMO_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const chrome = spawn(
  CHROME,
  [
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    `${site()}/jira`,
  ],
  { detached: true, stdio: 'ignore' },
);
chrome.unref();
process.stdout.write('Sign in in the new Chrome window and leave it open.\n');
