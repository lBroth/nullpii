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
  /** The project the issue is in. */
  projectId: '10000',
  /** Engine calls on text containing this fail. */
  failOn: null as string | null,
  /** Pushing to the queue fails. */
  pushFails: false,
  /** An edit throws: before Jira applies it, or after. */
  editThrows: null as null | 'before' | 'after',
  /** The status of a property write; 200 accepts it. */
  propertyStatus: 200,
  /** Runs before an atomic swap in the key-value store. */
  beforeSwap: null as null | (() => void),
  /** The status of every read of the issue; 200 serves it. */
  readStatus: 200,
  /** The engine never answers: the run is killed, as by a timeout. */
  hang: false,
  /** The number of events in each push. */
  pushSizes: [] as number[],
  /** Runs once before the next secret is written. */
  beforeSecret: null as null | (() => void),
  /** Secrets written (not deleted). */
  secretSets: 0,
  /** Jira never answers: the run is killed while it waits. */
  jiraHangs: false,
  /** The `Retry-After` of Jira's answers. */
  retryAfter: null as string | null,
  /** Runs after each write to the key-value store. */
  onSet: null as null | ((key: string) => void),
  /** Reads of the scan's attempt count wait for this. */
  gate: null as null | Promise<void>,
  /** Runs on each read of the key-value store, before the value is read. */
  onGet: null as null | ((key: string) => Promise<void>),
  /** Runs on each push, before the events are queued: the events it leaves. */
  onPush: null as null | ((events: unknown[]) => Promise<unknown[]>),
}));

