// SPDX-License-Identifier: Apache-2.0

// A logger's line-head timestamp dates the record, not a person, and an agent reading a log needs
// it. Narrow on purpose: a timestamp in prose can be personal data, so a log level must follow.
const LOG_LINE_TIMESTAMP =
  /^[ \t]*\[?(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?| \d{2}:\d{2}:\d{2}(?:[.,]\d+)?)(?:Z|[+-]\d{2}:?\d{2})?)\]?(?=[^\n]{0,24}?\b(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL)\b)/gm;

const DATE_LABEL = 'private_date';

/** Drop `private_date` spans lying entirely inside a log-line timestamp. */
export function dropDatesInsideMachineTimestamps<
  T extends { label: string; start: number; end: number },
>(spans: T[], text: string): T[] {
  const stamps = [...text.matchAll(LOG_LINE_TIMESTAMP)].map((m) => {
    const stamp = m[1] ?? '';
    const start = m.index + m[0].length - stamp.length;
    return [start, start + stamp.length];
  });
  if (stamps.length === 0) return spans;
  return spans.filter(
    (s) =>
      s.label !== DATE_LABEL ||
      !stamps.some(([a, b]) => a !== undefined && b !== undefined && s.start >= a && s.end <= b),
  );
}
