// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDER_OPEN_ESCAPED,
  escapePlaceholders as escapeText,
  unescapePlaceholders as unescapeText,
} from '../src/placeholder-escape.js';

describe('placeholder escape round-trip', () => {
  it.each([
    'Hello world, no placeholders here.',
    'pseudo-placeholder {{NOT_PII}} in user text',
    'Hello {{user.first_name}} from {{org.country}}',
  ])('round-trips %j unchanged', (t) => {
    expect(unescapeText(escapeText(t))).toBe(t);
  });

  it('documented limitation: literal PUA sentinel in user input collapses to `{{`', () => {
    // Accepted trade-off: any sentinel escape collides with its own sentinel
    // in the input, and private-use characters almost never occur in prompts.
    const t = `prefix${PLACEHOLDER_OPEN_ESCAPED}suffix`;
    expect(unescapeText(escapeText(t))).toBe('prefix{{suffix');
  });

  it('round-trips multiple `{{` runs', () => {
    const t = '{{a{{b{{c}}d}}e}}';
    expect(unescapeText(escapeText(t))).toBe(t);
  });

  it('round-trips empty string', () => {
    expect(unescapeText(escapeText(''))).toBe('');
  });

  it('round-trips Unicode + emoji', () => {
    const t = 'Cyrillic а emoji 🚀 multilingual テスト';
    expect(unescapeText(escapeText(t))).toBe(t);
  });
});
