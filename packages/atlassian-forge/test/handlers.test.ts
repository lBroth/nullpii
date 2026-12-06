// SPDX-License-Identifier: Apache-2.0
//
// The handlers against a fake Jira: one issue, its properties, the scan queue,
// and an engine that finds the person's name.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINDINGS_PROPERTY } from '../src/findings.js';

const jira = vi.hoisted(() => ({
  summary: 'Login fails for Mario Rossi',
  description: 'Mario Rossi cannot log in.',
  properties: new Map<string, unknown>(),
  pushed: [] as unknown[],
  scans: [] as string[],
}));

vi.mock('@forge/api', () => {
  const route = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((out, part, i) => out + part + (i < values.length ? String(values[i]) : ''), '');
  const json = (status: number, body: unknown) => ({
    ok: status < 300,
    status,
    json: async () => body,
  });
  const requestJira = async (path: string, init?: { method?: string; body?: string }) => {
    const prop = path.match(/\/properties\/(.+)$/);
    if (prop?.[1] !== undefined) {
      if (init?.method === 'PUT') {
        jira.properties.set(prop[1], JSON.parse(init.body ?? 'null'));
        return json(200, {});
      }
      const value = jira.properties.get(prop[1]);
      return value === undefined ? json(404, {}) : json(200, { value });
    }
    const adf = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: jira.description }] }],
    };
    return json(200, { fields: { summary: jira.summary, description: adf } });
  };
  return { route, asApp: () => ({ requestJira }) };
});

vi.mock('@forge/events', () => ({
  Queue: class {
    async push(event: unknown) {
      jira.pushed.push(event);
    }
  },
}));

vi.mock('../src/engine.js', () => ({
  scanText: async (_root: string, text: string) => {
    jira.scans.push(text);
    const at = text.indexOf('Mario Rossi');
    const findings = at < 0 ? [] : [{ label: 'private_person', start: at, end: at + 11 }];
    return { masked: text.replace('Mario Rossi', '{{PERSON}}'), findings };
  },
}));

vi.stubGlobal('__NULLPII_VERSION__', '0.6.0');
const { maskedIssue, onIssueEvent, panel, scanIssue } = await import('../src/index.js');

const issueContext = { extension: { issue: { key: 'SUP-1' } } };
const callPanel = (functionKey: string) =>
  panel({ call: { functionKey }, context: issueContext }) as Promise<Record<string, unknown>>;

beforeEach(() => {
  jira.properties.clear();
  jira.pushed.length = 0;
  jira.scans.length = 0;
  jira.description = 'Mario Rossi cannot log in.';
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
  it('stores where the findings are, never the text', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    const stored = jira.properties.get(FINDINGS_PROPERTY);
    expect(stored).toMatchObject({
      engine: '0.6.0',
      fields: {
        summary: { findings: [['private_person', 16, 27]], truncated: false },
        description: { findings: [['private_person', 0, 11]], truncated: false },
      },
    });
    expect(JSON.stringify(stored)).not.toContain('Mario');
  });
});

describe('the issue panel', () => {
  it('masks from the stored findings while the text is unchanged', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    jira.scans.length = 0;
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanned' });
    expect(state.fields).toEqual([
      {
        field: 'summary',
        counts: { PERSON: 1 },
        masked: 'Login fails for [PERSON]',
        truncated: false,
      },
      {
        field: 'description',
        counts: { PERSON: 1 },
        masked: '[PERSON] cannot log in.',
        truncated: false,
      },
    ]);
    expect(jira.scans).toEqual([]);
    expect(jira.pushed).toEqual([]);
  });

  it('queues a scan and shows none of the old findings once the text changed', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    jira.description = 'Anna Bianchi cannot log in.';
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanning' });
    expect((state.fields as Array<{ field: string; masked: unknown }>)[1]).toMatchObject({
      field: 'description',
      masked: null,
    });
    expect(jira.pushed).toEqual([{ body: { issueKey: 'SUP-1' } }]);
  });
});

describe('the issue panel on a field with more findings than were kept', () => {
  it('shows the counts, no preview, and does not scan again', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    const stored = jira.properties.get(FINDINGS_PROPERTY) as {
      fields: { description: { truncated: boolean } };
    };
    stored.fields.description.truncated = true;
    const state = await callPanel('getState');
    expect(state).toMatchObject({ status: 'scanned' });
    expect((state.fields as unknown[])[1]).toEqual({
      field: 'description',
      counts: { PERSON: 1 },
      masked: null,
      truncated: true,
    });
    expect(jira.pushed).toEqual([]);
  });
});

describe('the Rovo action', () => {
  it('masks from the stored findings without scanning again', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    jira.scans.length = 0;
    expect(await maskedIssue({ context: { jira: { issueKey: 'SUP-1' } } })).toEqual({
      summary: 'Login fails for [PERSON]',
      description: '[PERSON] cannot log in.',
    });
    expect(jira.scans).toEqual([]);
  });

  it('scans a field whose text changed since the last scan', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    jira.description = 'Call Mario Rossi now.';
    jira.scans.length = 0;
    const out = await maskedIssue({ issueKey: 'SUP-1' });
    expect(out).toEqual({ summary: 'Login fails for [PERSON]', description: 'Call [PERSON] now.' });
    expect(jira.scans).toEqual(['Call Mario Rossi now.']);
  });

  it('scans again a field whose stored findings were cut, so none stays readable', async () => {
    await scanIssue({ body: { issueKey: 'SUP-1' } });
    const stored = jira.properties.get(FINDINGS_PROPERTY) as {
      fields: { description: { truncated: boolean } };
    };
    stored.fields.description.truncated = true;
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
