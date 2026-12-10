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

/** The signed-in user and the path of `projectKey`'s Administrators role. */
async function adminRole(call, projectKey) {
  const me = await call('GET', '/rest/api/3/myself');
  const roles = await call('GET', `/rest/api/3/project/${projectKey}/role`);
  const id = roles.Administrators?.split('/').pop();
  if (!id) throw new Error(`${projectKey} has no Administrators role`);
  return { accountId: me.accountId, path: `/rest/api/3/project/${projectKey}/role/${id}` };
}

/** Whether the signed-in user is in the project's Administrators role in person (not through a group). */
export async function isProjectAdmin(call, projectKey) {
  const { accountId, path } = await adminRole(call, projectKey);
  const role = await call('GET', path);
  return role.actors.some((a) => a.actorUser?.accountId === accountId);
}

/** Adds or removes the signed-in user, in person, in the project's Administrators role. */
export async function setProjectAdmin(call, projectKey, on) {
  const { accountId, path } = await adminRole(call, projectKey);
  const member = await isProjectAdmin(call, projectKey);
  if (on && !member) await call('POST', path, { user: [accountId] });
  if (!on && member) await call('DELETE', `${path}?user=${accountId}`);
}

/** Whether the signed-in user may administer the project, by any route (role, group, scheme). */
export async function canAdministerProject(call, projectKey) {
  const perms = await call(
    'GET',
    `/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=ADMINISTER_PROJECTS`,
  );
  return perms.permissions.ADMINISTER_PROJECTS.havePermission;
}

/** Whether the signed-in user is a Jira admin, who can always put themselves back in a project role. */
export async function isJiraAdmin(call) {
  const perms = await call('GET', '/rest/api/3/mypermissions?permissions=ADMINISTER');
  return perms.permissions.ADMINISTER.havePermission;
}

/** The signed-in user's Administrators role in one project, changed one step at a time: each change
 * waits for the one before, so a restore never races a removal still in flight. */
export function projectRole(call, projectKey) {
  let pending = Promise.resolve();
  let restoring = null;
  const set = (on) => {
    if (restoring !== null)
      return Promise.reject(new Error('the role was already restored: no more changes'));
    const change = pending.then(() => setProjectAdmin(call, projectKey, on));
    pending = change.catch(() => undefined);
    return change;
  };
  return {
    set,
    /** The final change: every later `set` is refused, so nothing can follow it, and every call
     * waits for the same restore. */
    restore: (on) => {
      restoring ??= set(on);
      return restoring;
    },
    isMember: () => isProjectAdmin(call, projectKey),
    canAdminister: () => canAdministerProject(call, projectKey),
  };
}
