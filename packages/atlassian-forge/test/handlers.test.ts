// SPDX-License-Identifier: Apache-2.0
// The handlers against a fake Jira, key-value store, queue and an engine that finds known names.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../src/adf.js';
import { FINDINGS_PROPERTY } from '../src/findings.js';
import { MAX_ORIGINALS_BYTES } from '../src/originals.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.js';

const paragraph = (text: string): AdfNode =>
  ({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }) as AdfNode;

const { jira, fresh } = vi.hoisted(() => {
  const fresh = () => ({
    summary: 'Login fails for Mario Rossi',
    description: null as unknown,
    projectId: '10000',
    properties: new Map<string, unknown>(),
    kv: new Map<string, unknown>(),
    secrets: new Map<string, unknown>(),
    pushed: [] as unknown[],
    pushSizes: [] as number[],
    /** Texts the engine scanned. */
    scans: [] as string[],
    /** `secret`, `edit`, `state` and `property` writes, in order. */
    writes: [] as string[],
    /** The query string of every edit. */
    edits: [] as string[],
    secretSets: 0,
    /** Extra names the engine finds. */
    names: [] as string[],
    /** Status of an edit that skips notifications; 204 accepts it. */
    quietStatus: 204,
    /** Jira accepts the edit that skips notifications, and ignores it. */
    quietIgnored: false,
    allIgnored: false,
    /** Jira answers an edit with 204 and no body. */
    noBody: false,
    editStatus: 204,
    editThrows: null as null | 'before' | 'after',
    propertyStatus: 200,
    readStatus: 200,
    /** GETs that asked Jira for an issue's summary and description. */
    textReads: 0,
    retryAfter: null as string | null,
    admin: false,
    jiraAdmin: false,
    browse: true,
    /** Jira answers 404 for the issue. */
    gone: false,
    engineFails: false,
    /** Engine calls on text containing this fail. */
    failOn: null as string | null,
    /** The engine, or Jira, never answers: the run is killed as by a timeout. */
    hang: false,
    jiraHangs: false,
    pushFails: false,
    duringScan: null as null | (() => void),
    /** One-shot hooks around the next secret write and the next atomic swap. */
    beforeSecret: null as null | (() => void),
    afterSecret: null as null | (() => void),
    beforeSwap: null as null | (() => void),
    onSet: null as null | ((key: string) => void),
    onGet: null as null | ((key: string) => Promise<void>),
    /** Reads of the attempt count wait for this. */
    gate: null as null | Promise<void>,
    /** Runs on each push; returns the events left to queue. */
    onPush: null as null | ((events: unknown[]) => Promise<unknown[]>),
  });
  return { jira: fresh(), fresh };
});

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
  // A permission check made as the app always passes.
  const requestJira =
    (asUser: boolean) => async (path: string, init?: { method?: string; body?: string }) => {
      if (jira.jiraHangs) return new Promise<never>(() => undefined);
      if (path.startsWith('/rest/api/3/mypermissions')) {
        if (asUser && !jira.browse) return json(404, {});
        const has = (yes: boolean) => ({ havePermission: !asUser || yes });
        return json(200, {
          permissions: {
            ADMINISTER: has(jira.jiraAdmin),
            ADMINISTER_PROJECTS: has(jira.admin),
            BROWSE_PROJECTS: has(jira.browse),
          },
        });
      }
      if (path.startsWith('/rest/api/3/project/search')) {
        // One project a page, so that listing has to page.
        const projects = [
          { id: '10000', key: 'SUP', name: 'Support' },
          { id: '20000', key: 'OPS', name: 'Operations' },
        ];
        const at = Number(path.match(/startAt=(\d+)/)?.[1] ?? 0);
        return json(200, { values: projects.slice(at, at + 1), isLast: at + 1 >= projects.length });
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
      if (init?.method !== 'PUT' && path.includes('summary')) jira.textReads += 1;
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

const PEOPLE = ['Mario Rossi', 'Anna Bianchi'];

vi.mock('../src/engine.js', () => ({
  scanText: async (_root: string, text: string, kinds: readonly string[]) => {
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
    return { masked: '', findings: findings.filter((f) => kinds.includes(f.label)) };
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
  settingsPage,
} = await import('../src/index.js');

type QueueEvent = Parameters<typeof scanIssue>[0] & { readonly delayInSeconds?: number };

const SECRET_KEY = 'nullpii-originals:10001';
const STATE_KEY = 'nullpii-state:10001';
const LOCK_KEY = 'nullpii-lock:10001';
const QUEUED_KEY = 'nullpii-queued:10001';
const INDEX_KEY = 'nullpii-in:10000:10001';
const MOVED_INDEX_KEY = 'nullpii-in:20000:10001';
const PROJECT_OF_KEY = 'nullpii-project-of:10001';
const FAILED_KEY = 'nullpii-failed:10001';
const ATTEMPTS_KEY = 'nullpii-attempts:10001';
const CHECKING_KEY = 'nullpii-checking:10000:10001';
/** Where the first pass over a deleted project keeps an issue. */
const KEPT_KEY = 'nullpii-kept:10000:0:10001';
const DELETED_KEY = 'nullpii-deleted:10001';
const PROJECT_MARK = 'nullpii-deleted-project:10000';
const CHECK_LIMIT = { key: 'nullpii-check', limit: 5 };
const issueContext = {
  extension: { issue: { key: 'SUP-1', id: '10001' }, project: { id: '10000' } },
};
const queued = {
  body: { issueKey: 'SUP-1', issueId: '10001' },
  concurrency: { key: 'nullpii-scan-SUP-1', limit: 1 },
};

/** A resolver call as Forge makes it: the user comes from the runtime, not the page. */
const callResolver = (
  definitions: unknown,
  call: { functionKey: string; payload?: object },
  principal: object | null = { accountId: 'user-1' },
) =>
  (definitions as (request: object, runtime: object) => Promise<Record<string, unknown>>)(
    { call, context: issueContext },
    { principal: principal ?? undefined },
  );
const callPanel = (functionKey: string, principal?: object | null) =>
  callResolver(panel, { functionKey }, principal);
const callSettings = (functionKey: string, payload?: object) =>
  callResolver(settingsPage, { functionKey, ...(payload === undefined ? {} : { payload }) });
const SETTINGS_KEY = 'nullpii-settings';
/** Stores settings as the admin page would: scanning on, with `patch`. */
const configure = (patch: Partial<Settings> = {}) =>
  jira.kv.set(SETTINGS_KEY, { ...DEFAULT_SETTINGS, enabled: true, ...patch });
/** What the app keeps in the store besides the site's settings. */
const keptKeys = () => [...jira.kv.keys()].filter((k) => k !== SETTINGS_KEY);
const stored = () => jira.kv.get(STATE_KEY) as Record<string, unknown>;
const records = () => (jira.secrets.get(SECRET_KEY) as { records: unknown[] } | undefined)?.records;
const scan = () => scanIssue({ body: { issueKey: 'SUP-1' } });
const scanWithId = () => scanIssue({ body: queued.body });
const retried = (retryCount: number) =>
  scanIssue({ body: queued.body, retryContext: { retryCount } });
const check = (pass: number, checks: number) =>
  scanIssue({ body: { forgetIssueId: '10001', projectId: '10000', pass, checks } });
const next = () => jira.pushed.shift() as QueueEvent;
const created = () =>
  onIssueEvent({ issue: { id: '10001', key: 'SUP-1', fields: { project: { id: '10000' } } } });
const deleteIssue = () => onIssueDeleted({ issue: { id: '10001', key: 'SUP-1' } });
const deleteProject = (id: string | number = '10000') => onProjectDeleted({ project: { id } });
const markDeleted = () => jira.kv.set(DELETED_KEY, { until: Date.now() + 60_000 });
const tick = () => new Promise((done) => setTimeout(done, 0));
/** The stored description findings marked cut, as when a field had too many. */
const cutStoredDescription = () => {
  (stored().fields as { description: { truncated: boolean } }).description.truncated = true;
};
const withMention = () => {
  const mention = { type: 'mention', attrs: { id: 'x', text: '@Anna Bianchi' } };
  jira.description = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Mario Rossi asks ' }, mention] },
    ],
  };
  return mention;
};
/** Three scans of the same text fail: the third gives up. */
const failThrice = async () => {
  jira.engineFails = true;
  await expect(retried(0)).rejects.toThrow('engine failed');
  await expect(retried(1)).rejects.toThrow('engine failed');
  await retried(2);
};
/** A push hook: checks run as soon as they are queued, the rest is queued. */
const runChecksAtOnce = async (events: unknown[]) => {
  const left: unknown[] = [];
  for (const event of events as QueueEvent[]) {
    if ('forgetIssueId' in event.body) await scanIssue(event);
    else left.push(event);
  }
  return left;
};
/** Runs the queue until it is empty. */
const drain = async () => {
  for (let n = 0; jira.pushed.length > 0; n++) {
    if (n > 10_000) throw new Error('the queue never empties');
    await scanIssue(next());
  }
};

let logs: string[] = [];

beforeEach(() => {
  Object.assign(jira, fresh(), { description: paragraph('Mario Rossi cannot log in.') });
  configure();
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

describe('a scan', () => {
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

  it.each([
    [
      'refuses to skip it',
      () => {
        jira.quietStatus = 403;
      },
    ],
    [
      'ignores the edit that skips it',
      () => {
        jira.quietIgnored = true;
      },
    ],
  ])('edits again, with the email, when Jira %s', async (_, setup) => {
    setup();
    await scan();
    expect(jira.edits).toEqual(['notifyUsers=false&returnIssue=true', 'returnIssue=true']);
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
    await onIssueEvent({
      issue: { key: 'SUP-1' },
      changelog: { items: [{ field: 'description' }] },
    });
    await scan();
    expect(jira.writes).toEqual(['state', 'property']);
    expect(records()).toHaveLength(1);
    expect(stored()).toMatchObject({
      redactedAt: expect.any(String),
      fields: { summary: { redacted: { PERSON: 1 } } },
    });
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
    const mention = withMention();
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

  it('stores the counts even when it fails after the edit', async () => {
    withMention();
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

  it('never cuts a summary placeholder in two, and counts only those kept', async () => {
    // `[PERSON]` would end past 255 characters: it goes, with all that follows it.
    jira.names = ['Al'];
    jira.summary = `${'a'.repeat(250)} Al ok`;
    await scan();
    expect(jira.summary).toBe(`${'a'.repeat(250)} `);
    expect(stored()).toMatchObject({ fields: { summary: { findings: [] } } });
    const { summary } = stored().fields as { summary: { redacted?: object } };
    expect(summary.redacted ?? {}).toEqual({});
    expect(records()).toMatchObject([{ fields: { summary: `${'a'.repeat(250)} Al ok` } }]);
  });

  it('counts only the placeholders that change the text', async () => {
    jira.names = ['[PERSON]'];
    jira.summary = '[PERSON] and Mario Rossi';
    await scan();
    expect(jira.summary).toBe('[PERSON] and [PERSON]');
    expect(stored()).toMatchObject({ fields: { summary: { redacted: { PERSON: 1 } } } });
  });
});

describe('a user edit during the scan', () => {
  it('is not overwritten: the scan writes no edit', async () => {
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

  it('is never overwritten when it changes only formatting', async () => {
    jira.duringScan = () => {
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

  it('is never overwritten when it lands while the originals are saved', async () => {
    jira.afterSecret = () => {
      jira.description = paragraph('Mario Rossi cannot log in. Call Anna Bianchi.');
    };
    await scan();
    expect(jira.edits).toEqual([]);
    expect(jira.description).toEqual(paragraph('Mario Rossi cannot log in. Call Anna Bianchi.'));
    expect(records()).toBeUndefined();
  });
});

describe('a failed edit', () => {
  /** One stored redaction, sized so that the next record evicts it. */
  function fullOriginals(): unknown[] {
    const record = (summary: string) => ({ at: '2026-01-01T00:00:00.000Z', fields: { summary } });
    const bytes = (summary: string) =>
      Buffer.byteLength(JSON.stringify({ records: [record(summary)] }), 'utf8');
    const pad = 'x'.repeat(MAX_ORIGINALS_BYTES - 50 - bytes(''));
    expect(bytes(pad)).toBeLessThanOrEqual(MAX_ORIGINALS_BYTES);
    return [record(pad)];
  }

  it.each([
    [
      'refuses',
      () => {
        jira.editStatus = 400;
      },
    ],
    [
      'ignores',
      () => {
        jira.allIgnored = true;
      },
    ],
  ])('puts back the originals it evicted when Jira %s the edit', async (_, setup) => {
    const before = fullOriginals();
    jira.secrets.set(SECRET_KEY, { records: before });
    setup();
    await scan();
    expect(records()).toEqual(before);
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
    cutStoredDescription();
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

  it('queues one scan per stale state, however often it asks', async () => {
    await callPanel('getState');
    await callPanel('getState');
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });

  it('queues again once that scan ran and the text changed again', async () => {
    await callPanel('getState');
    await scan();
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
    jira.description = paragraph('Anna Bianchi cannot log in.');
    await callPanel('getState');
    expect(jira.pushed).toHaveLength(2);
  });

  it('queues again once the queued mark expired, even if Forge still has it', async () => {
    jira.kv.set(QUEUED_KEY, { token: 'old', until: Date.now() - 1000 });
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });

  it('keeps the queued mark when the scan fails, so it does not queue on every poll', async () => {
    await callPanel('getState');
    jira.engineFails = true;
    await expect(scan()).rejects.toThrow('engine failed');
    await callPanel('getState');
    expect(jira.pushed).toHaveLength(1);
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('leaves no queued mark when the queue fails, so the next poll queues', async () => {
    jira.pushFails = true;
    await expect(callPanel('getState')).rejects.toThrow('queue down');
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
    jira.pushFails = false;
    await callPanel('getState');
    expect(jira.pushed).toEqual([queued]);
  });

  it('queues "Scan again" once however often it is pressed', async () => {
    await callPanel('rescan');
    await callPanel('rescan');
    expect(jira.pushed).toEqual([queued]);
  });
});

describe('the scan lock', () => {
  it('runs one scan at a time: a second is queued again, a minute later', async () => {
    jira.kv.set(LOCK_KEY, { token: 'other', until: Date.now() + 60_000 });
    await scan();
    expect(jira.pushed).toEqual([{ ...queued, delayInSeconds: 60 }]);
    expect(jira.scans).toEqual([]);
    expect(jira.writes).toEqual([]);
    expect(jira.kv.get(LOCK_KEY)).toMatchObject({ token: 'other' });
  });

  it('is taken over when its holder is long gone', async () => {
    jira.kv.set(LOCK_KEY, { token: 'gone', until: Date.now() - 1000 });
    await scan();
    expect(jira.summary).toBe('Login fails for [PERSON]');
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('leaves no hold behind when another scan wins the takeover', async () => {
    jira.kv.set(LOCK_KEY, { token: 'gone', until: Date.now() - 1000 });
    jira.beforeSwap = () => {
      jira.kv.set(LOCK_KEY, { token: 'winner', until: Date.now() + 60_000 });
    };
    await scan();
    expect(jira.scans).toEqual([]);
    expect(jira.pushed).toEqual([{ ...queued, delayInSeconds: 60 }]);
    // Neither the winner's hold (it may be done and gone) nor this one's.
    expect(jira.kv.has(LOCK_KEY)).toBe(false);
  });

  it('goes with the queue one scan at a time per issue', async () => {
    await onIssueEvent({ issue: { id: '10001', key: 'SUP-1' } });
    await callPanel('rescan');
    expect(jira.pushed).toEqual([queued, queued]);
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
    const before = logs.length;
    expect(await callPanel('reveal')).toEqual({ allowed: false, seenBy: 'project-admins' });
    expect(read).not.toHaveBeenCalled();
    expect(logs.slice(before)).toEqual(['originals of SUP-1: refused, not a project admin']);
  });

  it('are refused when the call has no user', async () => {
    await scan();
    jira.admin = true;
    const before = logs.length;
    expect(await callPanel('reveal', null)).toEqual({ allowed: false, seenBy: 'project-admins' });
    expect(logs.slice(before)).toEqual(['originals of SUP-1: refused, no user in the call']);
  });
});

describe('the settings', () => {
  const ORIGINAL = {
    summary: 'Login fails for Mario Rossi',
    description: 'Mario Rossi cannot log in.',
  };
  const untouched = () => {
    expect(jira.scans).toEqual([]);
    expect(jira.writes).toEqual([]);
    expect(jira.summary).toBe(ORIGINAL.summary);
  };

  it('are off after install: nothing is queued, scanned or rewritten', async () => {
    jira.kv.delete(SETTINGS_KEY);
    await created();
    expect(jira.pushed).toEqual([]);
    await scanWithId();
    untouched();
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('queue nothing for a project not chosen', async () => {
    configure({ allProjects: false, projectIds: ['20000'] });
    await created();
    expect(jira.pushed).toEqual([]);
  });

  it('stop a scan turned off while the model ran, before any write', async () => {
    jira.duringScan = () => {
      jira.duringScan = null;
      configure({ enabled: false });
    };
    await scanWithId();
    expect(jira.writes).toEqual([]);
    expect(jira.summary).toBe(ORIGINAL.summary);
  });

  it('leave an issue moved to another project while the model ran unedited', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.duringScan = () => {
      jira.duringScan = null;
      jira.projectId = '20000';
      jira.textReads = 0;
    };
    await scanWithId();
    expect(jira.textReads).toBe(0);
    expect(jira.writes).toEqual([]);
    expect(jira.summary).toBe(ORIGINAL.summary);
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('leave an issue moved out just before the edit unedited, with nothing written', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.afterSecret = () => {
      jira.projectId = '20000';
      jira.textReads = 0;
    };
    await scanWithId();
    expect(jira.textReads).toBe(0);
    // The originals were written, then put back as they were: nothing else written.
    expect(jira.writes).toEqual(['secret', 'secret']);
    expect(records()).toBeUndefined();
    expect(jira.summary).toBe(ORIGINAL.summary);
    expect(logs).toContain('not redacted SUP-1: the issue moved during the scan');
  });

  it('queue a scan again when the kinds changed while the model ran', async () => {
    jira.duringScan = () => {
      jira.duringScan = null;
      configure({ kinds: ['secret'] });
    };
    await scanWithId();
    expect(jira.writes).toEqual([]);
    expect(jira.pushed).toEqual([queued]);
    expect(logs).toContain('scan of SUP-1 dropped: kinds changed, queued again');
  });

  it('write nothing about an issue with nothing to redact that moved out during the scan', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.summary = 'Login fails';
    jira.description = paragraph('The page does not load.');
    jira.duringScan = () => {
      jira.duringScan = null;
      jira.projectId = '20000';
    };
    await scanWithId();
    expect(jira.writes).toEqual([]);
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('write no findings for an issue moved out while a mention was scanned again', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    withMention();
    // After the edit, the model runs again on what the mention kept: the issue moves meanwhile.
    jira.duringScan = () => {
      if (jira.writes.includes('edit')) jira.projectId = '20000';
    };
    await scanWithId();
    expect(jira.writes).toEqual(['secret', 'edit', 'state']);
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('queue a scan again for an issue moved to another scanned project while the model ran', async () => {
    jira.duringScan = () => {
      jira.duringScan = null;
      jira.projectId = '20000';
    };
    await scanWithId();
    expect(jira.writes).toEqual([]);
    expect(jira.pushed).toEqual([queued]);
    expect(logs).toContain(
      'scan of SUP-1 dropped: the issue or the settings changed, queued again',
    );
  });

  it('keep no failure for an issue deleted before the last attempt failed', async () => {
    jira.engineFails = true;
    await expect(retried(0)).rejects.toThrow('engine failed');
    await expect(retried(1)).rejects.toThrow('engine failed');
    jira.engineFails = false;
    jira.duringScan = () => {
      jira.kv.set('nullpii-deleted:10001', { until: Date.now() + 60_000 });
      throw new Error('engine failed');
    };
    await retried(2);
    expect([...jira.kv.keys()].some((k) => k.startsWith('nullpii-failed:'))).toBe(false);
    expect(logs).toContain('scan of SUP-1 dropped: Jira deleted the issue');
  });

  it('keep no failure for an issue moved out before the last attempt failed', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.engineFails = true;
    await expect(retried(0)).rejects.toThrow('engine failed');
    await expect(retried(1)).rejects.toThrow('engine failed');
    jira.engineFails = false;
    jira.duringScan = () => {
      jira.projectId = '20000';
      throw new Error('engine failed');
    };
    await retried(2);
    expect([...jira.kv.keys()].some((k) => k.startsWith('nullpii-failed:'))).toBe(false);
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('queue a scan again when the kinds changed just before the edit', async () => {
    jira.afterSecret = () => configure({ kinds: ['secret'] });
    await scanWithId();
    expect(jira.writes).not.toContain('edit');
    expect(records()).toBeUndefined();
    expect(jira.pushed).toEqual([queued]);
    expect(logs).toContain('scan of SUP-1 dropped: kinds changed, queued again');
  });

  it('stop, without reading the text again, a scan turned off just before the edit', async () => {
    jira.afterSecret = () => {
      configure({ enabled: false });
      jira.textReads = 0;
    };
    await scanWithId();
    expect(jira.writes).toEqual(['secret', 'secret']);
    expect(records()).toBeUndefined();
    expect(jira.textReads).toBe(0);
    expect(logs).toContain('not redacted SUP-1: the settings no longer scan it');
  });

  it('count a record from before the settings as stale', async () => {
    await scan();
    const { kinds: _, ...old } = stored();
    jira.kv.set(STATE_KEY, old);
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning' });
    expect(jira.pushed).toEqual([queued]);
    jira.scans.length = 0;
    await maskedIssue({ issueKey: 'SUP-1' });
    expect(jira.scans).toHaveLength(2);
  });

  it('skip the projects not chosen, and the queued mark with them', async () => {
    configure({ allProjects: false, projectIds: ['20000'] });
    await callPanel('rescan');
    await scanWithId();
    untouched();
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
    configure({ allProjects: false, projectIds: ['20000', '10000'] });
    await scanWithId();
    expect(jira.summary).toBe('Login fails for [PERSON]');
  });

  it('replace only the kinds chosen, in the issue and in the Rovo action', async () => {
    configure({ kinds: ['secret'] });
    await scan();
    expect(jira.summary).toBe(ORIGINAL.summary);
    expect(records()).toBeUndefined();
    const { fields } = await callPanel('getState');
    expect((fields as Array<{ counts: object }>).map((f) => f.counts)).toEqual([{}, {}]);
    jira.kv.delete(STATE_KEY);
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual(ORIGINAL);
  });

  it('make a scan with other kinds stale: the panel queues one, Rovo scans again', async () => {
    configure({ kinds: ['secret'] });
    await scan();
    configure();
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning' });
    expect(jira.pushed).toEqual([queued]);
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
  });

  it('turn the panel off for the project, with a way to settings for Jira admins', async () => {
    configure({ enabled: false });
    expect(await callPanel('getState')).toEqual({
      status: 'off',
      hasOriginals: false,
      canConfigure: false,
    });
    jira.jiraAdmin = true;
    expect(await callPanel('getState')).toMatchObject({ status: 'off', canConfigure: true });
    expect(await callPanel('getState', null)).toMatchObject({ status: 'off', canConfigure: false });
    expect(jira.pushed).toEqual([]);
  });

  it('turn the panel off, without reading its text, for an issue moved out since it opened', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.projectId = '20000';
    jira.textReads = 0;
    expect(await callPanel('getState')).toMatchObject({ status: 'off' });
    expect(jira.textReads).toBe(0);
    expect(jira.pushed).toEqual([]);
  });

  it('turn the panel off without reading the issue', async () => {
    configure({ enabled: false });
    jira.readStatus = 500;
    expect(await callPanel('getState')).toMatchObject({ status: 'off' });
  });

  it('drop a queued scan without reading the text once the project is off', async () => {
    configure({ enabled: false });
    await scan();
    expect(jira.textReads).toBe(0);
    expect(jira.writes).toEqual([]);
  });

  it('show the originals without reading the issue text', async () => {
    await scan();
    configure({ enabled: false });
    jira.admin = true;
    jira.textReads = 0;
    expect(await callPanel('reveal')).toMatchObject({ allowed: true });
    expect(jira.textReads).toBe(0);
  });

  it('work as with scanning off while the stored settings record cannot be read', async () => {
    jira.kv.set(SETTINGS_KEY, { enabled: true, kinds: 'all' });
    expect(await callPanel('getState')).toMatchObject({ status: 'off' });
    await scanWithId();
    expect(jira.writes).toEqual([]);
    expect(logs).toContain('scan of SUP-1 skipped: the settings do not scan it');
  });

  it('show originals only to Jira admins while the stored settings record cannot be read', async () => {
    await scan();
    jira.kv.set(SETTINGS_KEY, { enabled: true, originals: 'jira-admins', extra: 1 });
    jira.admin = true;
    jira.jiraAdmin = false;
    expect(await callPanel('reveal')).toEqual({ allowed: false, seenBy: 'jira-admins' });
    jira.jiraAdmin = true;
    expect(await callPanel('reveal')).toMatchObject({ allowed: true });
  });

  it('let a Jira admin save over a stored settings record they cannot read', async () => {
    jira.kv.set(SETTINGS_KEY, { enabled: true, kinds: 'all' });
    jira.jiraAdmin = true;
    expect(await callSettings('getSettings')).toMatchObject({
      settings: { ...DEFAULT_SETTINGS, originals: 'jira-admins' },
      invalid: true,
    });
    await callSettings('saveSettings', { ...DEFAULT_SETTINGS, enabled: true });
    expect(await callSettings('getSettings')).toMatchObject({ invalid: false });
    expect(await callPanel('getState')).not.toHaveProperty('status', 'off');
  });

  it('refuse "Scan again" without reading the issue or taking the lock', async () => {
    configure({ enabled: false });
    jira.readStatus = 500;
    expect(await callPanel('rescan')).toEqual({ queued: false });
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.has(QUEUED_KEY)).toBe(false);
  });

  it('refuse "Scan again" for an issue moved out since its panel opened', async () => {
    configure({ allProjects: false, projectIds: ['10000'] });
    jira.projectId = '20000';
    expect(await callPanel('rescan')).toEqual({ queued: false });
    expect(jira.pushed).toEqual([]);
  });

  it('leave the Rovo action masking, with nothing edited or queued', async () => {
    configure({ enabled: false });
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
    expect(jira.writes).toEqual([]);
    expect(jira.pushed).toEqual([]);
  });

  it('keep offering the originals saved before scanning was turned off', async () => {
    await scan();
    configure({ enabled: false });
    expect(await callPanel('getState')).toMatchObject({ status: 'off', hasOriginals: true });
    jira.admin = true;
    expect(await callPanel('reveal')).toMatchObject({ allowed: true });
  });

  it('can keep the originals for Jira admins only', async () => {
    configure({ originals: 'jira-admins' });
    await scan();
    jira.admin = true;
    expect(await callPanel('reveal')).toEqual({ allowed: false, seenBy: 'jira-admins' });
    expect(logs).toContain('originals of SUP-1: refused, not a Jira admin');
    jira.jiraAdmin = true;
    expect(await callPanel('reveal')).toMatchObject({ allowed: true });
  });
});

describe('the settings page', () => {
  const chosen = { ...DEFAULT_SETTINGS, enabled: true, allProjects: false, projectIds: ['20000'] };

  it('is refused to anyone but a Jira admin, and saves nothing', async () => {
    jira.admin = true;
    await expect(callSettings('getSettings')).rejects.toThrow('Only Jira admins');
    await expect(callSettings('saveSettings', chosen)).rejects.toThrow('Only Jira admins');
    expect(jira.kv.get(SETTINGS_KEY)).toMatchObject({ allProjects: true });
  });

  it('lists the settings, the kinds by placeholder and the projects', async () => {
    jira.jiraAdmin = true;
    const page = await callSettings('getSettings');
    expect(page.settings).toMatchObject({ enabled: true, allProjects: true });
    expect(page.kinds).toContainEqual({ label: 'Names [PERSON]', value: 'private_person' });
    expect(page.projects).toEqual([
      { label: 'Support (SUP)', value: '10000' },
      { label: 'Operations (OPS)', value: '20000' },
    ]);
  });

  it('saves what it accepts, and says why it refuses the rest', async () => {
    jira.jiraAdmin = true;
    expect(await callSettings('saveSettings', chosen)).toEqual({ settings: chosen });
    expect(jira.kv.get(SETTINGS_KEY)).toEqual(chosen);
    expect(await callSettings('saveSettings', { ...chosen, projectIds: [] })).toEqual({
      error: 'Choose at least one project.',
    });
    expect(jira.kv.get(SETTINGS_KEY)).toEqual(chosen);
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
    cutStoredDescription();
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toMatchObject({
      description: '[PERSON] cannot log in.',
    });
    expect(jira.scans).toEqual(['Mario Rossi cannot log in.']);
  });

  it('asks for an issue when none is given', async () => {
    expect(await maskedIssue({})).toEqual({ error: 'No issue: pass issueKey.' });
  });

  it('reads nothing and says nothing to a user who cannot see the issue', async () => {
    await scan();
    jira.browse = false;
    jira.scans.length = 0;
    expect(await maskedIssue({ issueKey: 'SUP-1' })).toEqual({
      error: 'No such issue, or you cannot see it.',
    });
    expect(jira.scans).toEqual([]);
  });
});

describe('the issue property', () => {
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

  it('does not fail the scan when Jira refuses it', async () => {
    jira.propertyStatus = 403;
    await scan();
    expect(stored()).toMatchObject({ fields: { summary: { redacted: { PERSON: 1 } } } });
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
    expect(logs).toContain('scanned SUP-1: the issue property was not written (403)');
  });
});

describe('a scan that keeps failing', () => {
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
    jira.duringScan = () => {
      jira.readStatus = 403;
    };
    await scan();
    expect(jira.kv.get(FAILED_KEY)).toMatchObject({ reason: 'jira-403' });
  });

  it('is retried on a 401, which may be a token that expired', async () => {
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

  it('is past once the text changes: the panel queues a scan of the new text', async () => {
    await failThrice();
    expect(jira.kv.has(FAILED_KEY)).toBe(true);
    jira.summary = 'Login fails for Anna Bianchi';
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning', failure: null });
    expect(jira.pushed).toEqual([queued]);
  });

  it('is forgotten once a user edit is scanned', async () => {
    await failThrice();
    expect(jira.kv.has(FAILED_KEY)).toBe(true);
    jira.engineFails = false;
    jira.summary = 'Login fails for Anna Bianchi';
    await scan();
    expect(jira.kv.has(FAILED_KEY)).toBe(false);
    jira.description = paragraph('Anna Bianchi cannot log in.');
    expect(await callPanel('getState')).toMatchObject({ status: 'scanning', failure: null });
  });
});

describe('a scan killed by a timeout', () => {
  /** A run the platform kills: no catch, no finally, the lock stays until it expires. */
  const killedRun = async (retryCount?: number) => {
    jira.hang = true;
    void scanIssue({
      body: queued.body,
      ...(retryCount === undefined ? {} : { retryContext: { retryCount } }),
    });
    await tick();
    jira.hang = false;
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

describe('a job failing before its scan', () => {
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

  it('shows as failed, on any text, and queues nothing until a scan works', async () => {
    jira.readStatus = 500;
    await retried(2);
    jira.readStatus = 200;
    expect(await callPanel('getState')).toMatchObject({ status: 'failed', failure: 'jira-500' });
    jira.summary = 'Login fails for Anna Bianchi';
    expect(await callPanel('getState')).toMatchObject({ status: 'failed' });
    expect(jira.pushed).toEqual([]);
    await scan();
    expect(await callPanel('getState')).toMatchObject({ status: 'scanned', failure: null });
  });
});

describe('a deleted issue', () => {
  it('leaves nothing behind: originals, state, lock, queued mark, index', async () => {
    await scan();
    await callPanel('getState');
    jira.kv.set(LOCK_KEY, { token: 'x', until: 0 });
    jira.kv.set(QUEUED_KEY, { token: 'x', until: 0 });
    jira.kv.set(ATTEMPTS_KEY, { hash: 'x', count: 1 });
    await deleteIssue();
    expect(jira.secrets.size).toBe(0);
    // Only the mark that Jira deleted it, which expires.
    expect(keptKeys()).toEqual([DELETED_KEY]);
  });

  it('has a queued scan dropped, not retried, and what it left cleared', async () => {
    jira.secrets.set(SECRET_KEY, { records: [{ at: '1', fields: { summary: 'x' } }] });
    jira.kv.set(STATE_KEY, {});
    jira.gone = true;
    markDeleted();
    await scanWithId();
    expect(jira.scans).toEqual([]);
    expect(logs).toEqual(['scan of SUP-1 dropped: Jira deleted the issue']);
    expect(jira.secrets.size).toBe(0);
    expect(jira.kv.has(STATE_KEY)).toBe(false);
  });

  it('leaves no originals when deleted while it was scanned', async () => {
    jira.duringScan = () => {
      if (jira.gone) return;
      jira.gone = true;
      void deleteIssue();
    };
    await scan();
    expect(jira.secrets.size).toBe(0);
    expect(keptKeys()).toEqual([DELETED_KEY]);
    expect(logs).toContain('scan of SUP-1 dropped: Jira deleted the issue');
  });

  it('leaves no state when deleted while the state is written', async () => {
    jira.onSet = (key) => {
      if (!key.startsWith('nullpii-state:')) return;
      jira.onSet = null;
      void deleteIssue();
    };
    await scan();
    expect(jira.kv.has(STATE_KEY)).toBe(false);
    expect(jira.secrets.size).toBe(0);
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
      jira.jiraHangs = true;
    };
    void scan();
    await tick();
    expect(jira.secrets.size).toBe(0);
  });

  it('gets no originals kept when Jira deletes it as they are written', async () => {
    jira.beforeSecret = () => {
      jira.gone = true;
      markDeleted();
    };
    await scan();
    expect(jira.secrets.size).toBe(0);
  });
});

describe('an issue the app cannot find', () => {
  it('keeps its originals: a security level hides it, Jira did not delete it', async () => {
    await scan();
    jira.gone = true;
    await scanWithId();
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
    await check(0, 0);
    expect(records()).toHaveLength(1);
  });
});

describe('a deleted project', () => {
  it('has each of its issues checked, and the gone ones forgotten', async () => {
    await scan();
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
    jira.gone = true;
    await deleteProject(10000);
    expect(jira.pushed).toEqual([{ body: { forgetProject: '10000', pass: 0 } }]);
    await drain();
    expect(jira.secrets.size).toBe(0);
    expect(keptKeys()).toEqual([PROJECT_MARK]);
  });

  it('keeps an issue that moved to another project, noted there', async () => {
    await scan();
    jira.projectId = '20000';
    await deleteProject();
    await drain();
    expect(records()).toHaveLength(1);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
  });

  it('finds every issue, a page per run, at most 50 a push', async () => {
    for (let i = 0; i < 250; i++) jira.kv.set(`nullpii-in:10000:${i}`, String(i));
    jira.kv.set('nullpii-in:100001:9', '9');
    jira.gone = true;
    await deleteProject();
    const checked: string[] = [];
    let pages = 0;
    let delayedPages = 0;
    for (let n = 0; jira.pushed.length > 0 && n < 10_000; n++) {
      const event = next();
      if ('forgetIssueId' in event.body) checked.push(event.body.forgetIssueId);
      if ('forgetProject' in event.body) pages++;
      if ('forgetProject' in event.body && event.delayInSeconds === 5) delayedPages++;
      await scanIssue(event);
    }
    expect(new Set(checked).size).toBe(250);
    // Five pages of 50, and the run that finds none left; each next page waits a little.
    expect(pages).toBe(6);
    expect(Math.max(...jira.pushSizes)).toBeLessThanOrEqual(50);
    expect(delayedPages).toEqual(5);
    expect(jira.kv.get('nullpii-in:100001:9')).toBe('9');
  });

  it('checks an issue of a deleted project without reading its text', async () => {
    await scan();
    await deleteProject();
    jira.textReads = 0;
    await drain();
    expect(jira.textReads).toBe(0);
  });

  it('checks again, later, an issue Jira has not purged yet', async () => {
    await scan();
    await deleteProject();
    // The page, then the check: the issue is still there.
    await scanIssue(next());
    await scanIssue(next());
    expect(jira.pushed).toContainEqual({
      body: { forgetIssueId: '10001', projectId: '10000', pass: 0, checks: 1 },
      concurrency: CHECK_LIMIT,
      delayInSeconds: 900,
    });
    expect(records()).toHaveLength(1);
    jira.gone = true;
    await drain();
    expect(jira.secrets.size).toBe(0);
  });

  it('keeps an issue Jira still serves after every check', async () => {
    await scan();
    await deleteProject();
    await drain();
    expect(records()).toHaveLength(1);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(logs).toContain('issue 10001: still in deleted project 10000 after 8 checks: kept');
  });
});

describe('a check of a deleted project issue', () => {
  /** A scanned issue, its project deleted, the first page run: its check is queued. */
  const checkQueued = async () => {
    await scan();
    await deleteProject();
    await scanIssue(next());
    const event = jira.pushed.find((e) => 'forgetIssueId' in (e as { body: object }).body);
    jira.pushed.length = 0;
    return event as QueueEvent;
  };

  it('is queued at most 5 at a time, its note set aside, not dropped', async () => {
    const event = await checkQueued();
    expect(event).toMatchObject({ concurrency: CHECK_LIMIT });
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get(CHECKING_KEY)).toBe('10001');
  });

  it('given up keeps the issue for the next pass, and the pass ends', async () => {
    await scan();
    await deleteProject();
    jira.readStatus = 403;
    await drain();
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('given up puts the issue back on the project notes', async () => {
    const event = await checkQueued();
    jira.readStatus = 403;
    await scanIssue(event);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
    expect(records()).toHaveLength(1);
    expect(logs).toContain('check of issue 10001 given up after 1 attempts (403)');
  });

  it('given up after three failures puts it back too', async () => {
    const event = await checkQueued();
    jira.readStatus = 401;
    await expect(scanIssue(event)).rejects.toThrow('401');
    await scanIssue({ ...event, retryContext: { retryCount: 2 } });
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
  });

  it('waits as long as Jira asks when rate limited, uncounted', async () => {
    const event = await checkQueued();
    jira.readStatus = 429;
    jira.retryAfter = '120';
    await scanIssue({ ...event, retryContext: { retryCount: 5 } });
    expect(jira.pushed).toEqual([
      { ...event, body: { ...event.body, waits: 1 }, delayInSeconds: 120 },
    ]);
    expect(jira.kv.has(CHECKING_KEY)).toBe(true);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('waits a minute on a server error, and at most 15 minutes', async () => {
    const event = await checkQueued();
    jira.readStatus = 503;
    await scanIssue(event);
    jira.retryAfter = '5000';
    await scanIssue(event);
    expect(jira.pushed).toEqual([
      { ...event, body: { ...event.body, waits: 1 }, delayInSeconds: 60 },
      { ...event, body: { ...event.body, waits: 1 }, delayInSeconds: 900 },
    ]);
  });

  it('keeps the issue for the next pass after 10 waits', async () => {
    let event = await checkQueued();
    jira.readStatus = 503;
    for (let n = 0; n < 10; n++) {
      await scanIssue(event);
      event = next();
    }
    expect(event.body).toMatchObject({ waits: 10 });
    await scanIssue(event);
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
  });

  it('that ends before its note is set aside leaves nothing behind', async () => {
    await scan();
    jira.gone = true;
    await deleteProject();
    jira.onPush = runChecksAtOnce;
    await drain();
    expect(keptKeys()).toEqual([PROJECT_MARK]);
  });

  it('that ends while its note is set aside leaves no checking key', async () => {
    await scan();
    jira.gone = true;
    await deleteProject();
    jira.onGet = async (key) => {
      if (key !== INDEX_KEY) return;
      jira.onGet = null;
      // The check, queued just before, runs now.
      const event = jira.pushed.find((e) => 'forgetIssueId' in (e as { body: object }).body);
      jira.pushed.splice(jira.pushed.indexOf(event), 1);
      await scanIssue(event as QueueEvent);
    };
    await drain();
    expect(keptKeys()).toEqual([PROJECT_MARK]);
  });

  it('keeps the issue once the project mark is gone', async () => {
    const event = await checkQueued();
    jira.kv.set(PROJECT_MARK, { until: Date.now() - 1 });
    jira.readStatus = 429;
    await scanIssue(event);
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.get(KEPT_KEY)).toBe(0);
    expect(jira.kv.has(CHECKING_KEY)).toBe(false);
  });

  it('forgets the issue once Jira purges it', async () => {
    const event = await checkQueued();
    jira.gone = true;
    await scanIssue(event);
    expect(jira.secrets.size).toBe(0);
    expect(keptKeys()).toEqual([PROJECT_MARK]);
  });
});

describe('an issue a deleted project still holds', () => {
  const due = () => {
    const mark = jira.kv.get(PROJECT_MARK) as { until: number; recheckAt: number };
    jira.kv.set(PROJECT_MARK, { ...mark, recheckAt: Date.now() - 1 });
  };
  /** Scanned, its project deleted, every first check finds it still there. */
  const keptAfterFirstChecks = async () => {
    await scan();
    await deleteProject();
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
    const mark = jira.kv.get(PROJECT_MARK) as { recheckAt: number };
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
    await deleteIssue();
    expect(keptKeys().sort()).toEqual([PROJECT_MARK, DELETED_KEY]);
  });

  it('gets a pass started again when the run stops before it is queued', async () => {
    await keptAfterFirstChecks();
    due();
    jira.pushFails = true;
    await expect(recheckDeletedProjects()).rejects.toThrow('queue down');
    expect(jira.kv.get(PROJECT_MARK)).toMatchObject({ pass: 0 });
    jira.pushFails = false;
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([{ body: { forgetProject: '10000', pass: 1 } }]);
  });

  it('gets no pass when the last one kept nothing', async () => {
    await keptAfterFirstChecks();
    jira.gone = true;
    due();
    await recheckDeletedProjects();
    await drain();
    // Pass 1 forgot the issue: nothing is left to check.
    due();
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([]);
    const mark = jira.kv.get(PROJECT_MARK) as { pass: number; recheckAt: number };
    expect(mark.pass).toBe(1);
    expect(mark.recheckAt).toBeGreaterThan(Date.now());
  });

  it('that moved is set aside nowhere when its check ends first', async () => {
    await keptAfterFirstChecks();
    jira.projectId = '20000';
    jira.onPush = runChecksAtOnce;
    due();
    await recheckDeletedProjects();
    await drain();
    const left = [...jira.kv.keys()].filter((k) => /^nullpii-(checking|kept|in):/.test(k));
    expect(left).toEqual([MOVED_INDEX_KEY]);
  });

  it('keeps a newer pass note from a late duplicate check', async () => {
    await keptAfterFirstChecks();
    for (const _ of [1, 2]) {
      due();
      await recheckDeletedProjects();
      await drain();
    }
    // Pass 2 kept it where pass 1 read it from.
    expect(jira.kv.get(KEPT_KEY)).toBe(2);
    await check(1, 7);
    expect(jira.kv.get(KEPT_KEY)).toBe(2);
  });

  it('is kept for good once the project mark expires', async () => {
    await keptAfterFirstChecks();
    jira.kv.set(PROJECT_MARK, { until: Date.now() - 1, recheckAt: Date.now() - 1 });
    await recheckDeletedProjects();
    expect(jira.pushed).toEqual([]);
  });
});

describe('a moved issue', () => {
  const moved = (projectId: string) =>
    onIssueEvent({
      eventType: 'avi:jira:updated:issue',
      issue: { id: '10001', key: 'NEW-1', fields: { project: { id: projectId } } },
      changelog: { items: [{ field: 'project' }, { field: 'Key' }] },
    });
  const statusChanged = (projectId: string) =>
    onIssueEvent({
      issue: { id: '10001', key: 'SUP-1', fields: { project: { id: projectId } } },
      changelog: { items: [{ field: 'status' }] },
    });

  it('is noted under its new project, with no scan queued', async () => {
    await scan();
    jira.projectId = '20000';
    await moved('20000');
    expect(jira.pushed).toEqual([]);
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
  });

  it('is forgotten when the new project is deleted', async () => {
    await scan();
    jira.projectId = '20000';
    await moved('20000');
    jira.gone = true;
    await deleteProject('20000');
    await drain();
    expect(jira.secrets.size).toBe(0);
  });

  it('is noted under its project on any event, once the app knows it', async () => {
    await scan();
    await statusChanged('20000');
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
  });

  it('is not noted on other events when the app keeps nothing about it', async () => {
    await statusChanged('20000');
    expect(keptKeys()).toEqual([]);
  });

  it('is noted by its move even before its first scan', async () => {
    await moved('20000');
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
  });

  it('keeps the move when its first scan read the project before it', async () => {
    let open: () => void = () => undefined;
    jira.gate = new Promise<void>((done) => {
      open = done;
    });
    // The scan has read the issue in 10000; the issue moves meanwhile.
    const running = scan();
    await tick();
    jira.projectId = '20000';
    await moved('20000');
    open();
    await running;
    expect(jira.kv.get(PROJECT_OF_KEY)).toBe('20000');
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('has a note a move race took away written again by the next issue event', async () => {
    await scan();
    jira.kv.delete(INDEX_KEY);
    await statusChanged('10000');
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
  });

  it('keeps its new note when a first scan reads the record mid-move', async () => {
    // A move event has noted the issue under 20000 but not recorded it yet.
    jira.kv.set(PROJECT_OF_KEY, '10000');
    jira.kv.set(MOVED_INDEX_KEY, '10001');
    jira.projectId = '20000';
    let reads = 0;
    jira.onGet = async (key) => {
      if (key !== PROJECT_OF_KEY || ++reads < 2) return;
      jira.kv.set(PROJECT_OF_KEY, '20000');
    };
    await scan();
    expect(jira.kv.get(MOVED_INDEX_KEY)).toBe('10001');
  });
});

describe('the first note of an issue', () => {
  it('is on the project before the issue is: a run stopped between keeps it findable', async () => {
    jira.onSet = (key) => {
      if (key !== INDEX_KEY && key !== PROJECT_OF_KEY) return;
      jira.onSet = null;
      throw new Error('stopped');
    };
    await scan().catch(() => undefined);
    expect(jira.kv.get(INDEX_KEY)).toBe('10001');
  });

  it('is taken back when the issue is already noted elsewhere', async () => {
    jira.kv.set(PROJECT_OF_KEY, '20000');
    await scan();
    expect(jira.kv.has(INDEX_KEY)).toBe(false);
  });

  it('is not written without a project', async () => {
    jira.projectId = '';
    await scan();
    expect([...jira.kv.keys()].filter((k) => k.startsWith('nullpii-in:'))).toEqual([]);
  });
});
