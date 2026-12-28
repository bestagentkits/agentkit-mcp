import { describe, expect, it } from 'vitest';
import type { RunAccess, RunLive } from '../src/index.js';
import {
  ANSWER_CHARS,
  CONTRACT_LIMITS,
  createRuntimeClient,
  createRuntimeHandler,
  isPurged,
  RunRequestSchema,
} from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import {
  createFakeRuntime,
  exampleAssignment,
  exampleRun,
  MemoryArtifactStore,
  MemoryRunFiles,
  MemoryRunLive,
} from '../src/testing.js';

const NOW = 1_800_000_000_000;
const RUN_ID = 'swr_0123456789abcdef';
const key = 'k'.repeat(32);
const access: RunAccess = { as: 'owner', owner: 'owner-1' };

function setup() {
  const clock = { now: NOW };
  const now = () => clock.now;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }], now });
  const handler = createRuntimeHandler({ key, runtime: () => fake.runtime, now });
  const requests: Request[] = [];
  const client = (options: { key?: string; fetch?: (request: Request) => Promise<Response> } = {}) =>
    createRuntimeClient({
      url: 'https://runtime.example',
      key: options.key ?? key,
      now,
      fetch:
        options.fetch ??
        ((request) => {
          requests.push(request.clone());
          return handler(request);
        }),
    });
  return { clock, handler, client, requests, fake };
}

