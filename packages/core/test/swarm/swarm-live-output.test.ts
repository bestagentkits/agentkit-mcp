import {
  createRuntimeClient,
  createRuntimeHandler,
  OutputBuffer,
  type SwarmRuntime,
  swarmError,
} from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryRunLive } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { auditRows, createGatewayHarness, KEYRING } from '../gateway/gateway-harness.js';
import { APPROVED_PRESET, CONSOLE, flaky, SWARM_ON, text } from './swarm-harness.js';

const CODING = {
  idempotencyKey: 'key-1',
  goal: 'Fix the login check',
  profile: 'coding',
  repository: {
    provider: 'github',
    repositoryId: 7,
    repository: 'acme/shop',
    issue: null,
    baseBranch: 'main',
    baseSha: 'a'.repeat(40),
  },
};

type Over = 'fake' | 'no-live' | 'http' | 'http-before-output' | 'http-before-messages';

/** The gateway over a runtime whose one agent keeps working, and whose output the test prints. */
async function create(
  settings: Record<string, string> = SWARM_ON,
  over: Over = 'fake',
  options: Parameters<typeof createGatewayHarness>[2] = {},
) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }], now });
  const live = new MemoryRunLive({ runtime: fake.runtime, now });
  if (over !== 'no-live') Object.defineProperty(fake.runtime, 'live', { value: live });
  const link = flaky(fake.runtime);
  let runtime: SwarmRuntime = link.runtime;
  if (over.startsWith('http')) {
    const key = SWARM_ON.SWARM_RUNTIME_KEY;
    const handle = createRuntimeHandler({ key, runtime: () => link.runtime, now });
    runtime = createRuntimeClient({
      url: 'https://runtime.test',
      key,
      now,
      // A runtime released before this operation answers that it does not know it.
      fetch: (request) =>
        (over === 'http-before-output' && request.url.endsWith('/v1/output')) ||
        (over === 'http-before-messages' && request.url.endsWith('/v1/messages'))
          ? Promise.resolve(
              Response.json(
                { ok: false, error: { code: 'not_found', message: 'Unknown operation', retryable: false } },
                { status: 404 },
              ),
            )
          : handle(request),
    });
  }
  const gateway = await createGatewayHarness(
    settings,
    {},
    { ...options, extraModules: [createSwarmModule({ runtime, now, preset: APPROVED_PRESET })] },
  );
  const agent = await gateway.token('swarm:read swarm:run');
  const owner = await gateway.token('swarm:read swarm:manage', 'user-1', CONSOLE);
  const started = await gateway.api('POST', '/swarm/runs', agent, CODING);
  if (!started.json.run) throw new Error(JSON.stringify(started.json));
  const runId: string = started.json.run.runId;
  const settle = async () => {
    ahead += 3_000;
    await fake.settle();
  };
  await settle();
  const path = `/swarm/runs/${runId}/assignments/main/output`;
  const read = (cursor?: { epoch: string; next: number }, bearer = owner) =>
    gateway.api('GET', cursor ? `${path}?epoch=${cursor.epoch}&after=${cursor.next}` : path, bearer);
  const attempt = () => {
    const found = fake.runtime.workspace({ as: 'owner', owner: 'user-1' }, runId, 'main');
    if (!found.ok || !found.key) throw new Error('No workspace');
    return found.key;
  };
  /** One command that prints and, unless it goes on, ends. */
  const print = (words: string, { goesOn = false } = {}) => {
    const buffer = live.workspace(attempt());
    buffer.begin(now());
    buffer.write(text(words), now());
    if (!goesOn) buffer.finish(0, now());
  };
  const command = (action: string) => gateway.api('POST', `/swarm/runs/${runId}/commands`, owner, { action });
  return { ...gateway, agent, owner, runId, path, read, print, attempt, live, link, settle, command };
}

