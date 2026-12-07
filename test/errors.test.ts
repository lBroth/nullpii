// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  InvalidPathError,
  ModelNotFoundError,
  ModelNotInitializedError,
  NullPiiError,
  OrtNotInstalledError,
  SessionMismatchError,
  SessionNotFoundError,
  TextTooLongError,
} from '../src/errors.js';

describe('NullPiiError base class', () => {
  it('is an Error and reports its constructor name', () => {
    const err = new NullPiiError('boom');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(NullPiiError);
    expect(err.name).toBe('NullPiiError');
    expect(err.code).toBe('NULLPII_ERROR');
    expect(err.message).toBe('boom');
  });

  it('preserves the cause via Error options', () => {
    const cause = new Error('underlying');
    const err = new NullPiiError('wrapper', { cause });
    expect(err.cause).toBe(cause);
  });
});

describe.each([
  {
    error: new ModelNotFoundError('/var/models/foo.onnx'),
    code: 'NULLPII_MODEL_NOT_FOUND',
    says: [/foo\.onnx/],
  },
  { error: new ModelNotInitializedError(), code: 'NULLPII_NOT_INITIALIZED', says: [/init\(\)/] },
  { error: new TextTooLongError(900, 512), code: 'NULLPII_TEXT_TOO_LONG', says: [/900/, /512/] },
  {
    error: new SessionNotFoundError('sess_42'),
    code: 'NULLPII_SESSION_NOT_FOUND',
    says: [/sess_42/],
  },
  {
    error: new SessionMismatchError('aaaaaaaa', 'bbbbbbbb'),
    code: 'NULLPII_SESSION_MISMATCH',
    says: [/aaaaaaaa/, /bbbbbbbb/],
  },
  {
    error: new OrtNotInstalledError(),
    code: 'NULLPII_ORT_NOT_INSTALLED',
    says: [/onnxruntime-node/],
  },
  {
    error: new InvalidPathError('../../../etc/passwd'),
    code: 'NULLPII_INVALID_PATH',
    says: [/passwd/],
  },
])('$error.name', ({ error, code, says }) => {
  it(`extends NullPiiError with the stable code ${code}`, () => {
    expect(error).toBeInstanceOf(NullPiiError);
    expect(error.code).toBe(code);
  });

  it('names what went wrong in its message', () => {
    for (const pattern of says) expect(error.message).toMatch(pattern);
  });
});

describe('error codes are unique', () => {
  it('every error class has a distinct code', () => {
    const codes = new Set([
      new NullPiiError('').code,
      new ModelNotFoundError('').code,
      new ModelNotInitializedError().code,
      new TextTooLongError(0, 0).code,
      new SessionNotFoundError('').code,
      new SessionMismatchError('', '').code,
      new OrtNotInstalledError().code,
      new InvalidPathError('').code,
    ]);
    expect(codes.size).toBe(8);
  });
});
