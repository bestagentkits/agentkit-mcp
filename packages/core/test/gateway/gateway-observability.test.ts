import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectiveScopes } from '../../src/auth/principal.js';
import { OBSERVABILITY_TOOL_NAMES } from '../../src/modules/gateway/observability-tools.js';
import { auditRows, createGatewayHarness, payload, stoppedClock } from './gateway-harness.js';

/** The observability surface is off unless the instance turns it on. */
const ON = { OBSERVABILITY_ENABLED: 'true' };

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** One connection, one echo call by user-1 and one by user-2, each through its own connection. */
async function setup(moduleOptions: Parameters<typeof createGatewayHarness>[1] = {}) {
  const h = await createGatewayHarness(ON, moduleOptions);
  for (const sub of ['user-1', 'user-2']) {
    expect((await h.addConnection(await h.token(MANAGE, sub, 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, sub));
    const result = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
    });
    expect(result.isError).toBeFalsy();
  }
  return h;
}

afterEach(() => vi.restoreAllMocks());

/**
 * An answer without the trace recorder's per-process counts (`localTraces.recording`), which move
 * with every request, including the two being compared.
 */
const withoutCounts = (answer: unknown): unknown =>
  JSON.parse(
    JSON.stringify(answer, (key, value) => {
      if (key !== 'localTraces' || typeof value !== 'object' || value === null) return value;
      expect(value.recording).toMatchObject({ scope: 'process', failed: 0 });
      // The start of the trace store is another owner's request, so the person view rounds it.
      expect(Date.parse(value.recording.since) % 3_600_000).toBe(0);
      const { recording: _recording, ...settings } = value;
      return settings;
    }),
  );

const toolNames = async (h: Harness, scope: string) =>
  (await (await h.mcp(await h.token(scope))).listTools()).tools.map((tool) => tool.name);

