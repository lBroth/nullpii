// SPDX-License-Identifier: Apache-2.0
// ONNX Runtime Web and tokenizers.js: Forge functions cannot load native `.node` addons.

import { Tokenizer } from '@huggingface/tokenizers';
import type { OnnxRuntimeModule, RuntimeOverrides, TextTokenizer } from 'nullpii';

/** Matches the native binding's ids except on rare ties (runs of one repeated letter). */
function jsTokenizer(tokenizerJson: string, tokenizerConfigJson: string | null): TextTokenizer {
  const tok = new Tokenizer(
    JSON.parse(tokenizerJson),
    tokenizerConfigJson === null ? {} : JSON.parse(tokenizerConfigJson),
  );
  return {
    tokenToId: (token) => tok.token_to_id(token),
    encodeIds: (text) => tok.encode(text, { add_special_tokens: false }).ids,
  };
}

/** A Forge function has about half a vCPU. */
const WASM_THREADS = 1;

interface WasmRuntimeOptions {
  /** Where the `ort-wasm-*` files are; default: next to onnxruntime-web's own module. */
  readonly wasmPaths?: string;
}

/** The runtime overrides for a host without native addons. */
export function wasmRuntime(options: WasmRuntimeOptions = {}): RuntimeOverrides {
  return {
    onnxRuntime: async () => {
      const ort = await import('onnxruntime-web');
      ort.env.wasm.numThreads = WASM_THREADS;
      if (options.wasmPaths !== undefined) ort.env.wasm.wasmPaths = options.wasmPaths;
      // onnxruntime-web exposes the onnxruntime-node API the engine calls.
      return ort as unknown as OnnxRuntimeModule;
    },
    tokenizer: jsTokenizer,
  };
}
