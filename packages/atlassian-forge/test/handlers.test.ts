// SPDX-License-Identifier: Apache-2.0
//
// The handlers against a fake Jira: one issue, its property, the scan queue,
// the key-value store with its secrets, and an engine that finds the people
// it knows by name.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../src/adf.js';
import { FINDINGS_PROPERTY } from '../src/findings.js';
import { MAX_ORIGINALS_BYTES } from '../src/originals.js';

const paragraph = (text: string): AdfNode =>
  ({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }) as AdfNode;

const jira = vi.hoisted(() => ({
  summary: '',
  description: null as unknown,
  properties: new Map<string, unknown>(),
  /** The key-value store, secrets apart. */
  kv: new Map<string, unknown>(),
  secrets: new Map<string, unknown>(),
  pushed: [] as unknown[],
  scans: [] as string[],
  /** Every write that matters, in order: `secret`, `edit`, `state`, `property`. */
  writes: [] as string[],
  /** The query of every edit. */
  edits: [] as string[],
  /** The status of an edit that asks for no notification; 204 accepts it. */
  quietStatus: 204,
  /** Jira accepts an edit that asks for no notification and ignores it. */
  quietIgnored: false,
  /** Jira accepts every edit and ignores it. */
  allIgnored: false,
  /** Jira answers an edit with 204 and no body. */
  noBody: false,
  /** More names the engine finds. */
  names: [] as string[],
  /** The status of every edit; 204 accepts it. */
  editStatus: 204,
  /** The calling user administers the project. */
  admin: false,
  /** The calling user can see the issue. */
  browse: true,
  /** Runs during a scan, to change the issue meanwhile. */
  duringScan: null as null | (() => void),
  /** Runs once after the next secret is written. */
  afterSecret: null as null | (() => void),
  /** The engine fails. */
  engineFails: false,
  /** The issue was deleted. */
  gone: false,
}));

vi.mock('@forge/api', () => {
  const route = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((out, part, i) => out + part + (i < values.length ? String(values[i]) : ''), '');
  const json = (status: number, body: unknown) => ({
    ok: status < 300,
    status,
    json: async () => body,
  });
  const issue = () => ({
    id: '10001',
    fields: { summary: jira.summary, description: jira.description },
  });
  /** Jira as the app (`asUser: false`) or as the calling user. The app may do
   * anything: a permission check made as the app always passes. */
  const requestJira =
    (asUser: boolean) => async (path: string, init?: { method?: string; body?: string }) => {
      if (path.startsWith('/rest/api/3/mypermissions')) {
        if (asUser && !jira.browse) return json(404, {});
        const has = (yes: boolean) => ({ havePermission: !asUser || yes });
        return json(200, {
          permissions: { ADMINISTER_PROJECTS: has(jira.admin), BROWSE_PROJECTS: has(jira.browse) },
        });
      }
      const prop = path.match(/\/properties\/(.+)$/);
      if (prop?.[1] !== undefined && init?.method === 'PUT') {
        jira.writes.push('property');
        jira.properties.set(prop[1], JSON.parse(init.body ?? 'null'));
        return json(200, {});
      }
      if (prop?.[1] !== undefined) {
        const value = jira.properties.get(prop[1]);
        return value === undefined ? json(404, {}) : json(200, { value });
      }
      if (jira.gone) return json(404, {});
      if (init?.method === 'PUT') {
        jira.writes.push('edit');
        jira.edits.push(path.slice(path.indexOf('?') + 1));
        const quiet = path.includes('notifyUsers=false');
        if (quiet && jira.quietStatus !== 204) return json(jira.quietStatus, {});
        if (jira.editStatus !== 204) return json(jira.editStatus, {});
        if (!(quiet && jira.quietIgnored) && !jira.allIgnored) {
          const { fields } = JSON.parse(init.body ?? '{}') as {
            fields: { summary?: string; description?: unknown };
          };
          if (fields.summary !== undefined) jira.summary = fields.summary;
          if (fields.description !== undefined) jira.description = fields.description;
        }
        return jira.noBody ? json(204, undefined) : json(200, issue());
      }
      return json(200, issue());
    };
  return {
    route,
    asApp: () => ({ requestJira: requestJira(false) }),
    asUser: () => ({ requestJira: requestJira(true) }),
  };
});

