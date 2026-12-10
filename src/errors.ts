// SPDX-License-Identifier: Apache-2.0

/** Base class of every nullpii error. */
export class NullPiiError extends Error {
  /** Stable, unlike the message. */
  readonly code: string = 'NULLPII_ERROR';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A required model file is not on disk. */
export class ModelNotFoundError extends NullPiiError {
  override readonly code = 'NULLPII_MODEL_NOT_FOUND';
  /** @param path The absolute path checked. */
  constructor(path: string, options?: { cause?: unknown }) {
    super(`model artifact not found at: ${path}`, options);
  }
}

/** An inference before `init()` resolved. */
export class ModelNotInitializedError extends NullPiiError {
  override readonly code = 'NULLPII_NOT_INITIALIZED';
  constructor(options?: { cause?: unknown }) {
    super('model is not initialized — call init() first', options);
  }
}

/** A model window over the subword cap, with `strictLength: true`. */
export class TextTooLongError extends NullPiiError {
  override readonly code = 'NULLPII_TEXT_TOO_LONG';
  /**
   * @param observed The input's length, in `unit`.
   * @param limit The configured cap, in `unit`.
   * @param unit What the lengths count, for the message.
   */
  constructor(
    observed: number,
    limit: number,
    unit: 'tokens' | 'characters' = 'tokens',
    options?: { cause?: unknown },
  ) {
    super(`input too long: ${observed} ${unit} > limit ${limit}`, options);
  }
}

/** `restore()` with an unknown or evicted session. */
export class SessionNotFoundError extends NullPiiError {
  override readonly code = 'NULLPII_SESSION_NOT_FOUND';
  constructor(sessionId: string, options?: { cause?: unknown }) {
    super(`vault session not found: ${sessionId}`, options);
  }
}

/** A user-provided path that resolves outside its sandbox. */
export class InvalidPathError extends NullPiiError {
  override readonly code = 'NULLPII_INVALID_PATH';
  constructor(path: string, options?: { cause?: unknown }) {
    super(`unsafe or invalid path: ${path}`, options);
  }
}

/** An unknown key, a value of the wrong type or a malformed host. */
export class InvalidConfigError extends NullPiiError {
  override readonly code = 'NULLPII_INVALID_CONFIG';
  /** @param message What is wrong and where. */
  constructor(message: string, options?: { cause?: unknown }) {
    super(`invalid nullpii config: ${message}`, options);
  }
}

/** An engine used after `dispose()`. */
export class EngineDisposedError extends NullPiiError {
  override readonly code = 'NULLPII_DISPOSED';
  constructor(options?: { cause?: unknown }) {
    super('this NullPii engine was disposed — create a new one', options);
  }
}

/** `onnxruntime-node` is needed but not installed. */
export class OrtNotInstalledError extends NullPiiError {
  override readonly code = 'NULLPII_ORT_NOT_INSTALLED';
  constructor(options?: { cause?: unknown }) {
    super(
      'onnxruntime-node is required for ML inference but was not found — install it with `npm install onnxruntime-node`',
      options,
    );
  }
}

/** A placeholder from another session, in `strict` restore mode. */
export class SessionMismatchError extends NullPiiError {
  override readonly code = 'NULLPII_SESSION_MISMATCH';
  /**
   * @param expected The session prefix `restore()` was called with.
   * @param found The prefix of the placeholder that did not match.
   */
  constructor(expected: string, found: string, options?: { cause?: unknown }) {
    super(
      `placeholder session prefix mismatch — placeholder was minted by session ${found}, restore called with session ${expected}`,
      options,
    );
  }
}

/** A placeholder with this session's prefix but no vault entry, in `strict` restore mode. */
export class UnknownPlaceholderError extends NullPiiError {
  override readonly code = 'NULLPII_UNKNOWN_PLACEHOLDER';
  constructor(placeholder: string, options?: { cause?: unknown }) {
    super(`placeholder not found in vault — likely an LLM hallucination: ${placeholder}`, options);
  }
}
