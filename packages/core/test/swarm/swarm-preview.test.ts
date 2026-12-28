import type { RunPreviews, RunRequest, SwarmRuntime } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { auditRows, createGatewayHarness, KEYRING } from '../gateway/gateway-harness.js';
import { APPROVED_PRESET, CONSOLE, flaky, SWARM_ON } from './swarm-harness.js';

const DOMAIN = 'previews.example';
const ON = { ...SWARM_ON, SWARM_PREVIEW_DOMAIN: DOMAIN };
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
const LABEL = `${'0'.repeat(32)}-${'a'.repeat(30)}`;
const GRANT = 'g'.repeat(43);

/** The gateway over a runtime that keeps working and answers previews as told. */
async function create(settings: Record<string, string> = ON, { shows = true, body = CODING as object } = {}) {
  const now = () => Date.now();
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }], now });
  const asked: unknown[] = [];
  const previews: RunPreviews = {
    act: async (access, runId, assignmentId, command) => {
      asked.push({ access, runId, assignmentId, command });
      const entry = command.action === 'open' ? { label: LABEL, grant: GRANT, expiresAt: now() + 60_000 } : null;
      return { ok: true, entry };
    },
  };
  if (shows) Object.defineProperty(fake.runtime, 'previews', { value: previews });
  const link = flaky(fake.runtime);
  const submitted: RunRequest[] = [];
  const runtime: SwarmRuntime = {
    ...link.runtime,
    submit: (request) => {
      submitted.push(request);
      return link.runtime.submit(request);
    },
  };
  const gateway = await createGatewayHarness(
    settings,
    {},
    {
      extraModules: [createSwarmModule({ runtime, now, preset: APPROVED_PRESET })],
    },
  );
  const agent = await gateway.token('swarm:read swarm:run');
  const owner = await gateway.token('swarm:read swarm:manage', 'user-1', CONSOLE);
  const started = await gateway.api('POST', '/swarm/runs', agent, body);
  if (!started.json.run) throw new Error(JSON.stringify(started.json));
  const runId: string = started.json.run.runId;
  await fake.settle();
  const use = (action: string, bearer = owner, id = runId) =>
    gateway.api('POST', `/swarm/runs/${id}/preview`, bearer, { action, assignmentId: 'main' });
  return { ...gateway, agent, owner, runId, use, asked, submitted };
}

describe('the preview of a run', () => {
  it('is a right of coding runs only while a domain is set', async () => {
    const on = await create();
    expect(on.submitted[0]?.capabilities).toContain('sandbox.preview');
    const off = await create(SWARM_ON);
    expect(off.submitted[0]?.capabilities).not.toContain('sandbox.preview');
    expect((await off.use('open')).status).toBe(404);
    expect(off.asked).toEqual([]);
    const research = await create(ON, { body: { idempotencyKey: 'key-2', goal: 'Read up' } });
    expect(research.submitted[0]?.capabilities).not.toContain('sandbox.preview');
  });

  it('answers the owner on the console with an address that is kept nowhere', async () => {
    const s = await create();
    const answer = await s.use('open');
    expect(answer.status).toBe(200);
    expect(answer.json.url).toBe(`https://open.${DOMAIN}/#app=${LABEL}&grant=${GRANT}`);
    expect(s.asked).toMatchObject([
      { access: { as: 'owner', owner: 'user-1' }, command: { action: 'open', domain: DOMAIN } },
    ]);
    expect((await s.use('keep')).json).toEqual({});
    expect((await s.use('close')).json).toEqual({});
    const rows = [
      ...(await auditRows(s, 'swarm.run.preview_open')),
      ...(await auditRows(s, 'swarm.run.preview_close')),
    ];
    expect(rows).toHaveLength(2);
    expect(await auditRows(s, 'swarm.run.preview_keep')).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain(GRANT);
    expect(JSON.stringify(rows)).not.toContain(LABEL);
  });

  it('lets nobody into the preview of a paused run, which can still be closed', async () => {
    const s = await create();
    const paused = await s.api('POST', `/swarm/runs/${s.runId}/commands`, s.owner, {
      action: 'pause',
      requestId: 'pause-1',
    });
    expect(paused.status).toBe(200);
    for (const action of ['open', 'keep']) {
      const answer = await s.use(action);
      expect([answer.status, answer.json.error]).toEqual([409, 'state_conflict']);
    }
    expect(s.asked).toEqual([]);
    expect((await s.use('close')).status).toBe(200);
  });

  it('refuses every agent token and offers agents no tool', async () => {
    const s = await create();
    for (const bearer of [
      s.agent,
      await s.token('swarm:read', 'user-1'),
      await s.token('swarm:read swarm:manage', 'user-1', 'another-client'),
      await s.token('swarm:read swarm:run swarm:manage', 'user-1', CONSOLE),
    ]) {
      expect((await s.use('open', bearer)).status).toBe(403);
    }
    expect(s.asked).toEqual([]);
    const { tools } = await (await s.mcp(s.agent)).listTools();
    expect(tools.filter(({ name }) => /preview_(start|stop|open)/.test(name))).toEqual([]);
  });

  it('answers for a run of somebody else as for one that does not exist', async () => {
    const s = await create();
    const other = await s.token('swarm:read swarm:manage', 'user-2', CONSOLE);
    const foreign = await s.use('open', other);
    const unknown = await s.use('open', s.owner, `swr_${'0'.repeat(32)}`);
    expect(foreign.status).toBe(404);
    expect([foreign.status, foreign.json]).toEqual([unknown.status, unknown.json]);
    expect(s.asked).toEqual([]);
  });

  it('says so when the runtime shows no previews', async () => {
    const s = await create(ON, { shows: false });
    const answer = await s.use('open');
    expect([answer.status, answer.json.error]).toEqual([403, 'capability_denied']);
  });

  it('takes only a separate domain, and only with Swarm', () => {
    const base = {
      MCP_RESOURCE_URL: 'https://mcp.acme.example/mcp',
      OAUTH_ISSUER: 'https://signin.other.example',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ...SWARM_ON,
    };
    const parse = (extra: Record<string, string>) =>
      parseConfig(Object.assign({}, base, extra), { version: '0.0.0' }).swarmPreviewDomain;
    expect(parse({ SWARM_PREVIEW_DOMAIN: 'previews.dev' })).toBe('previews.dev');
    expect(parse({})).toBeUndefined();
    for (const domain of ['acme.example', 'previews.acme.example', 'signin.other.example', 'b.other.example']) {
      expect(() => parse({ SWARM_PREVIEW_DOMAIN: domain })).toThrow(/separate domain/);
    }
    expect(() => parse({ SWARM_PREVIEW_DOMAIN: 'https://previews.dev' })).toThrow(/domain name/);
    expect(() => parse({ SWARM_ENABLED: 'false', SWARM_PREVIEW_DOMAIN: 'previews.dev' })).toThrow(/SWARM_ENABLED/);
  });
});