vi.mock('@forge/kvs', () => ({
  kvs: {
    get: async (key: string) => jira.kv.get(key),
    set: async (
      key: string,
      value: unknown,
      options?: { keyPolicy?: string; returnValue?: string },
    ) => {
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && jira.kv.has(key)) {
        throw new Error('the key exists');
      }
      const previous = jira.kv.get(key);
      if (key.startsWith('nullpii-state:')) jira.writes.push('state');
      jira.kv.set(key, structuredClone(value));
      if (options?.returnValue === 'PREVIOUS' && previous !== undefined) {
        return { key, value: previous };
      }
      return undefined;
    },
    delete: async (key: string) => {
      jira.kv.delete(key);
    },
    getSecret: async (key: string) => jira.secrets.get(key),
    setSecret: async (key: string, value: unknown) => {
      jira.writes.push('secret');
      jira.secrets.set(key, structuredClone(value));
      const after = jira.afterSecret;
      jira.afterSecret = null;
      after?.();
    },
    deleteSecret: async (key: string) => {
      jira.writes.push('secret');
      jira.secrets.delete(key);
    },
  },
}));

vi.mock('@forge/events', () => ({
  Queue: class {
    async push(event: unknown) {
      jira.pushed.push(event);
    }
  },
  InvocationErrorCode: { FUNCTION_RETRY_REQUEST: 'FUNCTION_RETRY_REQUEST' },
  // As the real one: the constructor returns the JSON the platform reads.
  InvocationError: class {
    constructor(retryOptions: unknown) {
      // biome-ignore lint/correctness/noConstructorReturn: mirrors @forge/events
      return { _retry: true, retryOptions };
    }
  },
}));

/** The people the fake engine knows. */
const PEOPLE = ['Mario Rossi', 'Anna Bianchi'];

vi.mock('../src/engine.js', () => ({
  scanText: async (_root: string, text: string) => {
    if (jira.engineFails) throw new Error('engine failed');
    jira.scans.push(text);
    jira.duringScan?.();
    const findings = [];
    for (const name of [...PEOPLE, ...jira.names]) {
      for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
        findings.push({ label: 'private_person', start: at, end: at + name.length });
      }
    }
    return { masked: '', findings };
  },
}));

vi.stubGlobal('__NULLPII_VERSION__', '0.6.0');
const { maskedIssue, onIssueDeleted, onIssueEvent, panel, scanIssue } = await import(
  '../src/index.js'
);

const SECRET_KEY = 'nullpii-originals:10001';
const STATE_KEY = 'nullpii-state:10001';
const LOCK_KEY = 'nullpii-lock:10001';
const QUEUED_KEY = 'nullpii-queued:10001';
const issueContext = { extension: { issue: { key: 'SUP-1' } } };
/** A panel call as Forge makes it: the user comes from the runtime, not from
 * the page's context. */
const callPanel = (functionKey: string, principal: object | null = { accountId: 'user-1' }) =>
  (panel as unknown as (request: object, runtime: object) => Promise<Record<string, unknown>>)(
    { call: { functionKey }, context: issueContext },
    { principal: principal ?? undefined },
  );
/** What the app trusts: its own state, not the issue property. */
const stored = () => jira.kv.get(STATE_KEY) as Record<string, unknown>;
const records = () => (jira.secrets.get(SECRET_KEY) as { records: unknown[] } | undefined)?.records;
const scan = () => scanIssue({ body: { issueKey: 'SUP-1' } });
/** A scan pushed on the queue. */
const queued = {
  body: { issueKey: 'SUP-1' },
  concurrency: { key: 'nullpii-scan-SUP-1', limit: 1 },
};

let logs: string[] = [];

