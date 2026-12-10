// SPDX-License-Identifier: Apache-2.0
// Records the live part of the demo video on a test site, in the Chrome login.mjs opened and signed in.
// Writes recordings/<run>/demo.webm and marks.json (start and end of each step, in seconds),
// which the video pipeline lines up with the narration. With --shots it records no video and
// saves the Marketplace highlight screenshots (1840 x 900) instead.
//   NULLPII_DEMO_SITE=https://<site>.atlassian.net NULLPII_DEMO_SETTINGS=/jira/settings/apps/<app>/<env> \
//   [NULLPII_DEMO_PROJECT=PAY] node record.mjs [--shots]
// Only made-up data goes in: the issue text below.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { isJiraAdmin, issuesNamed, jiraApi, projectRole } from './api.mjs';
import {
  AGENT_NAME,
  DEBUG_PORT,
  PANEL_TITLE,
  RECORDINGS_DIR,
  project,
  settingsPath,
  site,
} from './config.mjs';

const VIDEO = { width: 1920, height: 1080 };
const SHOT = { width: 1840, height: 900 };
const TYPE_DELAY_MS = 25;
const SCAN_TIMEOUT_MS = 180_000;
const SCAN_POLL_MS = 3_000;
const PAUSE_MS = 1_500;
const SETTLE_MS = 5_000;
const ROLE_SETTLE_MS = 20_000;
const ROLE_POLL_MS = 1_000;
// The shell's exit codes for a run stopped by a closed terminal, Ctrl+C and kill.
const EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const POLL_MS = 200;
const SCROLL_PX = 400;
const ATLASSIAN_COOKIE = /(^|\.)atlassian\.(net|com)$/;
const PLACEHOLDER = /\[[A-Z_]+\]/;
const BOARD_PAUSE_MS = 4_000;
// Time on the pasted description before Create, long enough for the narration to walk through it.
const PASTE_READ_MS = 8_000;
// A seeded issue (seed.mjs) whose personal data the app already replaced, opened on the board tour.
const SEEDED_ISSUE = 'Refund stuck in pending for order #48213';
const REFUSED = 'Originals not shown';

const SUMMARY = 'Card declined at checkout for one customer';
// Every value is made up; the token is not a real one.
// No word may start with '/': the editor opens its insert menu on it.
const DESCRIPTION = [
  'Escalated from support. Customer Jane Cooper (jane.cooper@example.com, +1 415 555 0132) says every card she tries is declined since this morning.',
  'Repro with her session token: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjdXN0XzQ4MjEzIn0.Q2xK9vR4tW7yZ1aB4cD6eF0gH2jK8mN5pS3uV',
  'On call: Alex Morgan.',
];

const shots = process.argv.includes('--shots');
const run = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = join(RECORDINGS_DIR, run);
const marks = [];
let t0 = 0;

/** Runs one step and notes when it started and ended, for the narration. */
async function step(id, fn) {
  const start = (Date.now() - t0) / 1000;
  await fn();
  marks.push({ id, start, end: (Date.now() - t0) / 1000 });
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: join(outDir, `${name}.png`) });
}

/** Clicks a checkbox, toggle or radio until it is on. UI Kit updates its state a moment after
 * the click, too late for Playwright's own check(). */
async function turnOn(page, control) {
  const deadline = Date.now() + SETTLE_MS;
  if (!(await control.isChecked())) await control.click();
  while (!(await control.isChecked())) {
    if (Date.now() > deadline) throw new Error('a setting did not turn on');
    await page.waitForTimeout(POLL_MS);
  }
}

/** Loads the board before any step starts, so its blank loading page stays out of the video. */
async function openBoard(page) {
  await page.goto(`${site()}/browse/${project()}`);
  await page.getByText(SEEDED_ISSUE).first().waitFor();
}

/** The project's board: a team's everyday issues, some of them already redacted. */
async function showBoard(page, seeded) {
  await page.waitForTimeout(BOARD_PAUSE_MS);
  // The board opens an issue in its side panel through this parameter; a click on the card only selects it.
  const board = new URL(page.url());
  board.searchParams.set('selectedIssue', seeded);
  await page.goto(board.href);
  await page.getByRole('dialog').getByText(PLACEHOLDER).first().waitFor();
  await page.waitForTimeout(BOARD_PAUSE_MS);
}

async function turnOnScanning(page) {
  await page.goto(`${site()}${settingsPath()}`);
  const toggle = page.getByLabel('Scan and redact issues');
  await toggle.waitFor();
  await page.waitForTimeout(PAUSE_MS);
  await turnOn(page, toggle);
  await turnOn(page, page.getByRole('radio', { name: 'Only the projects I choose' }));
  const main = page.getByRole('main');
  // An earlier test may have narrowed these; the demo shows every kind and the default access (L4b).
  for (const kind of await main.getByRole('checkbox').all()) await turnOn(page, kind);
  await turnOn(page, page.getByRole('radio', { name: "Project admins of the issue's project" }));
  if (!(await main.getByText(`(${project()})`).isVisible())) {
    const projects = main.getByRole('combobox');
    await projects.click();
    await projects.pressSequentially(project(), { delay: TYPE_DELAY_MS });
    await projects.press('Enter');
  }
  await page.waitForTimeout(PAUSE_MS);
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Scanning is on.').waitFor({ timeout: SETTLE_MS });
  await page.waitForTimeout(PAUSE_MS * 2);
}

