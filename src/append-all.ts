// SPDX-License-Identifier: Apache-2.0

/** `target.push(...items)` overflows the call stack on an array the size of a long input. */
export function appendAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) target.push(item);
}
