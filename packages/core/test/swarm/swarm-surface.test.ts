import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { parseConfig } from '../../src/config.js';
import { CONSOLE_CSP } from '../../src/console/routes.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { SWARM_TOOL_SCOPES } from '../../src/modules/swarm/tools.js';
import { DEFAULT_RETENTION, SWARM_LIMITS } from '../../src/swarm/limits.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { createGatewayHarness, KEYRING, payload } from '../gateway/gateway-harness.js';
import { RESOURCE, rpc } from '../helpers.js';
import { ACCOUNT_PAGE, APPROVED_PRESET, CONSOLE, FINISH, flaky, SWARM_ON, text } from './swarm-harness.js';

const TOOLS = Object.keys(SWARM_TOOL_SCOPES).sort();
/** Estimated as characters / 4. Hosts read the listing in every session. */
const LISTING_TOKENS = 2_500;
/** Kept free, so that a new field does not have to fight for its description. */
const LISTING_ROOM = 60;
/** Everything that adds to what a Swarm token lists. */
const LISTS_MOST = {
  ...SWARM_ON,
  SWARM_GITHUB_ENABLED: 'true',
  SWARM_ISSUES_PER_RUN: '10',
  SWARM_TOOLS_ENABLED: 'true',
  ARTIFACTS_ENABLED: 'true',
  MCP_FILE_TRANSFER_ENABLED: 'true',
  MCP_TASKS_ENABLED: 'true',
  MCP_EVENTS_ENABLED: 'true',
  MCP_APPS_ENABLED: 'true',
  OBSERVABILITY_ENABLED: 'true',
  GATEWAY_WORKFLOWS_ENABLED: 'true',
  GATEWAY_FUNCTIONS_ENABLED: 'true',
  GATEWAY_CODE_MODE_ENABLED: 'true',
  GATEWAY_MONITORING_ENABLED: 'true',
};
const PATCH = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ one line\n') } as const;
const WORK = { idempotencyKey: 'key-1', goal: 'Compare three sources' };

