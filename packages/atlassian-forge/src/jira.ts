// SPDX-License-Identifier: Apache-2.0
// Jira calls: issue reads and edits as the app, permission checks as the calling user.

import { asApp, asUser, route } from '@forge/api';
import { type AdfNode, adfToText } from './adf.js';
import { FINDINGS_PROPERTY, type IssueFindings, type ScannedField } from './findings.js';

/** The scanned fields of an issue as plain text. */
export type IssueText = Readonly<Record<ScannedField, string>>;

const NOT_FOUND = 404;

/** A failed Jira call: the status only, since the body may echo the issue's text. */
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

/** `Retry-After` in seconds, when given as a number. */
function retryAfter(res: { readonly headers?: { get(name: string): string | null } }) {
  const value = Number(res.headers?.get('Retry-After') ?? Number.NaN);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** An issue's text fields as Jira stores them, and where it is. */
export interface Issue {
  readonly id: string;
  /** `''` if Jira did not say. */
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

/** The scanned fields as plain text. */
export function issueText(issue: Issue): IssueText {
  return { summary: issue.summary, description: adfToText(issue.description) };
}

/** The issue by key or id; a 404 {@link JiraError} when there is none. */
export async function readIssue(issueKey: string): Promise<Issue> {
  const issue = await readIssueIfAny(issueKey);
  if (issue === null) throw new JiraError(`GET issue ${issueKey}`, NOT_FOUND);
  return issue;
}

/** The issue by key or id; `null` on 404 (deleted, or hidden by a security level). */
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

/** Jira's status for an edit, and the issue after it when accepted. */
export interface EditResult {
  readonly status: number;
  readonly issue: Issue | null;
}

/** Sets `fields` as the app; `notify: false` is honoured only for a project or Jira admin. */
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
  if (res.status === NO_CONTENT) return { status: res.status, issue: await readIssue(issueKey) };
  return { status: res.status, issue: toIssue((await res.json()) as IssueJson) };
}

type ProjectPermission = 'ADMINISTER_PROJECTS' | 'BROWSE_PROJECTS';

/** Whether the calling user has `permission` on the issue, asked as that user. */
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

/** Writes the findings to the issue's {@link FINDINGS_PROPERTY} property. */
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
