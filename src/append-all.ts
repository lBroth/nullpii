// SPDX-License-Identifier: Apache-2.0

/**
 * Appends every item of `items` to `target`, one at a time.
 * `target.push(...items)` passes each item as an argument, and an array
 * of input size (a span per match of a long text) overflows the call
 * stack with `RangeError: Maximum call stack size exceeded`.
 *
 * @param target - the array to append to
 * @param items - the items to append, in order
 */
export function appendAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) target.push(item);
}
