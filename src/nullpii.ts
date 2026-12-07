// SPDX-License-Identifier: Apache-2.0

import { joinAddressParts } from './address-join.js';
import { OrtBackend } from './backend/backend.js';
import { detectBase64Pii } from './base64-detector.js';
import { dedupeOverlappingSpans } from './chunking.js';
import { NULLPII_MODEL_DIR, readEnvVar } from './config.js';
import {
  BOUNDARY_REFINE_TRIM_CHARS,
  DEFAULT_BACKEND,
  DEFAULT_BOUNDARY_REFINE,
  DEFAULT_CATEGORY_THRESHOLDS,
  DEFAULT_DECODE_THRESHOLD,
  DEFAULT_DEDUPE_IOU,
  DEFAULT_DISABLED_CATEGORIES,
  DEFAULT_MODEL_REVISION,
  DEFAULT_POST_FILTER_THRESHOLD,
  DEFAULT_RECOGNIZERS,
  DEFAULT_VARIANT,
  MAX_INPUT_CHARS,
  SEGMENT_OVERLAP_CHARS,
} from './defaults.js';
import { EngineDisposedError, ModelNotInitializedError } from './errors.js';
import { resolveNonCoordinateGeolocation } from './geo-filter.js';
import { DEFAULT_MAX_SEQUENCE_LENGTH, GlinerTokenizer } from './gliner-tokenizer.js';
import { dropModelIpv4Spans } from './ip-filter.js';
import { logf } from './log.js';
import { dropDatesInsideMachineTimestamps } from './machine-timestamps.js';
import { ModelManager } from './model-manager.js';
import { onnxCandidates } from './model-variant.js';
import { type LabelCut, type ModelPass, runModelPass } from './model-window.js';
import { normalizeForDetection, remapSpan } from './normalize.js';
import { nullpiiVersion } from './package-version.js';
import { escapePlaceholders, unescapePlaceholders } from './placeholder-escape.js';
import { dropAssistantNameSpans } from './product-names.js';
import { dropSpansInsidePublicDigests } from './public-digests.js';
import { runRecognizers } from './recognizers.js';
import { secretPassLabels, secretsSeenByFirstPass } from './secret-pass.js';
import { segmentWindows } from './segments.js';
import {
  type BackendName,
  type EnginePolicy,
  GLINER_EXTENDED_CATEGORIES,
  GLINER_MODEL_CATEGORIES,
  GLINER_ZERO_SHOT_EXTRA,
  type NullPiiConfig,
  type PiiCategory,
  type PiiSpan,
  type Recognizer,
  type RestoreOptions,
  type RestoreResult,
  type SanitizeOptions,
  type SanitizeResult,
} from './types/index.js';
import type { ScoredSpan } from './types/scored-span.js';
import { type UrlPolicy, dropCleanPublicUrlSpans, urlPolicy } from './url-filter.js';
import { resolveUuidAccountNumbers } from './uuid-filter.js';
import { PiiVault } from './vault.js';

const LOG_SCOPE = 'nullpii';

const GLINER_LABELS: readonly PiiCategory[] = [
  ...GLINER_MODEL_CATEGORIES,
  ...GLINER_ZERO_SHOT_EXTRA,
  ...GLINER_EXTENDED_CATEGORIES,
];

const DEFAULT_DISABLED: ReadonlySet<string> = new Set(DEFAULT_DISABLED_CATEGORIES);

/** The input with literal `{{` escaped (what the vault sees) and its detection-normalised form. */
interface Surfaces {
  readonly escaped: string;
  readonly normalized: string;
  readonly normToOrig: readonly number[];
}

interface Detected {
  readonly spans: PiiSpan[];
  readonly unscannedWords: number;
}

function toEscapedSpans(
  spans: ReadonlyArray<{ label: string; start: number; end: number; score: number }>,
  surfaces: Surfaces,
): PiiSpan[] {
  const { escaped, normalized, normToOrig } = surfaces;
  return spans.map((s) => {
    const [start, end] =
      normalized === escaped ? [s.start, s.end] : remapSpan(s.start, s.end, normToOrig);
    return {
      label: s.label as PiiCategory,
      start,
      end,
      score: s.score,
      text: escaped.slice(start, end),
    };
  });
}

