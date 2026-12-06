// SPDX-License-Identifier: Apache-2.0
//
// The engine without native addons: ONNX Runtime Web (WASM) runs the model and
// Hugging Face's tokenizers.js (pure JS) splits the text. Forge functions cannot
// load the `.node` binaries of onnxruntime-node and tokenizers.

import { Tokenizer } from '@huggingface/tokenizers';
import type { OnnxRuntimeModule, RuntimeOverrides, TextTokenizer } from 'nullpii';

/** Builds a tokenizer from `tokenizer.json`. On every word of the benchmark sets
 * it gives the ids of the native binding, except a few runs of one repeated
 * letter, where two splits score the same and the libraries pick differently. */
export function jsTokenizer(
  tokenizerJson: string,
  tokenizerConfigJson: string | null,
): TextTokenizer {
  const tok = new Tokenizer(
    JSON.parse(tokenizerJson),
    tokenizerConfigJson === null ? {} : JSON.parse(tokenizerConfigJson),
  );
  return {
    tokenToId: (token) => tok.token_to_id(token),
    encodeIds: (text) => tok.encode(text, { add_special_tokens: false }).ids,
  };
}

/** Options for {@link wasmRuntime}. */
export interface WasmRuntimeOptions {
  /** Directory or URL prefix holding the `ort-wasm-*.wasm` files. Default: where
   * onnxruntime-web finds them itself (next to its own module). */
  readonly wasmPaths?: string;
  /** WASM threads. Default 1: a Forge function has about half a vCPU. */
  readonly threads?: number;
}

/** The runtime overrides for a host without native addons. */
export function wasmRuntime(options: WasmRuntimeOptions = {}): RuntimeOverrides {
  return {
    onnxRuntime: async () => {
      const ort = await import('onnxruntime-web');
      ort.env.wasm.numThreads = options.threads ?? 1;
      if (options.wasmPaths !== undefined) ort.env.wasm.wasmPaths = options.wasmPaths;
      // onnxruntime-web has the onnxruntime-node API the engine calls.
      return ort as unknown as OnnxRuntimeModule;
    },
    tokenizer: jsTokenizer,
  };
}
