// SPDX-License-Identifier: Apache-2.0

/** `invoke` wraps the value in `{ body }` only for calls that ask for metadata. */
export function bodyOf<T extends object>(response: T | { body: T }): T {
  return 'body' in response ? response.body : response;
}

/** What a failed call says. */
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