async function createSurface(settings: Record<string, string> = SWARM_ON, preset = APPROVED_PRESET) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const sample = await new MemoryArtifactStore().put({ runId: 'sample', assignmentId: 'main' }, PATCH);
  const script = settings.ARTIFACTS_ENABLED ? [{ do: 'artifact', artifact: sample } as const, ...FINISH] : FINISH;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => script, now });
  const files = settings.ARTIFACTS_ENABLED === 'true';
  const outputs = new MemoryArtifactStore();
  if (files) {
    Object.defineProperty(fake.runtime, 'files', {
      value: new MemoryRunFiles({ runtime: fake.runtime, outputs, now }),
    });
  }
  const link = flaky(fake.runtime);
  if (files) {
    const { submit } = link.runtime;
    link.runtime.submit = async (request) => {
      await outputs.put({ runId: request.runId, assignmentId: 'main' }, PATCH);
      return submit(request);
    };
  }
  const { bucket, objects } = memoryR2Bucket();
  const gateway = await createGatewayHarness(
    settings,
    {},
    {
      extraModules: [createSwarmModule({ runtime: link.runtime, now, preset })],
      ...(files
        ? {
            artifactStorage: createR2ArtifactStorage(bucket),
            consoleAssets: { index: '<!doctype html><html lang="en"></html>', files: {} },
          }
        : {}),
    },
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
  const started = async (work: Record<string, unknown> = WORK): Promise<string> =>
    (await gateway.api('POST', '/swarm/runs', agent, work)).json.run.runId;
  return { ...gateway, agent, owner, later, names, started, link, objects };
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

  it('starts runs for the named person only, where the operator says so', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_OWNER_ONLY: 'true', SWARM_OPENCODE_OWNER: 'user-1' });
    const other = await s.token('swarm:read swarm:run', 'user-2');
    for (const [path, body] of [
      ['/swarm/quotes', { goal: WORK.goal }],
      ['/swarm/runs', WORK],
    ] as const) {
      const refused = await s.api('POST', path, other, body);
      expect([refused.status, refused.json.error], path).toEqual([403, 'principal_not_allowed']);
    }
    const mcp = await s.mcp(other);
    expect(payload(await mcp.callTool({ name: 'swarm_start', arguments: WORK })).error).toMatchObject({
      code: 'principal_not_allowed',
    });
    expect(s.link.state.submitted).toEqual([]);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).status).toBeLessThan(300);
  });

  it('takes one run from the request to the result, across both interfaces and connections', async () => {
    const s = await createSurface();
    const first = await s.mcp(s.agent);
    const lowered = payload(await first.callTool({ name: 'swarm_limits', arguments: { perDayMicros: 2_000_000 } }));
    expect(lowered).toMatchObject({ perDayMicros: 2_000_000, workingRuns: [] });
    const asked = payload(await first.callTool({ name: 'swarm_start', arguments: WORK }));
    expect(asked).toMatchObject({ status: 'approval_required', approval: { state: 'pending', simulated: true } });
    expect(asked.message).toMatch(/Nothing has started.*2\.00 USD.*https:\/\/gw\.test\/console\/swarm/);
    expect(s.link.state.submitted).toEqual([]);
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
      'swarm_limits',
      'swarm_preview',
      'swarm_result',
      'swarm_status',
    ]);
    expect(await s.names(await s.token('swarm:run'))).toEqual(['swarm_control', 'swarm_start']);
    expect(await s.names(await s.token('mcp:read mcp:invoke mcp:manage'))).toEqual([]);
    const full = await createSurface(LISTS_MOST);
    const { tools } = await (await full.mcp(full.agent)).listTools();
    const swarm = tools.filter((tool) => tool.name.startsWith('swarm_'));
    expect(swarm.map(({ name }) => name).sort()).toEqual(TOOLS);
    expect(JSON.stringify(swarm)).toContain('secondDraft');
    expect(Math.ceil(JSON.stringify(swarm).length / 4)).toBeLessThanOrEqual(LISTING_TOKENS - LISTING_ROOM);
    // No fixed default: without an amount, the limits decide.
    for (const name of ['swarm_preview', 'swarm_start']) {
      const schema = swarm.find((tool) => tool.name === name)?.inputSchema.properties?.capMicros;
      expect(schema, name).not.toHaveProperty('default');
      expect(schema, name).toMatchObject({
        description: expect.stringMatching(/Left out: what their limits leave, or no limit/),
      });
    }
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

  it('starts at once within the limits and asks beyond them, whatever the tool mode', async () => {
    const s = await createSurface();
    const manager = await s.token('mcp:manage', 'user-1', CONSOLE);
    expect((await s.api('PUT', '/permissions', manager, { mode: 'allow_all' })).status).toBe(200);
    expect((await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000 })).status).toBe(200);
    const all = await s.token('mcp:read mcp:invoke swarm:read swarm:run');
    for (let n = 0; n < 2; n += 1) {
      const asked = await s.api('POST', '/swarm/runs', all, { ...WORK, capMicros: 1_000_001 });
      expect([asked.status, asked.json.status]).toEqual([202, 'approval_required']);
    }
    expect(s.link.state.submitted).toEqual([]);
    expect((await s.api('PUT', '/permissions', manager, { mode: 'default' })).status).toBe(200);
    const begun = await s.api('POST', '/swarm/runs', s.agent, { ...WORK, idempotencyKey: 'key-2' });
    expect([begun.status, begun.json.status]).toEqual([200, 'started']);
  });

  it('refuses unknown fields, oversized pages and unknown ids', async () => {
    const s = await createSurface();
    for (const [method, path, bearer, body] of [
      ['POST', '/swarm/quotes', s.agent, { goal: 'x', price: 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, approved: true }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, capMicros: SWARM_LIMITS.largestLimitMicros + 1 }],
      ['POST', '/swarm/runs', s.agent, { ...WORK, profile: 'coding' }],
      ['POST', '/swarm/controls/stop', s.owner, { all: true }],
      ['POST', '/swarm/limits/lower', s.agent, {}],
      ['POST', '/swarm/limits/lower', s.agent, { perRunMicros: 0 }],
      ['POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000, raise: true }],
      ['GET', `/swarm/runs?limit=${SWARM_LIMITS.listPageMax + 1}`, s.agent, undefined],
      ['GET', '/swarm/runs?page=2', s.agent, undefined],
    ] as const) {
      const answer = await s.api(method, path, bearer, body);
      expect([answer.status, answer.json.error], `${method} ${path}`).toEqual([400, 'invalid_request']);
    }
    const empty = await s.api('POST', '/swarm/limits/lower', s.agent, {});
    expect(empty.json.message).toMatch(/at least one of perRunMicros, perDayMicros/);
    expect((await s.api('GET', '/swarm/runs/nope', s.agent)).status).toBe(404);
    expect((await s.api('GET', '/swarm/other', s.agent)).status).toBe(404);
  });

  it('lowers a limit over REST, never raises or removes one, and keeps to those of the operator', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_MAX_USD_PER_OWNER_DAY: '4' });
    const lowered = await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 3_000_000 });
    expect([lowered.status, lowered.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: 3_000_000, perDayMicros: null, workingRuns: [] }),
    ]);
    for (const perRunMicros of [3_000_001, null]) {
      const refused = await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros });
      expect([refused.status, refused.json.error]).toEqual([403, 'limit_not_lowered']);
    }
    expect((await s.api('GET', '/swarm/limits', s.owner)).json).toMatchObject({
      perRunMicros: 3_000_000,
      gatewayPerDayMicros: 4_000_000,
      leftTodayMicros: 4_000_000,
    });
    const above = await s.api('POST', '/swarm/quotes', s.agent, { goal: 'x', capMicros: 4_000_001 });
    expect([above.status, above.json.error]).toEqual([429, 'gateway_limit']);
    expect(above.headers.get('retry-after')).toBeNull();
    expect((await s.api('GET', '/swarm/limits', await s.token('swarm:run'))).json.error).toBe('insufficient_scope');
  });

  it('takes as many tasks as the operator allows, and refuses the rest alike over MCP and REST', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_ISSUES_PER_RUN: '2' });
    const tasks = [{ task: 'Prices' }, { task: 'Dates', after: [1] }];
    const many = { ...WORK, tasks: [...tasks, { task: 'Names' }] };
    const refused = await s.api('POST', '/swarm/runs', s.agent, many);
    expect([refused.status, refused.json]).toEqual([
      409,
      expect.objectContaining({
        error: 'request_not_usable',
        retryable: false,
        problems: [{ code: 'too_many', message: expect.stringContaining('task 3') }],
        correctedCall: { ...WORK, profile: 'research', tasks },
      }),
    ]);
    const client = await s.mcp(s.agent);
    const answer = await client.callTool({ name: 'swarm_start', arguments: many });
    expect([answer.isError, payload(answer).error]).toEqual([
      true,
      expect.objectContaining({ code: 'request_not_usable', correctedCall: refused.json.correctedCall }),
    ]);
    const started = payload(await client.callTool({ name: 'swarm_start', arguments: refused.json.correctedCall }));
    expect(started).toMatchObject({ status: 'started', next: expect.stringContaining('`run.plan`') });
    const { runId, plan } = started.run;
    expect(plan).toContain('task 2 "Dates", after task 1');
    const control = { runId, action: 'stop_issue' };
    expect((await client.callTool({ name: 'swarm_control', arguments: control })).isError).toBe(true);
    const stopped = payload(await client.callTool({ name: 'swarm_control', arguments: { ...control, issue: 1 } }));
    expect(stopped.message).toContain('Task 1 is stopped for good');
    const last = await s.api('POST', `/swarm/runs/${runId}/commands`, s.owner, { action: 'stop_issue', issue: 9 });
    expect([last.status, last.json.error]).toEqual([404, 'not_found']);
  });

  it('moves one task over both interfaces, with a number to move and one to go before', async () => {
    const s = await createSurface(LISTS_MOST);
    const client = await s.mcp(s.agent);
    const tasks = [{ task: 'Prices' }, { task: 'Dates', after: [1] }, { task: 'Names', after: [1] }];
    const { runId } = payload(await client.callTool({ name: 'swarm_start', arguments: { ...WORK, tasks } })).run;
    const move = (more: object) =>
      client.callTool({ name: 'swarm_control', arguments: { runId, action: 'move_issue', ...more } });
    for (const wrong of [{}, { before: 2 }, { issue: 3, before: 0 }, { issue: 3, text: 'x' }]) {
      expect((await move(wrong)).isError, JSON.stringify(wrong)).toBe(true);
    }
    const pause = { runId, action: 'pause', before: 2 };
    expect((await client.callTool({ name: 'swarm_control', arguments: pause })).isError).toBe(true);
    expect(payload(await move({ issue: 3, before: 2 })).message).toMatch(/in this order: .*task 3, task 2\./);
    const path = `/swarm/runs/${runId}/commands`;
    const last = await s.api('POST', path, s.agent, { action: 'move_issue', issue: 3 });
    expect([last.status, last.json.message]).toEqual([200, expect.stringMatching(/task 2, task 3\./)]);
    const refused = await s.api('POST', path, s.agent, { action: 'move_issue', issue: 2, before: 1 });
    expect([refused.status, refused.json.error]).toEqual([409, 'state_conflict']);
    const reader = await s.token('swarm:read');
    const unscoped = await s.api('POST', path, reader, { action: 'move_issue', issue: 3 });
    expect([unscoped.status, unscoped.json.error]).toEqual([403, 'insufficient_scope']);
    expect((await s.api('POST', path, s.agent, { action: 'move_issue' })).status).toBe(400);
  });

  it('raises or removes a limit only with the token of the account page', async () => {
    const s = await createSurface({ ...SWARM_ON, OAUTH_ISSUER: 'https://as.test' });
    await s.api('POST', '/swarm/limits/lower', s.agent, { perRunMicros: 1_000_000, perDayMicros: 2_000_000 });
    const page = await s.token('mcp:manage', 'user-1', ACCOUNT_PAGE);
    const seen = await s.api('GET', '/swarm/limits', page);
    expect([seen.status, seen.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: 1_000_000, perDayMicros: 2_000_000, usedTodayMicros: 0 }),
    ]);
    const body = { perRunMicros: null, perDayMicros: 9_000_000, version: seen.json.version };
    for (const [bearer, error] of [
      [s.agent, 'insufficient_scope'],
      [s.owner, 'insufficient_scope'],
      [await s.token('mcp:manage', 'user-1', CONSOLE), 'separation_of_duties'],
      [await s.token('mcp:manage', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage mcp:invoke', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage swarm:read swarm:run', 'user-1', 'client-1'), 'separation_of_duties'],
      [await s.token('mcp:manage swarm:manage', 'user-1', 'client-1'), 'separation_of_duties'],
    ] as const) {
      const refused = await s.api('PUT', '/swarm/limits', bearer, body);
      expect([refused.status, refused.json.error]).toEqual([403, error]);
    }
    for (const wrong of [
      { ...body, perRunMicros: undefined },
      { ...body, version: undefined },
      { ...body, more: 1 },
    ]) {
      expect((await s.api('PUT', '/swarm/limits', page, wrong)).status).toBe(400);
    }
    const raised = await s.api('PUT', '/swarm/limits', page, body);
    expect([raised.status, raised.json]).toEqual([
      200,
      expect.objectContaining({ perRunMicros: null, perDayMicros: 9_000_000, workingRuns: [] }),
    ]);
    const stale = await s.api('PUT', '/swarm/limits', page, { ...body, perDayMicros: null });
    expect([stale.status, stale.json.error]).toEqual([409, 'limits_changed']);
    expect(seen.json.settingsUrl).toBe('https://as.test/account/mcp/spending');
    // A page this gateway would refuse is not worth a link.
    const closed = await createSurface({ ...SWARM_ON, OAUTH_ISSUER: 'https://as.test', SWARM_LIMITS_CLIENT_ID: '' });
    expect((await closed.api('GET', '/swarm/limits', closed.agent)).json.settingsUrl).toBeNull();
    await closed.api('POST', '/swarm/limits/lower', closed.agent, { perRunMicros: 3_000_000 });
    const without = await closed.api('POST', '/swarm/limits/lower', closed.agent, { perRunMicros: null });
    expect([without.status, without.json.error]).toEqual([403, 'limit_not_lowered']);
    // No token made by hand could do it, so nobody is sent to make one.
    expect(without.json.remediation).toContain('ask whoever runs the gateway');
    expect(without.json.remediation).not.toMatch(/token|PUT/);
    const client = await s.mcp(s.agent);
    const refused = await client.callTool({ name: 'swarm_limits', arguments: { perDayMicros: null } });
    expect(payload(refused).error ?? payload(refused)).toMatchObject({ code: 'limit_not_lowered' });
  });

  it('lets the person stop an app and allow it again, and nobody else', async () => {
    const s = await createSurface();
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    const refused = await s.api('POST', '/swarm/runs', s.agent, WORK);
    expect([refused.status, refused.json.error]).toEqual([403, 'app_stopped']);
    expect((await s.api('GET', '/swarm/controls', s.owner)).json.stoppedApps).toEqual([
      { clientId: 'client-1', stoppedAt: expect.any(Number) },
    ]);
    expect((await s.api('POST', '/swarm/clients/client-1/allow', s.agent, {})).status).toBe(403);
    expect((await s.api('POST', '/swarm/clients/client-1/allow', s.owner, {})).json.stoppedApps).toEqual([]);
    expect((await s.api('POST', '/swarm/runs', s.agent, WORK)).json.status).toBe('started');
  });

  it('advertises the scopes of an agent, never the one that decides', async () => {
    const s = await createSurface();
    const metadata = await (await s.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).text();
    expect(metadata).toContain('swarm:run');
    expect(metadata).not.toContain('swarm:manage');
  });
});

