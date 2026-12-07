// SPDX-License-Identifier: Apache-2.0
// Span decoding ported from the GLiNER library (Apache-2.0); see NOTICE.

import type { Word } from './gliner-tokenizer.js';
import { iou } from './iou.js';
import type { ScoredSpan } from './types/scored-span.js';

export type DecodedSpan = ScoredSpan;

const sigmoid = (x: number): number => {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
};

/** GLiNER logits to char spans: sigmoid, the `minScore` cut, then NMS. The cut runs first, so a
 * span the thresholds drop never suppresses another. */
export function decodeGlinerLogits(
  logits: Float32Array,
  textLength: number,
  maxWidth: number,
  numClasses: number,
  words: readonly Word[],
  labels: readonly string[],
  minScore: (label: string) => number,
): DecodedSpan[] {
  if (labels.length !== numClasses) {
    throw new Error(
      `decodeGlinerLogits: labels.length=${labels.length} != numClasses=${numClasses}`,
    );
  }

  const candidates: DecodedSpan[] = [];

  for (let startWord = 0; startWord < textLength; startWord++) {
    for (let widthOffset = 0; widthOffset < maxWidth; widthOffset++) {
      const endWord = startWord + widthOffset;
      if (endWord >= textLength) break;

      const base = (startWord * maxWidth + widthOffset) * numClasses;
      for (let classIdx = 0; classIdx < numClasses; classIdx++) {
        const lab = labels[classIdx];
        if (lab === undefined) continue;
        const logit = logits[base + classIdx] ?? Number.NEGATIVE_INFINITY;
        const score = sigmoid(logit);
        // As upstream GLiNER: a score exactly at the cut survives.
        if (score < minScore(lab)) continue;
        const startWordObj = words[startWord];
        const endWordObj = words[endWord];
        if (startWordObj === undefined || endWordObj === undefined) continue;
        candidates.push({
          label: lab,
          start: startWordObj.charStart,
          end: endWordObj.charEnd,
          score,
        });
      }
    }
  }

  return greedyNms(candidates);
}

/** As upstream GLiNER: adjacent spans (`John` + `Smith`) survive. */
const NMS_IOU_THRESHOLD = 0.4;

/** A suppressed candidate's range is merged into its keeper, so none of its characters is left
 * unmasked (the rule of `dedupeOverlappingSpans`). */
function greedyNms(spans: readonly DecodedSpan[]): DecodedSpan[] {
  if (spans.length <= 1) return [...spans];
  const sortedByScore = [...spans].sort(
    (a, b) => b.score - a.score || a.start - b.start || a.end - b.end,
  );
  const kept: DecodedSpan[] = [];
  for (const cand of sortedByScore) {
    const i = kept.findIndex((k) => iou(cand, k) >= NMS_IOU_THRESHOLD);
    const keeper = kept[i];
    if (keeper === undefined) {
      kept.push(cand);
      continue;
    }
    if (cand.start < keeper.start || cand.end > keeper.end) {
      kept[i] = {
        ...keeper,
        start: Math.min(keeper.start, cand.start),
        end: Math.max(keeper.end, cand.end),
      };
    }
  }
  return kept.sort((a, b) => a.start - b.start || a.end - b.end);
}
