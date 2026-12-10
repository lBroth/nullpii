// SPDX-License-Identifier: Apache-2.0

import debug from 'debug';

/**
 * The only fields a log line may carry. None may ever hold a fragment of the caller's input:
 * before adding one, ask whether it could, and log a count or a flag instead.
 */
export interface LogFields {
  readonly traceId?: string;
  /** A truncated prefix, never the full session id. */
  readonly session?: string;

  readonly spans?: number;
  readonly replacements?: number;
  readonly unknown?: number;
  readonly foreign?: number;
  readonly chunks?: number;
  readonly words?: number;
  readonly count?: number;
  readonly sessions?: number;
  readonly dropped?: number;
  readonly maxLen?: number;
  readonly cap?: number;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly ms?: number;
  /** Caller-given paths only, never built from input text. */
  readonly path?: string;
  /** `EACCES`, never the message, which can quote a path or input. */
  readonly errorCode?: string;
  readonly modelDir?: string;
  readonly providers?: readonly string[];
  readonly url?: string;
  readonly repo?: string;
  readonly revision?: string;
  readonly truncated?: boolean;
}

const loggerCache = new Map<string, debug.Debugger>();
function getLogger(scope: string): debug.Debugger {
  let logger = loggerCache.get(scope);
  if (logger === undefined) {
    logger = debug(scope);
    loggerCache.set(scope, logger);
  }
  return logger;
}

/** Log `event key=value …` under the `debug` scope `scope`. */
export function logf(scope: string, event: string, fields: LogFields = {}): void {
  const logger = getLogger(scope);
  if (!logger.enabled) return;
  const parts: string[] = [event];
  for (const key of Object.keys(fields) as Array<keyof LogFields>) {
    const v = fields[key];
    if (v === undefined) continue;
    parts.push(`${key}=${v}`);
  }
  logger('%s', parts.join(' '));
}
