// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import type { InferenceSession, Tensor as TensorType } from 'onnxruntime-node';
import { MODEL_FILES } from '../defaults.js';
import { ModelNotFoundError, OrtNotInstalledError } from '../errors.js';
import { logf } from '../log.js';
import { fileExists } from '../paths.js';
import type { InferenceInputs, InferenceOutputs } from '../types/index.js';

const LOG_SCOPE = 'nullpii:backend';

const DIMS_SCALAR_1_1: readonly number[] = [1, 1];

type ExecutionProvider = NonNullable<InferenceSession.SessionOptions['executionProviders']>[number];

const CPU_PROVIDER = 'cpu';

/** `code` of the warning emitted when an accelerator fails and the CPU takes over. */
export const BACKEND_FALLBACK_WARNING = 'NULLPII_BACKEND_FALLBACK';

export interface BackendOptions {
  /** Best first; the first that exists loads. Default: `['model.onnx']`. */
  readonly onnxFiles?: readonly string[];
  /** Files for the CPU fallback after an accelerator fails. Default: `onnxFiles`. */
  readonly cpuFallbackOnnxFiles?: readonly string[];
  readonly executionProviders?: ReadonlyArray<ExecutionProvider>;
  /** `0` lets ORT choose. */
  readonly intraOpNumThreads?: number;
  /** `0` lets ORT choose. */
  readonly interOpNumThreads?: number;
  readonly ortLoader?: () => Promise<typeof import('onnxruntime-node')>;
}

/** GLiNER ONNX backend. `onnxruntime-node` is an optional peer, imported on first use so
 * recognizer-only callers never load it. */
export class OrtBackend {
  private sessionLoad: Promise<InferenceSession> | null = null;
  private TensorCtor: typeof TensorType | null = null;
  private loadedBackend: 'cpu' | 'cuda' | 'mps' | undefined;

  /** The provider the session loaded on, CPU fallback included. */
  get backendName(): 'cpu' | 'cuda' | 'mps' | undefined {
    return this.loadedBackend;
  }

  constructor(
    private readonly modelDir: string,
    private readonly options: BackendOptions = {},
  ) {}

  /** A failed load is forgotten, so the next call retries instead of replaying the error. */
  private ensureSession(): Promise<InferenceSession> {
    if (this.sessionLoad === null) {
      this.sessionLoad = this.loadSession().catch((err: unknown) => {
        this.sessionLoad = null;
        throw err;
      });
    }
    return this.sessionLoad;
  }

  /** Load the session now rather than on the first `infer()`. */
  async load(): Promise<void> {
    await this.ensureSession();
  }

  /** ORT fails the whole session when a provider's library is missing (CUDA, cuDNN), so listing
   * `cpu` after it is no fallback: retry on the CPU alone, with a warning. */
  private async loadSession(): Promise<InferenceSession> {
    const files = this.options.onnxFiles ?? [MODEL_FILES.fp32];
    const onnxPath = await this.firstExistingOnnx(files);
    const ort = await (this.options.ortLoader ?? loadOrt)();
    this.TensorCtor = ort.Tensor;
    const providers = this.options.executionProviders ?? [CPU_PROVIDER];
    try {
      const session = await this.createSession(ort, onnxPath, providers);
      this.loadedBackend = backendOfProviders(providers);
      return session;
    } catch (err) {
      const accelerators = providers.filter((p) => providerName(p) !== CPU_PROVIDER);
      if (accelerators.length === 0) throw err;
      const cpuPath = await this.firstExistingOnnx(this.options.cpuFallbackOnnxFiles ?? files);
      process.emitWarning(
        `nullpii: the ${accelerators.map(providerName).join('/')} execution provider failed to load, so the model runs on the CPU: ${errorMessage(err)}`,
        { code: BACKEND_FALLBACK_WARNING },
      );
      const session = await this.createSession(ort, cpuPath, [CPU_PROVIDER]);
      this.loadedBackend = 'cpu';
      return session;
    }
  }

