// SPDX-License-Identifier: Apache-2.0
// The app's one queue: issue scans, and the pages and checks of deleted projects.

import { Queue } from '@forge/events';

const queue = new Queue({ key: 'nullpii-scan' });

/** The text is read when the scan runs; the id lets a scan clear an issue deleted meanwhile. */
interface ScanRequest {
  readonly issueKey: string;
  readonly issueId?: string;
}

/** One page of the issues the app noted in a deleted project. */
export type ProjectPageRequest = {
  readonly forgetProject: string;
  /** 0 on the deletion, then one more per recheck of what the pass before kept. */
  readonly pass: number;
};

/** A check of one issue of a deleted project. */
export type CheckRequest = {
  readonly forgetIssueId: string;
  readonly projectId: string;
  /** The pass that queued the check. */
  readonly pass: number;
  /** Times Jira answered "not now" (429, 5xx). */
  readonly waits?: number;
  /** Checks that found the issue still in the deleted project. */
  readonly checks: number;
};

/** Any event on the app's queue. */
export type QueueBody = ScanRequest | ProjectPageRequest | CheckRequest;

/** The most events one push takes. */
const PUSH_BATCH = 50;
/** Thousands of checks at once would hit Jira's rate limits. */
const CHECK_CONCURRENCY = { key: 'nullpii-check', limit: 5 } as const;

/** Queues a scan, one at a time per issue; the scan lock guards whatever the queue does. */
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
