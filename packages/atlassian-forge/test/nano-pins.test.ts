// SPDX-License-Identifier: Apache-2.0
// The app ships only the model nano-model.json pins, built from the nullpii model the library pins.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL_REPO,
  DEFAULT_MODEL_REVISION,
  DEFAULT_MODEL_SHA256,
} from '../../../src/defaults.js';
import { NANO_PINS, checkModelDir, pinnedFiles } from '../scripts/nano-pins.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
const pins = JSON.parse(readFileSync(NANO_PINS, 'utf8'));

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** A model dir holding `bodies`, and pins that match them. */
function modelDir(bodies: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), 'nano-pins-'));
  const files: Record<string, { bytes: number; sha256: string }> = {};
  for (const [name, body] of Object.entries(bodies)) {
    writeFileSync(join(dir, name), body);
    const sha256 = createHash('sha256').update(body).digest('hex');
    files[name] = { bytes: Buffer.byteLength(body), sha256 };
  }
  return files;
}

describe('nano-model.json', () => {
  it('pins the four files the engine loads, each by size and SHA-256', () => {
    const files = pinnedFiles();
    expect(Object.keys(files).sort()).toEqual([
      'gliner_config.json',
      'model.onnx',
      'tokenizer.json',
      'tokenizer_config.json',
    ]);
    for (const pin of Object.values(files)) {
      expect(pin.sha256).toMatch(SHA256);
      expect(pin.bytes).toBeGreaterThan(0);
    }
    expect(pins.repo).toBe('lBroth/nullpii-nano');
    // How shrink_model.py builds it; the docs render these figures, never repeat them.
    for (const key of ['vocabulary', 'corpus_top', 'bits', 'block']) {
      expect(Number.isInteger(pins.build[key]) && pins.build[key] > 0).toBe(true);
    }
    expect(pins.build.corpus_top).toBeLessThan(pins.build.vocabulary);
  });

  it('builds from the files of the nullpii model the library pins', () => {
    const source = pins.inputs.model;
    expect(source.repo).toBe(DEFAULT_MODEL_REPO);
    expect(source.revision).toBe(DEFAULT_MODEL_REVISION);
    for (const [name, sha256] of Object.entries(source.files)) {
      expect(DEFAULT_MODEL_SHA256[name]).toBe(sha256);
    }
  });

  it('pins every other input by revision and SHA-256', () => {
    const { nemotron, wikitext } = pins.inputs;
    for (const input of [nemotron, wikitext]) {
      expect(input.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(input.sha256).toMatch(SHA256);
    }
    expect(wikitext.member_sha256).toMatch(SHA256);
  });
});

describe('checkModelDir', () => {
  it('accepts the pinned files', () => {
    const files = modelDir({ 'model.onnx': 'weights', 'tokenizer.json': '{}' });
    expect(() => checkModelDir(dir, files)).not.toThrow();
  });

  it('refuses a file of the pinned size with another hash, naming it', () => {
    const files = modelDir({ 'model.onnx': 'weights', 'tokenizer.json': '{}' });
    writeFileSync(join(dir, 'model.onnx'), 'WEIGHTS');
    expect(() => checkModelDir(dir, files)).toThrow(/model\.onnx: SHA-256/);
  });

  it('refuses a missing file and a file of another size', () => {
    const files = modelDir({ 'model.onnx': 'weights', 'tokenizer.json': '{}' });
    rmSync(join(dir, 'tokenizer.json'));
    writeFileSync(join(dir, 'model.onnx'), 'more weights');
    expect(() => checkModelDir(dir, files)).toThrow(
      /model\.onnx: 12 bytes, pinned 7\n {2}tokenizer\.json: missing/,
    );
  });
});
