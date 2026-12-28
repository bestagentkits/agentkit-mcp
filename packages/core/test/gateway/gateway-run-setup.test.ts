import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiDevice, DeviceRoute } from '../../src/apivault/device/device-model.js';
import type { RestEnvironment } from '../../src/apivault/model.js';
import { consoleReturnPath } from '../../src/console/session.js';
import { type ConnectionFacts, connectionNeeds, parseTarget } from '../../src/modules/gateway/run-setup.js';
import type { UpstreamConnection } from '../../src/upstream/connection-model.js';
import type { OAuthGrantDescription } from '../../src/upstream/oauth-grant.js';
import { AS_ISSUER, createFakeOAuth, type FakeOAuthOptions, OAUTH_UPSTREAM_URL } from '../upstream/fake-oauth.js';
import { CANARY, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { deviceEnv, setupDevice } from './device-harness.js';
import {
  auditRows,
  countingDatabase,
  countRows,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  type Payload,
  payload,
} from './gateway-harness.js';

/**
 * The check before a run (ADR 0058): `mcp_diagnose` without `server`, the same check at the start of a
 * saved workflow, and the read behind the console's setup page.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true', CONSOLE_ENABLED: 'true', GATEWAY_WORKFLOWS_ENABLED: 'true' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START_AT = Date.UTC(2026, 11, 3, 12, 0, 0);

let restoreTiming: () => void = () => undefined;
afterEach(() => {
  restoreTiming();
  vi.restoreAllMocks();
});

async function setup(
  options: {
    env?: Record<string, string>;
    oauth?: FakeOAuthOptions;
    toolCallsPerDay?: number;
    toolCallsPerTenSeconds?: number;
    callWaitMs?: number;
  } = {},
) {
  const clock = { now: START_AT };
  const as = createFakeOAuth(clock, options.oauth);
  const rest = createFakeRest();
  const counted: { counter?: ReturnType<typeof countingDatabase>['counter'] } = {};
  const oauthHosts = [new URL(AS_ISSUER).host, new URL(OAUTH_UPSTREAM_URL).host];
  const h = await createGatewayHarness(
    options.env ?? ON,
    {
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
      ...(options.toolCallsPerDay
        ? { rateLimits: { tool_call: [{ windowMs: 24 * HOUR, limit: options.toolCallsPerDay }] } }
        : {}),
      ...(options.toolCallsPerTenSeconds
        ? { rateLimits: { tool_call: [{ windowMs: 10_000, limit: options.toolCallsPerTenSeconds }] } }
        : {}),
      ...(options.callWaitMs !== undefined ? { callWaitMs: options.callWaitMs } : {}),
    },
    {
      wrapDb: (db) => {
        const wrapped = countingDatabase(db);
        counted.counter = wrapped.counter;
        return wrapped.db;
      },
      intercept: (request) => {
        const { host, pathname } = new URL(request.url);
        // An operation of the API that asks for no key.
        if (host === REST_HOST && pathname.endsWith('/open')) return Response.json({ up: true });
        if (oauthHosts.includes(host)) return as.fetch(request);
        return host === REST_HOST ? rest.handle(request) : undefined;
      },
    },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const call = async (name: string, args: Record<string, unknown> = {}, as_ = agent) => {
    const result = await as_.callTool({ name, arguments: args });
    return { isError: result.isError === true, body: payload(result) };
  };
  const check = async (args: Record<string, unknown> = {}, as_ = agent) => (await call('mcp_diagnose', args, as_)).body;

  /** What a person does in the browser: approve, confirm, enter the code. */
  async function signIn(id: string) {
    const started = await h.api('POST', `/connections/${id}/oauth/start`, manager);
    expect(started.status).toBe(200);
    const page = await (await h.fetchApp(as.approve(started.json.authorizationUrl))).text();
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? '';
    const confirmed = await h.fetchApp(`https://gw.test${/action="([^"]*)"/.exec(page)?.[1]}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: field('state'), nonce: field('nonce') }).toString(),
    });
    const code = /Confirmation code: ([0-9A-Z]{5}-[0-9A-Z]{5})/.exec(await confirmed.text())?.[1];
    expect((await h.api('POST', `/connections/${id}/oauth/complete`, manager, { code })).status).toBe(200);
  }

  async function addOAuth(name = 'secure') {
    const added = await h.api('POST', '/connections', manager, { name, url: OAUTH_UPSTREAM_URL });
    const id = added.json.connection.id as string;
    await signIn(id);
    return id;
  }

  async function addRest(name = 'billing') {
    const added = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name,
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'none' },
      operations: [
        { name: 'list_items', method: 'GET', path: '/users/ada', risk: 'read' },
        { name: 'status', method: 'GET', path: '/open', risk: 'read' },
      ],
    });
    expect(added.status).toBe(201);
    const id = added.json.connection.id as string;
    const reviewer = await h.token(MANAGE, 'user-1', 'reviewer');
    for (const tool of (await h.api('GET', `/connections/${id}/tools`, manager)).json.items) {
      const approval = { approve: true, fingerprint: tool.fingerprint };
      expect((await h.api('PATCH', `/connections/${id}/tools/${tool.name}`, reviewer, approval)).status).toBe(200);
    }
    return id;
  }

  const renewals = () => as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token').length;
  const codes = (items: Payload[]) =>
    items.map((item) => [item.code, item.server, item.tool].filter(Boolean).join(' '));
  return { ...h, clock, as, rest, counted, manager, agent, call, check, signIn, addOAuth, addRest, renewals, codes };
}

const step = (id: string, server: string, tool: string, extra: Record<string, unknown> = {}) => ({
  id,
  server,
  tool,
  ...extra,
});

describe('the check before a run', () => {
  it('asks once for an expired sign-in and a missing key, then the run finishes without another prompt', async () => {
    // The shipped preset; reviewing every change would have the page ask for the operation too.
    const h = await setup({ env: { ...ON, PERMISSION_PRESET: 'automatic' } });
    const secure = await h.addOAuth();
    const billing = await h.addRest();
    // The API answers 401 without a key, and the sign-in ends and can no longer be renewed.
    expect((await h.call('mcp_call_tool', { server: 'billing', tool: 'list_items' })).isError).toBe(true);
    h.clock.now += 2 * HOUR;
    h.as.revokeAllRefreshTokens();
    const saved = await h.api('POST', '/workflows', h.manager, {
      name: 'nightly',
      steps: [step('who', 'secure', 'whoami'), step('items', 'billing', 'list_items')],
    });
    expect(saved.status).toBe(201);
    const sent = h.rest.requests.length;

    const refused = await h.call('mcp_run_workflow', { workflow: 'nightly' });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toMatchObject({
      code: 'setup_required',
      retryable: false,
      setupUrl: 'https://gw.test/console/setup/secure/billing',
    });
    // The API's refusal is only what its last call met, so alone it would not have stopped the run.
    expect(h.codes(refused.body.error.details.missing)).toEqual(['sign_in_needed secure']);
    expect(h.codes(refused.body.error.details.warnings)).toEqual(['credential_missing billing']);
    expect(h.codes((await h.check({ workflow: 'nightly' })).missing)).toEqual([
      'sign_in_needed secure',
      'credential_missing billing',
    ]);
    // Nothing ran and no run was recorded, only why.
    expect(h.rest.requests).toHaveLength(sent);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_workflow_runs')).toBe(0);
    expect((await auditRows(h, 'gateway.workflow.run')).at(-1)).toMatchObject({
      outcome: 'denied',
      detail: { reason: 'setup_required', missing: 'sign_in_needed' },
    });

    // The link opens the page that lists both, and survives a console sign-in.
    const page = await h.api('GET', '/setup?servers=secure,billing', h.manager);
    expect(page.json.ready).toBe(false);
    expect(page.json.servers.map((server: Payload) => [server.name, server.needs[0].code])).toEqual([
      ['secure', 'sign_in_needed'],
      ['billing', 'credential_missing'],
    ]);
    expect(consoleReturnPath('/console/setup/secure/billing')).toBe('/console/setup/secure/billing');

    await h.signIn(secure);
    const credential = { type: 'api_key', headers: { 'X-Service-Key': CANARY } };
    const slot = `/connections/${billing}/environments/${page.json.servers[1].environment.id}/credential`;
    const patched = await h.api('PUT', slot, h.manager, { credential, baseUrl: REST_BASE_URL });
    expect(patched.status).toBe(200);
    expect((await h.api('GET', '/setup?servers=secure,billing', h.manager)).json.ready).toBe(true);
    expect(await h.check({ workflow: 'nightly' })).toMatchObject({ ready: true, missing: [], setupUrl: null });
    expect((await h.call('mcp_run_workflow', { workflow: 'nightly' })).body).toMatchObject({ status: 'completed' });
    expect(h.bodies.join('\n')).not.toContain(CANARY);
  });

  it('renews a sign-in that ends soon, once, and only for a caller that may call tools', async () => {
    const h = await setup();
    await h.addOAuth();
    expect(await h.check()).toMatchObject({ ready: true, warnings: [] });
    expect(h.renewals()).toBe(0);
    h.clock.now += 55 * MINUTE;
    const reader = await h.mcp(await h.token('mcp:discover', 'user-1', 'reader'));
    const read = await h.check({}, reader);
    expect(h.codes(read.missing)).toEqual(['scope_missing']);
    expect(h.renewals()).toBe(0);
    expect(await h.check({ tools: ['secure/whoami'] })).toMatchObject({ ready: true, warnings: [] });
    expect(h.renewals()).toBe(1);
    await h.check({ tools: ['secure/whoami'] });
    expect(h.renewals()).toBe(1);
    // It counts as the client's own renewal.
    expect(await auditRows(h, 'gateway.connection.renew')).toHaveLength(1);
    // A server this client may not use is reported, not renewed.
    h.clock.now += 55 * MINUTE;
    const other = (await h.addConnection(h.manager)).json.connection.id as string;
    const profile = { name: 'p', isDefault: true, connections: [other] };
    expect((await h.api('POST', '/profiles', h.manager, profile)).status).toBe(201);
    expect(h.codes((await h.check({ tools: ['secure/whoami'] })).missing)).toEqual(['tool_missing secure whoami']);
    expect(h.renewals()).toBe(1);
  });

  it('warns while an unreachable authorization server leaves the sign-in usable, and stops the run after', async () => {
    const h = await setup();
    await h.addOAuth();
    h.as.state.failRefresh = true;
    h.clock.now += 55 * MINUTE;
    const usable = await h.check();
    expect(usable.ready).toBe(true);
    expect(h.codes(usable.warnings)).toEqual(['renewal_failed secure']);
    h.clock.now += 10 * MINUTE;
    const ended = await h.check();
    expect(h.codes(ended.missing)).toEqual(['renewal_failed secure']);
    // Nothing a person can do about it, so no link.
    expect(ended.setupUrl).toBeNull();
  });

  it('answers each tool as a call would, and only warns about a step the run may skip', async () => {
    const h = await setup();
    const id = (await h.addConnection(h.manager)).json.connection.id as string;
    await h.api('PUT', '/permissions', h.manager, { mode: 'default' });
    const all = await h.check({ tools: ['upstream/echo', 'upstream/fails', 'upstream/nope', 'gone/x', 'upstream'] });
    expect(h.codes(all.missing)).toEqual(['tool_missing upstream nope', 'server_missing gone x']);
    expect(h.codes(all.warnings)).toEqual(['tool_asks upstream fails']);
    expect(all.setupUrl).toBe('https://gw.test/console/setup/gone');

    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${id}/fails`,
      action: 'invoke',
      effect: 'deny',
    });
    const saved = await h.api('POST', '/workflows', h.manager, {
      name: 'maybe',
      inputs: { type: 'object', properties: { go: { type: 'string' } } },
      steps: [
        step('say', 'upstream', 'echo'),
        step('risky', 'upstream', 'fails', { when: { op: 'exists', ref: 'inputs.go' } }),
      ],
    });
    expect(saved.status).toBe(201);
    const optional = await h.check({ workflow: 'maybe' });
    expect(optional.ready).toBe(true);
    expect(h.codes(optional.warnings)).toEqual(['tool_denied upstream fails']);
    expect((await h.call('mcp_run_workflow', { workflow: 'maybe' })).body.status).toBe('completed');

    // A changed tool waits for the owner, and the setup page counts it.
    h.tools.current = h.tools.current.map((tool) =>
      tool.name === 'echo'
        ? { ...tool, inputSchema: { type: 'object' as const, properties: { text: { type: 'number' } } } }
        : tool,
    ) as typeof h.tools.current;
    await h.api('POST', `/connections/${id}/refresh`, h.manager);
    const changed = await h.check({ workflow: 'maybe' });
    expect(h.codes(changed.missing)).toEqual(['tool_changed upstream echo']);
    expect(changed.setupUrl).toBe('https://gw.test/console/setup/upstream');
    const page = (await h.api('GET', '/setup?servers=upstream', h.manager)).json;
    expect(page).toMatchObject({ ready: true, servers: [{ name: 'upstream', needs: [], toolsWaiting: 1 }] });
  });

  it('does not refuse a run for what an earlier call met, because its own calls may work', async () => {
    const h = await setup({ env: { ...ON, PERMISSION_PRESET: 'automatic' } });
    await h.addRest();
    const steps = [step('open', 'billing', 'status')];
    expect((await h.api('POST', '/workflows', h.manager, { name: 'public', steps })).status).toBe(201);
    expect((await h.call('mcp_call_tool', { server: 'billing', tool: 'list_items' })).isError).toBe(true);
    // The check still says what the owner can complete before the run.
    const report = await h.check({ workflow: 'public' });
    expect(h.codes(report.missing)).toEqual(['credential_missing billing']);
    expect(report.setupUrl).toBe('https://gw.test/console/setup/billing');
    expect((await h.call('mcp_run_workflow', { workflow: 'public' })).body.status).toBe('completed');
    // A call that worked clears it.
    expect(await h.check({ workflow: 'public' })).toMatchObject({ ready: true, missing: [] });
  });

  it('reports a key that the API refused from the slot of the active environment', async () => {
    const h = await setup({ env: { ...ON, PERMISSION_PRESET: 'automatic' } });
    const id = await h.addRest();
    const view = async () => (await h.api('GET', '/setup?servers=billing', h.manager)).json;
    const type = async (key: string) => {
      const slot = `/connections/${id}/environments/${(await view()).servers[0].environment.id}/credential`;
      const credential = { type: 'api_key', headers: { 'X-Service-Key': key } };
      expect((await h.api('PUT', slot, h.manager, { credential, baseUrl: REST_BASE_URL })).status).toBe(200);
      h.clock.now += MINUTE;
    };
    await type('mistyped');
    expect((await view()).ready).toBe(true);
    expect((await h.call('mcp_call_tool', { server: 'billing', tool: 'list_items' })).isError).toBe(true);
    expect((await view()).servers[0].needs).toEqual([
      { code: 'credential_refused', message: 'The API refused the stored key', blocks: true },
    ]);
    // A key typed since was not tried yet.
    await type(CANARY);
    expect((await view()).ready).toBe(true);
    expect((await h.call('mcp_call_tool', { server: 'billing', tool: 'list_items' })).isError).toBe(false);
  });

  it('lets a collection on a device run without a reference when its environment needs none', async () => {
    const h = await setupDevice({ vars: deviceEnv({ CONSOLE_ENABLED: 'true' }) });
    restoreTiming = h.restoreTiming;
    const device = await h.enrollDevice();
    const check = async () =>
      h.payload(await h.agent.callTool({ name: 'mcp_diagnose', arguments: { tools: ['billing/get_user'] } }));
    const none = { runtime: 'device', deviceId: device.id, secretScope: 'personal' };
    const set = await h.route({ ...none, environments: { default: { credential: { type: 'none' } } } });
    expect(set.status).toBe(200);
    await h.approveAll(h.connectionId);
    expect(await check()).toMatchObject({ ready: true, missing: [] });
  });

  it('tells a service client what nobody can complete for it', async () => {
    const h = await setup();
    const client = (scope: string, access: Record<string, unknown> = {}) =>
      h.issuer.sign(
        {
          sub: 'client-9',
          client_id: 'client-9',
          principal_type: 'service',
          owner_type: 'user',
          owner_id: 'user-1',
          scope,
          ...access,
        },
        { expiresIn: '60s' },
      );
    expect((await h.addConnection(await client(MANAGE))).status).toBe(201);
    const as = async (
      access: Record<string, unknown>,
      args = { tools: ['upstream/fails'] } as Record<string, unknown>,
    ) => h.check(args, await h.mcp(await client(AGENT, access)));
    const held = await as({ agent_mode: 'review' });
    expect(h.codes(held.missing)).toEqual(['tool_denied upstream fails']);
    expect(held.setupUrl).toBeNull();
    expect((await as({ agent_mode: 'automatic' })).ready).toBe(true);
    const elsewhere = { agent_mode: 'automatic', agent_hosts: ['api.other.test'] };
    expect(h.codes((await as(elsewhere)).missing)).toEqual(['tool_denied upstream']);
    // Checking everything asks only about the servers it may use.
    expect(await as(elsewhere, {})).toMatchObject({ ready: true, missing: [] });
  });

  it('never tells one owner about another, and gives a service client no console link', async () => {
    const h = await setup();
    await h.addConnection(h.manager);
    const other = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    expect(h.codes((await h.check({ tools: ['upstream/echo'] }, other)).missing)).toEqual([
      'server_missing upstream echo',
    ]);
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    const view = (await h.api('GET', '/setup?servers=upstream', stranger)).json.servers[0];
    expect(view).toMatchObject({ connectionId: null, url: null, needs: [{ code: 'server_missing' }] });

    const off = await setup({ env: { GATEWAY_WORKFLOWS_ENABLED: 'true' } });
    const report = await off.check({ tools: ['gone/x'] });
    expect(report.setupUrl).toBeNull();
    expect(report.ready).toBe(false);
  });

  it('reports used-up calls with the time they return', async () => {
    const h = await setup({ toolCallsPerDay: 1 });
    await h.addConnection(h.manager);
    expect((await h.check()).ready).toBe(true);
    await h.agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });
    const report = await h.check();
    expect(h.codes(report.missing)).toEqual(['calls_used_up']);
    expect(report.missing[0].message).toContain('2026-12-04T00:00:00.000Z');
  });

  it('does not start a run with fewer calls left than it makes', async () => {
    const h = await setup({ toolCallsPerDay: 2 });
    await h.addConnection(h.manager);
    const steps = ['a', 'b', 'c'].map((id) => step(id, 'upstream', 'echo'));
    await h.api('POST', '/workflows', h.manager, { name: 'three', steps });
    const refused = await h.call('mcp_run_workflow', { workflow: 'three' });
    expect(h.codes(refused.body.error.details.missing)).toEqual(['calls_used_up']);
    expect(refused.body.error.message).toContain('at least 3 tool calls and 2 are left');
    await h.api('POST', '/workflows', h.manager, { name: 'two', steps: steps.slice(0, 2) });
    expect((await h.call('mcp_run_workflow', { workflow: 'two' })).body.status).toBe('completed');
  });

  it('does not count a window that the calls themselves wait out', async () => {
    const h = await setup({ toolCallsPerTenSeconds: 1, callWaitMs: 25_000 });
    await h.addConnection(h.manager);
    await h.api('POST', '/workflows', h.manager, {
      name: 'two',
      steps: ['a', 'b'].map((id) => step(id, 'upstream', 'echo')),
    });
    expect((await h.check({ workflow: 'two' })).ready).toBe(true);
    expect((await h.call('mcp_run_workflow', { workflow: 'two' })).body.status).toBe('completed');
  });

  it('refuses mixed or unknown input and keeps one server on its health answer', async () => {
    const h = await setup();
    await h.addConnection(h.manager);
    expect((await h.check({ server: 'upstream' })).health.status).toBe('connected');
    expect((await h.check({ server: 'upstream', tools: ['upstream/echo'] })).error.code).toBe('invalid_arguments');
    expect((await h.check({ workflow: 'nope' })).error.code).toBe('workflow_not_found');
    for (const query of ['', '?servers=', `?servers=${Array.from({ length: 51 }, (_, i) => `s${i}`).join(',')}`]) {
      expect((await h.api('GET', `/setup${query}`, h.manager)).status).toBe(400);
    }
    expect((await h.api('GET', '/setup?servers=upstream', await h.token(AGENT))).status).toBe(403);
  });

  it('reads in a fixed number of queries and keeps the link short enough for a sign-in to return to', async () => {
    const h = await setup();
    await h.addConnection(h.manager);
    await h.addRest();
    const counter = h.counted.counter as NonNullable<typeof h.counted.counter>;
    const cost = async (tools: string[]) => {
      const before = counter.calls;
      const report = await h.check({ tools });
      return { calls: counter.calls - before, report };
    };
    const few = await cost(['upstream/echo', 'billing/list_items']);
    const names = Array.from({ length: 50 }, (_, i) => `server-with-a-long-name-${i}/tool`);
    const many = await cost(names);
    expect(many.calls).toBeLessThanOrEqual(few.calls);
    expect(few.calls).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION / 3);
    const path = new URL(many.report.setupUrl as string).pathname;
    expect(consoleReturnPath(path)).toBe(path);
    expect(many.report.missing).toHaveLength(50);
  });
});