describe('the live output of a run', () => {
  it('gives the owner the latest text, then only what came since', async () => {
    const s = await create();
    s.print('first line\n');
    const first = await s.read();
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      state: 'running',
      output: { text: 'first line\n', missed: false, more: false, command: { number: 1, exitCode: 0 } },
    });
    s.print('second line\n');
    const second = await s.read(first.json.output);
    expect(second.json.output).toMatchObject({ text: 'second line\n', missed: false });
    expect((await s.read(second.json.output)).json.output.text).toBe('');
  });

  it('hands on markup as the same text', async () => {
    const s = await create();
    const markup = '<img src=x onerror="alert(1)"> <b>bold</b>\n';
    s.print(markup);
    expect((await s.read()).json.output.text).toBe(markup);
  });

  it('never tells the attempt, the command line or tool arguments', async () => {
    const s = await create();
    s.print('working\n', { goesOn: true });
    const answer = await s.read();
    expect(JSON.stringify(answer.json)).not.toContain(s.attempt());
    expect(Object.keys(answer.json).sort()).toEqual(['output', 'state']);
    expect(Object.keys(answer.json.output.command).sort()).toEqual([
      'endedAt',
      'exitCode',
      'lastOutputAt',
      'number',
      'startedAt',
    ]);
  });

  it('answers the owner on the console only, never an agent', async () => {
    const s = await create();
    s.print('secret work\n');
    for (const bearer of [
      s.agent,
      await s.token('swarm:read', 'user-1'),
      await s.token('swarm:read swarm:manage', 'user-1', 'another-client'),
      await s.token('swarm:read swarm:run swarm:manage', 'user-1', CONSOLE),
    ]) {
      const refused = await s.read(undefined, bearer);
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.json)).not.toContain('secret work');
    }
    const { tools } = await (await s.mcp(s.agent)).listTools();
    expect(tools.filter(({ name }) => /output|terminal/.test(name))).toEqual([]);
  });

  it('answers for a run of somebody else as for one that does not exist', async () => {
    const s = await create();
    s.print('mine\n');
    const other = await s.token('swarm:read swarm:manage', 'user-2', CONSOLE);
    const foreign = await s.read(undefined, other);
    const unknown = await s.api('GET', `/swarm/runs/swr_${'0'.repeat(32)}/assignments/main/output`, s.owner);
    const events = await s.api('GET', `/swarm/runs/${s.runId}/events`, other);
    expect(foreign.status).toBe(404);
    expect([foreign.status, foreign.json]).toEqual([unknown.status, unknown.json]);
    expect(foreign.json).toEqual(events.json);
    const assignment = await s.api('GET', `/swarm/runs/${s.runId}/assignments/nobody/output`, s.owner);
    expect([assignment.status, assignment.json.error]).toEqual([404, 'not_found']);
  });

  it('writes one audit entry when the owner starts reading and none for what follows', async () => {
    const s = await create();
    expect((await s.read()).json).toEqual({ state: 'running', output: null });
    expect(await auditRows(s, 'swarm.run.output')).toEqual([]);
    s.print('one\n');
    const first = await s.read();
    s.print('two\n');
    const second = await s.read(first.json.output);
    await s.read(second.json.output);
    const rows = await auditRows(s, 'swarm.run.output');
    expect(rows).toMatchObject([{ outcome: 'success', target: s.runId }]);
    expect(JSON.stringify(rows)).not.toContain('one');
  });

  it('audits an answer that begins again at the latest text, so an invented cursor leaves an entry', async () => {
    const s = await create();
    s.print('private words\n');
    const answer = await s.read({ epoch: 'invented', next: 0 });
    expect(answer.json.output).toMatchObject({ missed: true, text: 'private words\n' });
    expect(await auditRows(s, 'swarm.run.output')).toMatchObject([{ outcome: 'success', target: s.runId }]);
  });

  it('writes no entry for a reader that only fell behind, and one once the sandbox restarted', async () => {
    const s = await create();
    s.print('start\n');
    const first = await s.read();
    s.print('word \n'.repeat(60_000));
    const behind = await s.read(first.json.output);
    expect(behind.json.output.missed).toBe(true);
    expect(await auditRows(s, 'swarm.run.output')).toHaveLength(1);

    const buffers = (s.live as unknown as { buffers: Map<string, OutputBuffer> }).buffers;
    buffers.set(s.attempt(), new OutputBuffer({ text: 'kept tail\n', command: null }));
    await s.read(behind.json.output);
    expect(await auditRows(s, 'swarm.run.output')).toHaveLength(2);
  });

  it('says that text was lost when it was overwritten or the sandbox restarted', async () => {
    const s = await create();
    s.print('start\n');
    const first = await s.read();
    s.print('word \n'.repeat(60_000));
    const behind = await s.read(first.json.output);
    expect(behind.json.output).toMatchObject({ missed: true, epoch: first.json.output.epoch });
    expect(behind.json.output.from).toBeGreaterThan(first.json.output.next);

    const buffers = (s.live as unknown as { buffers: Map<string, OutputBuffer> }).buffers;
    buffers.set(s.attempt(), new OutputBuffer({ text: 'kept tail\n', command: null }));
    const restarted = await s.read(behind.json.output);
    expect(restarted.json.output).toMatchObject({ missed: true, text: 'kept tail\n' });
    expect(restarted.json.output.epoch).not.toBe(first.json.output.epoch);
  });

  it.each(['no-live', 'http-before-output'] as const)('says a run has no live output (%s)', async (over) => {
    const s = await create(SWARM_ON, over);
    const answer = await s.read();
    expect([answer.status, answer.json.error, answer.json.retryable]).toEqual([403, 'capability_denied', false]);
    expect(answer.json.message).toBe('Live output is not available for this run');
  });

  it('reads through the signed connection to the runtime', async () => {
    const s = await create(SWARM_ON, 'http');
    s.print('over the wire\n');
    expect((await s.read()).json.output.text).toBe('over the wire\n');
  });

  it('passes on that the runtime cannot be reached', async () => {
    const s = await create();
    s.link.state.down = 'before';
    const answer = await s.read();
    expect([answer.status, answer.json.error, answer.json.retryable]).toEqual([503, 'runtime_unavailable', true]);
  });

  it('refuses a cursor with only one half', async () => {
    const s = await create();
    for (const query of ['epoch=abc', 'after=1', 'epoch=abc&after=-1', 'epoch=abc&after=1&more=1']) {
      expect((await s.api('GET', `${s.path}?${query}`, s.owner)).status, query).toBe(400);
    }
  });

  it('says that there is nothing once the workspace ended, and of a run that has not started', async () => {
    const s = await create();
    s.print('before the end\n');
    expect((await s.command('cancel')).status).toBe(200);
    await s.settle();
    const ended = await s.read();
    expect([ended.status, ended.json]).toEqual([200, { state: 'ended', output: null }]);

    // The gateway takes the next run once it has seen that the first one ended.
    await s.api('GET', `/swarm/runs/${s.runId}`, s.owner);
    s.link.state.down = 'before';
    const waiting = await s.api('POST', '/swarm/runs', s.agent, { ...CODING, idempotencyKey: 'key-2' });
    s.link.state.down = null;
    const none = await s.api('GET', `/swarm/runs/${waiting.json.run.runId}/assignments/main/output`, s.owner);
    expect([none.status, none.json]).toEqual([200, { state: 'none', output: null }]);
  });

  it('ends the reading of a run whose app the owner stopped', async () => {
    const s = await create();
    s.print('from a stopped app\n');
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    await s.settle();
    expect((await s.read()).json).toEqual({ state: 'ended', output: null });
  });

  it('never answers a service token', async () => {
    const s = await create();
    s.print('secret work\n');
    // The token's subject is its own client: nobody signed in.
    const service = await s.token('swarm:read swarm:manage', CONSOLE, CONSOLE);
    const refused = await s.read(undefined, service);
    expect([refused.status, refused.json.error.code]).toEqual([403, 'principal_not_allowed']);
    expect(JSON.stringify(refused.json)).not.toContain('secret work');
  });

  it('says that the output of a run was deleted', async () => {
    const s = await create();
    s.print('gone soon\n');
    await s.command('cancel');
    await s.settle();
    expect((await s.command('purge')).status).toBe(200);
    const answer = await s.read();
    expect([answer.status, answer.json.error]).toEqual([410, 'content_deleted']);
  });

  it('passes on that the run was read a moment ago', async () => {
    const s = await create();
    s.live.output = async () => ({ ok: false, error: swarmError('limit_reached', 'Read it again in a second') });
    const answer = await s.read();
    expect([answer.status, answer.json.error, answer.json.retryable]).toEqual([429, 'limit_reached', true]);
  });

  it('leaves earlier traces in place however often it is read, and keeps its failures', async () => {
    const stored: Promise<unknown>[] = [];
    const s = await create({ ...SWARM_ON, OBSERVABILITY_ENABLED: 'true' }, 'fake', {
      traceStore: { successSampleRatio: 1 },
      trackWork: (work) => void stored.push(work),
    });
    const traces = async () => {
      await Promise.all(stored);
      const { results } = await s.db
        .prepare('SELECT span_id, name, kept FROM trace_summaries ORDER BY span_id')
        .all<{ span_id: string; name: string; kept: string }>();
      return results;
    };
    // A refused request and a sampled one, older than what follows.
    await s.api('GET', '/swarm/approvals', s.agent);
    await s.api('GET', '/swarm/runs', s.owner);
    const earlier = await traces();
    expect(earlier.map(({ kept }) => kept).sort()).toEqual(expect.arrayContaining(['refusal', 'sample']));

    s.print('working\n', { goesOn: true });
    const read = s.live.output;
    s.live.output = async () => ({ ok: false, error: swarmError('limit_reached', 'Read it again in a second') });
    for (let i = 0; i < 300; i++) expect((await s.read()).status).toBe(429);
    s.live.output = read;
    for (let i = 0; i < 300; i++) expect((await s.read()).status).toBe(200);
    expect(await traces()).toEqual(earlier);

    s.link.state.down = 'before';
    expect((await s.read()).status).toBe(503);
    const added = (await traces()).filter(({ span_id }) => !earlier.some((trace) => trace.span_id === span_id));
    expect(added).toMatchObject([
      { kept: 'error', name: 'GET /api/v1/swarm/runs/:runId/assignments/:assignmentId/output' },
    ]);
  }, 60_000);

  it('is on unless the operator turns it off', async () => {
    const off = await create({ ...SWARM_ON, SWARM_LIVE_OUTPUT_ENABLED: 'false' });
    off.print('hidden\n');
    const answer = await off.read();
    expect(answer.status).toBe(404);
    expect(JSON.stringify(answer.json)).not.toContain('hidden');
    const base = {
      OAUTH_ISSUER: 'https://issuer.test',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      MODULES: 'gateway,swarm',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    const parse = (env: Record<string, string>) => parseConfig(env, { version: '0.0.0' }).swarmLiveOutputEnabled;
    expect(parse({ ...base, ...SWARM_ON })).toBe(true);
    expect(parse(base)).toBe(false);
  });
});