vi.mock('@forge/api', () => {
  const route = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((out, part, i) => out + part + (i < values.length ? String(values[i]) : ''), '');
  const json = (status: number, body: unknown) => ({
    ok: status < 300,
    status,
    headers: { get: (name: string) => (name === 'Retry-After' ? jira.retryAfter : null) },
    json: async () => body,
  });
  const issue = () => ({
    id: '10001',
    fields: {
      summary: jira.summary,
      description: jira.description,
      project: { id: jira.projectId },
    },
  });
  /** Jira as the app (`asUser: false`) or as the calling user. The app may do
   * anything: a permission check made as the app always passes. */
  const requestJira =
    (asUser: boolean) => async (path: string, init?: { method?: string; body?: string }) => {
      if (jira.jiraHangs) return new Promise<never>(() => undefined);
      if (path.startsWith('/rest/api/3/mypermissions')) {
        if (asUser && !jira.browse) return json(404, {});
        const has = (yes: boolean) => ({ havePermission: !asUser || yes });
        return json(200, {
          permissions: { ADMINISTER_PROJECTS: has(jira.admin), BROWSE_PROJECTS: has(jira.browse) },
        });
      }
      const prop = path.match(/\/properties\/(.+)$/);
      if (prop?.[1] !== undefined && init?.method === 'PUT') {
        if (jira.propertyStatus !== 200) return json(jira.propertyStatus, {});
        jira.writes.push('property');
        jira.properties.set(prop[1], JSON.parse(init.body ?? 'null'));
        return json(200, {});
      }
      if (prop?.[1] !== undefined) {
        const value = jira.properties.get(prop[1]);
        return value === undefined ? json(404, {}) : json(200, { value });
      }
      if (jira.gone) return json(404, {});
      if (init?.method !== 'PUT' && jira.readStatus !== 200) return json(jira.readStatus, {});
      if (init?.method === 'PUT') {
        if (jira.editThrows === 'before') throw new Error('network');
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
        if (jira.editThrows === 'after') throw new Error('network');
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
  WhereConditions: {
    beginsWith: (value: string) => ({ condition: 'BEGINS_WITH', values: [value] }),
  },
  kvs: {
    query: () => {
      let prefix = '';
      let limit = 10;
      let from = 0;
      const builder = {
        where: (_property: string, clause: { values: string[] }) => {
          prefix = clause.values[0] ?? '';
          return builder;
        },
        limit: (n: number) => {
          limit = n;
          return builder;
        },
        cursor: (c: string) => {
          from = Number(c);
          return builder;
        },
        getMany: async () => {
          const keys = [...jira.kv.keys()].filter((k) => k.startsWith(prefix)).sort();
          const page = keys.slice(from, from + limit);
          const next = from + limit < keys.length ? String(from + limit) : undefined;
          return {
            results: page.map((key) => ({ key, value: jira.kv.get(key) })),
            ...(next === undefined ? {} : { nextCursor: next }),
          };
        },
      };
      return builder;
    },
    get: async (key: string) => {
      if (key.startsWith('nullpii-attempts:')) await jira.gate;
      await jira.onGet?.(key);
      return jira.kv.get(key);
    },
    set: async (
      key: string,
      value: unknown,
      options?: { keyPolicy?: string; returnValue?: string },
    ) => {
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && jira.kv.has(key)) {
        throw new Error('the key exists');
      }
      if (options?.returnValue === 'PREVIOUS') {
        const before = jira.beforeSwap;
        jira.beforeSwap = null;
        before?.();
      }
      const previous = jira.kv.get(key);
      if (key.startsWith('nullpii-state:')) jira.writes.push('state');
      jira.kv.set(key, structuredClone(value));
      jira.onSet?.(key);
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
      const before = jira.beforeSecret;
      jira.beforeSecret = null;
      before?.();
      jira.secretSets++;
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
    async push(events: unknown) {
      if (jira.pushFails) throw new Error('queue down');
      const all = Array.isArray(events) ? events : [events];
      const list = jira.onPush === null ? all : await jira.onPush(all);
      jira.pushSizes.push(list.length);
      jira.pushed.push(...list);
    }
  },
}));

/** The people the fake engine knows. */
const PEOPLE = ['Mario Rossi', 'Anna Bianchi'];

vi.mock('../src/engine.js', () => ({
  scanText: async (_root: string, text: string) => {
    if (jira.engineFails) throw new Error('engine failed');
    if (jira.hang) return new Promise(() => undefined);
    if (jira.failOn !== null && text.includes(jira.failOn)) throw new Error('engine failed');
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
const {
  maskedIssue,
  onIssueDeleted,
  onIssueEvent,
  onProjectDeleted,
  panel,
  recheckDeletedProjects,
  scanIssue,
} = await import('../src/index.js');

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
  body: { issueKey: 'SUP-1', issueId: '10001' },
  concurrency: { key: 'nullpii-scan-SUP-1', limit: 1 },
};
const INDEX_KEY = 'nullpii-in:10000:10001';
const FAILED_KEY = 'nullpii-failed:10001';
const ATTEMPTS_KEY = 'nullpii-attempts:10001';
/** Where the first pass over a deleted project keeps an issue it still holds. */
const KEPT_KEY = 'nullpii-kept:10000:0:10001';
const DELETED_KEY = 'nullpii-deleted:10001';
/** Jira said it deleted the issue. */
const markDeleted = () => jira.kv.set(DELETED_KEY, { until: Date.now() + 60_000 });
/** A push hook: checks run as soon as they are queued, the rest is queued. */
const runChecksAtOnce = async (events: unknown[]) => {
  const left: unknown[] = [];
  for (const event of events as Parameters<typeof scanIssue>[0][]) {
    if ('forgetIssueId' in event.body) await scanIssue(event);
    else left.push(event);
  }
  return left;
};
/** Runs what is on the queue, and what that queues, until nothing is left. */
const drain = async () => {
  for (let n = 0; jira.pushed.length > 0; n++) {
    if (n > 10_000) throw new Error('the queue never empties');
    const event = jira.pushed.shift() as Parameters<typeof scanIssue>[0];
    await scanIssue(event);
  }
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
  jira.projectId = '10000';
  jira.failOn = null;
  jira.pushFails = false;
  jira.editThrows = null;
  jira.propertyStatus = 200;
  jira.beforeSwap = null;
  jira.readStatus = 200;
  jira.hang = false;
  jira.pushSizes.length = 0;
  jira.beforeSecret = null;
  jira.secretSets = 0;
  jira.jiraHangs = false;
  jira.retryAfter = null;
  jira.onSet = null;
  jira.gate = null;
  jira.onPush = null;
  jira.onGet = null;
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
    await onIssueEvent({
      eventType: 'avi:jira:created:issue',
      issue: { id: '10001', key: 'SUP-1' },
    });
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
    // The counts are stored right after the edit, then the full state.
    expect(jira.writes).toEqual(['secret', 'edit', 'state', 'state', 'property']);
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

  it('run one at a time: a second is queued again, a minute later', async () => {
    jira.kv.set(LOCK_KEY, { token: 'other', until: Date.now() + 60_000 });
    await scan();
    expect(jira.pushed).toEqual([{ ...queued, delayInSeconds: 60 }]);
    expect(jira.scans).toEqual([]);
    expect(jira.writes).toEqual([]);
    expect(jira.kv.get(LOCK_KEY)).toMatchObject({ token: 'other' });
  });

  it('take over a lock whose holder is long gone', async () => {
    jira.kv.set(LOCK_KEY, { token: 'gone', until: Date.now() - 1000 });
    await scan();
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('go through the queue one at a time per issue', async () => {
    await onIssueEvent({ issue: { id: '10001', key: 'SUP-1' } });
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
  it('leaves nothing behind: originals, state, lock, queued mark, index', async () => {
    await scan();
    await callPanel('getState');
    jira.kv.set(LOCK_KEY, { token: 'x', until: 0 });
    jira.kv.set(QUEUED_KEY, { token: 'x', until: 0 });
    jira.kv.set(ATTEMPTS_KEY, { hash: 'x', count: 1 });
    await onIssueDeleted({
      eventType: 'avi:jira:deleted:issue',
      issue: { id: '10001', key: 'SUP-1', fields: { project: { id: '10000' } } },
    });
    expect(jira.secrets.size).toBe(0);
    // Only the mark that Jira deleted it, which expires.
    expect([...jira.kv.keys()]).toEqual([DELETED_KEY]);
  });
});

describe('a scan of an issue deleted before it ran', () => {
  it('is dropped, not retried', async () => {
    jira.gone = true;
    markDeleted();
    await scanIssue({ body: { issueKey: 'SUP-1', issueId: '10001' } });
    expect(jira.scans).toEqual([]);
    expect(logs).toEqual(['scan of SUP-1 dropped: Jira deleted the issue']);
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

describe('an error after the originals are saved (N-1)', () => {
  it('leaves no originals of an issue deleted while it was scanned', async () => {
    jira.duringScan = () => {
      // The user deletes the issue while the model runs.
      if (jira.gone) return;
      jira.gone = true;
      void onIssueDeleted({ issue: { id: '10001', key: 'SUP-1' } });
    };
    await scan();
    expect(jira.secrets.size).toBe(0);
    expect([...jira.kv.keys()]).toEqual([DELETED_KEY]);
    expect(logs).toContain('scan of SUP-1 dropped: Jira deleted the issue');
  });

  it('clears what a scan of a deleted issue left, when retried with its id', async () => {
    jira.secrets.set(SECRET_KEY, { records: [{ at: '1', fields: { summary: 'x' } }] });
    jira.kv.set(STATE_KEY, {});
    jira.gone = true;
    markDeleted();
    await scanIssue({ body: { issueKey: 'SUP-1', issueId: '10001' } });
    expect(jira.secrets.size).toBe(0);
    expect(jira.kv.has(STATE_KEY)).toBe(false);
  });

  it('puts the originals back when the edit throws before Jira applies it', async () => {
    jira.editThrows = 'before';
    await expect(scan()).rejects.toThrow('network');
    expect(jira.summary).toBe('Login fails for Mario Rossi');
    expect(records()).toBeUndefined();
  });

  it('keeps the record when the edit may have landed', async () => {
    jira.editThrows = 'after';
    await expect(scan()).rejects.toThrow('network');
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(records()).toHaveLength(1);
  });
});

describe('a lost takeover of an expired lock (N-2)', () => {
  it('leaves no hold behind for an owner that may have finished', async () => {
    jira.kv.set(LOCK_KEY, { token: 'gone', until: Date.now() - 1000 });
    // Another scan takes the expired lock over first, just before this one.
    jira.beforeSwap = () => {
      jira.kv.set(LOCK_KEY, { token: 'winner', until: Date.now() + 60_000 });
    };
    await scan();
    expect(jira.scans).toEqual([]);
    expect(jira.pushed).toEqual([{ ...queued, delayInSeconds: 60 }]);
    // Neither the winner's hold (it may be done and gone) nor this one's.
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });
});

describe('a scan that keeps failing (N-3)', () => {
  const retried = (retryCount: number) =>
    scanIssue({ body: { issueKey: 'SUP-1', issueId: '10001' }, retryContext: { retryCount } });
  /** Three scans of the same text that fail. */
  const failThrice = async () => {
    jira.engineFails = true;
    await expect(retried(0)).rejects.toThrow('engine failed');
    await expect(retried(1)).rejects.toThrow('engine failed');
    await retried(2);
  };

  it('is retried by the queue before the last attempt', async () => {
    jira.engineFails = true;
    await expect(retried(1)).rejects.toThrow('engine failed');
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
  });

  it('is given up at the last attempt, with a reason code and no text', async () => {
    await failThrice();
    expect(jira.kv.get(FAILED_KEY)).toEqual({
      reason: 'error',
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      at: expect.any(String),
    });
    expect(logs).toContain('scan of SUP-1 given up after 3 attempts: error');
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('is given up at once on a refusal no retry changes', async () => {
    // Jira refuses the app the issue while the model runs.
    jira.duringScan = () => {
      jira.readStatus = 403;
    };
    await scan();
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'jira-403' });
  });

  it('is retried on a 401, which may be a token that expired (nit 5)', async () => {
    jira.duringScan = () => {
      jira.readStatus = 401;
    };
    await expect(scan()).rejects.toThrow('401');
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
  });

  it('stops the panel saying it scans, and queues nothing more', async () => {
    await failThrice();
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'failed', failure: 'error' });
    expect(jira.pushed).toEqual([]);
  });

  it('is tried again when someone asks, and a success clears the failure', async () => {
    // The panel queued the scan that failed.
    await callPanel('getState');
    jira.pushed.length = 0;
    await failThrice();
    jira.engineFails = false;
    await callPanel('rescan');
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
    expect(jira.kv.has(ATTEMPTS_KEY)).toBe(false);
    expect(jira.pushed).toEqual([queued]);
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning' });
    await scan();
    expect(await callPanel('getState')).toMatchObject({ status: 'scanned', failure: null });
    expect(jira.kv.has(ATTEMPTS_KEY)).toBe(false);
  });
});

describe('a scan killed by a timeout (R3-1)', () => {
  /** A run the platform kills: no catch, no finally, the lock stays. */
  const killedRun = async (retryCount?: number) => {
    jira.hang = true;
    void scanIssue({
      body: { issueKey: 'SUP-1', issueId: '10001' },
      ...(retryCount === undefined ? {} : { retryContext: { retryCount } }),
    });
    await new Promise((done) => setTimeout(done, 0));
    jira.hang = false;
    // Its lock outlives it, then expires.
    jira.kv.set(LOCK_KEY, { ...(jira.kv.get(LOCK_KEY) as object), until: Date.now() - 1 });
  };

  it('counts, so the issue is given up after three, not scanned forever', async () => {
    await killedRun();
    await killedRun();
    await killedRun();
    jira.scans.length = 0;
    await scan();
    expect(jira.scans).toEqual([]);
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'stopped' });
    expect(logs).toContain('scan of SUP-1 given up after 3 attempts: stopped');
    expect(await callPanel('getState')).toMatchObject({ status: 'failed', failure: 'stopped' });
  });

  it('counts a retried event meeting a stale lock, without starting over', async () => {
    await killedRun();
    await killedRun(1);
    expect(jira.kv.get(ATTEMPTS_KEY)).toMatchObject({ count: 2 });
  });

  it('is not counted while another scan holds the lock', async () => {
    jira.kv.set(LOCK_KEY, { token: 'other', until: Date.now() + 60_000 });
    await scan();
    await scan();
    expect(jira.kv.has(ATTEMPTS_KEY)).toBe(false);
  });

  it('keeps the reason a scan gave up with', async () => {
    jira.duringScan = () => {
      jira.readStatus = 403;
    };
    await scan();
    jira.duringScan = null;
    jira.readStatus = 200;
    jira.kv.set(ATTEMPTS_KEY, { ...(jira.kv.get(ATTEMPTS_KEY) as object), count: 3 });
    await scan();
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'jira-403' });
    expect(logs).toContain('scan of SUP-1 skipped: given up on this text');
  });
});

describe('a failure on another text (nit 3)', () => {
  it('is past: the panel queues a scan of the new text', async () => {
    jira.engineFails = true;
    await expect(scan()).rejects.toThrow();
    await expect(scan()).rejects.toThrow();
    await scan();
    expect(jira.kv.has(FAILED_KEY)).toBe(true);
    jira.summary = 'Login fails for Anna Bianchi';
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning', failure: null });
    expect(jira.pushed).toEqual([queued]);
  });
});

describe('"Scan again" (nit 4)', () => {
  it('queues once however often it is pressed', async () => {
    await callPanel('rescan');
    await callPanel('rescan');
    expect(jira.pushed).toEqual([queued]);
  });
});

describe('the issue property, refused (nit 2)', () => {
  it('does not fail the scan', async () => {
    jira.propertyStatus = 403;
    await scan();
    expect(stored()).toMatchObject({ fields: { summary: { redacted: { PERSON: 1 } } } });
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
    expect(logs).toContain('scanned SUP-1: the issue property was not written (403)');
  });
});

describe('a job failing before its scan (nit 6)', () => {
  const retried = (retryCount: number) =>
    scanIssue({ body: { issueKey: 'SUP-1', issueId: '10001' }, retryContext: { retryCount } });

  it('is retried by the queue, then given up', async () => {
    jira.readStatus = 500;
    await expect(retried(1)).rejects.toThrow('500');
    await retried(2);
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'jira-500', hash: '' });
    expect(logs).toContain('scan of SUP-1 given up after 3 attempts: jira-500');
  });

  it('is given up at once on a refusal', async () => {
    jira.readStatus = 403;
    await retried(0);
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'jira-403' });
  });

  it('shows as failed, on any text, and queues nothing until a scan works (R4 nit 2)', async () => {
    jira.readStatus = 500;
    await retried(2);
    jira.readStatus = 200;
    expect(await callPanel('getState')).toMatchObject({ status: 'failed', failure: 'jira-500' });
    jira.summary = 'Login fails for Anna Bianchi';
    expect(await callPanel('getState')).toMatchObject({ status: 'failed' });
    expect(jira.pushed).toEqual([]);
    // The edit's own scan works, and clears it.
    await scan();
    expect(await callPanel('getState')).toMatchObject({ status: 'scanned', failure: null });
  });
});

describe('an issue the app cannot find (nit 1)', () => {
  it('keeps its originals: a security level hides it, Jira did not delete it', async () => {
    await scan();
    jira.gone = true;
    await scanIssue({ body: { issueKey: 'SUP-1', issueId: '10001' } });
    expect(records()).toHaveLength(1);
    expect(jira.kv.has(STATE_KEY)).toBe(true);
    expect(logs).toContain('scan of SUP-1 dropped: not found (404)');
  });

  it('keeps them when it vanishes during the scan', async () => {
    await scan();
    const first = records()?.[0];
    jira.summary = 'Call Anna Bianchi';
    jira.duringScan = () => {
      jira.gone = true;
    };
    await scan();
    expect(records()?.[0]).toEqual(first);
    expect(jira.kv.has(STATE_KEY)).toBe(true);
  });

  it('keeps them when a deleted project check cannot find it, before the project is marked', async () => {
    await scan();
    jira.gone = true;
    await scanIssue({ body: { forgetIssueId: '10001', projectId: '10000', pass: 0, checks: 0 } });
    expect(records()).toHaveLength(1);
  });

  it('gets no originals stored once Jira deleted it', async () => {
    markDeleted();
    await scan();
    expect(jira.secretSets).toBe(0);
    expect(jira.summary).toBe('Login fails for Mario Rossi');
  });

  it('gets no originals kept when the run is killed just after Jira deleted it', async () => {
    jira.beforeSecret = () => {
      markDeleted();
      // Nothing after the write gets to run.
      jira.jiraHangs = true;
    };
    void scan();
    await new Promise((done) => setTimeout(done, 0));
    expect(jira.secrets.size).toBe(0);
  });

  it('gets no originals kept when Jira deletes it as they are written', async () => {
    // Deleted, and cleared, just before the secret lands.
    jira.beforeSecret = () => {
      jira.gone = true;
      markDeleted();
    };
    await scan();
    expect(jira.secrets.size).toBe(0);
  });
});

describe('a scan given up, then a user edit', () => {
  it('scans the edit and forgets the failure', async () => {
    jira.engineFails = true;
    await expect(scan()).rejects.toThrow();
    await expect(scan()).rejects.toThrow();
    await scan();
    expect(jira.kv.has(FAILED_KEY)).toBe(true);
    jira.engineFails = false;
    // The user's edit queues its own scan, which works.
    jira.summary = 'Login fails for Anna Bianchi';
    await scan();
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
    jira.description = paragraph('Anna Bianchi cannot log in.');
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning', failure: null });
  });
});

describe('a queue that fails (nit 4)', () => {
  it('leaves no queued mark, so the next poll queues', async () => {
    jira.pushFails = true;
    await expect(callPanel('getState')).rejects.toThrow('queue down');
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
    jira.pushFails = false;
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });
});

describe('the counts of a redaction (nit 5)', () => {
  it('are stored even when the scan fails after the edit', async () => {
    const mention = { type: 'mention', attrs: { id: 'x', text: '@Anna Bianchi' } };
    jira.description = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Mario Rossi asks ' }, mention] },
      ],
    };
    // The scan of what the mention kept fails.
    jira.failOn = '[PERSON] asks';
    await expect(scan()).rejects.toThrow('engine failed');
    expect(stored()).toMatchObject({
      redactedAt: expect.any(String),
      fields: {
        summary: { redacted: { PERSON: 1 } },
        description: { findings: [], truncated: true, redacted: { PERSON: 1 } },
      },
    });
    // Cut: the Rovo action scans the field again rather than trust it.
    jira.failOn = null;
    jira.scans.length = 0;
    await maskedIssue({ issueKey: 'SUP-1' });
    expect(jira.scans).toEqual(['[PERSON] asks @Anna Bianchi']);
  });
});