beforeEach(() => {
  jira.summary = 'Login fails for Mario Rossi';
  jira.description = paragraph('Mario Rossi cannot log in.');
  jira.properties.clear();
  jira.kv.clear();
  jira.secrets.clear();
  jira.pushed.length = 0;
  jira.scans.length = 0;
  jira.writes.length = 0;
  jira.edits.length = 0;
  jira.quietStatus = 204;
  jira.quietIgnored = false;
  jira.allIgnored = false;
  jira.noBody = false;
  jira.names = [];
  jira.editStatus = 204;
  jira.admin = false;
  jira.browse = true;
  jira.duringScan = null;
  jira.afterSecret = null;
  jira.engineFails = false;
  jira.gone = false;
  logs = [];
  vi.spyOn(console, 'info').mockImplementation((line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('onIssueEvent', () => {
  it('queues a scan of a new issue, by key only', async () => {
    await onIssueEvent({ eventType: 'avi:jira:created:issue', issue: { key: 'SUP-1' } });
    expect(jira.pushed).toEqual([queued]);
  });

  it('queues a scan when the description changes, not when the status does', async () => {
    await onIssueEvent({ issue: { key: 'SUP-1' }, changelog: { items: [{ field: 'status' }] } });
    expect(jira.pushed).toEqual([]);
    await onIssueEvent({
      issue: { key: 'SUP-1' },
      changelog: { items: [{ field: 'description' }] },
    });
    expect(jira.pushed).toHaveLength(1);
  });
});

describe('scanIssue', () => {
  it('replaces the findings in the issue, formatting kept', async () => {
    await scan();
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(jira.description).toEqual(paragraph('[PERSON] cannot log in.'));
  });

  it('keeps the originals in secret storage, written before the issue', async () => {
    await scan();
    expect(jira.writes).toEqual(['secret', 'edit', 'state', 'property']);
    expect(records()).toEqual([
      {
        at: expect.any(String),
        fields: {
          summary: 'Login fails for Mario Rossi',
          description: paragraph('Mario Rossi cannot log in.'),
        },
      },
    ]);
  });

  it('records what it redacted, never the values', async () => {
    await scan();
    expect(stored()).toMatchObject({
      engine: '0.6.0',
      redactedAt: expect.any(String),
      fields: {
        summary: { findings: [], truncated: false, redacted: { PERSON: 1 } },
        description: { findings: [], truncated: false, redacted: { PERSON: 1 } },
      },
    });
    expect(JSON.stringify(stored())).not.toContain('Mario');
  });

  it('logs the counts and the time, never the text', async () => {
    await scan();
    expect(logs).toContainEqual(
      expect.stringMatching(/^redacted SUP-1: summary 1, description 1 placeholders, \d+ ms$/),
    );
    expect(logs.join('\n')).not.toContain('Mario');
  });

  it('asks Jira not to email the change', async () => {
    await scan();
    expect(jira.edits).toEqual(['notifyUsers=false&returnIssue=true']);
  });

  it('edits again, with the email, when Jira refuses to skip it', async () => {
    jira.quietStatus = 403;
    await scan();
    expect(jira.edits).toEqual(['notifyUsers=false&returnIssue=true', 'returnIssue=true']);
    expect(jira.summary).toBe('Login fails for [PERSON]');
  });

  it('edits again, with the email, when Jira ignores the edit that skips it', async () => {
    jira.quietIgnored = true;
    await scan();
    expect(jira.edits).toHaveLength(2);
    expect(jira.summary).toBe('Login fails for [PERSON]');
  });

  it('reads the issue back when Jira answers the edit without a body', async () => {
    jira.noBody = true;
    await scan();
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(stored()).toMatchObject({ fields: { summary: { redacted: { PERSON: 1 } } } });
  });

  it('records no redaction when Jira ignores every edit', async () => {
    jira.allIgnored = true;
    await scan();
    expect(jira.edits).toHaveLength(2);
    expect(stored()).not.toHaveProperty('redactedAt');
    expect(stored()).toMatchObject({
      fields: { summary: { findings: [['private_person', 16, 27]] } },
    });
    expect(logs).toContain('not redacted SUP-1: Jira ignored the edit (200)');
    expect(records()).toBeUndefined();
  });

  it('does not write when the text found is its own placeholder', async () => {
    jira.names = ['[PERSON]'];
    jira.summary = 'Login fails for [PERSON]';
    jira.description = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '[PERSON]', marks: [{ type: 'strong' }] }],
        },
      ],
    };
    await scan();
    expect(jira.writes).toEqual(['state', 'property']);
  });

  it('does not write when the issue holds nothing to redact', async () => {
    jira.summary = 'Login fails';
    jira.description = paragraph('Nobody can log in.');
    await scan();
    expect(jira.writes).toEqual(['state', 'property']);
    expect(jira.secrets.size).toBe(0);
  });

  it('does not write again on its own edit: the redacted text has nothing new', async () => {
    await scan();
    jira.writes.length = 0;
    // As if Jira sent the event of the app's own edit after all.
    await onIssueEvent({
      issue: { key: 'SUP-1' },
      changelog: { items: [{ field: 'description' }] },
    });
    await scan();
    expect(jira.writes).toEqual(['state', 'property']);
    expect(records()).toHaveLength(1);
    // The counts of the earlier redaction stay.
    expect(stored()).toMatchObject({
      redactedAt: expect.any(String),
      fields: { summary: { redacted: { PERSON: 1 } } },
    });
  });

  it('does not write when the text changed during the scan', async () => {
    jira.duringScan = () => {
      jira.description = paragraph('Anna Bianchi cannot log in.');
    };
    await scan();
    // The originals were written, then put back as they were: none.
    expect(jira.writes).toEqual(['secret', 'secret', 'state', 'property']);
    expect(records()).toBeUndefined();
    expect(jira.description).toEqual(paragraph('Anna Bianchi cannot log in.'));
    expect(logs).toContain('not redacted SUP-1: the issue changed during the scan');
  });

  it('keeps every redaction: data added later does not lose the first originals', async () => {
    await scan();
    jira.description = paragraph('[PERSON] cannot log in. Ask Anna Bianchi.');
    await scan();
    expect(jira.description).toEqual(paragraph('[PERSON] cannot log in. Ask [PERSON].'));
    expect(records()).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ summary: expect.any(String) }) }),
      {
        at: expect.any(String),
        fields: { description: paragraph('[PERSON] cannot log in. Ask Anna Bianchi.') },
      },
    ]);
    expect(stored()).toMatchObject({
      fields: { summary: { redacted: { PERSON: 1 } }, description: { redacted: { PERSON: 2 } } },
    });
  });

  it('redacts every finding, not only the ones a property keeps', async () => {
    jira.description = paragraph(Array.from({ length: 301 }, () => 'Mario Rossi').join(' '));
    await scan();
    expect(JSON.stringify(jira.description)).not.toContain('Mario');
    expect(stored()).toMatchObject({
      fields: { description: { findings: [], truncated: false, redacted: { PERSON: 301 } } },
    });
  });

  it('stores the findings and keeps no originals when Jira refuses the edit', async () => {
    jira.editStatus = 500;
    await scan();
    expect(jira.summary).toBe('Login fails for Mario Rossi');
    expect(records()).toBeUndefined();
    expect(stored()).toMatchObject({
      fields: { summary: { findings: [['private_person', 16, 27]] } },
    });
    expect(stored()).not.toHaveProperty('redactedAt');
    expect(logs).toContain('not redacted SUP-1: Jira refused the edit (500)');
  });

  it('scans again what a mention kept, and stores where it is', async () => {
    const mention = { type: 'mention', attrs: { id: 'x', text: '@Anna Bianchi' } };
    jira.description = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Mario Rossi asks ' }, mention] },
      ],
    };
    await scan();
    expect(jira.description).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '[PERSON] asks ' }, mention] },
      ],
    });
    expect(jira.scans.at(-1)).toBe('[PERSON] asks @Anna Bianchi');
    expect(stored()).toMatchObject({
      fields: {
        description: { findings: [['private_person', 15, 27]], redacted: { PERSON: 1 } },
      },
    });
    // The mention cannot be edited: scanning again writes nothing.
    jira.writes.length = 0;
    await scan();
    expect(jira.writes).toEqual(['state', 'property']);
  });
});

