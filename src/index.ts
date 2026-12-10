// SPDX-License-Identifier: Apache-2.0

export {
  EngineDisposedError,
  InvalidConfigError,
  InvalidPathError,
  ModelNotFoundError,
  ModelNotInitializedError,
  NullPiiError,
  OrtNotInstalledError,
  SessionMismatchError,
  SessionNotFoundError,
  TextTooLongError,
  UnknownPlaceholderError,
} from './errors.js';

export {
  GLINER_EXTENDED_CATEGORIES,
  GLINER_MODEL_CATEGORIES,
  MAX_SEQUENCE_LENGTH,
  MODEL_DOWNLOAD_TIMEOUT_MS,
  PII_LABELS,
  PLACEHOLDER_REGEX,
  PLACEHOLDER_TEMPLATE,
  SESSION_PREFIX_LEN,
  type BackendName,
  type EnginePolicy,
  type InferenceInputs,
  type InferenceOutputs,
  type ModelVariant,
  type NullPiiConfig,
  type OnnxRuntimeModule,
  type Recognizer,
  type RecognizerSpan,
  type PiiCategory,
  type PiiLabel,
  type PiiSpan,
  type RestoreOptions,
  type RestoreResult,
  type RuntimeOverrides,
  type SanitizeOptions,
  type MaskResult,
  type SanitizeResult,
  type TextTokenizer,
  type UrlAllowlistConfig,
  type UrlRelease,
  type VaultToken,
} from './types/index.js';

export { defaultCacheDir, type EnsureOptions, ModelManager } from './model-manager.js';

export { PiiVault } from './vault.js';

export { RestoreStream, type RestoreCapable } from './restore-stream.js';

export { NullPii, type InitProgress, type NullPiiDiagnostics } from './nullpii.js';

export {
  type CategoryMode,
  categoryModes,
  configFilePath,
  defaultConfigPath,
  loadConfigFile,
  type NullPiiFileConfig,
  parseConfig,
  resolveConfigFile,
  toEngineConfig,
} from './config-file.js';
export {
  DEFAULT_DISABLED_CATEGORIES,
  DEFAULT_RESTORE_TOOLS,
  DEFAULT_URL_RELEASES,
  MAX_CONFIG_FILE_BYTES,
} from './defaults.js';

export { LLM_PRESERVATION_HINT, wrapForLLM } from './wrap-for-llm.js';

// Exported so custom recognizers can reuse the checksum validators.
export {
  base58CheckValid,
  codiceFiscaleValid,
  cpfValid,
  iban97Valid,
  latLonPairInRange,
  luhnValid,
  macAddressNonReserved,
  partitaIvaValid,
  vinValid,
} from './validators.js';