describe('a deleted project (nit 6)', () => {
  it('has each of its issues checked, and the gone ones forgotten', async () => {
    await scan();
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
    jira.gone = true;
    await onProjectDeleted({ project: { id: 10000 } });
    expect(jira.pushed).toEqual([{ body: { forgetProject: '10000', pass: 0 } }]);
    await drain();
    expect(jira.secrets.size).toBe(0);
    expect([...jira.kv.keys()]).toEqual(['nullpii-deleted-project:10000']);
  });

  it('keeps an issue that moved to another project, noted there', async () => {
    await scan();
    jira.projectId = '20000';
    await onProjectDeleted({ project: { id: '10000' } });
    await drain();
    expect(records()).toHaveLength(1);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get('nullpii-in:20000:10001')).toBe('10001');
  });

  it('finds every issue, a page per run, at most 50 a push (R3-3)', async () => {
    for (let i = 0; i < 250; i++) jira.kv.set(`nullpii-in:10000:${i}`, String(i));
    jira.kv.set('nullpii-in:100001:9', '9');
    jira.gone = true;
    await onProjectDeleted({ project: { id: '10000' } });
    const checked: string[] = [];
    let pages = 0;
    let nextPages = 0;
    for (let n = 0; jira.pushed.length > 0 && n < 10_000; n++) {
      const event = jira.pushed.shift() as Parameters<typeof scanIssue>[0];
      if ('forgetIssueId' in event.body) checked.push(event.body.forgetIssueId);
      if ('forgetProject' in event.body) pages++;
      // The next page waits a little (R5 nit 5).
      if ('forgetProject' in event.body && event.delayInSeconds === 5) nextPages++;
      await scanIssue(event);
    }
    expect(new Set(checked).size).toBe(250);
    // Five pages of 50, and the run that finds none left.
    expect(pages).toBe(6);
    expect(Math.max(...jira.pushSizes)).toBeLessThanOrEqual(50);
    expect(nextPages).toEqual(5);
    expect(jira.kv.get('nullpii-in:100001:9')).toBe('9');
  });

  it('checks again, later, an issue Jira has not purged yet (R3-3)', async () => {
    await scan();
    await onProjectDeleted({ project: { id: '10000' } });
    // The page, then the check: the issue is still there.
    await scanIssue(jira.pushed.shift() as Parameters<typeof scanIssue>[0]);
    await scanIssue(jira.pushed.shift() as Parameters<typeof scanIssue>[0]);
    expect(jira.pushed).toContainEqual({
      body: { forgetIssueId: '10001', projectId: '10000', pass: 0, checks: 1 },
      concurrency: { key: 'nullpii-check', limit: 5 },
      delayInSeconds: 900,
    });
    expect(records()).toHaveLength(1);
    jira.gone = true;
    await drain();
    expect(jira.secrets.size).toBe(0);
  });

  it('keeps an issue Jira still serves after every check', async () => {
    await scan();
    await onProjectDeleted({ project: { id: '10000' } });
    await drain();
    expect(records()).toHaveLength(1);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(logs).toContain('issue 10001: still in deleted project 10000 after 8 checks: kept');
  });
});