describe('Files over MCP and REST', () => {
  const WITH_FILES = { ...SWARM_ON, ARTIFACTS_ENABLED: 'true' };

  it('takes an upload in, hands the result out by link, and deletes both on request', async () => {
    const s = await createSurface(WITH_FILES);
    const client = await s.mcp(await s.token('mcp:discover mcp:invoke swarm:read swarm:run'));
    const bytes = text('a,b\n1,2\n');
    const upload = payload(
      await client.callTool({
        name: 'artifact_create_upload',
        arguments: { filename: 'data.csv', mimeType: 'text/csv', size: bytes.byteLength },
      }),
    );
    const { artifactId } = { artifactId: upload.artifact.id };
    const work = { ...WORK, privacy: 'private', files: [artifactId] };
    // Reserved but not uploaded yet.
    const early = await s.api('POST', '/swarm/quotes', s.agent, { goal: 'x', files: [artifactId] });
    expect([early.status, early.json.error]).toEqual([400, 'file_not_usable']);
    await s.fetchApp(upload.upload.url, { method: 'PUT', headers: upload.upload.headers, body: bytes });
    await client.callTool({ name: 'artifact_finalize', arguments: { artifactId } });

    const quote = payload(
      await client.callTool({ name: 'swarm_preview', arguments: { ...work, idempotencyKey: undefined } }),
    );
    expect(quote).toMatchObject({ dataHandling: { privacy: 'private' }, terms: { files: [{ name: 'data.csv' }] } });
    const runId = await s.started(work);
    await s.later();
    const result = payload(await client.callTool({ name: 'swarm_result', arguments: { runId } }));
    const patch = result.files.find((file: { kind: string }) => file.kind === 'patch');
    expect(patch).toMatchObject({ state: 'ready', name: 'main-patch-1.patch', mediaType: 'text/plain' });
    expect((await s.api('GET', `/swarm/runs/${runId}/result`, s.agent)).json.files).toHaveLength(2);

    const got = payload(
      await client.callTool({
        name: 'artifact_get',
        arguments: { artifactId: patch.artifactId, includeDownload: true },
      }),
    );
    const fetchLink = () => s.fetchApp(got.download.url, { headers: got.download.headers ?? {} });
    expect(await (await fetchLink()).text()).toBe('+ one line\n');

    const command = `/swarm/runs/${runId}/commands`;
    const purged = await s.api('POST', command, s.agent, { action: 'purge' });
    expect([purged.status, purged.json.content.state]).toEqual([200, expect.stringMatching(/^delet/)]);
    // The link was good for minutes more; the deletion ends it now.
    expect((await fetchLink()).status).toBe(401);
    const events = await s.api('GET', `/swarm/runs/${runId}/events`, s.agent);
    expect([events.status, events.json.error]).toEqual([410, 'content_deleted']);
    for (let looks = 0; looks < 5; looks += 1) await s.api('GET', `/swarm/runs/${runId}`, s.agent);
    expect(s.objects.size).toBe(0);
  });

  it('hands the person a file as an attachment that no browser would show, also through the console', async () => {
    const s = await createSurface(WITH_FILES);
    const runId = await s.started();
    await s.later();
    const { files } = (await s.api('GET', `/swarm/runs/${runId}/result`, s.owner)).json;
    const path = `/api/v1/swarm/runs/${runId}/files/${files[0].artifactId}`;
    const asked = (token: string) =>
      s.fetchApp(`https://gw.test${path}`, { headers: { host: 'gw.test', authorization: `Bearer ${token}` } });
    const res = await asked(s.owner);
    expect(await res.text()).toBe('+ one line\n');
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': '11',
      'content-disposition': expect.stringMatching(/^attachment; filename="main-patch-1\.patch"/),
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    expect((await asked(s.agent)).status).toBe(403);

    const signedIn = await s.fetchApp('https://gw.test/console/session', {
      method: 'POST',
      headers: {
        host: 'gw.test',
        origin: 'https://gw.test',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: await s.token('mcp:manage swarm:read swarm:manage', 'user-1', CONSOLE) }),
    });
    const cookie = signedIn.headers.get('set-cookie')?.split(';')[0] ?? '';
    const proxied = await s.fetchApp(`https://gw.test/console${path}`, {
      headers: { host: 'gw.test', cookie, 'sec-fetch-site': 'same-origin' },
    });
    expect(await proxied.text()).toBe('+ one line\n');
    expect(proxied.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(proxied.headers.get('content-type')).toBe('application/octet-stream');
    expect(proxied.headers.get('x-content-type-options')).toBe('nosniff');
    // Both policies apply: the page's, and the stricter one of the file.
    expect(proxied.headers.get('content-security-policy')).toBe(`${CONSOLE_CSP}, default-src 'none'; sandbox`);
    const status = await s.fetchApp(`https://gw.test/console/api/v1/swarm/runs/${runId}`, {
      headers: { host: 'gw.test', cookie, 'sec-fetch-site': 'same-origin' },
    });
    expect([status.status, status.headers.get('content-security-policy')]).toEqual([200, CONSOLE_CSP]);
  });

  it('ends a link the client already holds when the owner revokes the client', async () => {
    const s = await createSurface(WITH_FILES);
    const reader = await s.token('mcp:discover swarm:read');
    const client = await s.mcp(reader);
    const runId = await s.started();
    await s.later();
    const { files } = payload(await client.callTool({ name: 'swarm_result', arguments: { runId } }));
    const get = () =>
      client.callTool({ name: 'artifact_get', arguments: { artifactId: files[0].artifactId, includeDownload: true } });
    const { download } = payload(await get());
    const fetchLink = () => s.fetchApp(download.url, { headers: download.headers ?? {} });
    expect((await fetchLink()).status).toBe(200);
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    expect((await fetchLink()).status).toBe(401);
    expect((await get()).isError).toBe(true);
    const manager = await s.token('mcp:manage', 'user-1', CONSOLE);
    expect((await s.api('GET', `/artifacts/${files[0].artifactId}`, manager)).status).toBe(200);
  });

  it('takes retention and limits from the environment and refuses values that make no sense', () => {
    const base = {
      OAUTH_ISSUER: 'https://as.test',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ...SWARM_ON,
    };
    const parse = (settings: Record<string, string>) => parseConfig({ ...base, ...settings }, { version: '0.0.0' });
    expect(parse({}).swarmRetention).toEqual(DEFAULT_RETENTION);
    expect(parse({ SWARM_FILE_RETENTION_DAYS: '7', SWARM_PRIVATE_EXPORT_MINUTES: '30' }).swarmRetention).toMatchObject({
      filesMs: 7 * 86_400_000,
      exportMs: 30 * 60_000,
    });
    expect(parse({}).swarmOperatorLimits).toEqual({ perOwnerDayMicros: null, perDayMicros: null });
    expect(parse({ SWARM_MAX_USD_PER_OWNER_DAY: '20', SWARM_MAX_USD_PER_DAY: '100' }).swarmOperatorLimits).toEqual({
      perOwnerDayMicros: 20_000_000,
      perDayMicros: 100_000_000,
    });
    // One issue at a time, unless the operator says otherwise.
    expect(parse({}).swarmIssuesPerRun).toBeUndefined();
    expect(SWARM_LIMITS.issuesPerRun).toBe(1);
    expect(parse({ SWARM_ISSUES_PER_RUN: '10' }).swarmIssuesPerRun).toBe(10);
    expect(parse({}).swarmLimitsClientId).toBe(ACCOUNT_PAGE);
    expect(parse({ SWARM_LIMITS_CLIENT_ID: '' }).swarmLimitsClientId).toBeUndefined();
    // Whose subscription it is shows neither in the configuration nor in an error.
    const named = parse({ SWARM_OPENCODE_OWNER: ' person-1\n' });
    expect(named.swarmOpenCodeOwner).toBe('person-1');
    expect(JSON.stringify(named)).not.toContain('person-1');
    expect({ ...named }).not.toHaveProperty('swarmOpenCodeOwner');
    for (const none of ['', ' ']) expect(parse({ SWARM_OPENCODE_OWNER: none }).swarmOpenCodeOwner).toBeUndefined();
    expect(() => parse({ SWARM_OPENCODE_OWNER: 'person-1 person-2' })).toThrow(/^(?!.*person-).*SWARM_OPENCODE_OWNER/);
    expect(named.swarmOwnerOnly).toBeUndefined();
    expect(parse({ SWARM_OPENCODE_OWNER: 'person-1', SWARM_OWNER_ONLY: 'true' }).swarmOwnerOnly).toBe(true);
    expect(() => parse({ SWARM_OWNER_ONLY: 'true' })).toThrow('SWARM_OWNER_ONLY needs SWARM_OPENCODE_OWNER');
    for (const [name, wrong] of [
      ['SWARM_LIMITS_CLIENT_ID', CONSOLE],
      ['SWARM_LIMITS_CLIENT_ID', 'two words'],
      ['SWARM_FILE_RETENTION_DAYS', '0'],
      ['SWARM_LOG_RETENTION_DAYS', '91'],
      ['SWARM_PRIVATE_EXPORT_MINUTES', '1'],
      ['SWARM_RECORD_RETENTION_DAYS', '10'],
      ['SWARM_MAX_USD_PER_OWNER_DAY', '0'],
      ['SWARM_MAX_USD_PER_DAY', '1.5'],
      ['SWARM_ISSUES_PER_RUN', '0'],
      ['SWARM_ISSUES_PER_RUN', '11'],
    ] as const) {
      expect(() => parse({ [name]: wrong }), name).toThrow(name);
    }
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
