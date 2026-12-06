// SPDX-License-Identifier: Apache-2.0
//
// The Jira calls the app makes. As the app: read and rewrite an issue's text
// fields, write the findings property (a mirror: the app never reads it back,
// anyone who can edit the issue can change it). As the user: check a
// permission of the user calling the panel or the Rovo action.

import { asApp, asUser, route } from '@forge/api';
import { type AdfNode, adfToText } from './adf.js';
import { FINDINGS_PROPERTY, type IssueFindings, type ScannedField } from './findings.js';

export type IssueText = Readonly<Record<ScannedField, string>>;

const NOT_FOUND = 404;

/** A Jira call that failed, with its HTTP status (never the response body,
 * which may echo the issue's text). */
export class JiraError extends Error {
  constructor(
    what: string,
    readonly status: number,
    /** Seconds Jira asked the app to wait (`Retry-After`), when it did. */
    readonly retryAfter?: number,
  ) {
    super(`Jira ${what}: ${status}`);
    this.name = 'JiraError';
  }
}

/** The `Retry-After` of a response in seconds, when it gives one as a number. */
function retryAfter(res: { readonly headers?: { get(name: string): string | null } }) {
  const value = Number(res.headers?.get('Retry-After') ?? Number.NaN);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The text fields of an issue as Jira stores them, and where it is. */
export interface Issue {
  readonly id: string;
  /** The id of the issue's project; `''` if Jira did not say. */
  readonly projectId: string;
  readonly summary: string;
  readonly description: AdfNode | null;
}

interface IssueJson {
  readonly id: string;
  readonly fields: {
    readonly summary?: string | null;
    readonly description?: AdfNode | null;
    readonly project?: { readonly id?: string } | null;
  };
}

function toIssue(json: IssueJson): Issue {
  return {
    id: json.id,
    projectId: json.fields.project?.id ?? '',
    summary: json.fields.summary ?? '',
    description: json.fields.description ?? null,
  };
}

/** The text of the fields the app scans, as {@link adfToText} reads it. */
export function issueText(issue: Issue): IssueText {
  return { summary: issue.summary, description: adfToText(issue.description) };
}

export async function readIssue(issueKey: string): Promise<Issue> {
  const issue = await readIssueIfAny(issueKey);
  if (issue === null) throw new JiraError(`GET issue ${issueKey}`, NOT_FOUND);
  return issue;
}

/** The issue, by key or id, or `null` when Jira answers not found: deleted,
 * or hidden from the app by an issue security level. */
export async function readIssueIfAny(issueKey: string): Promise<Issue | null> {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,description,project`,
  );
  if (res.status === NOT_FOUND) return null;
  if (!res.ok) throw new JiraError(`GET issue ${issueKey}`, res.status, retryAfter(res));
  return toIssue((await res.json()) as IssueJson);
}

const NO_CONTENT = 204;

/** The fields an edit sets. */
export interface IssueEdit {
  readonly summary?: string;
  readonly description?: AdfNode;
}

/** The result of {@link editIssue}: Jira's status, and the issue as it stands
 * after the edit when Jira accepted it. */
export interface EditResult {
  readonly status: number;
  readonly issue: Issue | null;
}

/** Sets `fields` on the issue, as the app, and returns the issue as Jira
 * stored it. With `notify: false` asks Jira not to email the watchers, which
 * Jira grants only to a caller that administers the project or Jira. */
export async function editIssue(
  issueKey: string,
  fields: IssueEdit,
  notify: boolean,
): Promise<EditResult> {
  const path = notify
    ? route`/rest/api/3/issue/${issueKey}?returnIssue=true`
    : route`/rest/api/3/issue/${issueKey}?notifyUsers=false&returnIssue=true`;
  const res = await asApp().requestJira(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) return { status: res.status, issue: null };
  // Without a body (204), the issue is read back.
  if (res.status === NO_CONTENT) return { status: res.status, issue: await readIssue(issueKey) };
  return { status: res.status, issue: toIssue((await res.json()) as IssueJson) };
}

/** The project permissions the app checks. */
export type ProjectPermission = 'ADMINISTER_PROJECTS' | 'BROWSE_PROJECTS';

/** Whether the user calling the function has `permission` on the issue (an
 * issue they cannot see reads as not found: no). Asked as that user: Jira
 * answers for the caller, who cannot pass someone else's id. */
export async function userHasPermission(
  issueKey: string,
  permission: ProjectPermission,
): Promise<boolean> {
  const res = await asUser().requestJira(
    route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`,
  );
  if (res.status === NOT_FOUND) return false;
  if (!res.ok) throw new JiraError(`GET mypermissions for ${issueKey}`, res.status);
  const body = (await res.json()) as {
    permissions?: Record<string, { havePermission?: boolean } | undefined>;
  };
  return body.permissions?.[permission]?.havePermission === true;
}

export async function writeFindings(issueKey: string, value: IssueFindings): Promise<void> {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${FINDINGS_PROPERTY}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    },
  );
  if (!res.ok) throw new JiraError(`PUT property of ${issueKey}`, res.status);
}
