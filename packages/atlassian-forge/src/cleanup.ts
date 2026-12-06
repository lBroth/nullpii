// SPDX-License-Identifier: Apache-2.0
//
// Forgetting deleted issues: the originals above all.
//
// Only Jira's own word counts as deleted: the issue-deleted and the
// project-deleted events. A 404 alone never does: an issue hidden from the
// app by an issue security level answers 404 too, and its originals must
// stay.
//
// Jira sends no issue events for the issues of a deleted project. The app
// notes the project of each issue it scans (store.ts); when a project is
// deleted, one queued job per page of those notes queues a check of each
// issue, so no single function has to go through a large project.

import { readIssueIfAny } from './jira.js';
import { type CheckRequest, type ProjectPageRequest, queueAll } from './queue.js';
import {
  dropIndexKey,
  forgetIssue,
  indexIssue,
  indexPage,
  isIssueDeleted,
  isProjectDeleted,
  markIssueDeleted,
  markProjectDeleted,
} from './store.js';

/** Issues one page job deals with: one push of checks. */
const PAGE_SIZE = 50;
/** Jira may purge the issues of a deleted project after the event: an issue
 * still there is checked again after this long, */
const RECHECK_SECONDS = 900;
/** up to this many times (some two hours). Past that it is kept: deleting
 * the originals of an issue Jira still serves would lose them for good. */
const MAX_CHECKS = 8;

/** The part of a Jira issue event the app reads. */
export interface IssueEvent {
  readonly eventType?: string;
  readonly issue?: {
    readonly id?: string;
    readonly key?: string;
    readonly fields?: { readonly project?: { readonly id?: string } };
  };
  readonly changelog?: { readonly items?: ReadonlyArray<{ readonly field?: string }> };
}

/** Forget an issue Jira deleted. The mark comes first: a scan of the issue
 * running now cannot store its originals again after this. */
export async function onIssueDeleted(event: IssueEvent): Promise<void> {
  const issueId = event.issue?.id;
  if (issueId === undefined) {
    console.info('issue deleted: no id in the event, nothing cleared');
    return;
  }
  await markIssueDeleted(issueId);
  await forgetIssue(issueId);
  console.info(`issue ${issueId} deleted: cleared its originals and state`);
}

/** The part of a Jira project event the app reads. */
export interface ProjectEvent {
  readonly project?: { readonly id?: string | number };
}

/** Mark the project deleted and queue the first page of its issues. */
export async function onProjectDeleted(event: ProjectEvent): Promise<void> {
  const projectId = event.project?.id;
  if (projectId === undefined) {
    console.info('project deleted: no id in the event, nothing cleared');
    return;
  }
  await markProjectDeleted(String(projectId));
  await queueAll([{ forgetProject: String(projectId) }]);
  console.info(`project ${projectId} deleted: queued the clearing of its issues`);
}

/** One page: queue a check of each issue, take their notes off the project,
 * queue the next page. A run cut short is repeated whole: checks queued twice
 * do no harm. */
export async function runProjectPage({ forgetProject: projectId }: ProjectPageRequest) {
  const page = await indexPage(projectId, PAGE_SIZE);
  if (page.length === 0) {
    console.info(`project ${projectId}: all its issues are queued for clearing`);
    return;
  }
  await queueAll(page.map(([, id]) => ({ forgetIssueId: id, projectId, checks: 0 })));
  for (const [key] of page) await dropIndexKey(key);
  await queueAll([{ forgetProject: projectId }]);
  console.info(`project ${projectId}: queued ${page.length} issues to clear`);
}

/** Forgets an issue of a deleted project once Jira no longer has it. One that
 * moved to another project before is noted there; one still in the deleted
 * project is checked again later. */
export async function runCheck({ forgetIssueId: id, projectId, checks }: CheckRequest) {
  const issue = await readIssueIfAny(id);
  if (issue === null) {
    if ((await isProjectDeleted(projectId)) || (await isIssueDeleted(id))) {
      await forgetIssue(id);
      console.info(`issue ${id} of deleted project ${projectId}: cleared its originals and state`);
    } else {
      console.info(`issue ${id}: not found (404), not known deleted: kept`);
    }
    return;
  }
  if (issue.projectId !== projectId) {
    await indexIssue(issue.projectId, id);
    return;
  }
  if (checks + 1 < MAX_CHECKS) {
    await queueAll([{ forgetIssueId: id, projectId, checks: checks + 1 }], RECHECK_SECONDS);
    return;
  }
  await indexIssue(projectId, id);
  console.info(
    `issue ${id}: still in deleted project ${projectId} after ${MAX_CHECKS} checks: kept`,
  );
}