/** One step of the engine's first start-up, as `warmup` reports it. */
export type InitProgress =
  | {
      readonly phase: 'downloading';
      readonly file: string;
      readonly received: number;
      readonly total?: number;
    }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready' };

/** Non-sensitive runtime facts for a local diagnostics endpoint. */
export interface NullPiiDiagnostics {
  /** The installed nullpii release. */
  readonly version: string;
  /** The loaded provider, or the configured choice before the model loads. */
  readonly backend: BackendName;
  /** The default pinned revision; a custom model directory has none. */
  readonly modelRevision: string | undefined;
  /** Whether every default model file is verified against its pin. */
  readonly modelFilesPinned: boolean;
}

/** The engine: `sanitize` masks (loading the model on first use), `restore` puts values back. */
export class NullPii {
  private config: NullPiiConfig;
  private promptLabels: readonly string[] = [];
  /** `null` when no secret pass runs. */
  private secretLabels: readonly string[] | null = null;
  private disabled: ReadonlySet<string> = new Set();
  /** How much of a clean URL stays readable; `null` masks every URL. */
  private urlPolicy: UrlPolicy | null = null;
  private readonly vault = new PiiVault();
  private readonly recognizers: Recognizer[] = [];
  private backend: OrtBackend | null = null;
  private tokenizer: GlinerTokenizer | null = null;
  private modelDir: string | null = null;
  private initPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly inFlight = new Set<Promise<SanitizeResult>>();

  constructor(config: NullPiiConfig = {}) {
    // Fail on an unknown variant here, not at the first sanitize().
    onnxCandidates(config.variant ?? DEFAULT_VARIANT, config.backend ?? DEFAULT_BACKEND);
    this.config = config;
    this.derivePolicy();
    if (config.recognizers === 'none') return;
    if (Array.isArray(config.recognizers)) {
      this.recognizers.push(...(config.recognizers as readonly Recognizer[]));
      return;
    }
    this.recognizers.push(...DEFAULT_RECOGNIZERS);
  }

  /** The loaded backend and model pin status, without paths or values. */
  diagnostics(): NullPiiDiagnostics {
    const customModel =
      this.config.modelDir !== undefined || readEnvVar(NULLPII_MODEL_DIR) !== undefined;
    return {
      version: nullpiiVersion(),
      backend: this.backend?.backendName ?? this.config.backend ?? DEFAULT_BACKEND,
      modelRevision: customModel ? undefined : DEFAULT_MODEL_REVISION,
      modelFilesPinned: !customModel,
    };
  }

  /** Replace the masking policy for later `sanitize()` calls; omitted keys take their defaults. */
  updatePolicy(policy: EnginePolicy): void {
    const { disabledCategories, categoryThresholds, threshold, urlAllowlist, ...rest } =
      this.config;
    this.config = { ...rest, ...policy };
    this.derivePolicy();
  }

  private derivePolicy(): void {
    const config = this.config;
    this.disabled = new Set(config.disabledCategories ?? DEFAULT_DISABLED_CATEGORIES);
    // The prompt never shrinks with the policy: the label set moves the model's scores, and
    // `secret` prompted alone flags words like `code` or `OK`. Readable labels go undecoded.
    this.promptLabels = GLINER_LABELS.filter(
      (l) => !DEFAULT_DISABLED.has(l) || !this.disabled.has(l),
    );
    this.secretLabels = secretPassLabels(GLINER_LABELS, this.promptLabels, this.disabled);
    this.urlPolicy = config.urlAllowlist === 'none' ? null : urlPolicy(config.urlAllowlist);
  }

  /** Register a custom regex-based recognizer. ML matches take priority on overlap. */
  addRecognizer(recognizer: Recognizer): this {
    this.recognizers.push(recognizer);
    return this;
  }

