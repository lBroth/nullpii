// SPDX-License-Identifier: Apache-2.0
// Jira REST calls for the demo set-up, as the user signed in to login.mjs's Chrome. They run in a
// page of that Chrome (not of the recorded context), so they never show in the video. Jira's XSRF
// check refuses writes from outside a page of the site.
import { site } from './config.mjs';

/** Opens a page of the signed-in context on the site; returns call(method, path, body) and close(). */
export async function jiraApi(signedIn) {
  const page = await signedIn.newPage();
  await page.goto(`${site()}/jira`, { waitUntil: 'domcontentloaded' });
  async function call(method, path, body) {
    const { status, text } = await page.evaluate(
      async ([m, p, b]) => {
        const res = await fetch(p, {
          method: m,
          headers: { 'Content-Type': 'application/json', 'X-Atlassian-Token': 'no-check' },
          body: b === undefined ? undefined : JSON.stringify(b),
        });
        return { status: res.status, text: await res.text() };
      },
      [method, path, body],
    );
    if (status >= 300) throw new Error(`${method} ${path}: HTTP ${status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  return { call, close: () => page.close() };
}

/** Plain lines as an Atlassian document, one paragraph each. */
export function adf(lines) {
  return {
    type: 'doc',
    version: 1,
    content: lines.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
  };
}

/** The issues of `projectKey` whose summary is exactly `summary`. */
export async function issuesNamed(call, projectKey, summary) {
  const jql = `project = ${projectKey} AND summary ~ "\\"${summary.replace(/"/g, '')}\\""`;
  const found = await call(
    'GET',
    `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=50`,
  );
  return (found.issues ?? []).filter((i) => i.fields.summary === summary).map((i) => i.key);
}

/** Adds or removes the signed-in user in the project's Administrators role. */
export async function setProjectAdmin(call, projectKey, on) {
  const me = await call('GET', '/rest/api/3/myself');
  const roles = await call('GET', `/rest/api/3/project/${projectKey}/role`);
  const id = roles.Administrators?.split('/').pop();
  if (!id) throw new Error(`${projectKey} has no Administrators role`);
  const path = `/rest/api/3/project/${projectKey}/role/${id}`;
  const role = await call('GET', path);
  const member = role.actors.some((a) => a.actorUser?.accountId === me.accountId);
  if (on && !member) await call('POST', path, { user: [me.accountId] });
  if (!on && member) await call('DELETE', `${path}?user=${me.accountId}`);
}