  private createSession(
    ort: typeof import('onnxruntime-node'),
    onnxPath: string,
    providers: ReadonlyArray<ExecutionProvider>,
  ): Promise<InferenceSession> {
    logf(LOG_SCOPE, 'session.load', { path: onnxPath, providers: providers.map(providerName) });
    const sessionOptions: InferenceSession.SessionOptions = {
      executionProviders: [...providers],
      graphOptimizationLevel: 'all',
    };
    if (this.options.intraOpNumThreads !== undefined && this.options.intraOpNumThreads > 0) {
      sessionOptions.intraOpNumThreads = this.options.intraOpNumThreads;
    }
    if (this.options.interOpNumThreads !== undefined && this.options.interOpNumThreads > 0) {
      sessionOptions.interOpNumThreads = this.options.interOpNumThreads;
    }
    return ort.InferenceSession.create(onnxPath, sessionOptions);
  }

  private async firstExistingOnnx(files: readonly string[]): Promise<string> {
    for (const f of files) {
      const path = join(this.modelDir, f);
      if (await fileExists(path)) return path;
    }
    throw new ModelNotFoundError(files.map((f) => join(this.modelDir, f)).join(' or '));
  }

  async infer(inputs: InferenceInputs): Promise<InferenceOutputs> {
    const session = await this.ensureSession();
    const Tensor = this.TensorCtor;
    if (Tensor === null) throw new OrtNotInstalledError();
    const seqLen = inputs.inputIds.length;
    const tDims: readonly number[] = [1, seqLen];
    // Fresh buffers per call: a pooled one would be clobbered by concurrent `infer()` calls.
    const textLengthsBuf = new BigInt64Array([BigInt(inputs.textLength)]);
    const boolBuf = new Uint8Array(inputs.spanMask.length);
    fillBoolBuf(boolBuf, inputs.spanMask);
    const feeds: Record<string, TensorType> = {
      input_ids: new Tensor('int64', inputs.inputIds, tDims),
      attention_mask: new Tensor('int64', inputs.attentionMask, tDims),
      words_mask: new Tensor('int64', inputs.wordsMask, tDims),
      text_lengths: new Tensor('int64', textLengthsBuf, DIMS_SCALAR_1_1),
      span_idx: new Tensor('int64', inputs.spanIdx, [1, inputs.numSpans, 2]),
      span_mask: new Tensor('bool', boolBuf, [1, inputs.numSpans]),
    };
    const out = await session.run(feeds);
    const outName = session.outputNames[0];
    if (outName === undefined) throw new Error('backend: model has no outputs');
    const tensor = out[outName];
    if (tensor === undefined) throw new Error(`backend: missing tensor '${outName}'`);
    const flat =
      tensor.data instanceof Float32Array
        ? tensor.data
        : Float32Array.from(tensor.data as ArrayLike<number>);
    const dims = tensor.dims as readonly number[];
    let maxWidth = inputs.numSpans / Math.max(1, inputs.textLength);
    let numClasses = flat.length / Math.max(1, inputs.numSpans);
    if (dims.length === 4) {
      maxWidth = Number(dims[2] ?? maxWidth);
      numClasses = Number(dims[3] ?? numClasses);
    } else if (dims.length === 3) {
      maxWidth = Number(dims[1] ?? maxWidth);
      numClasses = Number(dims[2] ?? numClasses);
    }
    return { logits: flat, textLength: inputs.textLength, maxWidth, numClasses };
  }

  async dispose(): Promise<void> {
    const load = this.sessionLoad;
    if (load === null) return;
    this.sessionLoad = null;
    this.TensorCtor = null;
    this.loadedBackend = undefined;
    // A failed load's error already reached the call that started it.
    const session = await load.catch(() => null);
    if (session === null) return;
    logf(LOG_SCOPE, 'session.release');
    await session.release();
  }
}

function providerName(provider: ExecutionProvider): string {
  return typeof provider === 'string' ? provider : provider.name;
}

function backendOfProviders(providers: readonly ExecutionProvider[]): 'cpu' | 'cuda' | 'mps' {
  const names = providers.map(providerName);
  if (names.includes('cuda')) return 'cuda';
  if (names.includes('coreml')) return 'mps';
  return 'cpu';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function loadOrt(): Promise<typeof import('onnxruntime-node')> {
  try {
    return await import('onnxruntime-node');
  } catch (err) {
    throw new OrtNotInstalledError({ cause: err });
  }
}

function fillBoolBuf(dst: Uint8Array, src: BigInt64Array): void {
  for (let i = 0; i < src.length; i++) {
    dst[i] = src[i] === 1n ? 1 : 0;
  }
}
