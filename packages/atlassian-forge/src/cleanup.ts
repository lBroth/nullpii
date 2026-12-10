// SPDX-License-Identifier: Apache-2.0
// Forgets deleted issues. Only Jira's delete events count: a 404 alone may be an issue
// security level hiding a live issue, whose originals must stay.

import { JiraError, readIssueRefIfAny } from './jira.js';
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

/** One push of checks (queue.ts PUSH_BATCH). */
const PAGE_SIZE = 50;
/** Jira may purge a deleted project's issues later: recheck every 15 min, up to 8 checks. */
const RECHECK_SECONDS = 900;
const MAX_CHECKS = 8;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
const BUSY_WAIT_SECONDS = 60;
/** The longest delay a queued event can have. */
const MAX_DELAY_SECONDS = 900;
const MAX_WAITS = 10;
/** A query lagging behind the notes just set aside would hand them out again. */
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

/** Forgets an issue Jira deleted; marked first so a running scan cannot store originals again. */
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

interface ProjectEvent {
  readonly project?: { readonly id?: string | number };
}

/** Marks the project deleted and queues the first page of its issues. */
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

/** Scheduled: queues another pass over the issues deleted projects still hold. */
export async function recheckDeletedProjects(): Promise<void> {
  const started = await startDuePasses(({ projectId, pass }) =>
    queueAll([{ forgetProject: projectId, pass }]),
  );
  if (started === 0) return;
  console.info(`queued another check of the issues of ${started} deleted projects`);
}

/** Queues a check of each issue on one page, sets their notes aside, queues the next page. */
export async function runProjectPage({ forgetProject: projectId, pass }: ProjectPageRequest) {
  const page = await passPage(projectId, pass, PAGE_SIZE);
  if (page.length === 0) {
    console.info(`project ${projectId}: all its issues are queued for clearing`);
    return;
  }
  // A later pass checks each issue only once more.
  const checks = pass > 0 ? MAX_CHECKS - 1 : 0;
  // Queue the checks before setting notes aside: a run stopped in between must not leave notes
  // no check concludes.
  await queueAll(page.map(([, id]) => ({ forgetIssueId: id, projectId, pass, checks })));
  for (const [key, id] of page) await startCheck(key, projectId, id);
  await queueAll([{ forgetProject: projectId, pass }], NEXT_PAGE_DELAY_SECONDS);
  console.info(`project ${projectId}: queued ${page.length} issues to clear`);
}

/** Seconds to wait when Jira answered "not now" (429 or 5xx), else `null`. */
function busyWait(err: unknown): number | null {
  if (!(err instanceof JiraError)) return null;
  if (err.status !== TOO_MANY_REQUESTS && err.status < SERVER_ERROR) return null;
  return Math.min(Math.max(err.retryAfter ?? BUSY_WAIT_SECONDS, 1), MAX_DELAY_SECONDS);
}

/** Checks one issue of a deleted project: forgotten if gone, re-noted if moved, else kept. */
export async function runCheck(request: CheckRequest): Promise<void> {
  const { forgetIssueId: id, projectId } = request;
  // Id and project only: the issue may be in a project the app does not scan.
  let issue: Awaited<ReturnType<typeof readIssueRefIfAny>>;
  try {
    issue = await readIssueRefIfAny(id);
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

/** Keeps the issue of a check given up for the next pass. */
export async function giveUpCheck({ forgetIssueId: id, projectId, pass }: CheckRequest) {
  await concludeCheck(projectId, id, pass, true);
}
