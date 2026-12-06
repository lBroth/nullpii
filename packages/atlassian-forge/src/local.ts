// SPDX-License-Identifier: Apache-2.0
//
// Runs the bundle outside Forge, from the directory it is deployed as:
//   node index.js            (reads stdin, prints the scan as JSON)

import { scanText } from './engine.js';

export async function scanStdin(root: string): Promise<void> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const started = Date.now();
  const result = await scanText(root, text);
  process.stdout.write(`${JSON.stringify({ ms: Date.now() - started, ...result })}\n`);
}
