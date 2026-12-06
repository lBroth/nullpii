// SPDX-License-Identifier: Apache-2.0
//
// The handlers against a fake Jira: one issue, its properties, the scan queue,
// secret storage, and an engine that finds the people it knows by name.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdfNode } from '../src/adf.js';
import { FINDINGS_PROPERTY } from '../src/findings.js';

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
  secrets: new Map<string, unknown>(),
  pushed: [] as unknown[],
  scans: [] as string[],
  /** Every write, in order: `secret`, `edit`, `property`. */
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
  admin: false,
  /** Runs during a scan, to change the issue meanwhile. */
  duringScan: null as null | (() => void),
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
  const requestJira = async (path: string, init?: { method?: string; body?: string }) => {
    const prop = path.match(/\/properties\/(.+)$/);
    if (prop?.[1] !== undefined) {
      if (init?.method === 'PUT') {
        jira.writes.push('property');
        jira.properties.set(prop[1], JSON.parse(init.body ?? 'null'));
        return json(200, {});
      }
      const value = jira.properties.get(prop[1]);
      return value === undefined ? json(404, {}) : json(200, { value });
    }
    if (path.startsWith('/rest/api/3/mypermissions')) {
      return json(200, { permissions: { ADMINISTER_PROJECTS: { havePermission: jira.admin } } });
    }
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
  return { route, asApp: () => ({ requestJira }), asUser: () => ({ requestJira }) };
});

vi.mock('@forge/kvs', () => ({
  kvs: {
    getSecret: async (key: string) => jira.secrets.get(key),
    setSecret: async (key: string, value: unknown) => {
      jira.writes.push('secret');
      jira.secrets.set(key, structuredClone(value));
    },
  },
}));

vi.mock('@forge/events', () => ({
  Queue: class {
    async push(event: unknown) {
      jira.pushed.push(event);
    }
  },
}));

/** The people the fake engine knows. */
const PEOPLE = ['Mario Rossi', 'Anna Bianchi'];

vi.mock('../src/engine.js', () => ({
  scanText: async (_root: string, text: string) => {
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
const { maskedIssue, onIssueEvent, panel, scanIssue } = await import('../src/index.js');

const SECRET_KEY = 'nullpii-originals:10001';
const issueContext = { extension: { issue: { key: 'SUP-1' } } };
/** A panel call as Forge makes it: the user comes from the runtime, not from
 * the page's context. */
const callPanel = (functionKey: string, principal: object | null = { accountId: 'user-1' }) =>
  (panel as unknown as (request: object, runtime: object) => Promise<Record<string, unknown>>)(
    { call: { functionKey }, context: issueContext },
    { principal: principal ?? undefined },
  );
const stored = () => jira.properties.get(FINDINGS_PROPERTY) as Record<string, unknown>;
const records = () => (jira.secrets.get(SECRET_KEY) as { records: unknown[] } | undefined)?.records;
const scan = () => scanIssue({ body: { issueKey: 'SUP-1' } });

let logs: string[] = [];

beforeEach(() => {
  jira.summary = 'Login fails for Mario Rossi';
  jira.description = paragraph('Mario Rossi cannot log in.');
  jira.properties.clear();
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
  jira.duringScan = null;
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
    expect(jira.pushed).toEqual([{ body: { issueKey: 'SUP-1' } }]);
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
    expect(jira.writes).toEqual(['secret', 'edit', 'property']);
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
    expect(jira.writes).toEqual(['property']);
  });

  it('does not write when the issue holds nothing to redact', async () => {
    jira.summary = 'Login fails';
    jira.description = paragraph('Nobody can log in.');
    await scan();
    expect(jira.writes).toEqual(['property']);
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
    expect(jira.writes).toEqual(['property']);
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
    expect(jira.writes).toEqual(['property']);
    expect(jira.description).toEqual(paragraph('Anna Bianchi cannot log in.'));
    expect(logs).toContain('not redacted SUP-1: the text changed during the scan');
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

  it('leaves the secret and stores the findings when Jira refuses the edit', async () => {
    jira.editStatus = 500;
    await scan();
    expect(jira.summary).toBe('Login fails for Mario Rossi');
    expect(records()).toHaveLength(1);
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
    expect(jira.writes).toEqual(['property']);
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
    expect(jira.pushed).toEqual([{ body: { issueKey: 'SUP-1' } }]);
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
