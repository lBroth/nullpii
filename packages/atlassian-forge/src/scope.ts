// SPDX-License-Identifier: Apache-2.0
// Where an issue stands for the app right now, read without its text.
import { readIssueRefIfAny } from './jira.js';
import { type Settings, readSettings, scansProject } from './settings.js';

/** The settings and the issue's current project, read together. */
export interface Scope {
  readonly settings: Settings;
  /** `null` on 404: deleted, or hidden by a security level. */
  readonly ref: { readonly id: string; readonly projectId: string } | null;
  /** Whether the settings scan the issue's current project; false when `ref` is `null`. */
  readonly scanned: boolean;
}

/** Reads the settings and the issue's current project, never its text. */
export async function readScope(issueKey: string): Promise<Scope> {
  const [settings, ref] = await Promise.all([readSettings(), readIssueRefIfAny(issueKey)]);
  return { settings, ref, scanned: ref !== null && scansProject(settings, ref.projectId) };
}