describe('the issue panel', () => {
  it('shows what was redacted and the text as it stands', async () => {
    await scan();
    jira.scans.length = 0;
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanned', redactedAt: expect.any(String) });
    expect(state.fields).toEqual([
      {
        field: 'summary',
        counts: {},
        redacted: { PERSON: 1 },
        masked: 'Login fails for [PERSON]',
        truncated: false,
      },
      {
        field: 'description',
        counts: {},
        redacted: { PERSON: 1 },
        masked: '[PERSON] cannot log in.',
        truncated: false,
      },
    ]);
    expect(jira.scans).toEqual([]);
    expect(jira.pushed).toEqual([]);
  });

  it('masks from the stored findings what was not redacted', async () => {
    jira.editStatus = 500;
    await scan();
    const state = await callPanel('getState');
    expect((state.fields as unknown[])[1]).toEqual({
      field: 'description',
      counts: { PERSON: 1 },
      redacted: {},
      masked: '[PERSON] cannot log in.',
      truncated: false,
    });
  });

  it('queues a scan and shows none of the old findings once the text changed', async () => {
    await scan();
    jira.description = paragraph('Anna Bianchi cannot log in.');
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanning' });
    expect((state.fields as Array<{ field: string; masked: unknown }>)[1]).toMatchObject({
      field: 'description',
      masked: null,
    });
    expect(jira.pushed).toEqual([queued]);
  });

  it('shows the counts, no preview, on a field with more findings than were kept', async () => {
    jira.editStatus = 500;
    await scan();
    (stored().fields as { description: { truncated: boolean } }).description.truncated = true;
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanned' });
    expect((state.fields as unknown[])[1]).toEqual({
      field: 'description',
      counts: { PERSON: 1 },
      redacted: {},
      masked: null,
      truncated: true,
    });
    expect(jira.pushed).toEqual([]);
  });
});