describe('the runtime over HTTP', () => {
  it('says which search provider the runtime uses, and none for a runtime that cannot say', async () => {
    const { fake, client } = setup();
    expect(await client().web?.()).toEqual({ ok: true, search: null });
    const configured = createRuntimeHandler({
      key,
      runtime: () => fake.runtime,
      web: () => ({ search: 'Tavily', reviewFeedback: true, personalModels: true }),
      now: () => NOW,
    });
    expect(await client({ fetch: (request) => configured(request) }).web?.()).toEqual({
      ok: true,
      search: 'Tavily',
      reviewFeedback: true,
      personalModels: true,
    });
    const older = async () =>
      Response.json(
        { ok: false, error: { code: 'not_found', message: 'Unknown operation', retryable: false } },
        { status: 404 },
      );
    expect(await client({ fetch: older }).web?.()).toEqual({ ok: true, search: null });
  });

  it('behaves like the runtime itself', async () => {
    const { client, fake } = setup();
    const remote = client();
    expect(await remote.submit(exampleRun({ createdAt: NOW }))).toMatchObject({ ok: true, created: true });
    expect(await remote.submit(exampleRun({ createdAt: NOW }))).toMatchObject({ ok: true, created: false });
    await fake.settle();
    expect(await remote.inspect(access, RUN_ID)).toEqual(await fake.runtime.inspect(access, RUN_ID));
    const page = { after: 0, limit: 200 };
    expect(await remote.events(access, RUN_ID, page)).toEqual(await fake.runtime.events(access, RUN_ID, page));
    const cancelled = await remote.command(access, RUN_ID, { commandId: 'c', kind: 'cancel' });
    expect(cancelled).toMatchObject({ ok: true, run: { cancelRequested: true } });
    expect(await remote.inspect({ as: 'owner', owner: 'other' }, RUN_ID)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('can read a run after every call an agent was allowed to make', async () => {
    const { client, fake } = setup();
    const remote = client();
    await remote.submit(exampleRun({ createdAt: NOW }));
    await fake.settle();
    const { runtime, executor } = fake;
    const [attempt] = executor.dispatched;
    if (!attempt) throw new Error('nothing was started');
    const answers = async () => [
      (await remote.inspect(access, RUN_ID)).ok,
      (await remote.events(access, RUN_ID, { after: 0, limit: 200 })).ok,
    ];
    const invalid = { ok: false, error: { code: 'invalid_request' } };
    for (const requestId of ['', 'open pr', 'r'.repeat(600)]) {
      expect(runtime.requestApproval(attempt, { requestId, action: 'Open it' })).toMatchObject(invalid);
    }
    const effect = { key: 'k', capability: 'repo.publish_draft' as const, target: 't'.repeat(600), digest: 'd' };
    for (const kind of ['', 'k'.repeat(600)]) {
      expect(runtime.beginEffect(attempt, { ...effect, kind })).toMatchObject(invalid);
    }
    expect(runtime.beginEffect(attempt, { ...effect, kind: 'pull_request' }).ok).toBe(true);
    expect(runtime.settleEffect(attempt, 'k', { status: 'applied', receipt: 'pull/1' }).ok).toBe(true);
    expect(runtime.requestApproval(attempt, { requestId: 'r-1', action: 'a'.repeat(2_000) }).ok).toBe(true);
    expect(runtime.activity(attempt, 'x'.repeat(9_000)).ok).toBe(true);
    const callId = 'c'.repeat(900);
    expect(runtime.beginCall(attempt, { callId, kind: 'tool', worstMicros: 1 }).ok).toBe(true);
    expect(runtime.settleCall(attempt, callId, { status: 'settled', actualMicros: 2 }).ok).toBe(true);
    expect(await answers()).toEqual([true, true]);
    const answer = await remote.command(access, RUN_ID, {
      commandId: 'yes',
      kind: 'resolve_approval',
      requestId: 'r-1',
      decision: 'approved',
    });
    expect(answer.ok).toBe(true);
    const error = { code: 'internal', message: '', retryable: false } as const;
    expect(runtime.finish(attempt, { status: 'failed', error, summary: 's'.repeat(9_000) }).ok).toBe(true);
    expect(await answers()).toEqual([true, true]);
    expect(await remote.inspect(access, RUN_ID)).toMatchObject({ run: { state: 'failed' } });
  });

  it('refuses a call without a valid token for exactly that call', async () => {
    const { client, handler, requests, clock } = setup();
    expect(await client({ key: 'x'.repeat(32) }).inspect(access, RUN_ID)).toMatchObject({
      error: { code: 'unauthenticated' },
    });
    await client().inspect(access, RUN_ID);
    const signed = requests.at(-1) as Request;
    const body = await signed.clone().text();
    const authorization = signed.headers.get('authorization') ?? '';
    const send = (path: string, content: string, headers: Record<string, string> = { authorization }) =>
      handler(new Request(`https://runtime.example${path}`, { method: 'POST', body: content, headers }));
    expect((await send('/v1/inspect', body)).status).toBe(200);
    expect((await send('/v1/inspect', body, {})).status).toBe(401);
    expect((await send('/v1/inspect', body.replace('owner-1', 'owner-2'))).status).toBe(401);
    expect((await send('/v1/events', body)).status).toBe(401);
    clock.now += 120_000;
    expect((await send('/v1/inspect', body)).status).toBe(401);
  });

  it('refuses unknown operations, methods and oversized bodies', async () => {
    const { handler } = setup();
    const url = (path: string) => `https://runtime.example${path}`;
    expect((await handler(new Request(url('/v1/constructor'), { method: 'POST' }))).status).toBe(404);
    expect((await handler(new Request(url('/v1/inspect')))).status).toBe(405);
    const headers = { authorization: 'Bearer x' };
    const large = new Request(url('/v1/submit'), { method: 'POST', headers, body: 'x'.repeat(4 * 1024 * 1024 + 1) });
    expect((await handler(large)).status).toBe(413);
  });

  it.each<[string, () => Promise<Response>]>([
    ['the network fails', () => Promise.reject(new Error('refused'))],
    ['the answer is not JSON', async () => new Response('<html>')],
    ['the answer has another shape', async () => Response.json({ ok: true, run: { runId: RUN_ID } })],
  ])('reports the runtime as unavailable when %s', async (_name, fetch) => {
    const { client } = setup();
    expect(await client({ fetch }).inspect(access, RUN_ID)).toMatchObject({
      ok: false,
      error: { code: 'runtime_unavailable', retryable: true },
    });
  });

  it('needs a long key', () => {
    expect(() => createRuntimeHandler({ key: 'short', runtime: () => setup().fake.runtime })).toThrow(/32 bytes/);
  });
});

describe('files over HTTP', () => {
  const content = new TextEncoder().encode('one,two\n');
  const principal = exampleRun({ createdAt: NOW }).principal;

  async function withFiles() {
    const parts = setup();
    const outputs = new MemoryArtifactStore();
    const patch = await outputs.put(
      { runId: RUN_ID, assignmentId: 'issue-1' },
      { kind: 'patch', mediaType: 'text/x-diff', content },
    );
    const fake = createFakeRuntime({
      sql: openNodeSyncSql(),
      script: () => [
        { do: 'artifact', artifact: patch },
        { do: 'finish', summary: 'Done' },
      ],
      now: () => parts.clock.now,
    });
    const files = new MemoryRunFiles({ runtime: fake.runtime, outputs, now: () => parts.clock.now });
    Object.defineProperty(fake.runtime, 'files', { value: files });
    const handler = createRuntimeHandler({ key, runtime: () => fake.runtime, now: () => parts.clock.now });
    const remote = parts.client({ fetch: handler }).files;
    if (!remote) throw new Error('the client has no file port');
    const input = { id: 'in-1', name: 'data.csv', mediaType: 'text/plain', bytes: 8, sha256: patch.sha256 };
    return { ...parts, fake, files, remote, patch, input };
  }

  it('carries an input in, an output back and the evidence of a purge', async () => {
    const { remote, files, fake, patch, input } = await withFiles();
    expect(await remote.putInput(principal, RUN_ID, input, content)).toEqual({ ok: true });
    expect(await remote.putInput(principal, RUN_ID, input, content)).toEqual({ ok: true });
    expect(files.inputs.get(RUN_ID)?.files.get('in-1')).toEqual(content);
    expect(await remote.putInput(principal, RUN_ID, input, content.slice(1))).toMatchObject({
      error: { code: 'invalid_request' },
    });
    const changed = new TextEncoder().encode('two,one\n');
    const { sha256 } = await new MemoryArtifactStore().put(
      { runId: RUN_ID, assignmentId: 'issue-1' },
      { kind: 'file', mediaType: 'text/plain', content: changed },
    );
    expect(await remote.putInput(principal, RUN_ID, { ...input, sha256 }, changed)).toMatchObject({
      error: { code: 'idempotency_conflict' },
    });
    await fake.runtime.submit(exampleRun({ createdAt: NOW, inputs: [input] }));
    expect(await remote.purge(access, RUN_ID)).toMatchObject({ error: { code: 'state_conflict' } });
    await fake.settle();
    expect(await remote.readFile(access, RUN_ID, patch.id)).toEqual({ ok: true, content });
    const stranger: RunAccess = { as: 'owner', owner: 'other' };
    expect(await remote.readFile(stranger, RUN_ID, patch.id)).toMatchObject({ error: { code: 'not_found' } });
    expect(await remote.purge(stranger, RUN_ID)).toMatchObject({ error: { code: 'not_found' } });
    const purged = await remote.purge(access, RUN_ID);
    if (!purged.ok) throw new Error(purged.error.code);
    expect(purged.evidence.areas).toMatchObject({ files: { state: 'deleted' }, history: { state: 'deleted' } });
    expect(isPurged(purged.evidence)).toBe(true);
    expect((await remote.readFile(access, RUN_ID, patch.id)).ok).toBe(false);
    expect(await remote.purge(access, RUN_ID)).toMatchObject({
      evidence: { areas: { files: { state: 'absent' }, history: { state: 'absent' } } },
    });
    expect(await fake.runtime.submit(exampleRun({ createdAt: NOW, inputs: [input] }))).toMatchObject({ ok: false });
  });

  it('says so when the runtime moves no files, also one that predates them', async () => {
    const { client } = setup();
    const denied = { ok: false, error: { code: 'capability_denied' } };
    expect(await client().files?.purge(access, RUN_ID)).toMatchObject(denied);
    const old = client({
      fetch: async () =>
        Response.json(
          { ok: false, error: { code: 'not_found', message: 'Unknown operation', retryable: false } },
          { status: 404 },
        ),
    });
    expect(await old.files?.purge(access, RUN_ID)).toMatchObject(denied);
    expect(await old.files?.readFile(access, RUN_ID, 'patch-1')).toMatchObject(denied);
  });

  it('refuses inputs that are paths, repeated or too large together', () => {
    const input = { id: 'a', name: 'a.txt', mediaType: 'text/plain', bytes: 1, sha256: 'a'.repeat(64) };
    const accepts = (inputs: object[]) =>
      RunRequestSchema.safeParse({ ...exampleRun({ createdAt: NOW }), inputs }).success;
    expect(accepts([input, { ...input, id: 'b', name: 'b.txt' }])).toBe(true);
    for (const name of ['..', 'a/b', 'a\\b', 'a\nb', '']) expect(accepts([{ ...input, name }])).toBe(false);
    expect(accepts([input, input])).toBe(false);
    const big = { ...input, bytes: CONTRACT_LIMITS.inputBytes };
    expect(accepts([1, 2, 3, 4, 5].map((n) => ({ ...big, id: `i${n}`, name: `${n}.txt` })))).toBe(false);
  });

  it('takes connected tools only for offline research or a confined coding checkout', () => {
    const tool = { alias: 'hub_search', description: 'Search', inputSchema: { type: 'object' } };
    const accepts = (change: object) =>
      RunRequestSchema.safeParse({
        ...exampleRun({ createdAt: NOW }),
        profile: 'research',
        capabilities: ['tools.read'],
        assignments: [{ ...exampleAssignment('issue-1'), target: null }],
        tools: [tool],
        ...change,
      }).success;
    expect(accepts({})).toBe(true);
    expect(accepts({ tools: undefined })).toBe(false);
    expect(accepts({ capabilities: [] })).toBe(false);
    for (const web of ['web.search', 'web.fetch']) expect(accepts({ capabilities: ['tools.read', web] })).toBe(false);
    expect(accepts({ profile: 'coding', assignments: [exampleAssignment('issue-1')] })).toBe(false);
    const coding = {
      profile: 'coding',
      assignments: [exampleAssignment('issue-1')],
      capabilities: ['repo.read', 'sandbox.exec', 'tools.read'],
    };
    expect(accepts(coding)).toBe(true);
    for (const cap of [
      'repo.publish_draft',
      'repo.update_draft',
      'web.search',
      'web.fetch',
      'sandbox.packages',
      'sandbox.preview',
    ]) {
      expect(accepts({ ...coding, capabilities: [...coding.capabilities, cap] })).toBe(false);
    }
    expect(accepts({ tools: [tool, tool] })).toBe(false);
    expect(accepts({ tools: Array.from({ length: 11 }, (_, i) => ({ ...tool, alias: `t${i}` })) })).toBe(false);
    expect(accepts({ tools: [{ ...tool, server: 'hub' }] })).toBe(false);
  });
});

describe('live output over HTTP', () => {
  async function withLive() {
    const parts = setup();
    const { fake, clock } = parts;
    const live = new MemoryRunLive({ runtime: fake.runtime, now: () => clock.now });
    Object.defineProperty(fake.runtime, 'live', { value: live });
    await fake.runtime.submit(exampleRun({ createdAt: NOW }));
    await fake.settle();
    const workspace = live.workspace(fake.executor.dispatched[0]?.attemptId ?? '');
    const remote = parts.client().live as RunLive;
    return { ...parts, live, workspace, remote };
  }

  it('carries text of any kind and size, and the position in both directions', async () => {
    const { remote, workspace } = await withLive();
    expect(await remote.output(access, RUN_ID, 'issue-1', null)).toMatchObject({
      state: 'running',
      output: { text: '', command: null },
    });
    workspace.begin(NOW);
    const line = '<b>"\u{1f600}\\ \u00e9 \ud800</b>\n';
    workspace.write(new TextEncoder().encode(line.repeat(12_000)), NOW);
    let text = '';
    let cursor = null;
    for (let more = true, reads = 0; more && reads < 10; reads += 1) {
      const answer = await remote.output(access, RUN_ID, 'issue-1', cursor);
      if (!answer.ok || !answer.output) throw new Error('No output');
      const { output } = answer;
      expect(output.text.length).toBeLessThanOrEqual(ANSWER_CHARS);
      if (cursor) expect(output).toMatchObject({ from: cursor.after, missed: false });
      cursor = { epoch: output.epoch, after: output.next };
      text += output.text;
      more = output.more;
      // The first answer has only the latest text, so what follows is printed after it.
      if (reads === 0) {
        workspace.write(new TextEncoder().encode('z\n'.repeat(50_000)), NOW);
        more = true;
      }
    }
    expect(text).toContain('<b>"\u{1f600}\\ \u00e9 ');
    expect(text.endsWith('z\n'.repeat(50_000))).toBe(true);
    workspace.finish(3, NOW + 1);
    expect(await remote.output(access, RUN_ID, 'issue-1', { epoch: 'another', after: 5 })).toMatchObject({
      output: { missed: true, command: { number: 1, startedAt: NOW, endedAt: NOW + 1, exitCode: 3 } },
    });
  });

  it('answers another owner as for an unknown run', async () => {
    const { remote, client } = await withLive();
    const other: RunAccess = { as: 'owner', owner: 'other' };
    const answer = await remote.output(other, RUN_ID, 'issue-1', null);
    expect(answer).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(answer).toEqual(await client().inspect(other, RUN_ID));
    expect(answer).toEqual(await remote.output(access, RUN_ID.replace('0123', '9999'), 'issue-1', null));
  });

  it('refuses a key of a workspace and a position that is none', async () => {
    const { remote } = await withLive();
    const refused = { ok: false, error: { code: 'invalid_request' } };
    for (const cursor of [{ epoch: 'e', after: -1 }, { epoch: 'e' }, { epoch: 'e', after: 0, key: 'k' }]) {
      expect(await remote.output(access, RUN_ID, 'issue-1', cursor as never)).toMatchObject(refused);
    }
    expect(await remote.output(access, RUN_ID, '', null)).toMatchObject(refused);
  });

  it('says so when the runtime shows no output, also one that predates it', async () => {
    const { client } = setup();
    const denied = { ok: false, error: { code: 'capability_denied', retryable: false } };
    expect(await client().live?.output(access, RUN_ID, 'issue-1', null)).toMatchObject(denied);
    const old = client({
      fetch: async () =>
        Response.json(
          { ok: false, error: { code: 'not_found', message: 'Unknown operation', retryable: false } },
          { status: 404 },
        ),
    });
    expect(await old.live?.output(access, RUN_ID, 'issue-1', null)).toMatchObject(denied);
    const gone = client({ fetch: async () => Promise.reject(new Error('No connection')) });
    expect(await gone.live?.output(access, RUN_ID, 'issue-1', null)).toMatchObject({
      error: { code: 'runtime_unavailable', retryable: true },
    });
  });
});

describe('messages over HTTP', () => {
  it('reads them, and says so when the runtime predates them', async () => {
    const { client, fake } = setup();
    await client().submit(exampleRun({ createdAt: NOW }));
    await fake.settle();
    expect(await client().mail?.messages(access, RUN_ID, 'issue-1', 0)).toEqual({
      ok: true,
      messages: [],
      more: false,
    });
    const old = client({
      fetch: async () =>
        Response.json(
          { ok: false, error: { code: 'not_found', message: 'Unknown operation', retryable: false } },
          { status: 404 },
        ),
    });
    expect(await old.mail?.messages(access, RUN_ID, 'issue-1', 0)).toMatchObject({
      ok: false,
      error: { code: 'capability_denied' },
    });
  });
});
