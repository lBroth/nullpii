// SPDX-License-Identifier: Apache-2.0

import { SESSION_PREFIX_LEN } from './types/index.js';

export function sessionPrefixOf(sessionId: string): string {
  return sessionId.replace(/-/g, '').slice(0, SESSION_PREFIX_LEN).toLowerCase();
}
