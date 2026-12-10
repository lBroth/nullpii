// SPDX-License-Identifier: Apache-2.0

import { MODEL_FILES } from './defaults.js';
import type { BackendName, ModelVariant } from './types/index.js';

/** The ONNX files to try, best first. fp16 runs ~15% faster on CUDA with no measured recall loss
 * and gains nothing elsewhere; an explicit `'fp16'` has no fallback. */
export function onnxCandidates(variant: ModelVariant, backend: BackendName): readonly string[] {
  switch (variant) {
    case 'fp32':
      return [MODEL_FILES.fp32];
    case 'fp16':
      return [MODEL_FILES.fp16];
    case 'auto':
      return backend === 'cuda' ? [MODEL_FILES.fp16, MODEL_FILES.fp32] : [MODEL_FILES.fp32];
    default:
      throw new TypeError(`unknown model variant: ${String(variant)}`);
  }
}
