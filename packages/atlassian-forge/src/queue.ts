// SPDX-License-Identifier: Apache-2.0
//
// The app's one queue and what goes on it: scans of an issue, checks of the
// issues of a deleted project, and the pages of such a project's issues.

import { Queue } from '@forge/events';

const queue = new Queue({ key: 'nullpii-scan' });

/** A scan: the issue only, its text is read when the scan runs. The id, when
 * known, lets a scan of an issue Jira deleted meanwhile clear what the app
 * kept about it. */
export interface ScanRequest {
  readonly issueKey: string;
  readonly issueId?: string;
}

/** One page of the issues the app noted in a deleted project. */
export type ProjectPageRequest = {
  readonly forgetProject: string;
  /** The pass over the project's issues: 0 on the deletion, then one more
   * every few hours over what the pass before kept. */
  readonly pass: number;
};

/** A check of one issue of a deleted project. */
export type CheckRequest = {
  readonly forgetIssueId: string;
  readonly projectId: string;
  /** The pass that queued the check. */
  readonly pass: number;
  /** Times Jira answered the check "not now" so far. */
  readonly waits?: number;
  /** Checks made so far that found the issue still in the deleted project. */
  readonly checks: number;
};

export type QueueBody = ScanRequest | ProjectPageRequest | CheckRequest;

/** The most events one push takes. */
export const PUSH_BATCH = 50;
/** Checks of deleted projects' issues running at once: thousands queued in
 * minutes would hit Jira's rate limits. */
const CHECK_CONCURRENCY = { key: 'nullpii-check', limit: 5 } as const;

/** Queues a scan of the issue. The queue runs one scan of an issue at a time
 * (its concurrency key); the scan lock holds whatever the queue does. */
export async function queueScan(
  issueKey: string,
  issueId?: string,
  delayInSeconds = 0,
): Promise<void> {
  await queue.push({
    body: { issueKey, ...(issueId === undefined ? {} : { issueId }) } satisfies ScanRequest,
    concurrency: { key: `nullpii-scan-${issueKey}`, limit: 1 },
    ...(delayInSeconds > 0 ? { delayInSeconds } : {}),
  });
}

/** Queues `bodies`, at most {@link PUSH_BATCH} a push. */
export async function queueAll(
  bodies: readonly (ProjectPageRequest | CheckRequest)[],
  delayInSeconds = 0,
): Promise<void> {
  for (let i = 0; i < bodies.length; i += PUSH_BATCH) {
    await queue.push(
      bodies.slice(i, i + PUSH_BATCH).map((body) => ({
        body,
        ...('forgetIssueId' in body ? { concurrency: CHECK_CONCURRENCY } : {}),
        ...(delayInSeconds > 0 ? { delayInSeconds } : {}),
      })),
    );
  }
}
