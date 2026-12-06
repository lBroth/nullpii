// SPDX-License-Identifier: Apache-2.0
//
// The Jira calls the app makes, as the app: read an issue's text fields, read
// and write the findings property.

import { asApp, route } from '@forge/api';
import { type AdfNode, adfToText } from './adf.js';
import { FINDINGS_PROPERTY, type IssueFindings, type ScannedField } from './findings.js';

export type IssueText = Readonly<Record<ScannedField, string>>;

export async function readIssueText(issueKey: string): Promise<IssueText> {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,description`,
  );
  if (!res.ok) throw new Error(`Jira GET issue ${issueKey}: ${res.status}`);
  const issue = (await res.json()) as {
    fields: { summary?: string | null; description?: AdfNode | null };
  };
  return {
    summary: issue.fields.summary ?? '',
    description: adfToText(issue.fields.description),
  };
}

export async function readFindings(issueKey: string): Promise<IssueFindings | null> {
  const res = await asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/${FINDINGS_PROPERTY}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Jira GET property of ${issueKey}: ${res.status}`);
  return ((await res.json()) as { value: IssueFindings }).value;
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
  if (!res.ok) throw new Error(`Jira PUT property of ${issueKey}: ${res.status}`);
}
