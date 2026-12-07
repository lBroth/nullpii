// SPDX-License-Identifier: Apache-2.0

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { XDG_CACHE_HOME, readEnvVar } from './config.js';
import {
  CACHE_DIR_NAME,
  CACHE_MODELS_SUBDIR,
  DEFAULT_BACKEND,
  DEFAULT_MODEL_REPO,
  DEFAULT_MODEL_REVISION,
  DEFAULT_MODEL_SHA256,
  DEFAULT_VARIANT,
} from './defaults.js';
import { InvalidConfigError, InvalidPathError } from './errors.js';
import { ensureFile, isCachedFile } from './hf-hub.js';
import { logf } from './log.js';
import { onnxCandidates } from './model-variant.js';
import { resolveSafePath } from './paths.js';
import { type BackendName, MODEL_DOWNLOAD_TIMEOUT_MS, type ModelVariant } from './types/index.js';

const LOG_SCOPE = 'nullpii:model-manager';

/** Files every model directory needs besides its ONNX graph. */
export const SHARED_FILES: readonly string[] = [
  'tokenizer.json',
  'gliner_config.json',
  'tokenizer_config.json',
];

/** A model repository on the Hugging Face Hub at one revision. */
export interface ModelRef {
  /** Hugging Face `<org>/<repo>`. */
  readonly repo: string;
  /** A commit SHA; a branch only for development. */
  readonly revision: string;
  /** When given, every fetched file must be listed and match. */
  readonly sha256?: Readonly<Record<string, string>>;
}

export const DEFAULT_MODEL: ModelRef = {
  repo: DEFAULT_MODEL_REPO,
  revision: DEFAULT_MODEL_REVISION,
  sha256: DEFAULT_MODEL_SHA256,
};

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `undefined` when `model` pins nothing; a model that pins must pin every file it fetches. */
function expectedSha(model: ModelRef, file: string): string | undefined {
  if (model.sha256 === undefined) return undefined;
  const sha = model.sha256[file];
  if (sha === undefined) {
    throw new InvalidConfigError(`${model.repo}@${model.revision} pins no SHA-256 for ${file}`);
  }
  if (!SHA256_HEX.test(sha)) {
    throw new InvalidConfigError(
      `${model.repo}@${model.revision} pins ${file} to a SHA-256 that is not 64 lower-case hex digits`,
    );
  }
  return sha;
}

/** With pins, a variant they leave out (`fp16`) falls back to one they cover. */
function pinnedCandidates(model: ModelRef, candidates: readonly string[]): readonly string[] {
  const pins = model.sha256;
  if (pins === undefined) return candidates;
  const pinned = candidates.filter((f) => pins[f] !== undefined);
  if (pinned.length === 0) {
    throw new InvalidConfigError(
      `${model.repo}@${model.revision} pins none of ${candidates.join(', ')}`,
    );
  }
  return pinned;
}

/** `$XDG_CACHE_HOME/nullpii/models/`, else `~/.cache/nullpii/models/`. */
export function defaultCacheDir(): string {
  const root = readEnvVar(XDG_CACHE_HOME) ?? join(homedir(), '.cache');
  return join(root, CACHE_DIR_NAME, CACHE_MODELS_SUBDIR);
}

/** Options of `ModelManager.ensure`. */
export interface EnsureOptions {
  /** ONNX precision to fetch. Default `'auto'`. */
  readonly variant?: ModelVariant;
  /** The backend the model will run on; `'auto'` precision depends on it. */
  readonly backend?: BackendName;
  /** Per-file download timeout. Default `MODEL_DOWNLOAD_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Default: the pinned `DEFAULT_MODEL`. */
  readonly model?: ModelRef;
  /** Fraction of the files done, 0 to 1. */
  readonly onProgress?: (progress: number) => void;
  /** Bytes received so far of the file being downloaded, with its name. */
  readonly onBytes?: (file: string, received: number, total: number | undefined) => void;
}

const HF_REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Branches may contain `/` (`refs/pr/1`). */
const HF_REVISION = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** The model cache, laid out as `<root>/<repo>/<revision>/<file>`. */
export class ModelManager {
  private readonly cacheDir: string;

  constructor(cacheDir: string = defaultCacheDir()) {
    this.cacheDir = resolve(cacheDir);
  }

  /** Where `model` lives; repo and revision are validated so they cannot leave the cache. */
  modelDirFor(model: ModelRef = DEFAULT_MODEL): string {
    if (!HF_REPO_ID.test(model.repo)) throw new InvalidPathError(model.repo);
    if (!HF_REVISION.test(model.revision) || model.revision.split('/').includes('..')) {
      throw new InvalidPathError(model.revision);
    }
    return resolveSafePath(join(model.repo, model.revision), this.cacheDir);
  }

  /** The default model's directory. */
  get modelDir(): string {
    return this.modelDirFor(DEFAULT_MODEL);
  }

  /** Download whatever the model is missing: the shared files and one ONNX graph. */
  async ensure(options: EnsureOptions = {}): Promise<{ modelDir: string; onnxFile: string }> {
    const model = options.model ?? DEFAULT_MODEL;
    const timeoutMs = options.timeoutMs ?? MODEL_DOWNLOAD_TIMEOUT_MS;
    const target = this.modelDirFor(model);
    const candidates = onnxCandidates(
      options.variant ?? DEFAULT_VARIANT,
      options.backend ?? DEFAULT_BACKEND,
    );
    const total = SHARED_FILES.length + 1;
    logf(LOG_SCOPE, 'ensure.start', {
      count: total,
      repo: model.repo,
      revision: model.revision.slice(0, 12),
      path: candidates.join(','),
    });

    let done = 0;
    for (const f of SHARED_FILES) {
      await this.fetch(model, f, target, timeoutMs, options.onBytes);
      done += 1;
      options.onProgress?.(done / total);
    }
    const onnxFile = await this.pickOnnx(model, candidates, target, timeoutMs, options.onBytes);
    options.onProgress?.(1);
    return { modelDir: target, onnxFile };
  }

  /** A verified cached candidate wins before any network call, so an offline cache works and no
   * second 0.6-1.2 GB graph is fetched. Otherwise download each in turn until one succeeds. */
  private async pickOnnx(
    model: ModelRef,
    candidates: readonly string[],
    target: string,
    timeoutMs: number,
    onBytes: EnsureOptions['onBytes'],
  ): Promise<string> {
    const usable = pinnedCandidates(model, candidates);
    for (const f of usable) {
      this.assertSafeRelative(f, target);
      if (await isCachedFile(target, f, expectedSha(model, f))) return f;
    }
    let lastErr: unknown;
    for (const f of usable) {
      try {
        await this.fetch(model, f, target, timeoutMs, onBytes);
        return f;
      } catch (err) {
        lastErr = err;
        logf(LOG_SCOPE, 'ensure.fallback', { path: f });
      }
    }
    throw lastErr;
  }

  private async fetch(
    model: ModelRef,
    file: string,
    target: string,
    timeoutMs: number,
    onBytes: EnsureOptions['onBytes'] = undefined,
  ): Promise<void> {
    this.assertSafeRelative(file, target);
    const sha = expectedSha(model, file);
    await ensureFile(model.repo, model.revision, file, target, {
      timeoutMs,
      ...(sha !== undefined && { expectedSha: sha }),
      ...(onBytes !== undefined && {
        onBytes: (received, total) => onBytes(file, received, total),
      }),
    });
  }

  private assertSafeRelative(relative: string, base: string): void {
    if (relative.includes('..')) throw new InvalidPathError(relative);
    resolveSafePath(relative, base);
  }
}
