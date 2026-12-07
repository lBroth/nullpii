// SPDX-License-Identifier: Apache-2.0

// User-authored `{{` is swapped for a Private Use Area pair, which never shows up in
// natural text or model output, so it cannot collide with `{{PII_*}}` placeholders.

const PLACEHOLDER_OPEN = '{{';
export const PLACEHOLDER_SENTINEL_LEFT = '\uE000';
export const PLACEHOLDER_SENTINEL_RIGHT = '\uE001';
export const PLACEHOLDER_OPEN_ESCAPED = PLACEHOLDER_SENTINEL_LEFT + PLACEHOLDER_SENTINEL_RIGHT;

export function escapePlaceholders(text: string): string {
  return text.split(PLACEHOLDER_OPEN).join(PLACEHOLDER_OPEN_ESCAPED);
}

export function unescapePlaceholders(text: string): string {
  return text.split(PLACEHOLDER_OPEN_ESCAPED).join(PLACEHOLDER_OPEN);
}