describe('what one connection needs', () => {
  const now = START_AT;
  const connection = (fields: Partial<UpstreamConnection>) =>
    ({
      name: 'x',
      kind: 'mcp',
      enabled: true,
      status: 'connected',
      authType: 'api_key',
      url: UPSTREAM_URL,
      ...fields,
    }) as UpstreamConnection;
  const grant = (fields: Partial<OAuthGrantDescription>) =>
    ({
      resource: REST_BASE_URL,
      obtainedAt: now - HOUR,
      expiresAt: null,
      refreshable: false,
      ...fields,
    }) as OAuthGrantDescription;
  const environment = (fields: Partial<RestEnvironment> = {}) =>
    ({
      id: 'e1',
      name: 'prod',
      baseUrl: REST_BASE_URL,
      secretRef: 'connection:c1',
      credentialQuery: null,
      ...fields,
    }) as RestEnvironment;
  const route = (environments: DeviceRoute['environments']) => ({ deviceId: 'd1', environments }) as DeviceRoute;
  const NO_KEY = route({ e1: { secretRef: null, placement: { in: 'none' } } });
  const device = (fields: Partial<ApiDevice>) =>
    ({ id: 'd1', status: 'active', lastSeenAt: now, ...fields }) as ApiDevice;
  const needs = (facts: Partial<ConnectionFacts> & { connection: UpstreamConnection }) =>
    connectionNeeds(facts, now).map(
      (need) => `${need.mayWork ? 'doubt' : need.blocks ? 'block' : 'warn'} ${need.code}`,
    );
  const oauth = connection({ authType: 'oauth' });
  const refused = connection({ authType: 'oauth', status: 'auth_required', lastErrorAt: now - MINUTE });
  const rest = connection({ kind: 'rest', authType: 'none' });

  it.each([
    ['healthy', { connection: connection({}) }, []],
    ['off', { connection: connection({ enabled: false }) }, ['block server_disabled']],
    ['a refused key', { connection: connection({ status: 'auth_required' }) }, ['doubt credential_refused']],
    ['no sign-in', { connection: connection({ authType: 'none', status: 'auth_required' }) }, ['doubt sign_in_needed']],
    ['a failing server', { connection: connection({ status: 'error' }) }, ['warn server_failing']],
    ['an unreadable grant', { connection: oauth, grant: null }, ['block sign_in_needed']],
    ['a grant without an end', { connection: oauth, grant: grant({}) }, []],
    ['an ended grant', { connection: oauth, grant: grant({ expiresAt: now }) }, ['block sign_in_needed']],
    [
      'an ended grant that renews on use',
      { connection: oauth, grant: grant({ expiresAt: now, refreshable: true }) },
      [],
    ],
    ['a grant ending today', { connection: oauth, grant: grant({ expiresAt: now + HOUR }) }, ['warn sign_in_ends']],
    [
      'a grant ending in minutes',
      { connection: oauth, grant: grant({ expiresAt: now + 5 * MINUTE }) },
      ['doubt sign_in_needed'],
    ],
    [
      'a grant for another address',
      {
        connection: connection({ kind: 'rest', authType: 'oauth' }),
        grant: grant({ resource: 'https://elsewhere.test' }),
        environment: environment(),
      },
      ['block sign_in_needed'],
    ],
    ['a grant ending in days', { connection: oauth, grant: grant({ expiresAt: now + 48 * HOUR }) }, []],
    ['a refused grant', { connection: refused, grant: grant({}) }, ['doubt sign_in_needed']],
    [
      'a refused grant whose renewal got no answer',
      { connection: refused, grant: grant({ refreshable: true }), renewal: 'failed' },
      ['doubt renewal_failed'],
    ],
    [
      'a grant that can no longer be renewed, in its last minutes',
      { connection: oauth, grant: grant({ expiresAt: now + 5 * MINUTE }), renewal: 'refused' },
      ['doubt sign_in_needed'],
    ],
    [
      'a grant that is always this short',
      { connection: oauth, grant: grant({ obtainedAt: now, expiresAt: now + 5 * MINUTE }) },
      ['warn sign_in_ends'],
    ],
    [
      'a slot whose key was refused and whose test failed since',
      {
        connection: connection({ kind: 'rest', authType: 'none', status: 'error' }),
        environment: environment({
          secretRef: 'environment:e1',
          hasCredential: true,
          keyOrigins: new URL(REST_BASE_URL).origin,
        }),
      },
      ['warn server_failing'],
    ],
    ['a grant newer than the refusal', { connection: refused, grant: grant({ obtainedAt: now }) }, []],
    ['a collection without an environment', { connection: rest }, ['block environment_missing']],
    ['an API without a key', { connection: rest, environment: environment() }, []],
    [
      'an empty slot',
      { connection: rest, environment: environment({ secretRef: 'environment:e1', hasCredential: false }) },
      ['block credential_missing'],
    ],
    [
      'a device without a reference',
      { connection: rest, environment: environment(), route: route({}), device: device({}) },
      ['block credential_missing'],
    ],
    [
      'a device for an API without a key',
      { connection: rest, environment: environment(), route: NO_KEY, device: device({}) },
      [],
    ],
    [
      'an offline device',
      { connection: rest, environment: environment(), route: NO_KEY, device: device({ lastSeenAt: now - HOUR }) },
      ['block device_offline'],
    ],
    ['a removed device', { connection: rest, environment: environment(), route: NO_KEY }, ['block device_offline']],
  ] as [string, ConnectionFacts, string[]][])('%s', (_, facts, expected) => {
    expect(needs(facts)).toEqual(expected);
  });

  it('splits a target at the first slash, because a tool name may hold more', () => {
    expect(parseTarget('github')).toEqual({ server: 'github' });
    expect(parseTarget('github/repos/list')).toEqual({ server: 'github', tool: 'repos/list' });
  });
});
