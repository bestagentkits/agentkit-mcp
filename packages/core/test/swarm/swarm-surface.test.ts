import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { SWARM_TOOL_SCOPES } from '../../src/modules/swarm/tools.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { createGatewayHarness, KEYRING, payload } from '../gateway/gateway-harness.js';
import { RESOURCE, rpc } from '../helpers.js';
import { CONSOLE, FINISH, flaky, SWARM_ON } from './swarm-harness.js';

const TOOLS = Object.keys(SWARM_TOOL_SCOPES).sort();
/** Estimated as characters / 4. Hosts read the listing in every session. */
const LISTING_TOKENS = 2_000;
const WORK = { idempotencyKey: 'key-1', goal: 'Compare three sources' };

async function createSurface(settings: Record<string, string> = SWARM_ON) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => FINISH, now });
  const link = flaky(fake.runtime);
  const gateway = await createGatewayHarness(
    settings,
    {},
    { extraModules: [createSwarmModule({ runtime: link.runtime, now })] },
  );
  const agent = await gateway.token('swarm:read swarm:run');
  const owner = await gateway.token('swarm:read swarm:manage', 'user-1', CONSOLE);
  const later = async (ms = 3_000) => {
    ahead += ms;
    await fake.settle();
  };
  const names = async (bearer?: string) =>
    (await (await gateway.mcp(bearer)).listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('swarm_'))
      .sort();
  /** Ask over REST, approve in the console, start. */
  const started = async (): Promise<string> => {
    await gateway.api('POST', '/swarm/runs', agent, WORK);
    const { approvals } = (await gateway.api('GET', '/swarm/approvals', owner)).json;
    const decision = `/swarm/approvals/${approvals[0].approvalId}/decision`;
    await gateway.api('POST', decision, owner, { decision: 'approved' });
    return (await gateway.api('POST', '/swarm/runs', agent, WORK)).json.run.runId;
  };
  return { ...gateway, agent, owner, later, names, started, link };
}

/** A raw Tasks request; the SDK client has no method for one. */
async function taskCall(s: Awaited<ReturnType<typeof createSurface>>, token: string, method: string, taskId: string) {
  const request = rpc(method, {
    taskId,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
    },
  });
  const res = await s.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      'mcp-name': taskId,
    },
  });
  const text = await res.text();
  const data = text.split('\n').findLast((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : text);
}