describe('the messages route', () => {
  const pathOf = (runId: string, assignment = 'main') => `/swarm/runs/${runId}/assignments/${assignment}/messages`;

  it('answers the owner on the console only, within its bounds', async () => {
    const s = await create(SWARM_ON, 'http');
    const path = pathOf(s.runId);
    const answer = await s.api('GET', `${path}?after=0`, s.owner);
    expect(answer.json).toEqual({ messages: [], more: false });
    expect(answer.headers.get('Cache-Control')).toBe('no-store');
    expect((await s.api('GET', path, s.agent)).status).toBe(403);
    const stranger = await s.token('swarm:read swarm:manage', 'user-2', CONSOLE);
    expect((await s.api('GET', path, stranger)).status).toBe(404);
    const reader = await s.token('swarm:read', 'user-1', CONSOLE);
    expect((await s.api('GET', path, reader)).status).toBe(403);
    expect((await s.api('GET', `${path}?after=-1`, s.owner)).status).toBe(400);
    expect((await s.api('GET', `${path}?limit=500`, s.owner)).status).toBe(400);
    expect((await s.api('GET', pathOf(s.runId, 'nobody'), s.owner)).status).toBe(404);
  });

  it('says so over a runtime that predates it', async () => {
    const s = await create(SWARM_ON, 'http-before-messages');
    const answer = await s.api('GET', pathOf(s.runId), s.owner);
    expect(answer.status).toBe(403);
    expect(answer.json).toMatchObject({ error: 'capability_denied' });
  });
});