describe('the originals', () => {
  it('are shown to a project admin, newest first, as text', async () => {
    await scan();
    jira.description = paragraph('[PERSON] cannot log in. Ask Anna Bianchi.');
    await scan();
    jira.admin = true;
    const out = await callPanel('reveal');
    expect(out).toEqual({
      allowed: true,
      records: [
        {
          at: expect.any(String),
          fields: { description: '[PERSON] cannot log in. Ask Anna Bianchi.' },
        },
        {
          at: expect.any(String),
          fields: {
            summary: 'Login fails for Mario Rossi',
            description: 'Mario Rossi cannot log in.',
          },
        },
      ],
    });
    expect(logs.join('\n')).not.toContain('Mario');
  });

  it('are refused to anyone else, without reading them', async () => {
    await scan();
    const read = vi.spyOn(jira.secrets, 'get');
    expect(await callPanel('reveal')).toEqual({ allowed: false });
    expect(read).not.toHaveBeenCalled();
  });

  it('are refused when the call has no user', async () => {
    await scan();
    jira.admin = true;
    expect(await callPanel('reveal', null)).toEqual({
      allowed: false,
    });
  });
});

describe('the Rovo action', () => {
  it('reads the redacted issue without scanning again', async () => {
    await scan();
    jira.scans.length = 0;
    expect(await maskedIssue({ context: { jira: { issueKey: 'SUP-1' } } })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
    expect(jira.scans).toEqual([]);
  });

  it('masks from the stored findings what was not redacted', async () => {
    jira.editStatus = 500;
    await scan();
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
    expect(jira.scans).toEqual([]);
  });

  it('scans a field whose text changed since the last scan', async () => {
    await scan();
    jira.description = paragraph('Call Mario Rossi now.');
    jira.scans.length = 0;
    const out = await maskedIssue({ issueKey: 'SUP-1' });
    expect(out).toEqual({ summary: 'Login fails for [PERSON]', description: 'Call [PERSON] now.' });
    expect(jira.scans).toEqual(['Call Mario Rossi now.']);
  });

  it('scans again a field whose stored findings were cut, so none stays readable', async () => {
    jira.editStatus = 500;
    await scan();
    (stored().fields as { description: { truncated: boolean } }).description.truncated = true;
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toMatchObject({
      description: '[PERSON] cannot log in.',
    });
    expect(jira.scans).toEqual(['Mario Rossi cannot log in.']);
  });

  it('asks for an issue when none is given', async () => {
    expect(await maskedIssue({})).toEqual({ error: 'No issue: pass issueKey.' });
  });
});

describe('a user edit during the scan', () => {
  it('is never overwritten when it changes only formatting (B1)', async () => {
    jira.duringScan = () => {
      // Bold, same text: the flat text does not change.
      jira.description = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Mario Rossi cannot log in.', marks: [{ type: 'strong' }] },
            ],
          },
        ],
      };
    };
    await scan();
    expect(jira.edits).toEqual([]);
    expect(JSON.stringify(jira.description)).toContain('strong');
    expect(records()).toBeUndefined();
  });

  it('is never overwritten when it lands while the originals are saved (B1)', async () => {
    jira.afterSecret = () => {
      jira.description = paragraph('Mario Rossi cannot log in. Call Anna Bianchi.');
    };
    await scan();
    expect(jira.edits).toEqual([]);
    expect(jira.description).toEqual(paragraph('Mario Rossi cannot log in. Call Anna Bianchi.'));
    expect(records()).toBeUndefined();
  });
});