describe('Swarm over MCP and REST', () => {
  it('lets a token that may only read a run follow its task but not cancel it', async () => {
    const s = await createSurface({ ...SWARM_ON, MCP_TASKS_ENABLED: 'true' });
    const runId = await s.started();
    const { jobId } = (await s.api('GET', `/swarm/runs/${runId}`, s.agent)).json;
    const reader = await s.token('swarm:read');
    expect((await taskCall(s, reader, 'tasks/get', jobId)).result.status).toBe('working');
    expect((await taskCall(s, reader, 'tasks/cancel', jobId)).error).toBeDefined();
    const requested = async () =>
      (await s.db.prepare('SELECT cancel_requested_at AS at FROM jobs').first<{ at: number | null }>())?.at;
    expect(await requested()).toBeNull();
    expect((await taskCall(s, s.agent, 'tasks/cancel', jobId)).error).toBeUndefined();
    expect(await requested()).not.toBeNull();
  });

  it('takes one run from the request to the result, across both interfaces and connections', async () => {
    const s = await createSurface();
    const first = await s.mcp(s.agent);
    const asked = payload(await first.callTool({ name: 'swarm_start', arguments: WORK }));
    expect(asked).toMatchObject({ status: 'approval_required', approval: { state: 'pending', simulated: true } });
    // The agent leaves; the person decides in the console.
    await first.close();
    const { approvals } = (await s.api('GET', '/swarm/approvals', s.owner)).json;
    expect(approvals).toHaveLength(1);
    const decision = `/swarm/approvals/${approvals[0].approvalId}/decision`;
    expect((await s.api('POST', decision, s.owner, { decision: 'approved' })).json.state).toBe('approved');

    const second = await s.mcp(s.agent);
    const begun = payload(await second.callTool({ name: 'swarm_start', arguments: WORK }));
    expect(begun).toMatchObject({ status: 'started', replayed: false });
    const { runId } = begun.run;
    const early = await s.api('GET', `/swarm/runs/${runId}/result`, s.agent);
    expect([early.status, early.json.error]).toEqual([409, 'not_finished']);
    await s.later();
    const status = payload(await second.callTool({ name: 'swarm_status', arguments: { runId } }));
    expect(status).toMatchObject({ state: 'completed', finished: true });
    const page = payload(await second.callTool({ name: 'swarm_events', arguments: { runId, limit: 2 } }));
    expect(page.events.map((event: { seq: number }) => event.seq)).toEqual([1, 2]);
    const rest = await s.api('GET', `/swarm/runs/${runId}/events?after=${page.nextAfter}`, s.agent);
    expect(rest.json.events[0].seq).toBe(3);
    const result = payload(await second.callTool({ name: 'swarm_result', arguments: { runId } }));
    expect(result.assignments[0].summary).toBe('Three sources agree.');
    expect((await s.api('GET', '/swarm/runs', s.owner)).json.runs).toHaveLength(1);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).json).toMatchObject({ replayed: true, run: { runId } });
    expect(s.link.state.submitted).toHaveLength(1);
  });

  it('hides a run from another person and from another client of the same person', async () => {
    const s = await createSurface();
    const runId = await s.started();
    for (const bearer of [
      await s.token('swarm:read swarm:run', 'user-2'),
      await s.token('swarm:read swarm:run', 'user-1', 'client-2'),
      await s.token('swarm:read swarm:manage', 'user-2', CONSOLE),
    ]) {
      for (const [method, path, body] of [
        ['GET', `/swarm/runs/${runId}`, undefined],
        ['GET', `/swarm/runs/${runId}/events`, undefined],
        ['GET', `/swarm/runs/${runId}/result`, undefined],
        ['POST', `/swarm/runs/${runId}/commands`, { action: 'cancel' }],
      ] as const) {
        const answer = await s.api(method, path, bearer, body);
        expect([answer.status, answer.json.error], `${method} ${path}`).toEqual([404, 'not_found']);
      }
      expect((await s.api('GET', '/swarm/runs', bearer)).json.runs).toEqual([]);
    }
  });

  it('lists tools only to a token with a Swarm scope, within a small budget', async () => {
    const s = await createSurface();
    expect(await s.names(s.agent)).toEqual(TOOLS);
    expect(await s.names(await s.token('swarm:read'))).toEqual([
      'swarm_events',
      'swarm_preview',
      'swarm_result',
      'swarm_status',
    ]);
    expect(await s.names(await s.token('swarm:run'))).toEqual(['swarm_control', 'swarm_start']);
    expect(await s.names(await s.token('mcp:read mcp:invoke mcp:manage'))).toEqual([]);
    const { tools } = await (await s.mcp(s.agent)).listTools();
    const swarm = tools.filter((tool) => tool.name.startsWith('swarm_'));
    expect(Math.ceil(JSON.stringify(swarm).length / 4)).toBeLessThan(LISTING_TOKENS);
  });

  it('names the missing scope', async () => {
    const s = await createSurface();
    const none = await s.api('GET', '/swarm/runs');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Bearer');
    const refused = await s.api('POST', '/swarm/runs', await s.token('swarm:read'), WORK);
    expect([refused.status, refused.json.error]).toEqual([403, 'insufficient_scope']);
    expect(refused.headers.get('www-authenticate')).toContain('scope="swarm:run"');
    const decide = await s.api('POST', '/swarm/controls/stop', s.agent, {});
    expect([decide.status, decide.json.error]).toEqual([403, 'insufficient_scope']);
  });

  it('never takes the allow-all tool mode as approval to spend', async () => {
    const s = await createSurface();
    const manager = await s.token('mcp:manage', 'user-1', CONSOLE);
    expect((await s.api('PUT', '/permissions', manager, { mode: 'allow_all' })).status).toBe(200);
    const all = await s.token('mcp:read mcp:invoke swarm:read swarm:run');
    for (let n = 0; n < 2; n += 1) {
      const asked = await s.api('POST', '/swarm/runs', all, WORK);
      expect([asked.status, asked.json.status]).toEqual([202, 'approval_required']);
    }
    expect(s.link.state.submitted).toEqual([]);
  });

  it('refuses unknown fields, oversized pages and unknown ids', async () => {
    const s = await createSurface();
    for (const [method, path, bearer, body] of [
      ['POST', '/swarm/quotes', s.agent, { goal: 'x', price: 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, approved: true }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, capMicros: SWARM_LIMITS.maxCapMicros + 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, profile: 'coding' }],
      ['POST', '/swarm/controls/stop', s.owner, { all: true }],
      ['GET', `/swarm/runs?limit=${SWARM_LIMITS.listPageMax + 1}`, s.agent, undefined],
      ['GET', '/swarm/runs?page=2', s.agent, undefined],
    ] as const) {
      const answer = await s.api(method, path, bearer, body);
      expect([answer.status, answer.json.error], `${method} ${path}`).toEqual([400, 'invalid_request']);
    }
    expect((await s.api('GET', '/swarm/runs/nope', s.agent)).status).toBe(404);
    expect((await s.api('GET', '/swarm/other', s.agent)).status).toBe(404);
  });

  it('advertises the scopes of an agent, never the one that decides', async () => {
    const s = await createSurface();
    const metadata = await (await s.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).text();
    expect(metadata).toContain('swarm:run');
    expect(metadata).not.toContain('swarm:manage');
  });
});