describe('observability surface', () => {
  it('hides the tools without observability:read and lists them with it', async () => {
    const h = await createGatewayHarness(ON);
    const without = await toolNames(h, `${MANAGE} ${AGENT}`);
    for (const name of OBSERVABILITY_TOOL_NAMES) expect(without).not.toContain(name);
    const withRead = await toolNames(h, READ);
    expect(withRead.filter((name) => name.startsWith('observability_')).sort()).toEqual(
      [...OBSERVABILITY_TOOL_NAMES].sort(),
    );
    // No duplicate health tool: server_health remains the liveness probe.
    expect(withRead).not.toContain('observability_get_health');
  });

  it('advertises the scope and the tools it gates', async () => {
    const h = await createGatewayHarness(ON);
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.scopes_supported).toContain(READ);
    const capabilities = (await h.api('GET', '/capabilities')).json;
    expect(capabilities.observability).toMatchObject({ api: '/api/v1/observability', scope: READ, maxWindowDays: 7 });
    const tools = capabilities.tools as { name: string; scopes: string[] }[];
    for (const name of OBSERVABILITY_TOOL_NAMES) {
      expect(tools.find((tool) => tool.name === name)?.scopes, name).toEqual([READ]);
    }
  });

  it('refuses the routes without observability:read, even to a manager', async () => {
    const h = await createGatewayHarness(ON);
    const anonymous = await h.api('GET', '/observability/overview');
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('no-store');
    const refused = await h.api('GET', '/observability/overview', await h.token(`${MANAGE} ${AGENT}`));
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('insufficient_scope');
    expect(refused.headers.get('www-authenticate')).toContain(`scope="${READ}"`);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    const allowed = await h.api('GET', '/observability/overview', await h.token(READ));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('cache-control')).toBe('no-store');
  });

  it('records a server-issued invocation id on every invoke audit row', async () => {
    const h = await setup();
    const rows = await auditRows(h, 'gateway.tool.invoke');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) expect(row.detail.invocationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(rows.map((row) => row.detail.invocationId)).size).toBe(rows.length);
  });

  it('answers the REST routes and the tools with the same data', async () => {
    const h = await setup();
    const bearer = await h.token(READ);
    const client = await h.mcp(bearer);
    const until = new Date().toISOString();
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const window = { since, until };
    const qs = `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`;
    const tool = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));
    const rest = async (path: string) => {
      const res = await h.api('GET', `/observability${path}`, bearer);
      expect(res.status, path).toBe(200);
      return res.json;
    };

    const page = await rest(`/logs?${qs}&action=gateway.tool.*`);
    expect(page.items.length).toBeGreaterThan(0);
    // Only the caller's own records.
    for (const item of page.items) expect(item.schema).toBe('diagnostics/v1');
    expect(await tool('observability_search_logs', { ...window, action: 'gateway.tool.*' })).toEqual(page);

    expect(withoutCounts(await tool('observability_get_overview', window))).toEqual(
      withoutCounts(await rest(`/overview?${qs}`)),
    );
    expect(await tool('observability_list_errors', window)).toEqual(await rest(`/errors?${qs}`));
    expect(withoutCounts(await tool('observability_get_telemetry_status', {}))).toEqual(
      withoutCounts(await rest('/telemetry')),
    );

    const invoke = page.items.find((item: { action: string }) => item.action === 'gateway.tool.invoke');
    expect(await tool('observability_get_log', { id: invoke.id })).toEqual(await rest(`/logs/${invoke.id}`));
    const invocationId = invoke.correlation.invocationId as string;
    const view = await rest(`/invocations/${invocationId}`);
    expect(view.records.map((record: { id: string }) => record.id)).toContain(invoke.id);
    // With the surface on, requests are traced locally, so the invocation carries its trace id.
    expect(view.trace.availability).toBe('recorded');
    expect(view.trace.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(await tool('observability_get_invocation', { invocationId })).toEqual(view);

    const health = await rest('/health');
    expect(health).toMatchObject({ server: { status: 'ok' }, connections: { total: 1 } });
  });

  it('answers another owner’s record and invocation as not found', async () => {
    const h = await setup();
    const own = (await h.api('GET', '/observability/logs?action=gateway.tool.invoke', await h.token(READ, 'user-2')))
      .json;
    const record = own.items[0];
    const bearer = await h.token(READ, 'user-1');
    expect((await h.api('GET', `/observability/logs/${record.id}`, bearer)).status).toBe(404);
    expect((await h.api('GET', `/observability/invocations/${record.correlation.invocationId}`, bearer)).status).toBe(
      404,
    );
    const client = await h.mcp(bearer);
    expect(
      payload(await client.callTool({ name: 'observability_get_log', arguments: { id: record.id } })),
    ).toMatchObject({ error: { code: 'not_found' } });
    expect(
      payload(
        await client.callTool({
          name: 'observability_get_invocation',
          arguments: { invocationId: record.correlation.invocationId },
        }),
      ),
    ).toMatchObject({ error: { code: 'not_found' } });
    const listed = (await h.api('GET', '/observability/logs', bearer)).json.items as { id: string }[];
    expect(listed.map((item) => item.id)).not.toContain(record.id);
  });

  it('validates query strings with the tools’ schemas', async () => {
    const h = await createGatewayHarness(ON);
    const bearer = await h.token(READ);
    for (const query of [
      'limit=0',
      'limit=101',
      'outcome=bogus',
      'action=Gateway',
      'unknown=1',
      'since=yesterday',
      'since=2026-01-01T00:00:00Z&until=2026-01-09T00:00:00Z',
      'limit=1&limit=2',
    ]) {
      const res = await h.api('GET', `/observability/logs?${query}`, bearer);
      expect(res.status, query).toBe(400);
      expect(res.json.error, query).toBe('invalid_request');
    }
    const cursor = await h.api('GET', '/observability/logs?cursor=forged', bearer);
    expect(cursor.status).toBe(400);
    expect(cursor.json.error).toBe('invalid_cursor');
    expect((await h.api('GET', '/observability/nope', bearer)).status).toBe(404);
  });

  it('charges every query to the observability_query limit', async () => {
    const h = await createGatewayHarness(ON, {
      now: stoppedClock(),
      rateLimits: { observability_query: [{ windowMs: 60_000, limit: 2 }] },
    });
    const bearer = await h.token(READ);
    expect((await h.api('GET', '/observability/telemetry', bearer)).status).toBe(200);
    const client = await h.mcp(bearer);
    expect(payload(await client.callTool({ name: 'observability_get_telemetry_status', arguments: {} })).error).toBe(
      undefined,
    );
    const refused = await h.api('GET', '/observability/telemetry', bearer);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(refused.json.error).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const tool = payload(await client.callTool({ name: 'observability_get_telemetry_status', arguments: {} }));
    expect(tool.error.code).toBe('rate_limited');
    const audited = await auditRows(h, 'gateway.observability.query');
    expect(audited).toHaveLength(1);
    expect(audited[0]?.outcome).toBe('denied');
  });
});