describe('a failed edit (B2)', () => {
  /** One stored redaction, sized so that the next record evicts it. */
  function fullOriginals(): unknown[] {
    const record = (summary: string) => ({ at: '2026-01-01T00:00:00.000Z', fields: { summary } });
    const bytes = (summary: string) =>
      Buffer.byteLength(JSON.stringify({ records: [record(summary)] }), 'utf8');
    const pad = 'x'.repeat(MAX_ORIGINALS_BYTES - 50 - bytes(''));
    expect(bytes(pad)).toBeLessThanOrEqual(MAX_ORIGINALS_BYTES);
    return [record(pad)];
  }

  it('puts back the originals it evicted to make room', async () => {
    const before = fullOriginals();
    jira.secrets.set(SECRET_KEY, { records: before });
    jira.editStatus = 400;
    await scan();
    expect(records()).toEqual(before);
  });

  it('puts back the originals when Jira ignores the edit', async () => {
    const before = fullOriginals();
    jira.secrets.set(SECRET_KEY, { records: before });
    jira.allIgnored = true;
    await scan();
    expect(records()).toEqual(before);
  });
});

describe('scans of one issue (B3)', () => {
  it('queue one scan per stale state, however often the panel asks', async () => {
    await callPanel('getState');
    await callPanel('getState');
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });

  it('queue again once that scan ran and the text changed again', async () => {
    await callPanel('getState');
    await scan();
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
    jira.description = paragraph('Anna Bianchi cannot log in.');
    await callPanel('getState');
    expect(jira.pushed).toHaveLength(2);
  });

  it('queue again once the queued mark expired, even if Forge still has it', async () => {
    jira.kv.set(QUEUED_KEY, { token: 'old', until: Date.now() - 1000 });
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });

  it('keep the queued mark when the scan fails, so the panel does not queue on every poll', async () => {
    await callPanel('getState');
    jira.engineFails = true;
    await expect(scan()).rejects.toThrow('engine failed');
    await callPanel('getState');
    expect(jira.pushed).toHaveLength(1);
    // The lock is let go all the same.
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('run one at a time: a second waits and asks the queue to retry', async () => {
    jira.kv.set(LOCK_KEY, { token: 'other', until: Date.now() + 60_000 });
    const out = await scan();
    expect(out).toEqual({
      _retry: true,
      retryOptions: { retryAfter: 60, retryReason: 'FUNCTION_RETRY_REQUEST' },
    });
    expect(jira.scans).toEqual([]);
    expect(jira.writes).toEqual([]);
    expect(jira.kv.get(LOCK_KEY)).toMatchObject({ token: 'other' });
  });

  it('take over a lock whose holder is long gone', async () => {
    jira.kv.set(LOCK_KEY, { token: 'gone', until: Date.now() - 1000 });
    expect(await scan()).toBeUndefined();
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('go through the queue one at a time per issue', async () => {
    await onIssueEvent({ issue: { key: 'SUP-1' } });
    await callPanel('rescan');
    expect(jira.pushed).toEqual([queued, queued]);
  });
});

describe('summary placeholders (R2, nit 1)', () => {
  it('never cut a placeholder in two, and count only those kept', async () => {
    // `[PERSON]` is longer than `Al`: it would end past 255 characters, so it
    // goes, with all that follows it.
    jira.names = ['Al'];
    jira.summary = `${'a'.repeat(250)} Al ok`;
    await scan();
    expect(jira.summary).toBe(`${'a'.repeat(250)} `);
    expect(stored()).toMatchObject({ fields: { summary: { findings: [] } } });
    // No placeholder made it in: none is counted.
    const { summary } = stored().fields as { summary: { redacted?: object } };
    expect(summary.redacted ?? {}).toEqual({});
    // The text cut off is in the originals.
    expect(records()).toMatchObject([{ fields: { summary: `${'a'.repeat(250)} Al ok` } }]);
  });

  it('count only the placeholders that change the text', async () => {
    jira.names = ['[PERSON]'];
    jira.summary = '[PERSON] and Mario Rossi';
    await scan();
    expect(jira.summary).toBe('[PERSON] and [PERSON]');
    expect(stored()).toMatchObject({ fields: { summary: { redacted: { PERSON: 1 } } } });
  });
});

describe('a deleted issue (R3)', () => {
  it('leaves nothing behind: originals, state, lock, queued mark', async () => {
    await scan();
    await callPanel('getState');
    jira.kv.set(LOCK_KEY, { token: 'x', until: 0 });
    jira.kv.set(QUEUED_KEY, { token: 'x', until: 0 });
    await onIssueDeleted({
      eventType: 'avi:jira:deleted:issue',
      issue: { id: '10001', key: 'SUP-1' },
    });
    expect(jira.secrets.size).toBe(0);
    expect(jira.kv.size).toBe(0);
  });
});

describe('a scan of an issue deleted before it ran', () => {
  it('is dropped, not retried', async () => {
    jira.gone = true;
    expect(await scan()).toBeUndefined();
    expect(jira.scans).toEqual([]);
    expect(logs).toEqual(['scan of SUP-1 dropped: the issue is gone']);
  });
});

describe('the issue property (R4)', () => {
  it('is a mirror: changing it unmasks nothing', async () => {
    jira.editStatus = 500;
    await scan();
    const property = jira.properties.get(FINDINGS_PROPERTY) as {
      fields: Record<string, { findings: unknown[] }>;
    };
    for (const field of Object.values(property.fields)) field.findings = [];
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
    expect((await callPanel('getState')).fields).toMatchObject([
      { masked: 'Login fails for [PERSON]' },
      { masked: '[PERSON] cannot log in.' },
    ]);
  });

  it('is not what offers the originals: secret storage is', async () => {
    await scan();
    jira.kv.delete(STATE_KEY);
    expect(await callPanel('getState')).toMatchObject({ hasOriginals: true });
    jira.secrets.clear();
    expect(await callPanel('getState')).toMatchObject({ hasOriginals: false });
  });
});

describe('the Rovo action, for a user who cannot see the issue (R5)', () => {
  it('reads nothing and says nothing', async () => {
    await scan();
    jira.browse = false;
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      error: 'No such issue, or you cannot see it.',
    });
    expect(jira.scans).toEqual([]);
  });
});

describe('a refusal of the originals (nit 4)', () => {
  it('says why', async () => {
    await callPanel('reveal', null);
    await callPanel('reveal');
    expect(logs).toEqual([
      'originals of SUP-1: refused, no user in the call',
      'originals of SUP-1: refused, not a project admin',
    ]);
  });
});