async function createIssue(page) {
  await page.goto(`${site()}/browse/${project()}`);
  await page.getByRole('button', { name: 'Create', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Summary' }).pressSequentially(SUMMARY, {
    delay: TYPE_DELAY_MS,
  });
  const description = dialog.getByRole('textbox', { name: /^Description/ });
  await description.click();
  await page.waitForTimeout(PAUSE_MS);
  // The engineer pastes what support sent: the whole text lands at once, as a paste does, not typed.
  for (const [i, line] of DESCRIPTION.entries()) {
    if (i > 0) await description.press('Enter');
    await page.keyboard.insertText(line);
  }
  await page.waitForTimeout(PASTE_READ_MS);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const created = new RegExp(`Created \\w+ (${project()}-\\d+)`);
  const flag = await page.getByText(created).first().textContent();
  return flag.match(created)[1];
}

/** Polls the issue until the app has put placeholders in it. Not shown in the video. */
async function waitForScan(page, key) {
  const deadline = Date.now() + SCAN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await page.request.get(
      `${site()}/rest/api/3/issue/${key}?fields=summary,description`,
    );
    if (!res.ok()) throw new Error(`reading ${key}: HTTP ${res.status()}`);
    if (PLACEHOLDER.test(JSON.stringify((await res.json()).fields))) return;
    await page.waitForTimeout(SCAN_POLL_MS);
  }
  throw new Error(`${key}: no placeholders after ${SCAN_TIMEOUT_MS / 1000} s`);
}

async function showRedacted(page, key) {
  await page.goto(`${site()}/browse/${key}`);
  await page.getByText(PLACEHOLDER).first().waitFor();
  await page.waitForTimeout(PAUSE_MS * 2);
  await shot(page, 'highlight-1-redacted');
}

async function showOriginals(page) {
  await page.getByRole('button', { name: 'View app actions' }).click();
  await page.getByRole('menuitem', { name: PANEL_TITLE }).click();
  const reveal = page.getByRole('button', { name: 'Show originals' });
  await reveal.scrollIntoViewIfNeeded();
  await page.waitForTimeout(PAUSE_MS);
  await reveal.click();
  await page.getByRole('button', { name: 'Hide originals' }).waitFor();
  await page.mouse.wheel(0, SCROLL_PX);
  await page.waitForTimeout(PAUSE_MS * 2);
  await shot(page, 'highlight-2-panel');
}

/** The same panel for a user without the project admin role: the app refuses the originals. The
 * role is taken away out of shot, through the signed-in Chrome, and given back by perform(). */
async function showRefusal(page, role) {
  await role.set(false);
  await untilNotAdmin(role, 'the app still sees you as a project admin');
  await page.reload();
  await page.getByRole('button', { name: 'View app actions' }).click();
  await page.getByRole('menuitem', { name: PANEL_TITLE }).click();
  const reveal = page.getByRole('button', { name: 'Show originals' });
  await reveal.scrollIntoViewIfNeeded();
  await page.waitForTimeout(PAUSE_MS);
  await reveal.click();
  const refused = page.getByText(REFUSED);
  await refused.waitFor();
  await refused.scrollIntoViewIfNeeded();
  await page.waitForTimeout(PAUSE_MS * 2);
}

async function askRovo(page, key) {
  await page.getByRole('button', { name: 'Ask Rovo' }).click();
  await page.getByRole('button', { name: /^Change agent/ }).click();
  await page
    .getByRole('textbox', { name: 'Search agents' })
    .pressSequentially(AGENT_NAME, { delay: TYPE_DELAY_MS });
  await page
    .getByRole('button', { name: new RegExp(`^${AGENT_NAME}`) })
    .first()
    .click();
  const input = page.getByRole('textbox', { name: /^Ask, @mention/ });
  await input.click();
  await input.pressSequentially(`Summarise ${key}`, { delay: TYPE_DELAY_MS });
  await input.press('Enter');
  await page.getByRole('button', { name: 'Good response' }).waitFor({ timeout: SCAN_TIMEOUT_MS });
  await page.waitForTimeout(PAUSE_MS * 3);
  await shot(page, 'highlight-3-rovo');
}

/** Waits until Jira's permission check sees the role taken away: it does a few seconds late. */
async function untilNotAdmin(role, failure) {
  const deadline = Date.now() + ROLE_SETTLE_MS;
  while (await role.canAdminister()) {
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((done) => setTimeout(done, ROLE_POLL_MS));
  }
}

/** Clears earlier runs' issues, which would crowd the board, makes sure the refusal (L4b) can show
 * and puts the user in the project's Administrators role. Returns the key of the seeded issue the
 * board tour opens. */
