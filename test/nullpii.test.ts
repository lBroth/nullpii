// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DISABLED_CATEGORIES } from '../src/defaults.js';
import { EngineDisposedError, SessionMismatchError, SessionNotFoundError } from '../src/errors.js';
import { InvalidConfigError } from '../src/errors.js';
import { NullPii } from '../src/nullpii.js';
import {
  GLINER_MODEL_CATEGORIES,
  type NullPiiConfig,
  PLACEHOLDER_REGEX,
  type Recognizer,
} from '../src/types/index.js';

/** An engine on the mocked backend below. */
const engine = (config: NullPiiConfig = {}): NullPii =>
  new NullPii({ modelDir: '/fake', backend: 'cpu', ...config });

describe('NullPii lifecycle', () => {
  it('rejects sanitize after dispose with EngineDisposedError', async () => {
    const n = new NullPii({ modelDir: '/nonexistent', backend: 'cpu' });
    await n.dispose();
    await expect(n.sanitize('hi')).rejects.toBeInstanceOf(EngineDisposedError);
  });

  const extra: Recognizer = { id: 'test', pattern: /test/g, label: 'secret', confidence: 0.9 };

  it.each([
    ['the default pack', undefined],
    ['recognizers: "none"', { recognizers: 'none' } as const],
  ])('addRecognizer is chainable with %s', (_name, config) => {
    const n = new NullPii(config);
    expect(n.addRecognizer(extra)).toBe(n);
  });
});

// The backend returns no ML spans, so the recognizer pack drives detection.
// `prompt` records what each `encode` call prompted: the backend answers
// with one logit column per label, as the real model does.
const prompt = vi.hoisted(() => ({
  labels: [] as readonly string[],
  passes: [] as (readonly string[])[],
}));
/** Lets a test hold `infer()` open and count backend releases. */
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, released: 0 }));

vi.mock('../src/backend/backend.js', async () => {
  const { emptyInference } = await import('./stub-model.js');
  class OrtBackend {
    async load(): Promise<void> {}

    async infer() {
      if (gate.hold !== null) await gate.hold;
      return emptyInference(prompt.labels.length);
    }
    async dispose(): Promise<void> {
      gate.released += 1;
    }
  }
  return { OrtBackend };
});

vi.mock('../src/gliner-tokenizer.js', async () => {
  const actual = await vi.importActual<typeof import('../src/gliner-tokenizer.js')>(
    '../src/gliner-tokenizer.js',
  );
  const { stubEncoding } = await import('./stub-model.js');
  class GlinerTokenizer {
    async load(): Promise<void> {}

    // Every word consumed, so the window scheduler sees an uncut window.
    async encode(text: string, labels: readonly string[]) {
      prompt.labels = labels;
      prompt.passes.push(labels);
      return stubEncoding(actual.splitWords(text));
    }
  }
  return {
    ...actual,
    GlinerTokenizer,
  };
});

// The model manager is stubbed too, so a warmup without a local `modelDir`
// reports a download's progress without touching the network.
vi.mock('../src/model-manager.js', () => {
  class ModelManager {
    async ensure(
      options: {
        onBytes?: (file: string, received: number, total: number | undefined) => void;
      } = {},
    ): Promise<{ modelDir: string; onnxFile: string }> {
      options.onBytes?.('tokenizer.json', 12, 12);
      options.onBytes?.('model.onnx', 640, 1160);
      options.onBytes?.('model.onnx', 1160, 1160);
      return { modelDir: '/fake', onnxFile: 'model.onnx' };
    }
  }
  return { ModelManager };
});

