// SPDX-License-Identifier: Apache-2.0

import type { PiiCategory } from './labels.js';
import type { Recognizer } from './recognizer.js';

/** Hardware/runtime backends the library can dispatch to. */
export type BackendName = 'cpu' | 'mps' | 'cuda' | 'auto';

/** ONNX precision. `'fp16'` is for the CUDA backend, where it is faster
 * with the same measured recall. `'auto'` picks fp16 on CUDA when the model
 * ships it, and fp32 everywhere else. */
export type ModelVariant = 'fp32' | 'fp16' | 'auto';

/** The ONNX Runtime module nullpii runs the model with: `onnxruntime-node`, or a
 * module with the same API such as `onnxruntime-web`. */
export type OnnxRuntimeModule = typeof import('onnxruntime-node');

/** A subword tokenizer built from the model's `tokenizer.json`. */
export interface TextTokenizer {
  /** The id of `token` in the vocabulary, or `null`/`undefined` when it has none. */
  tokenToId(token: string): number | null | undefined;
  /** The subword ids of `text`, without the sequence's special tokens. */
  encodeIds(text: string): readonly number[] | Promise<readonly number[]>;
}

/** Replacements for the two native pieces nullpii loads, for hosts that cannot
 * load a native addon (Atlassian Forge, a browser bundle). Each one must give
 * the same ids and scores as the native default for the results to match. */
export interface RuntimeOverrides {
  /** Loads the ONNX Runtime module, e.g. `() => import('onnxruntime-web')`.
   * Default: `onnxruntime-node`. */
  readonly onnxRuntime?: () => Promise<OnnxRuntimeModule>;
  /** Builds the tokenizer from the text of the model's `tokenizer.json` and,
   * when the model has one, `tokenizer_config.json`. Default: Hugging Face's
   * `tokenizers` Node binding. */
  readonly tokenizer?: (
    tokenizerJson: string,
    tokenizerConfigJson: string | null,
  ) => TextTokenizer | Promise<TextTokenizer>;
}