describe('a moved issue (R3-2)', () => {
  const moved = (projectId: string) =>
    onIssueEvent({
      eventType: 'avi:jira:updated:issue',
      issue: { id: '10001', key: 'NEW-1', fields: { project: { id: projectId } } },
      changelog: { items: [{ field: 'project' }, { field: 'Key' }] },
    });

  it('is noted under its new project, with no scan queued', async () => {
    await scan();
    jira.projectId = '20000';
    await moved('20000');
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get('nullpii-in:20000:10001')).toBe('10001');
  });

  it('is forgotten when the new project is deleted', async () => {
    await scan();
    jira.projectId = '20000';
    await moved('20000');
    jira.gone = true;
    await onProjectDeleted({ project: { id: '20000' } });
    await drain();
    expect(jira.secrets.size).toBe(0);
  });

  it('is noted under its project on any event, once the app knows it', async () => {
    await scan();
    await onIssueEvent({
      issue: { id: '10001', key: 'NEW-1', fields: { project: { id: '20000' } } },
      changelog: { items: [{ field: 'status' }] },
    });
    expect(jira.kv.get('nullpii-in:20000:10001')).toBe('10001');
  });

  it('is not noted on other events when the app keeps nothing about it', async () => {
    await onIssueEvent({
      issue: { id: '10001', key: 'SUP-1', fields: { project: { id: '20000' } } },
      changelog: { items: [{ field: 'status' }] },
    });
    expect(jira.kv.size).toBe(0);
  });

  it('is noted by its move even before its first scan', async () => {
    await moved('20000');
    expect(jira.kv.get('nullpii-in:20000:10001')).toBe('10001');
  });

  it('keeps the move when its first scan read the project before it (R4 nit 3)', async () => {
    let open: () => void = () => undefined;
    jira.gate = new Promise<void>((done) => {
      open = done;
    });
    // The scan has read the issue in 10000; the issue moves meanwhile.
    const running = scan();
    await new Promise((done) => setTimeout(done, 0));
    jira.projectId = '20000';
    await moved('20000');
    open();
    await running;
    expect(jira.kv.get('nullpii-project-of:10001')).toBe('20000');
    expect(jira.kv.get('nullpii-in:20000:10001')).toBe('10001');
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });
});

