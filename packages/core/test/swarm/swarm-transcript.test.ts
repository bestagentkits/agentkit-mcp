import {
  createRuntimeClient,
  createRuntimeHandler,
  type SwarmRuntime,
  type TranscriptDraft,
} from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { auditRows, createGatewayHarness } from '../gateway/gateway-harness.js';
import { APPROVED_PRESET, CONSOLE, SWARM_ON } from './swarm-harness.js';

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

type Over = 'fake' | 'none' | 'http' | 'http-before';

async function create(settings: Record<string, string> = SWARM_ON, over: Over = 'fake') {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }], now });
  if (over !== 'none') {
    Object.defineProperty(fake.runtime, 'transcripts', {
      value: {
        read: async (...args: Parameters<typeof fake.runtime.readTranscript>) => fake.runtime.readTranscript(...args),
      },
    });
  }
  let runtime: SwarmRuntime = fake.runtime;
  if (over.startsWith('http')) {
    const key = SWARM_ON.SWARM_RUNTIME_KEY;
    const handle = createRuntimeHandler({ key, runtime: () => fake.runtime, now });
    runtime = createRuntimeClient({
      url: 'https://runtime.test',
      key,
      now,
      fetch: (request) =>
        over === 'http-before' && request.url.endsWith('/v1/transcript')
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
    { extraModules: [createSwarmModule({ runtime, now, preset: APPROVED_PRESET })] },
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
  const path = `/swarm/runs/${runId}/transcript`;
  const read = (after = 0, bearer = owner) => gateway.api('GET', `${path}?after=${after}`, bearer);
  const write = (text: string, id = 'm1') => {
    const { attemptId, fence } = fake.executor.dispatched[0]!;
    const draft: TranscriptDraft = { kind: 'message', id, at: 1, text, done: true, usage: null };
    const written = fake.runtime.transcript({ attemptId, fence }, [draft]);
    if (!written.ok) throw new Error(written.error.code);
  };
  const command = (action: string) => gateway.api('POST', `/swarm/runs/${runId}/commands`, owner, { action });
  return { ...gateway, agent, owner, runId, path, read, write, settle, command };
}

describe('the transcript route', () => {
  it.each(['fake', 'http'] as const)('gives the owner the entries after the last one read (%s)', async (over) => {
    const s = await create(SWARM_ON, over);
    s.write('first reply');
    const first = await s.read();
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    expect(first.json).toMatchObject({
      entries: [{ kind: 'message', id: 'm1', text: 'first reply', assignmentId: 'main', seq: 1 }],
      next: 1,
      more: false,
      trimmed: false,
    });
    expect(Object.keys(first.json).sort()).toEqual(['entries', 'more', 'next', 'trimmed']);
    expect((await s.read(1)).json.entries).toEqual([]);
    expect((await s.api('GET', `${s.path}?after=-1`, s.owner)).status).toBe(400);
  });

  it('answers the owner on the console only, never an agent, and has no MCP tool', async () => {
    const s = await create();
    s.write('private reply');
    for (const bearer of [
      s.agent,
      await s.token('swarm:read', 'user-1', CONSOLE),
      await s.token('swarm:read swarm:manage', 'user-1', 'another-client'),
      await s.token('swarm:read swarm:run swarm:manage', 'user-1', CONSOLE),
      await s.token('swarm:read swarm:manage', CONSOLE, CONSOLE),
    ]) {
      const refused = await s.read(0, bearer);
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.json)).not.toContain('private reply');
    }
    const stranger = await s.token('swarm:read swarm:manage', 'user-2', CONSOLE);
    expect((await s.read(0, stranger)).status).toBe(404);
    const { tools } = await (await s.mcp(s.agent)).listTools();
    expect(tools.filter(({ name }) => /transcript/.test(name))).toEqual([]);
  });

  it('writes one audit entry when somebody starts reading, whatever cursor they send', async () => {
    const s = await create();
    // Watching that finds nothing yet is no read of content, and must not use up the entry.
    await s.read(0);
    expect(await auditRows(s, 'swarm.run.transcript')).toEqual([]);
    s.write('audited words');
    await s.read(0);
    await s.read(1);
    await s.read(0);
    const rows = await auditRows(s, 'swarm.run.transcript');
    expect(rows).toMatchObject([{ outcome: 'success', target: s.runId }]);
    expect(JSON.stringify(rows)).not.toContain('audited');
  });

  it.each(['none', 'http-before'] as const)('says that a runtime keeps none (%s)', async (over) => {
    const s = await create(SWARM_ON, over);
    const answer = await s.read();
    expect([answer.status, answer.json.error]).toEqual([403, 'capability_denied']);
  });

  it('refuses content that was deleted', async () => {
    const s = await create();
    s.write('gone soon');
    await s.command('cancel');
    await s.settle();
    expect((await s.command('purge')).status).toBe(200);
    const answer = await s.read();
    expect([answer.status, answer.json.error]).toEqual([410, 'content_deleted']);
  });

  it('is not served once the operator turns it off', async () => {
    const s = await create({ ...SWARM_ON, SWARM_TRANSCRIPT_ENABLED: 'false' });
    s.write('hidden');
    const answer = await s.read();
    expect(answer.status).toBe(404);
    expect(JSON.stringify(answer.json)).not.toContain('hidden');
  });
});
