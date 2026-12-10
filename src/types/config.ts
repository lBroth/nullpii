// SPDX-License-Identifier: Apache-2.0

import type { PiiCategory } from './labels.js';
import type { Recognizer } from './recognizer.js';

/** Hardware backend the model runs on; `'auto'` picks the best available. */
export type BackendName = 'cpu' | 'mps' | 'cuda' | 'auto';

/** `'fp16'` is for CUDA, where it is faster with the same measured recall. */
export type ModelVariant = 'fp32' | 'fp16' | 'auto';

/** `onnxruntime-node`, or a module with the same API such as `onnxruntime-web`. */
export type OnnxRuntimeModule = typeof import('onnxruntime-node');

/** A subword tokenizer built from the model's `tokenizer.json`. */
export interface TextTokenizer {
  /** The id of `token` in the vocabulary, or `null`/`undefined` when it has none. */
  tokenToId(token: string): number | null | undefined;
  /** The subword ids of `text`, without the sequence's special tokens. */
  encodeIds(text: string): readonly number[] | Promise<readonly number[]>;
}

/** Stand-ins for the native addons, for hosts that cannot load them (Atlassian Forge, a browser).
 * They must give the same ids and scores as the natives for results to match. */
export interface RuntimeOverrides {
  /** E.g. `() => import('onnxruntime-web')`. Default: `onnxruntime-node`. */
  readonly onnxRuntime?: () => Promise<OnnxRuntimeModule>;
  /** Builds the tokenizer from `tokenizer.json` and, if present, `tokenizer_config.json`.
   * Default: Hugging Face's `tokenizers` Node binding. */
  readonly tokenizer?: (
    tokenizerJson: string,
    tokenizerConfigJson: string | null,
  ) => TextTokenizer | Promise<TextTokenizer>;
}

/** Configuration of `NullPii`; every field is optional. */
export interface NullPiiConfig {
  /** A local model directory instead of the pinned download (air-gapped installs, tests). */
  readonly modelDir?: string;
  /** Hardware backend. `'auto'` picks the best available. */
  readonly backend?: BackendName;
  /** Default `'auto'`: fp16 on CUDA when the model has it, else fp32. */
  readonly variant?: ModelVariant;
  /** Subword tokens per model window. Default 384 (`max_len` in `gliner_config.json`). */
  readonly maxSequenceLength?: number;
  /** Throw `TextTooLongError` when a window exceeds `maxSequenceLength` instead of re-windowing.
   * Default `false`. */
  readonly strictLength?: boolean;
  /** Score cut for both the model decode (default 0.05) and the final post-filter (default 0). */
  readonly threshold?: number;
  /** Per-label post-filter cuts over `threshold`. Any object replaces
   * `DEFAULT_CATEGORY_THRESHOLDS` entirely. */
  readonly categoryThresholds?: Partial<Record<PiiCategory, number>>;
  /** Categories left unmasked, by every detector. Default `DEFAULT_DISABLED_CATEGORIES`;
   * `[]` masks every category. */
  readonly disabledCategories?: readonly PiiCategory[];
  /** `0` lets ONNX Runtime choose. */
  readonly intraOpNumThreads?: number;
  /** Default `0`; rarely useful for span NER. */
  readonly interOpNumThreads?: number;
  /** Replaces the native ONNX Runtime and tokenizer. */
  readonly runtime?: RuntimeOverrides;
  /** Timeout of the first model download, per file and per attempt. */
  readonly downloadTimeoutMs?: number;
  /** Default: the built-in pack. `'none'`: only what `addRecognizer` adds. A list replaces it. */
  readonly recognizers?: 'none' | readonly Recognizer[];
  /** Trim whitespace and punctuation from span edges. Default `true`. */
  readonly boundaryRefine?: boolean;
  /** Which clean URLs stay readable. Default `DEFAULT_URL_RELEASES`; `'none'` masks every URL. */
  readonly urlAllowlist?: 'none' | UrlAllowlistConfig;
}

/** `'host'` keeps scheme and host readable; `'mask'` switches off a built-in host. */
export type UrlRelease = 'full' | 'host' | 'mask';

/** Per-host URL policy. */
export interface UrlAllowlistConfig {
  /** Merged over the built-in policy. A key is a lower-case host or `*.domain`; the most
   * specific key wins. */
  readonly hosts?: Readonly<Record<string, UrlRelease>>;
  /** `true`: only `hosts`, without the built-in policy. Default `false`. */
  readonly replaceDefaults?: boolean;
}

/** What `NullPii.updatePolicy` can replace on a running engine. */
export type EnginePolicy = Pick<
  NullPiiConfig,
  'disabledCategories' | 'categoryThresholds' | 'threshold' | 'urlAllowlist'
>;
