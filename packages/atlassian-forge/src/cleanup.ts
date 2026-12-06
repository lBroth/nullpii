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
// issue, so no single function has to go through a large project. A check
// concludes: the issue is forgotten (Jira no longer has it), noted under the
// project it moved to, or kept on the deleted project's notes, which are
// gone through again every few hours while the project's mark lasts.

import { JiraError, readIssueIfAny } from './jira.js';
import { type CheckRequest, type ProjectPageRequest, queueAll } from './queue.js';
import {
  concludeCheck,
  forgetIssue,
  indexIssue,
  isIssueDeleted,
  isProjectDeleted,
  markIssueDeleted,
  markProjectDeleted,
  passPage,
  startCheck,
  startDuePasses,
} from './store.js';

/** Issues one page job deals with: one push of checks. */
const PAGE_SIZE = 50;
/** Jira may purge the issues of a deleted project after the event: an issue
 * still there is checked again after this long, */
const RECHECK_SECONDS = 900;
/** up to this many times (some two hours); then it waits for the next pass
 * over the project's notes (store.ts, RECHECK_EVERY_MS). */
const MAX_CHECKS = 8;
/** Jira statuses that say "not now": rate limited, or a server error. */
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
/** The wait before a check Jira answered "not now", when it gave no
 * `Retry-After`; and the longest a queued event can wait. */
const BUSY_WAIT_SECONDS = 60;
const MAX_DELAY_SECONDS = 900;
/** Waits one check takes before it is left to the next pass. */
const MAX_WAITS = 10;
/** Before the next page: a query lagging behind the notes just set aside
 * would hand them out again. */
const NEXT_PAGE_DELAY_SECONDS = 5;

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
  await queueAll([{ forgetProject: String(projectId), pass: 0 }]);
  console.info(`project ${projectId} deleted: queued the clearing of its issues`);
}

/** The scheduled pass: the issues deleted projects still hold, checked again
 * once each, while their marks last. */
export async function recheckDeletedProjects(): Promise<void> {
  const started = await startDuePasses(({ projectId, pass }) =>
    queueAll([{ forgetProject: projectId, pass }]),
  );
  if (started === 0) return;
  console.info(`queued another check of the issues of ${started} deleted projects`);
}

/** One page: queue a check of each issue, move their notes aside while the
 * checks run, queue the next page. A run cut short is repeated whole: checks
 * queued twice do no harm. */
export async function runProjectPage({ forgetProject: projectId, pass }: ProjectPageRequest) {
  const page = await passPage(projectId, pass, PAGE_SIZE);
  if (page.length === 0) {
    console.info(`project ${projectId}: all its issues are queued for clearing`);
    return;
  }
  // A pass after the first checks each issue once more.
  const checks = pass > 0 ? MAX_CHECKS - 1 : 0;
  await queueAll(page.map(([, id]) => ({ forgetIssueId: id, projectId, pass, checks })));
  for (const [key, id] of page) await startCheck(key, projectId, id);
  await queueAll([{ forgetProject: projectId, pass }], NEXT_PAGE_DELAY_SECONDS);
  console.info(`project ${projectId}: queued ${page.length} issues to clear`);
}

/** How long to wait before asking Jira again, when it answered "not now". */
function busyWait(err: unknown): number | null {
  if (!(err instanceof JiraError)) return null;
  if (err.status !== TOO_MANY_REQUESTS && err.status < SERVER_ERROR) return null;
  return Math.min(Math.max(err.retryAfter ?? BUSY_WAIT_SECONDS, 1), MAX_DELAY_SECONDS);
}

/** Forgets an issue of a deleted project once Jira no longer has it. One that
 * moved to another project before is noted there; one still in the deleted
 * project is checked again later. Jira answering "not now" (rate limits,
 * server errors) only delays the check, while the project's mark lasts. */
export async function runCheck(request: CheckRequest): Promise<void> {
  const { forgetIssueId: id, projectId } = request;
  let issue: Awaited<ReturnType<typeof readIssueIfAny>>;
  try {
    issue = await readIssueIfAny(id);
  } catch (err) {
    const wait = busyWait(err);
    if (wait === null) throw err;
    await waitOrKeep(request, wait, (err as JiraError).status);
    return;
  }
  if (issue === null) {
    if ((await isProjectDeleted(projectId)) || (await isIssueDeleted(id))) {
      await forgetIssue(id);
      console.info(`issue ${id} of deleted project ${projectId}: cleared its originals and state`);
    } else {
      await concludeCheck(projectId, id, request.pass, false);
      console.info(`issue ${id}: not found (404), not known deleted: kept`);
    }
    return;
  }
  if (issue.projectId !== projectId) {
    await indexIssue(issue.projectId, id);
    await concludeCheck(projectId, id, request.pass, false);
    return;
  }
  await stillThere(request);
}

/** A check Jira answered "not now": queued again after `wait` seconds, or,
 * after {@link MAX_WAITS} waits or once the project's mark is gone, the issue
 * kept (for the next pass, while the mark lasts). */
async function waitOrKeep(request: CheckRequest, wait: number, status: number) {
  const { forgetIssueId: id, projectId } = request;
  const waits = request.waits ?? 0;
  if (waits >= MAX_WAITS || !(await isProjectDeleted(projectId))) {
    await concludeCheck(projectId, id, request.pass, true);
    console.info(`issue ${id}: check of deleted project ${projectId} ended (${status}): kept`);
    return;
  }
  await queueAll([{ ...request, waits: waits + 1 }], wait);
  console.info(`issue ${id}: check of deleted project ${projectId} waits ${wait} s (${status})`);
}

/** An issue Jira still has in the deleted project. */
async function stillThere(request: CheckRequest) {
  const { forgetIssueId: id, projectId, checks } = request;
  if (checks + 1 < MAX_CHECKS && (await isProjectDeleted(projectId))) {
    await queueAll([{ ...request, checks: checks + 1 }], RECHECK_SECONDS);
    return;
  }
  await concludeCheck(projectId, id, request.pass, true);
  console.info(
    `issue ${id}: still in deleted project ${projectId} after ${checks + 1} checks: kept`,
  );
}

/** A check given up: the issue goes back on the project's notes, for the
 * next pass. */
export async function giveUpCheck({ forgetIssueId: id, projectId, pass }: CheckRequest) {
  await concludeCheck(projectId, id, pass, true);
}