async function prepare(call, role) {
  const [seeded] = await issuesNamed(call, project(), SEEDED_ISSUE);
  if (!seeded) throw new Error(`no "${SEEDED_ISSUE}" in ${project()}: run seed.mjs first`);
  for (const key of await issuesNamed(call, project(), SUMMARY)) {
    await call('DELETE', `/rest/api/3/issue/${key}`);
  }
  // Only a Jira admin can put themselves back in the role taken away below (and save the settings).
  if (!(await isJiraAdmin(call))) throw new Error('the demo needs a Jira admin: sign in as one');
  await role.set(false);
  await untilNotAdmin(
    role,
    `you administer ${project()} through a group too: the refusal (L4b) cannot show`,
  );
  await role.set(true);
  return seeded;
}

async function perform(page, role, seeded) {
  await openBoard(page);
  await step('L0', () => showBoard(page, seeded));
  await step('L1', () => turnOnScanning(page));
  let key = '';
  await step('L2', async () => {
    key = await createIssue(page);
  });
  await step('wait', () => waitForScan(page, key));
  await step('L3', () => showRedacted(page, key));
  await step('L4', () => showOriginals(page));
  await step('L4b', () => showRefusal(page, role));
  await role.set(true);
  await step('L5', () => askRovo(page, key));
  // The video runs a moment behind the marks: the chat closes well after L5's last frame.
  await page.waitForTimeout(PAUSE_MS * 3);
  // Jira reopens a chat left open on the next page load, which would show up in later runs.
  await page
    .getByRole('button', { name: /^Close/ })
    .last()
    .click();
}

/** Puts the user's Administrators role back as it was before the run; says so loudly if it cannot. */
async function restoreRole(role, wasAdmin) {
  try {
    await role.restore(wasAdmin);
    if ((await role.isMember()) !== wasAdmin) throw new Error('the role did not change back');
  } catch (error) {
    const fix = wasAdmin ? 'add yourself back to' : 'remove yourself from';
    process.stderr.write(
      `COULD NOT RESTORE YOUR ROLE: ${fix} ${project()} Administrators by hand.\n`,
    );
    throw error;
  }
}

/** Runs `fn`; a failure goes into `errors`, so the cleanup after it still runs. */
async function attempt(errors, fn) {
  try {
    await fn();
  } catch (error) {
    errors.push(error);
  }
}

async function main() {
  await mkdir(outDir, { recursive: true });
  const size = shots ? SHOT : VIDEO;
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
  const signedIn = browser.contexts()[0];
  if (!signedIn) throw new Error('no signed-in Chrome: run login.mjs first');
  const api = await jiraApi(signedIn);
  const errors = [];
  let wasAdmin;
  let context;
  let page;
  const role = projectRole(api.call, project());
  // Ctrl+C, a kill or a closed terminal mid-run still puts the role back as it was; a second
  // signal while that runs is ignored, so it cannot cut the restore short.
  let stopping = null;
  const onSignal = (signal) => {
    stopping ??= (async () => {
      if (wasAdmin !== undefined) await restoreRole(role, wasAdmin).catch(() => undefined);
      process.exit(EXIT_CODES[signal]);
    })();
  };
  for (const signal of Object.keys(EXIT_CODES)) process.on(signal, onSignal);
  await attempt(errors, async () => {
    wasAdmin = await role.isMember();
    const seeded = await prepare(api.call, role);
    // A context of its own can record video; it gets the signed-in profile's cookies. The video
    // starts with the page, so the marks count from there.
    context = await browser.newContext({
      viewport: size,
      deviceScaleFactor: 1,
      ...(shots ? {} : { recordVideo: { dir: outDir, size } }),
    });
    const cookies = await signedIn.cookies();
    await context.addCookies(cookies.filter((c) => ATLASSIAN_COOKIE.test(c.domain)));
    page = await context.newPage();
    // The video starts with the page's first frame, not with the page: paint one, then count.
    await page.setContent('<body style="background:#fff"></body>');
    await page.waitForTimeout(PAUSE_MS);
    t0 = Date.now();
    await perform(page, role, seeded);
  });
  // The site ends as the recorder found it: the user in the Administrators role, or not.
  if (wasAdmin !== undefined) await attempt(errors, () => restoreRole(role, wasAdmin));
  // A signal's restore still needs the API page: let it finish and exit.
  if (stopping !== null) await stopping;
  for (const signal of Object.keys(EXIT_CODES)) process.removeListener(signal, onSignal);
  await attempt(errors, () => api.close());
  const video = page?.video();
  await attempt(errors, async () => context?.close());
  await attempt(errors, () => browser.close()); // only disconnects: login.mjs's Chrome stays open
  if (video)
    await attempt(errors, async () => rename(await video.path(), join(outDir, 'demo.webm')));
  await writeFile(join(outDir, 'marks.json'), `${JSON.stringify(marks, null, 2)}\n`);
  process.stdout.write(`${outDir}: ${marks.map((m) => m.id).join(', ')}\n`);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, 'the recording failed, and so did its cleanup');
}

await main();
