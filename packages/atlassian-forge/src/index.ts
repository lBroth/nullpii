// SPDX-License-Identifier: Apache-2.0
//
// The app's function handlers (CommonJS once bundled, as Forge requires).

import { scanText } from './engine.js';
import { scanStdin } from './local.js';

/** The directory the bundle runs from: the app's deployed files sit beside it. */
const ROOT = __dirname;

export const scan = (text: string) => scanText(ROOT, text);

if (require.main === module) {
  scanStdin(ROOT).catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