describe('a check of a deleted project issue (R4-1)', () => {
  const CHECKING_KEY = 'nullpii-checking:10000:10001';
  const CHECK_LIMIT = { key: 'nullpii-check', limit: 5 };
  /** A scanned issue, its project deleted, the first page run: its check is queued. */
  const checkQueued = async () => {
    await scan();
    await onProjectDeleted({ project: { id: '10000' } });
    await scanIssue(jira.pushed.shift() as Parameters<typeof scanIssue>[0]);
    const check = jira.pushed.find((e) => 'forgetIssueId' in (e as { body: object }).body);
    jira.pushed.length = 0;
    return check as Parameters<typeof scanIssue>[0];
  };

  it('is queued at most 5 at a time, its note set aside, not dropped', async () => {
    const check = await checkQueued();
    expect(check).toMatchObject({ concurrency: CHECK_LIMIT });
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get(CHECKING_KEY)).toBe('10001');
  });

  it('given up keeps the issue for the next pass, and the pass ends', async () => {
    await scan();
    await onProjectDeleted({ project: { id: '10000' } });
    jira.readStatus = 403;
    await drain();
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('given up puts the issue back on the project notes', async () => {
    const check = await checkQueued();
    jira.readStatus = 403;
    await scanIssue(check);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
    expect(records()).toHaveLength(1);
    expect(logs).toContain('check of issue 10001 given up after 1 attempts (403)');
  });

  it('given up after three failures puts it back too', async () => {
    const check = await checkQueued();
    jira.readStatus = 401;
    await expect(scanIssue(check)).rejects.toThrow('401');
    await scanIssue({ ...check, retryContext: { retryCount: 2 } });
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
  });

  it('waits as long as Jira asks when rate limited, uncounted', async () => {
    const check = await checkQueued();
    jira.readStatus = 429;
    jira.retryAfter = '120';
    await scanIssue({ ...check, retryContext: { retryCount: 5 } });
    expect(jira.pushed).toEqual([
      { ...check, body: { ...check.body, waits: 1 }, delayInSeconds: 120 },
    ]);
    expect(jira.kv.has(CHECKING_KEY)).toBe(true);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('waits a minute on a server error, and at most 15 minutes', async () => {
    const check = await checkQueued();
    jira.readStatus = 503;
    await scanIssue(check);
    jira.retryAfter = '5000';
    await scanIssue(check);
    expect(jira.pushed).toEqual([
      { ...check, body: { ...check.body, waits: 1 }, delayInSeconds: 60 },
      { ...check, body: { ...check.body, waits: 1 }, delayInSeconds: 900 },
    ]);
  });

  it('keeps the issue for the next pass after 10 waits (R5-1)', async () => {
    let event = await checkQueued();
    jira.readStatus = 503;
    for (let n = 0; n < 10; n++) {
      await scanIssue(event);
      event = jira.pushed.shift() as Parameters<typeof scanIssue>[0];
    }
    expect(event.body).toMatchObject({ waits: 10 });
    await scanIssue(event);
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
  });

  it('that ends before its note is set aside leaves nothing behind (R5 nit 3)', async () => {
    await scan();
    jira.gone = true;
    await onProjectDeleted({ project: { id: '10000' } });
    // The checks run as soon as they are queued.
    jira.onPush = runChecksAtOnce;
    await drain();
    expect([...jira.kv.keys()]).toEqual(['nullpii-deleted-project:10000']);
  });

  it('keeps the issue once the project mark is gone', async () => {
    const check = await checkQueued();
    jira.kv.set('nullpii-deleted-project:10000', { until: Date.now() - 1 });
    jira.readStatus = 429;
    await scanIssue(check);
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
  });

  it('forgets the issue once Jira purges it', async () => {
    const check = await checkQueued();
    jira.gone = true;
    await scanIssue(check);
    expect(jira.secrets.size).toBe(0);
    expect([...jira.kv.keys()]).toEqual(['nullpii-deleted-project:10000']);
  });
});

describe('an issue a deleted project still holds (R4 nit 1)', () => {
  const MARK = 'nullpii-deleted-project:10000';
  const due = () => {
    const mark = jira.kv.get(MARK) as { until: number; recheckAt: number };
    jira.kv.set(MARK, { ...mark, recheckAt: Date.now() - 1 });
  };
  /** Scanned, its project deleted, every first check finds it still there. */
  const keptAfterFirstChecks = async () => {
    await scan();
    await onProjectDeleted({ project: { id: '10000' } });
    await drain();
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
  };

  it('is checked again every 6 hours', async () => {
    await keptAfterFirstChecks();
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([]);
    due();
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([{ body: { forgetProject: '10000', pass: 1 } }]);
    const mark = jira.kv.get(MARK) as { recheckAt: number };
    expect(mark.recheckAt).toBeGreaterThan(Date.now() + 5 * 3600 * 1000);
    // Once only: still there, kept for the next pass.
    await drain();
    expect(logs).toContain('issue 10001: still in deleted project 10000 after 8 checks: kept');
    expect(jira.kv.has(KEPT_KEY)).toBe(false);
    expect(jira.kv.get('nullpii-kept:10000:1:10001')).toBe(1);
    // Purged later: the next pass forgets it.
    jira.gone = true;
    due();
    await recheckDeletedProjects();
    await drain();
    expect(jira.secrets.size).toBe(0);
  });

  it('leaves no note behind once Jira deletes it', async () => {
    await keptAfterFirstChecks();
    await onIssueDeleted({ issue: { id: '10001', key: 'SUP-1' } });
    expect([...jira.kv.keys()].sort()).toEqual([MARK, DELETED_KEY]);
  });

  it('gets a pass started again when the run stops before it is queued (R5 nit 1)', async () => {
    await keptAfterFirstChecks();
    due();
    jira.pushFails = true;
    await expect(recheckDeletedProjects()).rejects.toThrow('queue down');
    expect(jira.kv.get(MARK)).toMatchObject({ pass: 0 });
    jira.pushFails = false;
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([{ body: { forgetProject: '10000', pass: 1 } }]);
  });

  it('gets no pass when the last one kept nothing (R5 nit 4)', async () => {
    await keptAfterFirstChecks();
    jira.gone = true;
    due();
    await recheckDeletedProjects();
    await drain();
    // Pass 1 forgot the issue: nothing is left to check.
    due();
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([]);
    const mark = jira.kv.get(MARK) as { pass: number; recheckAt: number };
    expect(mark.pass).toBe(1);
    expect(mark.recheckAt).toBeGreaterThan(Date.now());
  });

  it('that moved is set aside nowhere when its check ends first (R5 nit 3)', async () => {
    await keptAfterFirstChecks();
    jira.projectId = '20000';
    jira.onPush = runChecksAtOnce;
    due();
    await recheckDeletedProjects();
    await drain();
    const left = [...jira.kv.keys()].filter((k) => /^nullpii-(checking|kept|in):/.test(k));
    expect(left).toEqual(['nullpii-in:20000:10001']);
  });

  it('keeps a newer pass note from a late duplicate check (R6 nit 1)', async () => {
    await keptAfterFirstChecks();
    for (const _ of [1, 2]) {
      due();
      await recheckDeletedProjects();
      await drain();
    }
    // Pass 2 kept it where pass 1 read it from.
    expect(jira.kv.get(KEPT_KEY)).toBe(2);
    // A pass 1 check run again, late.
    await scanIssue({ body: { forgetIssueId: '10001', projectId: '10000', pass: 1, checks: 7 } });
    expect(jira.kv.get(KEPT_KEY)).toBe(2);
  });

  it('is kept for good once the project mark expires', async () => {
    await keptAfterFirstChecks();
    jira.kv.set(MARK, { until: Date.now() - 1, recheckAt: Date.now() - 1 });
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([]);
  });
});

describe('a note setting aside (R6 nit 2)', () => {
  it('leaves no checking key when the check ends while the note is set aside', async () => {
    await scan();
    jira.gone = true;
    await onProjectDeleted({ project: { id: '10000' } });
    jira.onGet = async (key) => {
      if (key !== INDEX_KEY) return;
      jira.onGet = null;
      // The check, queued just before, runs now.
      const check = jira.pushed.find((e) => 'forgetIssueId' in (e as { body: object }).body);
      jira.pushed.splice(jira.pushed.indexOf(check), 1);
      await scanIssue(check as Parameters<typeof scanIssue>[0]);
    };
    await drain();
    expect([...jira.kv.keys()]).toEqual(['nullpii-deleted-project:10000']);
  });
});

describe('a note a move race took away (R6 nit 3)', () => {
  it('is written again by the next issue event', async () => {
    await scan();
    jira.kv.delete(INDEX_KEY);
    await onIssueEvent({
      issue: { id: '10001', key: 'SUP-1', fields: { project: { id: '10000' } } },
      changelog: { items: [{ field: 'status' }] },
    });
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
  });

  it('is not taken by a first scan reading the record mid-move', async () => {
    const NEW_KEY = 'nullpii-in:20000:10001';
    const RECORD = 'nullpii-project-of:10001';
    // A move event has noted the issue under 20000 but not recorded it yet.
    jira.kv.set(RECORD, '10000');
    jira.kv.set(NEW_KEY, '10001');
    jira.projectId = '20000';
    let reads = 0;
    jira.onGet = async (key) => {
      if (key !== RECORD || ++reads < 2) return;
      // The event records it right after the scan's first read.
      jira.kv.set(RECORD, '20000');
    };
    await scan();
    expect(jira.kv.get(NEW_KEY)).toBe('10001');
  });
});

describe('the first note of an issue (R5 nit 2)', () => {
  it('is on the project before the issue is: a run stopped between keeps it findable', async () => {
    // The run stops right after the first of its two writes.
    jira.onSet = (key) => {
      if (key !== INDEX_KEY && key !== 'nullpii-project-of:10001') return;
      jira.onSet = null;
      throw new Error('stopped');
    };
    await scan().catch(() => undefined);
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
  });

  it('is taken back when the issue is already noted elsewhere', async () => {
    jira.kv.set('nullpii-project-of:10001', '20000');
    await scan();
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('is not written without a project', async () => {
    jira.projectId = '';
    await scan();
    expect([...jira.kv.keys()].filter((k) => k.startsWith('nullpii-in:'))).toEqual([]);
  });
});

describe('a deletion while the state is written (R4 nit 4)', () => {
  it('leaves no state behind', async () => {
    jira.onSet = (key) => {
      if (!key.startsWith('nullpii-state:')) return;
      jira.onSet = null;
      void onIssueDeleted({ issue: { id: '10001', key: 'SUP-1' } });
    };
    await scan();
    expect(jira.kv.has(STATE_KEY)).toBe(false);
    expect(jira.secrets.size).toBe(0);
  });
});