describe('observability surface: exporter health', () => {
  it('reports each signal of the running exporter, and whether headers are set, never their value', async () => {
    const collectorKey = btoa(`collector:${crypto.randomUUID()}`);
    const posted: string[] = [];
    const h = await createGatewayHarness(
      {
        ...ON,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test',
        OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${collectorKey}`,
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_LOGS_EXPORTER: 'otlp',
      },
      {},
      {
        otlpFetch: (async (url: string) => {
          posted.push(String(url));
          return new Response('{}');
        }) as typeof fetch,
      },
    );
    const bearer = await h.token(READ);
    const first = await h.api('GET', '/observability/telemetry', bearer);
    expect(first.status).toBe(200);
    for (let i = 0; i < 100 && !posted.some((url) => url.endsWith('/v1/traces')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await h.api('GET', '/observability/telemetry', bearer);
    expect(res.json.collector).toEqual({ endpointHost: 'otel.test', headersConfigured: true });
    expect(res.json.traces.health).toMatchObject({
      scope: 'process',
      lastFailureClass: null,
      lastDropAt: null,
      dropping: false,
    });
    expect(res.json.traces.health).not.toHaveProperty('dropped');
    expect(res.json.traces.health.lastSuccessAt).toEqual(expect.any(String));
    expect(res.json.metrics).toMatchObject({ exporting: true, health: { scope: 'process' } });
    expect(res.json.logs).toMatchObject({ exporting: true, health: { scope: 'process' } });
    expect(JSON.stringify(res.json)).not.toContain(collectorKey);
  });
});

describe('observability surface: switched off', () => {
  it('serves no tool, advertises no scope and answers every route with observability_disabled', async () => {
    const h = await createGatewayHarness();
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.scopes_supported).toEqual(expect.arrayContaining(['mcp:discover', 'mcp:invoke', 'mcp:manage']));
    expect(prm.scopes_supported).not.toContain(READ);
    const capabilities = (await h.api('GET', '/capabilities')).json;
    expect(capabilities.observability).toBeNull();
    expect(capabilities.auth.scopesSupported).not.toContain(READ);
    const tools = (capabilities.tools as { name: string }[]).map((tool) => tool.name);
    for (const name of OBSERVABILITY_TOOL_NAMES) expect(tools).not.toContain(name);
    // A token that carries the scope anyway gets nothing over MCP either.
    expect((await toolNames(h, READ)).filter((name) => name.startsWith('observability_'))).toEqual([]);
    for (const [path, bearer] of [
      ['/observability/overview', undefined],
      ['/observability/logs/anything', await h.token(READ)],
      ['/observability/nope', await h.token(MANAGE)],
    ] as const) {
      const res = await h.api('GET', path, bearer);
      expect(res.status, path).toBe(404);
      expect(res.json.error, path).toBe('observability_disabled');
      expect(res.headers.get('cache-control'), path).toBe('no-store');
    }
  });
});

describe('observability surface: who may read', () => {
  it('narrows observability:read away from delegated, service and enterprise principals', () => {
    const scopes = [READ, 'mcp:discover'];
    expect(effectiveScopes('user', scopes)).toContain(READ);
    expect(effectiveScopes('delegated', scopes)).toEqual(['mcp:discover']);
    expect(effectiveScopes('service', scopes)).toEqual(['mcp:discover']);
    expect(effectiveScopes('enterprise', scopes)).toEqual(['mcp:discover']);
  });

  it('refuses a delegated actor and a service client whose tokens carry the scope', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: 'user-1', client_id: 'agent', scope: READ, act: { sub: 'bot' } });
    const service = await h.issuer.sign(
      {
        sub: 'svc-1',
        client_id: 'svc-1',
        principal_type: 'service',
        owner_type: 'user',
        owner_id: 'user-1',
        scope: READ,
      },
      { expiresIn: '60s' },
    );
    for (const bearer of [delegated, service]) {
      const res = await h.api('GET', '/observability/overview', bearer);
      expect(res.status).toBe(403);
      expect(res.json.error).toBe('insufficient_scope');
      const listed = (await (await h.mcp(bearer)).listTools()).tools.map((tool) => tool.name);
      expect(listed.filter((name) => name.startsWith('observability_'))).toEqual([]);
    }
  });

  it('refuses an expired token, as it refuses every token after its grant is revoked', async () => {
    const h = await setup();
    // The gateway verifies tokens offline, so a revoked grant stops working when its token expires.
    const expired = await h.issuer.sign(
      { sub: 'user-1', client_id: 'client-1', scope: READ },
      { expiresIn: Math.floor(Date.now() / 1000) - 60 },
    );
    const res = await h.api('GET', '/observability/overview', expired);
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(h.mcp(expired)).rejects.toThrow();
  });
});

describe('observability surface: correlation', () => {
  it('never links an approval id a caller made up, and reports it as not resolved', async () => {
    const h = await createGatewayHarness(ON);
    expect((await h.addConnection(await h.token(MANAGE, 'user-1', 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT));
    const refused = payload(
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' }, approvalId: 'forged-approval' },
      }),
    );
    expect(refused.error.code).toBe('approval_invalid');
    const [consume] = await auditRows(h, 'gateway.approval.consume');
    expect(consume).toMatchObject({ outcome: 'denied', target: 'forged-approval' });
    expect(consume?.detail.approvalId).toBeUndefined();
    const view = await h.api('GET', `/observability/invocations/${consume?.detail.invocationId}`, await h.token(READ));
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ linked: [], partial: false });
    expect(
      view.json.records.every(
        (record: { correlation: { approvalId: null } }) => record.correlation.approvalId === null,
      ),
    ).toBe(true);
  });

  it('records the invocation id on a call the tool call limit refused', async () => {
    const h = await createGatewayHarness(ON, {
      now: stoppedClock(),
      callWaitMs: 0,
      rateLimits: { tool_call: [{ windowMs: 60_000, limit: 1 }] },
    });
    expect((await h.addConnection(await h.token(MANAGE, 'user-1', 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT));
    const call = () =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
      });
    expect((await call()).isError).toBeFalsy();
    expect(payload(await call()).error.code).toBe('rate_limited');
    const refusal = (await auditRows(h, 'gateway.tool.invoke')).find((row) => row.detail.reason === 'rate_limited');
    expect(refusal?.detail.invocationId).toMatch(/^[0-9a-f-]{36}$/);
    const view = await h.api('GET', `/observability/invocations/${refusal?.detail.invocationId}`, await h.token(READ));
    expect(view.json.records).toHaveLength(1);
  });

  it('accepts a cursor minted over REST on the tool, and one minted by the tool over REST', async () => {
    const h = await setup();
    const bearer = await h.token(READ);
    const client = await h.mcp(bearer);
    const restFirst = await h.api('GET', '/observability/logs?limit=1', bearer);
    expect(restFirst.json.nextCursor).toEqual(expect.any(String));
    const toolNext = payload(
      await client.callTool({
        name: 'observability_search_logs',
        arguments: { cursor: restFirst.json.nextCursor, limit: 1 },
      }),
    );
    expect(toolNext.items).toHaveLength(1);
    expect(toolNext.items[0].id).not.toBe(restFirst.json.items[0].id);
    const toolFirst = payload(await client.callTool({ name: 'observability_search_logs', arguments: { limit: 1 } }));
    const restNext = await h.api(
      'GET',
      `/observability/logs?limit=1&cursor=${encodeURIComponent(toolFirst.nextCursor)}`,
      bearer,
    );
    expect(restNext.status).toBe(200);
    expect(restNext.json.items[0].id).toBe(toolNext.items[0].id);
  });
});

describe('observability surface: audit explorer', () => {
  it('answers the REST route and the tool with the same data, and polls for newer records', async () => {
    const h = await setup();
    const bearer = await h.token(READ);
    const client = await h.mcp(bearer);
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const until = new Date().toISOString();
    const qs = `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&action=gateway.tool.invoke`;
    const rest = await h.api('GET', `/observability/audit?${qs}&tool=echo&severity=info`, bearer);
    expect(rest.status).toBe(200);
    expect(rest.headers.get('cache-control')).toBe('no-store');
    expect(rest.json).toMatchObject({ schema: 'diagnostics/v1', mode: 'page', pollIntervalSeconds: 15 });
    expect(rest.json.items.length).toBeGreaterThan(0);
    for (const item of rest.json.items) expect(item.action).toBe('gateway.tool.invoke');
    const { pollCursor: _restPoll, ...restBody } = rest.json;
    const tool = payload(
      await client.callTool({
        name: 'observability_search_audit',
        arguments: { since, until, action: 'gateway.tool.invoke', tool: 'echo', severity: 'info' },
      }),
    );
    const { pollCursor: _toolPoll, ...toolBody } = tool;
    // Same data; each answer seals its own poll cursor.
    expect(toolBody).toEqual(restBody);

    // A poll from the REST answer through the tool returns nothing older than that answer.
    const poll = payload(
      await client.callTool({ name: 'observability_search_audit', arguments: { after: rest.json.pollCursor } }),
    );
    expect(poll).toMatchObject({ mode: 'poll', nextCursor: null });
    const firstIds = new Set(rest.json.items.map((item: { id: string }) => item.id));
    for (const item of poll.items) expect(firstIds.has(item.id)).toBe(false);
  });

  it('answers another owner’s records, cursors and poll cursors like missing or invalid ones', async () => {
    const h = await setup();
    const theirs = await h.api('GET', '/observability/audit?limit=1', await h.token(READ, 'user-2'));
    expect(theirs.json.items).toHaveLength(1);
    const bearer = await h.token(READ, 'user-1');
    const mine = await h.api('GET', '/observability/audit?limit=100', bearer);
    const mineIds = mine.json.items.map((item: { id: string }) => item.id);
    expect(mineIds).not.toContain(theirs.json.items[0].id);
    for (const query of [
      `cursor=${encodeURIComponent(theirs.json.nextCursor)}`,
      `after=${encodeURIComponent(theirs.json.pollCursor)}`,
      `cursor=${encodeURIComponent(mine.json.pollCursor)}`,
      'after=forged',
    ]) {
      const res = await h.api('GET', `/observability/audit?${query}`, bearer);
      expect(res.status, query).toBe(400);
      expect(res.json.error, query).toBe('invalid_cursor');
    }
    const mixed = await h.api(
      'GET',
      `/observability/audit?after=${encodeURIComponent(mine.json.pollCursor)}&since=${encodeURIComponent(new Date(Date.now() - 1000).toISOString())}`,
      bearer,
    );
    expect(mixed.status).toBe(400);
    expect(mixed.json.error).toBe('invalid_request');
    for (const query of ['severity=fatal', 'errorCode=has%20space', 'clientId=', 'tool=a%3Cb', 'regex=.*']) {
      const res = await h.api('GET', `/observability/audit?${query}`, bearer);
      expect(res.status, query).toBe(400);
      expect(res.json.error, query).toBe('invalid_request');
    }
  });

  it('reports audit recording health with both retentions', async () => {
    const h = await createGatewayHarness(ON, { diagnosticRetentionDays: 5 });
    const health = await h.api('GET', '/observability/health', await h.token(READ));
    expect(health.status).toBe(200);
    expect(health.json.recording).toMatchObject({
      scope: 'process',
      droppedSecurityRecords: expect.any(Number),
      droppedDiagnosticRecords: expect.any(Number),
      auditRetentionDays: 90,
      diagnosticRetentionDays: 5,
    });
    const { droppedSecurityRecords, droppedDiagnosticRecords, since } = health.json.recording;
    for (const count of [droppedSecurityRecords, droppedDiagnosticRecords]) {
      expect(count === 0 || Number.isInteger(Math.log10(count))).toBe(true);
    }
    expect(Date.parse(since) % 3_600_000).toBe(0);
  });

  it('answers the route with observability_disabled when the flag is off', async () => {
    const h = await createGatewayHarness();
    const res = await h.api('GET', '/observability/audit', await h.token(READ));
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('observability_disabled');
  });
});

describe('durable audit evidence for approvals and policies', () => {
  /** Fail every audit insert of `action`, as a storage outage on the audit table would. */
  async function breakAudit(h: Harness, action: string) {
    await h.db
      .prepare(
        `CREATE TRIGGER fail_audit_${action.replace(/\./g, '_')} BEFORE INSERT ON audit_events
         WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
  }

  it('refuses an approval decision whose audit record cannot be stored, leaving it pending', async () => {
    const h = await createGatewayHarness(ON);
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.addConnection(manager)).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    const pending = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(pending.status).toBe('approval_required');
    await breakAudit(h, 'gateway.approval.decide');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = await h.api('POST', `/approvals/${pending.approvalId}/decision`, manager, { decision: 'approved' });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    expect(refused.json.message).toContain('nothing was applied');
    const approval = await h.api('GET', `/approvals/${pending.approvalId}`, manager);
    expect(approval.json.approval.status).toBe('pending');

    await h.db.prepare('DROP TRIGGER fail_audit_gateway_approval_decide').run();
    const decided = await h.api('POST', `/approvals/${pending.approvalId}/decision`, manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const rows = await auditRows(h, 'gateway.approval.decide');
    expect(rows).toEqual([{ outcome: 'success', target: pending.approvalId, detail: { decision: 'approved' } }]);
    // A second decision is refused and recorded as a refusal, never as a second success.
    const again = await h.api('POST', `/approvals/${pending.approvalId}/decision`, manager, { decision: 'denied' });
    expect(again.status).toBe(409);
    expect((await auditRows(h, 'gateway.approval.decide')).map((row) => row.outcome)).toEqual(['success', 'denied']);
  });

  it('refuses a policy change whose audit record cannot be stored, changing nothing', async () => {
    const h = await createGatewayHarness(ON);
    const manager = await h.token(MANAGE, 'user-1', 'console');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const policies = async () => (await h.api('GET', '/policies', manager)).json.items as { id: string }[];

    // The first request migrates the schema.
    expect(await policies()).toEqual([]);
    await breakAudit(h, 'gateway.policy.add');
    const add = await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'approve' });
    expect(add.status).toBe(503);
    expect(add.json.error).toBe('audit_unavailable');
    expect(await policies()).toEqual([]);
    await h.db.prepare('DROP TRIGGER fail_audit_gateway_policy_add').run();
    const added = await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'approve' });
    expect(added.status).toBe(201);

    await breakAudit(h, 'gateway.policy.remove');
    const remove = await h.api('DELETE', `/policies/${added.json.policy.id}`, manager);
    expect(remove.status).toBe(503);
    expect(await policies()).toHaveLength(1);
    await h.db.prepare('DROP TRIGGER fail_audit_gateway_policy_remove').run();
    expect((await h.api('DELETE', `/policies/${added.json.policy.id}`, manager)).status).toBe(204);
    expect((await h.api('DELETE', `/policies/${added.json.policy.id}`, manager)).status).toBe(404);
    expect((await auditRows(h, 'gateway.policy.remove')).map((row) => row.outcome)).toEqual(['success']);
  });
});