  /** `onProgress` is heard only by the call that starts the init. */
  private ensureInit(onProgress?: (progress: InitProgress) => void): Promise<void> {
    if (this.disposed) return Promise.reject(new EngineDisposedError());
    if (this.initPromise === null) {
      this.initPromise = this.runInit(onProgress).catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  /** Download and load the model ahead of the first `sanitize()`, reporting progress. */
  async warmup(onProgress?: (progress: InitProgress) => void): Promise<void> {
    if (this.disposed) throw new EngineDisposedError();
    await this.ensureInit(onProgress);
    onProgress?.({ phase: 'loading' });
    const { tokenizer, backend } = await this.readyModel();
    await backend.load();
    await tokenizer.load();
    onProgress?.({ phase: 'ready' });
  }

  /** Mask the PII in `text` with vault placeholders. With `strictLength`, a model window cut by
   * the encoder's subword budget throws `TextTooLongError` instead of being re-read. */
  async sanitize(
    text: string,
    sessionId?: string,
    options: SanitizeOptions = {},
  ): Promise<SanitizeResult> {
    if (this.disposed) throw new EngineDisposedError();
    const run = this.runSanitize(text, sessionId, options);
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
    }
  }

  private async runSanitize(
    text: string,
    sessionId: string | undefined,
    options: SanitizeOptions,
  ): Promise<SanitizeResult> {
    const { tokenizer, backend } = await this.readyModel();
    const escaped = escapePlaceholders(text);
    const detected =
      escaped.length > MAX_INPUT_CHARS
        ? await this.detectInSegments(escaped, tokenizer, backend)
        : await this.detect(escaped, tokenizer, backend);
    const spans = this.finalSpans(escaped, detected.spans);

    const session = sessionId ?? this.vault.createSession();
    logf(LOG_SCOPE, 'sanitize', {
      spans: spans.length,
      session: session.slice(0, 8), // log-only, not SESSION_PREFIX_LEN
      ...(options.traceId !== undefined && { traceId: options.traceId }),
    });
    const result = this.vault.sanitize(escaped, spans, session);
    return {
      ...result,
      sanitized: unescapePlaceholders(result.sanitized),
      modelUnscannedWords: detected.unscannedWords,
    };
  }

  private async detect(
    escaped: string,
    tokenizer: GlinerTokenizer,
    backend: OrtBackend,
  ): Promise<Detected> {
    const surfaces: Surfaces = { escaped, ...normalizeForDetection(escaped) };
    const ml = await this.modelSpans(surfaces, tokenizer, backend);
    const recoSpans = this.recognizerSpans(surfaces, ml.spans);
    return { spans: [...ml.spans, ...recoSpans], unscannedWords: ml.unscannedWords };
  }

  /** A value two windows see comes back twice or cut short; `finalSpans` keeps the whole one. */
  private async detectInSegments(
    escaped: string,
    tokenizer: GlinerTokenizer,
    backend: OrtBackend,
  ): Promise<Detected> {
    const windows = segmentWindows(escaped, MAX_INPUT_CHARS, SEGMENT_OVERLAP_CHARS);
    const spans: PiiSpan[] = [];
    let unscannedWords = 0;
    for (const { start, end } of windows) {
      const part = await this.detect(escaped.slice(start, end), tokenizer, backend);
      unscannedWords += part.unscannedWords;
      for (const s of part.spans) spans.push({ ...s, start: s.start + start, end: s.end + start });
    }
    logf(LOG_SCOPE, 'segmented', { chunks: windows.length, spans: spans.length });
    return { spans, unscannedWords };
  }

  private async readyModel(): Promise<{ tokenizer: GlinerTokenizer; backend: OrtBackend }> {
    await this.ensureInit();
    const tokenizer = this.tokenizer;
    const backend = this.backend;
    if (tokenizer === null || backend === null) {
      throw new ModelNotInitializedError();
    }
    return { tokenizer, backend };
  }

  private async modelSpans(
    surfaces: Surfaces,
    tokenizer: GlinerTokenizer,
    backend: OrtBackend,
  ): Promise<{ spans: PiiSpan[]; unscannedWords: number }> {
    const { normalized } = surfaces;
    const { spans: decodedRaw, unscannedWords } = await this.detectWithModel(
      normalized,
      tokenizer,
      backend,
    );
    // These relabels and drops run before any dedupe or recognizer deferral, so a recognizer
    // never defers to a span that is dropped later.
    // A place name relabelled `private_address` before dedupe merges with the model's own address.
    const geoResolved = resolveNonCoordinateGeolocation(decodedRaw, normalized);
    const shaped = dropAssistantNameSpans(
      resolveUuidAccountNumbers(dropModelIpv4Spans(geoResolved, normalized), normalized),
      normalized,
    );
    // Thresholds first: a 0.06 `private_date` guess on a MAC address once made `core:mac`
    // defer to it, then fell under the date threshold and left the address in the clear.
    const decoded = dedupeOverlappingSpans(this.applyConfiguredThresholds(shaped));
    return { spans: toEscapedSpans(decoded, surfaces), unscannedWords };
  }

  private recognizerSpans(surfaces: Surfaces, mlSpans: PiiSpan[]): PiiSpan[] {
    const { escaped, normalized } = surfaces;
    const recoSpansEscaped = runRecognizers(escaped, this.recognizers, mlSpans);
    // Patterns cannot match encoded forms (`john%40acme%2Ecom`): run on the normalised text too.
    const recoSpansNorm: PiiSpan[] =
      normalized === escaped
        ? []
        : toEscapedSpans(runRecognizers(normalized, this.recognizers, []), surfaces);
    // `recognizers: 'none'` opts out of base64 decoding too.
    const base64Spans = this.config.recognizers === 'none' ? [] : detectBase64Pii(escaped);
    return [...recoSpansEscaped, ...recoSpansNorm, ...base64Spans];
  }

  private finalSpans(escaped: string, detected: PiiSpan[]): PiiSpan[] {
    // All drops run before dedupe. `core:url` is greedy, so `https://github.com/a,AKIA…` is one
    // span: dedupe would delete the nested secret, and releasing the URL would leak the key.
    const enabled = this.applyConfiguredThresholds(
      detected.filter((s) => !this.disabled.has(s.label)),
    );
    const candidates = dropDatesInsideMachineTimestamps(
      dropSpansInsidePublicDigests(enabled, escaped),
      escaped,
    );
    const allowlisted =
      this.urlPolicy === null ? candidates : dropCleanPublicUrlSpans(candidates, this.urlPolicy);
    // Dedupe can grow a kept span, so `text` is re-derived.
    const merged = (
      dedupeOverlappingSpans(allowlisted, DEFAULT_DEDUPE_IOU, { acrossLabels: true }) as PiiSpan[]
    ).map((s) => ({ ...s, text: escaped.slice(s.start, s.end) }));
    const refineOn = this.config.boundaryRefine ?? DEFAULT_BOUNDARY_REFINE;
    return joinAddressParts(escaped, refineOn ? refineSpanBoundaries(escaped, merged) : merged);
  }

  /** Applied before NMS, so a span the thresholds would drop never suppresses another. */
  private scoreCut(): LabelCut {
    const decode = this.config.threshold ?? DEFAULT_DECODE_THRESHOLD;
    const post = this.config.threshold ?? DEFAULT_POST_FILTER_THRESHOLD;
    const perLabel: Readonly<Partial<Record<string, number>>> =
      this.config.categoryThresholds ?? DEFAULT_CATEGORY_THRESHOLDS;
    return (label) => Math.max(decode, perLabel[label] ?? post);
  }

  /** `scoreCut`, unreachable for readable labels so they cannot suppress a masked span. */
  private decodeCut(): LabelCut {
    const cut = this.scoreCut();
    const disabled = this.disabled;
    return (label) => (disabled.has(label) ? Number.POSITIVE_INFINITY : cut(label));
  }

  private applyConfiguredThresholds<T extends ScoredSpan>(spans: T[]): T[] {
    return applyThresholds(
      spans,
      this.config.threshold ?? DEFAULT_POST_FILTER_THRESHOLD,
      this.config.categoryThresholds ?? DEFAULT_CATEGORY_THRESHOLDS,
    );
  }

  private async detectWithModel(
    normalized: string,
    tokenizer: GlinerTokenizer,
    backend: OrtBackend,
  ): Promise<{ spans: ScoredSpan[]; unscannedWords: number }> {
    // Snapshot the policy: `updatePolicy` may run during the awaits below.
    const secretLabels = this.secretLabels;
    const decodeCut = this.decodeCut();
    const scoreCut = this.scoreCut();
    const base = {
      tokenizer,
      backend,
      ...(this.config.strictLength === true && {
        strictMaxLength: this.config.maxSequenceLength ?? DEFAULT_MAX_SEQUENCE_LENGTH,
      }),
    };
    const first: ModelPass = {
      ...base,
      labels: this.promptLabels,
      // The second cut keeps readable labels too, for the secret pass to check against.
      cuts: secretLabels === null ? [decodeCut] : [decodeCut, scoreCut],
    };
    const firstRun = await runModelPass(normalized, first);
    const unscannedWords = firstRun.unscanned.length;
    if (unscannedWords > 0) {
      logf(LOG_SCOPE, 'sanitize.unscanned', { words: unscannedWords, chunks: firstRun.windows });
    }
    const spans = [...(firstRun.spans[0] ?? [])];
    if (secretLabels === null) return { spans, unscannedWords };
    // The secret pass keeps only what overlaps these, so with nothing seen it is skipped.
    const seen = [
      ...(firstRun.spans[1] ?? []),
      ...firstRun.unscanned,
      ...runRecognizers(normalized, this.recognizers, []),
    ];
    if (seen.length === 0) return { spans, unscannedWords };
    const secretRun = await runModelPass(normalized, {
      ...base,
      labels: secretLabels,
      cuts: [scoreCut],
    });
    const secrets = secretsSeenByFirstPass(secretRun.spans[0] ?? [], seen);
    logf(LOG_SCOPE, 'sanitize.secret_pass', {
      chunks: secretRun.windows,
      spans: secrets.length,
      dropped: (secretRun.spans[0]?.length ?? 0) - secrets.length,
    });
    return { spans: [...spans, ...secrets], unscannedWords };
  }

  /** Put the values of `sessionId` back in place of its placeholders. */
  restore(text: string, sessionId: string, options: RestoreOptions = {}): RestoreResult {
    const r = this.vault.restore(text, sessionId, options);
    return {
      restored: unescapePlaceholders(r.restored),
      replacements: r.replacements,
      replacementsByLabel: r.replacementsByLabel,
      unknownPlaceholders: r.unknownPlaceholders,
      foreignPlaceholders: r.foreignPlaceholders,
    };
  }

  /** A new vault session id, to share one session across several `sanitize()` calls. */
  createSession(): string {
    return this.vault.createSession();
  }

  /** Forget the values of `sessionId`. */
  destroySession(sessionId: string): void {
    this.vault.destroySession(sessionId);
  }

  /** Release the ONNX session and clear the vault. New calls are refused at once; running calls
   * and any init settle first. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([...this.inFlight, this.initPromise ?? Promise.resolve()]);
    if (this.backend !== null) await this.backend.dispose();
    this.backend = null;
    this.tokenizer = null;
    this.vault.clear();
  }

  private async runInit(onProgress?: (progress: InitProgress) => void): Promise<void> {
    const manager = new ModelManager();
    const envModelDir = readEnvVar(NULLPII_MODEL_DIR);
    const variant = this.config.variant ?? DEFAULT_VARIANT;
    const backendName = this.config.backend ?? DEFAULT_BACKEND;
    let onnxFiles = onnxCandidates(variant, backendName);
    let downloaded = false;
    if (this.config.modelDir !== undefined) {
      this.modelDir = this.config.modelDir;
    } else if (envModelDir !== undefined) {
      this.modelDir = envModelDir;
    } else {
      const ensured = await manager.ensure({
        variant,
        backend: backendName,
        ...(this.config.downloadTimeoutMs !== undefined && {
          timeoutMs: this.config.downloadTimeoutMs,
        }),
        ...(onProgress !== undefined && {
          onBytes: (file, received, total) =>
            onProgress({
              phase: 'downloading',
              file,
              received,
              ...(total !== undefined && { total }),
            }),
        }),
      });
      this.modelDir = ensured.modelDir;
      onnxFiles = [ensured.onnxFile];
      downloaded = true;
    }

    this.backend = new OrtBackend(this.modelDir, {
      onnxFiles,
      // A download falls back only to the file it verified, never to another one in the cache.
      // Else CPU precision first: a model fetched for CUDA may hold only fp16, which CPU runs too.
      cpuFallbackOnnxFiles: downloaded
        ? onnxFiles
        : [...new Set([...onnxCandidates(variant, 'cpu'), ...onnxFiles])],
      executionProviders: backendToProviders(this.config.backend),
      ...(this.config.intraOpNumThreads !== undefined && {
        intraOpNumThreads: this.config.intraOpNumThreads,
      }),
      ...(this.config.interOpNumThreads !== undefined && {
        interOpNumThreads: this.config.interOpNumThreads,
      }),
      ...(this.config.runtime?.onnxRuntime !== undefined && {
        ortLoader: this.config.runtime.onnxRuntime,
      }),
    });
    this.tokenizer = new GlinerTokenizer(
      this.modelDir,
      this.config.maxSequenceLength ?? DEFAULT_MAX_SEQUENCE_LENGTH,
      this.config.runtime?.tokenizer,
    );
    logf(LOG_SCOPE, 'init', { modelDir: this.modelDir });
  }
}

/** CPU comes last so ORT runs on it the operators the accelerator lacks. */
function backendToProviders(
  backend: NullPiiConfig['backend'],
): ReadonlyArray<'cpu' | 'cuda' | 'coreml'> {
  switch (backend) {
    case 'cuda':
      return ['cuda', 'cpu'];
    case 'mps':
      return ['coreml', 'cpu'];
    case 'cpu':
    case 'auto':
    case undefined:
      return ['cpu'];
  }
}

const SECRET_LABEL = 'secret';
const WHITESPACE_TRIM_CHARS = ' \t\n\r';

/** Trim whitespace and punctuation from span edges, dropping empty spans. Secrets lose only
 * whitespace: edge punctuation (`hunter2!`) is part of the credential. */
function refineSpanBoundaries(text: string, spans: readonly PiiSpan[]): PiiSpan[] {
  const out: PiiSpan[] = [];
  for (const s of spans) {
    const trim = s.label === SECRET_LABEL ? WHITESPACE_TRIM_CHARS : BOUNDARY_REFINE_TRIM_CHARS;
    let start = s.start;
    let end = s.end;
    while (start < end && trim.includes(text[start] as string)) start += 1;
    while (end > start && trim.includes(text[end - 1] as string)) end -= 1;
    if (start >= end) continue;
    if (start === s.start && end === s.end) {
      out.push(s);
    } else {
      out.push({ ...s, start, end, text: text.slice(start, end) });
    }
  }
  return out;
}

/** A per-label threshold wins over the global one. */
function applyThresholds<T extends ScoredSpan>(
  spans: T[],
  globalThreshold: number,
  perLabel: Partial<Record<string, number>>,
): T[] {
  const noPerLabel = Object.keys(perLabel).length === 0;
  if (globalThreshold <= 0 && noPerLabel) return spans;
  return spans.filter((s) => {
    const t = perLabel[s.label] ?? globalThreshold;
    return s.score >= t;
  });
}