describe('NullPii e2e pipeline (mocked ONNX)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('warmup reports downloading, loading, ready, and shares its init with sanitize', async () => {
    const n = new NullPii({ backend: 'cpu' });
    const seen: string[] = [];
    await n.warmup((p) =>
      seen.push(
        p.phase === 'downloading' ? `downloading ${p.file} ${p.received}/${p.total}` : p.phase,
      ),
    );
    expect(seen).toEqual([
      'downloading tokenizer.json 12/12',
      'downloading model.onnx 640/1160',
      'downloading model.onnx 1160/1160',
      'loading',
      'ready',
    ]);
    const out = await n.sanitize('Send to alice@acme.io today.');
    expect(out.spans.length).toBeGreaterThan(0);
    await n.dispose();
  });

  it('sanitize → restore round-trips via the recognizer pack', async () => {
    const n = engine();
    // Not example.com: reserved domains (RFC 6761) are never masked.
    const text = 'Send to alice@acme.io today.';
    const out = await n.sanitize(text);

    expect(out.spans.length).toBeGreaterThan(0);
    const emailSpan = out.spans.find((s) => s.label === 'private_email');
    expect(emailSpan?.text).toBe('alice@acme.io');

    const placeholders = [...out.sanitized.matchAll(new RegExp(PLACEHOLDER_REGEX.source, 'g'))];
    expect(placeholders.length).toBe(out.spans.length);

    const restored = n.restore(out.sanitized, out.sessionId);
    expect(restored.restored).toBe(text);
    expect(restored.replacements).toBe(out.spans.length);
    await n.dispose();
  });

  it('prompts every category when none is disabled, extended ones included', async () => {
    const n = engine({ disabledCategories: [] });
    await n.sanitize('Send to alice@acme.io today.');
    expect(prompt.labels).toContain('private_organization');
    expect(prompt.labels).toContain('private_sensitive');
    expect(prompt.labels.slice(0, 8)).toEqual(GLINER_MODEL_CATEGORIES);
    await n.dispose();
  });

  it('updatePolicy changes what a running engine prompts and leaves readable', async () => {
    const n = engine();
    await n.sanitize('Send to alice@acme.io today.');
    expect(prompt.labels).not.toContain('private_date');
    n.updatePolicy({ disabledCategories: ['private_email'] });
    prompt.passes = [];
    const out = await n.sanitize('Send to alice@acme.io today.');
    const [first, secretPass] = prompt.passes;
    expect(first).toContain('private_date');
    // Readable now, but still prompted: the default prompts it (#92).
    expect(first).toContain('private_email');
    // The secret pass prompts what the policy masks, and nothing else.
    expect(prompt.passes).toHaveLength(2);
    expect(secretPass).toContain('secret');
    expect(secretPass).not.toContain('private_email');
    expect(out.sanitized).toContain('alice@acme.io');
    await n.dispose();
  });

  it('by default leaves readable what an agent needs and masks the dangerous rest', async () => {
    const n = engine();
    await n.sanitize('Send to alice@acme.io today.');
    for (const label of DEFAULT_DISABLED_CATEGORIES) expect(prompt.labels).not.toContain(label);
    for (const label of [
      'private_person',
      'private_email',
      'private_phone',
      'private_address',
      'account_number',
      'secret',
    ]) {
      expect(prompt.labels).toContain(label);
    }
    await n.dispose();
  });

  it('disabledCategories are never emitted; the prompt stays the default one', async () => {
    const n = engine({
      disabledCategories: ['private_email', 'private_occupation'],
    });
    prompt.passes = [];
    const out = await n.sanitize('Send to alice@acme.io today.');
    // A category the default prompts stays in the prompt: the label set
    // moves the model's scores (#92). One the default leaves out stays out.
    const first = prompt.passes[0];
    expect(first).toContain('private_email');
    expect(first).not.toContain('private_occupation');
    expect(first).toContain('private_person');
    // The recognizer pack matches the address, but its label is off.
    expect(out.spans.find((s) => s.label === 'private_email')).toBeUndefined();
    expect(out.sanitized).toContain('alice@acme.io');
    await n.dispose();
  });

  it('placeholders embed the session prefix (A3)', async () => {
    const n = engine();
    const out = await n.sanitize('Email: contact@acme.io');
    const sessionPrefix = out.sessionId.replace(/-/g, '').slice(0, 16).toLowerCase();
    const re = new RegExp(PLACEHOLDER_REGEX.source, 'g');
    for (const match of out.sanitized.matchAll(re)) {
      expect(match[3]).toBe(sessionPrefix);
    }
    await n.dispose();
  });

  it('dispose clears the vault (A4)', async () => {
    const n = engine();
    const out = await n.sanitize('Mail: foo@acme.io');
    expect(n.restore(out.sanitized, out.sessionId).replacements).toBeGreaterThan(0);
    await n.dispose();
    expect(() => n.restore(out.sanitized, out.sessionId)).toThrow(SessionNotFoundError);
  });

  it('restoring with a foreign session id surfaces foreignPlaceholders, throws under strict (A3)', async () => {
    const a = engine();
    const b = engine();
    const out = await a.sanitize('Reach me at bob@acme.io');
    // `b` needs a session of its own, so the prefix check fails rather
    // than the session lookup.
    const otherOut = await b.sanitize('Different text from carol@nullpii.dev');
    expect(out.spans.length).toBeGreaterThan(0);
    expect(otherOut.spans.length).toBeGreaterThan(0);
    const r = b.restore(out.sanitized, otherOut.sessionId);
    expect(r.foreignPlaceholders.length).toBeGreaterThan(0);
    expect(r.replacements).toBe(0);
    expect(() => b.restore(out.sanitized, otherOut.sessionId, { strict: true })).toThrow(
      SessionMismatchError,
    );
    await a.dispose();
    await b.dispose();
  });

  it('preserves user-authored {{...}} templates around a real PII hit', async () => {
    // The escape sentinels must not reach detection, or one is masked as a person.
    const n = engine();
    const text = 'name: {{short-kebab-case-slug}} — contact alice@acme.io';
    const out = await n.sanitize(text);
    expect(out.spans.find((s) => s.label === 'private_email')?.text).toBe('alice@acme.io');
    expect(out.sanitized).toContain('{{short-kebab-case-slug}}');
    expect(out.sanitized).not.toContain('{{PII_PRIVATE_PERSON');
    const restored = n.restore(out.sanitized, out.sessionId);
    expect(restored.restored).toBe(text);
    await n.dispose();
  });

  it('keeps reference and code-host URLs verbatim, private hosts masked', async () => {
    const n = engine();
    const text =
      'See https://docs.python.org/3/library/re.html, https://github.com/anthropics/claude-code/issues and https://acme.io/internal';
    const out = await n.sanitize(text);
    const urlSpans = out.spans.filter((s) => s.label === 'private_url').map((s) => s.text);
    expect(urlSpans).toEqual(['https://acme.io/internal']);
    expect(out.sanitized).toContain('https://docs.python.org/3/library/re.html');
    expect(out.sanitized).toContain('https://github.com/anthropics/claude-code/issues');
    expect(n.restore(out.sanitized, out.sessionId).restored).toBe(text);
    await n.dispose();
  });

  it('urlAllowlist.hosts changes how much of a URL stays readable', async () => {
    const n = engine({
      urlAllowlist: { hosts: { '*.github.com': 'host', '*.python.org': 'mask' } },
    });
    const text = 'See https://github.com/foo/bar and https://docs.python.org/3/';
    const out = await n.sanitize(text);
    expect(out.spans.filter((s) => s.label === 'private_url').map((s) => s.text)).toEqual([
      '/foo/bar',
      'https://docs.python.org/3/',
    ]);
    expect(out.sanitized).toContain('https://github.com{{');
    await n.dispose();
  });

  it('rejects an invalid urlAllowlist at construction', () => {
    expect(() =>
      engine({
        urlAllowlist: { hosts: { 'https://x.io': 'full' } },
      }),
    ).toThrow(InvalidConfigError);
  });

  it('urlAllowlist: "none" redacts every URL including public hosts', async () => {
    const n = engine({ urlAllowlist: 'none' });
    const text = 'See https://github.com/foo and https://acme.io/internal';
    const out = await n.sanitize(text);
    const urlSpans = out.spans.filter((s) => s.label === 'private_url');
    expect(urlSpans).toHaveLength(2);
    await n.dispose();
  });

  it('init runs once across many sanitize calls', async () => {
    const n = engine();
    const r1 = await n.sanitize('First email: a@acme.io');
    const r2 = await n.sanitize('Second email: c@nullpii.dev');
    expect(r1.sessionId).not.toBe(r2.sessionId);
    expect(n.restore(r1.sanitized, r1.sessionId).restored).toBe('First email: a@acme.io');
    expect(n.restore(r2.sanitized, r2.sessionId).restored).toBe('Second email: c@nullpii.dev');
    await n.dispose();
  });
});

