// SPDX-License-Identifier: Apache-2.0
// Fills the demo project with a payments team's everyday issues, so the board looks lived in. Some
// carry personal data or secrets: with scanning on for the project, the app replaces them as they
// are created. Issues already there (same summary) are left alone. Run once, after login.mjs:
//   NULLPII_DEMO_SITE=https://<site>.atlassian.net [NULLPII_DEMO_PROJECT=PAY] node seed.mjs
// Every name, address, number and secret below is made up; 4242... is the usual test card number.
import { chromium } from 'playwright';
import { adf, issuesNamed, jiraApi } from './api.mjs';
import { DEBUG_PORT, project } from './config.mjs';

const ISSUES = [
  {
    type: 'Story',
    status: 'Done',
    summary: 'Apple Pay on the checkout page',
    description: ['Show the Apple Pay button on Safari and iOS when the wallet has a card.'],
  },
  {
    type: 'Task',
    status: 'In Progress',
    summary: 'Upgrade the payments SDK to v15',
    description: [
      'v15 changes the refunds API. Follow the migration guide and run the contract tests.',
    ],
  },
  {
    type: 'Bug',
    status: 'In Progress',
    priority: 'High',
    summary: 'Refund stuck in pending for order #48213',
    description: [
      'Customer Priya Shah (priya.shah@example.com, +44 20 7946 0958) was charged twice.',
      'Card 4242 4242 4242 4242. Refund created on 3 Dec, still pending.',
    ],
  },
  {
    type: 'Bug',
    status: 'Selected for Development',
    summary: 'Payout report shows EUR for Swiss merchants',
    description: [
      'Alpine Outdoor AG sees EUR totals instead of CHF since 1 Dec.',
      'Contact: Lukas Meier, lukas.meier@example.com, Bahnhofstrasse 21, 8001 Zurich.',
    ],
  },
  {
    type: 'Task',
    status: 'Backlog',
    priority: 'High',
    summary: 'Rotate the webhook signing secret',
    description: [
      'The current secret whsec_9fK2Lm8QpR4tV7xZ1cB3nD6gH0jW5yE was pasted in a chat thread.',
      'Rotate it and update the three consumers.',
    ],
  },
  {
    type: 'Bug',
    status: 'Selected for Development',
    summary: 'Support staff cannot sign in to the admin console',
    description: [
      'Hannah Kim (hannah.kim@example.com) gets 403 since the SSO change.',
      'She was given the temporary password Winter-2026-Admin in the meantime.',
    ],
  },
  {
    type: 'Story',
    status: 'Backlog',
    summary: '3-D Secure fallback for EU cards',
    description: ['When the issuer does not answer the challenge, retry once and then decline.'],
  },
  {
    type: 'Task',
    status: 'Done',
    summary: 'Flaky test: CheckoutFlowSpec times out on CI',
    description: ['Raise the stub server timeout and wait for the payment iframe to load.'],
  },
];

async function moveTo(call, key, status) {
  const { transitions } = await call('GET', `/rest/api/3/issue/${key}/transitions`);
  const to = transitions.find((t) => t.to.name === status);
  if (!to) throw new Error(`${key}: no transition to ${status}`);
  await call('POST', `/rest/api/3/issue/${key}/transitions`, { transition: { id: to.id } });
}

async function main() {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
  const signedIn = browser.contexts()[0];
  if (!signedIn) throw new Error('no signed-in Chrome: run login.mjs first');
  const { call, close } = await jiraApi(signedIn);
  try {
    for (const issue of ISSUES) {
      if ((await issuesNamed(call, project(), issue.summary)).length > 0) continue;
      const fields = {
        project: { key: project() },
        issuetype: { name: issue.type },
        summary: issue.summary,
        description: adf(issue.description),
        ...(issue.priority ? { priority: { name: issue.priority } } : {}),
      };
      const { key } = await call('POST', '/rest/api/3/issue', { fields });
      if (issue.status !== 'Backlog') await moveTo(call, key, issue.status);
      process.stdout.write(`${key} ${issue.status}: ${issue.summary}\n`);
    }
  } finally {
    await close();
    await browser.close(); // only disconnects: login.mjs's Chrome stays open
  }
}

await main();