describe('Swarm switched off', () => {
  it('adds no tool, route or scope', async () => {
    const s = await createSurface({});
    expect(await s.names(s.agent)).toEqual([]);
    const manager = await s.token('mcp:manage');
    for (const path of ['/swarm/runs', '/never-existed']) {
      expect((await s.api('GET', path, manager)).status, path).toBe(404);
    }
    const capabilities = JSON.stringify((await s.api('GET', '/capabilities')).json);
    expect(capabilities).not.toContain('swarm:');
    expect(capabilities).not.toContain('swarm_');
  });

  it('names what is missing in an incomplete configuration', () => {
    const base = {
      OAUTH_ISSUER: 'https://as.test',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    const parse = (settings: Record<string, string>) =>
      parseConfig({ ...base, ...SWARM_ON, ...settings }, { version: '0.0.0' });
    expect(() => parse({ SWARM_RUNTIME_KEY: '' })).toThrow('SWARM_RUNTIME_KEY');
    expect(() => parse({ SWARM_RUNTIME_KEY: 'short' })).toThrow('SWARM_RUNTIME_KEY');
    expect(() => parse({ MODULES: 'skills' })).toThrow('gateway module');
    expect(() => parse({ SWARM_RUNTIME_URL: 'http://runtime.test' })).toThrow('https');
    expect(() => parse({ CONSOLE_ENABLED: 'false', CONSOLE_OAUTH_CLIENT_ID: '' })).toThrow('CONSOLE_OAUTH_CLIENT_ID');
    expect(parse({}).enabledModules).toContain('swarm');
    // The key never reaches a serialized configuration.
    expect(JSON.stringify(parse({}))).not.toContain(SWARM_ON.SWARM_RUNTIME_KEY);
    expect(parse({ SWARM_ENABLED: 'false' }).enabledModules).not.toContain('swarm');
  });
});
