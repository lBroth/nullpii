// SPDX-License-Identifier: Apache-2.0

// Lockfile integrity digests hash public tarballs, yet the model masks pieces of each.
// The algorithm prefix is required, since bare base64 can be a real secret.
const SRI_DIGEST = /\b(?:sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]{20,}={0,2}/g;

/** Drop spans lying entirely inside a subresource-integrity digest. */
export function dropSpansInsidePublicDigests<T extends { start: number; end: number }>(
  spans: T[],
  text: string,
): T[] {
  const digests = [...text.matchAll(SRI_DIGEST)].map((m) => [m.index, m.index + m[0].length]);
  if (digests.length === 0) return spans;
  return spans.filter(
    (s) =>
      !digests.some(([a, b]) => a !== undefined && b !== undefined && s.start >= a && s.end <= b),
  );
}