describe('dispose() and work in flight', () => {
  it('waits for a running sanitize() before releasing the session, and refuses new calls', async () => {
    let release = (): void => {};
    gate.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = gate.released;
    const n = engine();
    const running = n.sanitize('Write to alice@acme.io about the plan for the week.');
    const disposing = n.dispose();
    await expect(n.sanitize('more text')).rejects.toBeInstanceOf(EngineDisposedError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(gate.released).toBe(before);
    release();
    gate.hold = null;
    await expect(running).resolves.toMatchObject({ sanitized: expect.any(String) });
    await disposing;
    expect(gate.released).toBe(before + 1);
  });
});

describe('boundary refine keeps punctuation inside secrets', () => {
  it('trims punctuation off a name but not off a secret', async () => {
    const n = engine({
      recognizers: [
        { id: 't:secret', pattern: /"hunter2!;/g, label: 'secret', confidence: 0.99 },
        { id: 't:person', pattern: /Mario Rossi,/g, label: 'private_person', confidence: 0.99 },
      ],
    });
    const out = await n.sanitize('pw "hunter2!; owner Mario Rossi, ok');
    const byLabel = Object.fromEntries(out.spans.map((s) => [s.label, s.text]));
    expect(byLabel.secret).toBe('"hunter2!;');
    expect(byLabel.private_person).toBe('Mario Rossi');
    await n.dispose();
  });
});
