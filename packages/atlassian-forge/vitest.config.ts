// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { nullpii: fileURLToPath(new URL('../../src/index.ts', import.meta.url)) },
  },
  test: { include: ['test/**/*.test.ts'] },
});