/** User-facing configuration for the public `nullpii` API. Every field optional. */
export interface NullPiiConfig {
  /** Local directory holding the fetched model artifacts (`model.onnx`,
   * `tokenizer.json`, `gliner_config.json`, `tokenizer_config.json`).
   * Override only for tests / air-gapped installs / a fork that mirrors
   * the layout verbatim. The default repo + revision are hardcoded. */
  readonly modelDir?: string;
  /** Hardware backend. `'auto'` picks the best available. */
  readonly backend?: BackendName;
  /** ONNX precision. Default `'auto'`: `model_fp16.onnx` with
   * `backend: 'cuda'` when the model directory or revision has it, else
   * `model.onnx`. `'fp16'` requires `model_fp16.onnx`; `'fp32'` always loads
   * `model.onnx`. */
  readonly variant?: ModelVariant;
  /** Cap on subword tokens fed to the GLiNER encoder per window. Default
   * 384 (matches `gliner_config.json:max_len`). A window longer than this
   * is cut and the next window resumes at the first word that was cut, so
   * every word still reaches the model. */
  readonly maxSequenceLength?: number;
  /** Throw `TextTooLongError` whenever a window exceeds
   * `maxSequenceLength`, instead of re-windowing. Default: `false`. */
  readonly strictLength?: boolean;
  /** Global confidence threshold; spans below are dropped.
   *
   * Two pipeline stages consume this value:
   *
   *  1. **Decode** (`gliner-decoder`): filters raw GLiNER logits before
   *     they reach the recognizer merge. Unset → `DEFAULT_DECODE_THRESHOLD`
   *     (= 0.05): recall-first, because a missed character leaks.
   *  2. **Post-filter** (`applyThresholds`): final pass over the merged
   *     ML + recognizer span set. Unset → `DEFAULT_POST_FILTER_THRESHOLD`
   *     (= 0), i.e. trust decode + recognizer confidences without an
   *     extra global cull. High-confidence recognizers (≥ 0.9) survive.
   *
   * Setting this field applies the same value to BOTH stages — usually
   * what callers mean. For finer control, leave it alone and tune
   * `categoryThresholds`. */
  readonly threshold?: number;
  /** Per-category confidence thresholds applied in the post-filter
   * stage. When set for a label, takes priority over the global
   * `threshold` (and the post-filter default) for that label. Unset →
   * `DEFAULT_CATEGORY_THRESHOLDS` (IP and MAC at 0.5, date 0.125, email 0.075);
   * passing any object replaces those defaults entirely. */
  readonly categoryThresholds?: Partial<Record<PiiCategory, number>>;
  /** Categories to leave unmasked. Their spans are dropped from every
   * detector, recognizers included. One the default prompts stays in the
   * model's prompt, since the label set moves the model's scores, but is
   * never decoded; the others are not prompted. When this list leaves
   * readable a category the default prompts and `secret` is masked, the
   * model reads the text a second time for secrets, prompted with the
   * masked categories alone, and its secrets are masked where the first
   * read found something, a recognizer matched, or the first read could
   * not read (`secret-pass.ts`); with none of these, no second read: a
   * credential the default's prompt files under a readable category (a
   * token in a URL, a key the model calls an account number) stays
   * masked. Default:
   * `DEFAULT_DISABLED_CATEGORIES` (companies, jobs, honorifics, demographic
   * and sensitive attributes, dates): what an agent needs readable and
   * identifies no one on its own. `[]` masks every category. */
  readonly disabledCategories?: readonly PiiCategory[];
  /** Number of intra-op threads for the ONNX Runtime session. `0` = ORT
   * default (typically physical core count). */
  readonly intraOpNumThreads?: number;
  /** Number of inter-op threads. Rarely useful for span NER; default `0`. */
  readonly interOpNumThreads?: number;
  /** Replace the native ONNX Runtime and tokenizer (see {@link RuntimeOverrides}). */
  readonly runtime?: RuntimeOverrides;
  /** Timeout for first-time model download. */
  readonly downloadTimeoutMs?: number;
  /** Recognizer set to register at construction.
   * - omitted → built-in `DEFAULT_RECOGNIZERS` (URL, email, AWS / GitHub /
   *   Stripe / OpenAI / Anthropic keys, IBAN, SSN, …)
   * - `'none'` → no built-in recognizers; only what you add via `np.addRecognizer(...)`
   * - `Recognizer[]` → exact list, replaces defaults */
  readonly recognizers?: 'none' | readonly Recognizer[];
  /** Trim whitespace + common punctuation from span edges as a final
   * post-pass. Default: `true`. */
  readonly boundaryRefine?: boolean;
  /** Which URLs stay readable. A URL is released only when it holds no
   * credentials, no second URL and no other PII span. Default: the
   * built-in policy (`DEFAULT_URL_RELEASES`): URLs on code hosts such
   * as github.com, package registries, reference sites and this
   * machine's loopback addresses stay readable whole. Pass `'none'` to
   * mask every URL, or a
   * {@link UrlAllowlistConfig} to change hosts. */
  readonly urlAllowlist?: 'none' | UrlAllowlistConfig;
}

/** How much of a URL on a listed host stays readable:
 * - `'full'`: the whole URL;
 * - `'host'`: the scheme and host; the path, query and fragment are masked;
 * - `'mask'`: nothing (use it to switch off a built-in host). */
export type UrlRelease = 'full' | 'host' | 'mask';

/** Per-host URL policy. */
export interface UrlAllowlistConfig {
  /** Host → release, merged over the built-in policy. A key is a
   * lowercase host (`docs.python.org`), or `*.` and a domain for the
   * domain and every subdomain (`*.github.com`). The most specific key
   * wins: an exact host, then the nearest wildcard. */
  readonly hosts?: Readonly<Record<string, UrlRelease>>;
  /** `true`: use only `hosts`, without the built-in policy. Default `false`. */
  readonly replaceDefaults?: boolean;
}

/** The settings of `NullPiiConfig` a running engine can replace
 * (`NullPii.updatePolicy`): what is masked, not how the model runs. */
export type EnginePolicy = Pick<
  NullPiiConfig,
  'disabledCategories' | 'categoryThresholds' | 'threshold' | 'urlAllowlist'
>;
