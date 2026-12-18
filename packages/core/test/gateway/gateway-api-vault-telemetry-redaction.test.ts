import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeLog } from '../../src/observability/log-line.js';
import {
  createFakeProtocols,
  HMAC_TEMPLATE,
  PROTO_BASE_URL,
  PROTO_TOKEN_URL,
  type protoSecrets,
} from '../upstream/fake-protocols.js';
import { CANARY, CANARY_MEMBER, canaryForms, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { DEVICE_OPERATIONS, type DeviceHarness, deviceEnv, setupDevice } from './device-harness.js';
import { createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * API Vault telemetry redaction (ADR 0046): no credential of any kind (protocol adapter secrets and
 * the tokens, sessions and cookies they yield, a device's AK Vault secret, a member's own
 * credential, a secret inside a sync log) and no argument value ever reaches a local trace, an OTLP
 * export (spans, metrics or logs, captured by an in-process collector) or an observability view.
 * Exported telemetry also names no owner, member, workspace or connection id.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';
const START_AT = Date.UTC(2026, 11, 17, 12, 0, 0);
const OTEL = {
  OBSERVABILITY_ENABLED: 'true',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.test',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_LOGS_EXPORTER: 'otlp',
};
const SIGNALS = ['/v1/traces', '/v1/metrics'];

/** An argument value made at runtime: it may reach the upstream, never telemetry or a view. */
const argumentMarker = () => `argval${crypto.randomUUID().replaceAll('-', '')}`;

type Gateway = Awaited<ReturnType<typeof createGatewayHarness>>;

afterEach(() => vi.restoreAllMocks());

/** An in-process OTLP collector: every POST the exporter makes, by signal path and body. */
function createCollector() {
  const posts: { path: string; body: string }[] = [];
  const otlpFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ path: new URL(String(input)).pathname, body: String(init?.body ?? '') });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return {
    posts,
    otlpFetch,
    signals: () => new Set(posts.map((post) => post.path)),
    text: () => posts.map((post) => post.body).join('\n'),
  };
}

type Collector = ReturnType<typeof createCollector>;

/** Console output of the gateway, captured so a leak through a log line is caught as well. */
function captureLogs(): string[] {
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  return logs;
}

/**
 * Waits until the collector has received every signal in `signals`. Metric points and queued log
 * lines leave with a later request's flush, so each round makes one more traced request.
 */
async function exported(h: Gateway, collector: Collector, signals: string[] = SIGNALS) {
  const reader = await h.token(READ, 'probe-subject', 'probe');
  for (let i = 0; i < 100; i += 1) {
    if (signals.every((signal) => collector.signals().has(signal))) return;
    await h.api('GET', '/observability/telemetry', reader);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`collector never received ${signals.join(', ')}: ${[...collector.signals()].join(', ')}`);
}

/** Every stored local trace, as text. */
async function localTraces(h: Gateway): Promise<string> {
  return JSON.stringify((await h.db.prepare('SELECT * FROM trace_summaries').all()).results);
}

/** The latency view and the chain view of every recorded trace, as the subject reads them. */
async function views(h: Gateway, subject: string): Promise<string> {
  const reader = await h.token(READ, subject, 'console');
  const out: unknown[] = [];
  for (const scope of ['all', 'calls']) {
    const latency = await h.api('GET', `/observability/api-vault/latency?scope=${scope}&groupBy=operation`, reader);
    expect(latency.status).toBe(200);
    out.push(latency.json);
  }
  const traces = (
    await h.db.prepare('SELECT DISTINCT trace_id FROM api_call_history WHERE trace_id IS NOT NULL').all<Payload>()
  ).results;
  expect(traces.length).toBeGreaterThan(0);
  for (const { trace_id } of traces) {
    out.push((await h.api('GET', `/observability/api-vault/chains/${trace_id}`, reader)).json);
    out.push((await h.api('GET', `/observability/traces/${trace_id}`, reader)).json);
  }
  return JSON.stringify(out);
}

/** None of `needles` in the collector, the local traces, the views, the history or the logs. */
async function expectAbsent(
  h: Gateway,
  collector: Collector,
  logs: string[],
  needles: string[],
  subjects = ['user-1'],
) {
  const haystacks: Record<string, string> = {
    otlp: collector.text(),
    traces: await localTraces(h),
    history: JSON.stringify((await h.db.prepare('SELECT * FROM api_call_history').all()).results),
    logs: logs.join('\n'),
  };
  for (const subject of subjects) haystacks[`views:${subject}`] = await views(h, subject);
  for (const [where, text] of Object.entries(haystacks)) {
    for (const needle of needles) expect(text.includes(needle), `${where} holds a secret or argument`).toBe(false);
  }
}

/** Spans of every exported trace batch. */
function exportedSpans(collector: Collector): Payload[] {
  return collector.posts
    .filter((post) => post.path === '/v1/traces')
    .flatMap((post) =>
      (JSON.parse(post.body).resourceSpans as Payload[]).flatMap((resource) =>
        (resource.scopeSpans as Payload[]).flatMap((scope) => scope.spans as Payload[]),
      ),
    );
}

const attributeOf = (span: Payload, key: string) =>
  (span.attributes as Payload[]).find((attribute) => attribute.key === key)?.value;

/** The gateway approves every quarantined operation of a collection from a second client. */
async function approveAll(h: Gateway, id: string, reviewer: string) {
  const items = (await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[];
  for (const item of items.filter((entry) => entry.state === 'quarantined')) {
    const approved = await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
      approve: true,
      fingerprint: item.fingerprint,
    });
    expect(approved.status).toBe(200);
  }
}

describe('API Vault telemetry redaction: protocol adapters', () => {
  const PROTO_OPERATIONS = [
    {
      name: 'get_me',
      method: 'GET',
      path: '/me',
      parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
      risk: 'read',
    },
    {
      name: 'gql_me',
      method: 'POST',
      path: '/graphql',
      risk: 'read',
      graphql: { document: 'query Me($id: ID) { me(id: $id) { id } }', operationName: 'Me' },
    },
  ];
  type Secrets = ReturnType<typeof protoSecrets>;
  const credentials: [string, (s: Secrets) => Record<string, unknown>][] = [
    [
      'OAuth client credentials',
      (s) => ({
        type: 'oauth2_client_credentials',
        tokenUrl: PROTO_TOKEN_URL,
        clientId: 'proto-client',
        clientSecret: s.clientSecret,
        scope: 'read',
      }),
    ],
    [
      'token login',
      (s) => ({
        type: 'login',
        request: { path: '/login', fields: { user: 'ada', password: '{{password}}' } },
        values: { password: s.password },
        session: { from: 'json', pointer: '/data/token' },
        expiresInPointer: '/expires_in',
      }),
    ],
    ['cookies', (s) => ({ type: 'cookie', cookies: { sid: s.cookie } })],
    [
      'HMAC signatures',
      (s) => ({
        type: 'hmac',
        secret: s.hmacKey,
        header: 'X-Signature',
        canonical: HMAC_TEMPLATE,
        timestamp: { header: 'X-Timestamp' },
      }),
    ],
    [
      'AWS SigV4 signatures',
      (s) => ({
        type: 'aws_sigv4',
        accessKeyId: s.awsAccessKeyId,
        secretAccessKey: s.awsSecretAccessKey,
        sessionToken: s.awsSessionToken,
        region: 'eu-west-1',
        service: 'execute-api',
      }),
    ],
  ];

  for (const [label, credential] of credentials) {
    it(`exports and keeps no ${label} secret, session, signature or argument value`, async () => {
      const logs = captureLogs();
      const clock = { now: START_AT };
      const fake = createFakeProtocols(clock);
      const collector = createCollector();
      const h = await createGatewayHarness(
        { API_VAULT_ENABLED: 'true', API_VAULT_PROTOCOLS: 'oauth,login,cookies,hmac,graphql', ...OTEL },
        { now: () => clock.now },
        { intercept: fake.handle, otlpFetch: collector.otlpFetch, traceStore: { random: () => 0 } },
      );
      const manager = await h.token(MANAGE, 'user-1', 'console');
      const created = await h.api('POST', '/connections', manager, {
        kind: 'rest',
        name: 'proto',
        environment: { baseUrl: PROTO_BASE_URL },
        credential: credential(fake.secrets),
        operations: PROTO_OPERATIONS,
      });
      expect(created.status).toBe(201);
      await approveAll(h, created.json.connection.id, await h.token(MANAGE, 'user-1', 'console-review'));
      const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
      const marker = argumentMarker();
      const call = async (tool: string, args: Record<string, unknown>) =>
        (await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'proto', tool, arguments: args } })) as {
          isError?: boolean;
          structuredContent?: Payload;
        };
      expect((await call('get_me', { q: marker })).structuredContent?.status).toBe(200);
      // The server forgets its sessions: the next call refreshes them (token endpoint or login) once.
      fake.revokeAll();
      clock.now += 1_000;
      expect((await call('get_me', { q: marker })).structuredContent?.status).toBe(200);
      expect((await call('gql_me', { variables: { id: marker } })).structuredContent?.status).toBe(200);
      // The marker did reach the upstream, so its absence below is redaction, not a missed send.
      expect(fake.requests.some((request) => request.body.includes(marker) || request.path.includes(marker))).toBe(
        true,
      );
      await exported(h, collector);

      const signatures = fake.requests
        .flatMap((request) => [
          request.headers['x-signature'],
          /Signature=([0-9a-f]{64})/.exec(request.headers.authorization ?? '')?.[1],
        ])
        .filter(Boolean) as string[];
      await expectAbsent(h, collector, logs, [...fake.issued(), ...signatures, marker]);
      // Every upstream request has a span, named by its role; none carries a URL or a sniffed method.
      const requests = exportedSpans(collector).filter((span) => attributeOf(span, 'gateway.apivault.request'));
      expect(requests.length).toBeGreaterThanOrEqual(3);
      for (const span of requests) {
        expect(attributeOf(span, 'gateway.upstream.rpc_method')).toBeUndefined();
        expect(JSON.stringify(span.attributes)).not.toMatch(/https?:\/\//);
      }
    });
  }
});

describe('API Vault telemetry redaction: Code Mode, functions, batches and history', () => {
  async function setup() {
    const logs = captureLogs();
    const rest = createFakeRest();
    const collector = createCollector();
    const h = await createGatewayHarness(
      {
        API_VAULT_ENABLED: 'true',
        GATEWAY_CODE_MODE_ENABLED: 'true',
        GATEWAY_FUNCTIONS_ENABLED: 'true',
        SCHEDULED_RUN_BUDGET: 'paid',
        ...OTEL,
      },
      { resolver: async () => ['93.184.216.34'] },
      { intercept: rest.handle, otlpFetch: collector.otlpFetch, traceStore: { random: () => 0 } },
    );
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: DEVICE_OPERATIONS,
    });
    expect(created.status).toBe(201);
    await approveAll(h, created.json.connection.id, reviewer);
    return { h, logs, rest, collector, manager, reviewer, agent: await h.mcp(await h.token(AGENT, 'user-1', 'a')) };
  }

  it('exports no credential or argument value from a run, a function, a batch or a replay', async () => {
    const { h, logs, rest, collector, manager, reviewer, agent } = await setup();
    const marker = argumentMarker();
    const run = payload(
      await agent.callTool({
        name: 'mcp_run_code',
        arguments: {
          code: `const a = await tools.billing.get_user({ id: '${marker}' }); const b = await tools.billing.echo_secret({}); return [a.status, b.status];`,
        },
      }),
    );
    expect(run.result).toEqual([200, 200]);

    const saved = await h.api('POST', '/functions', manager, {
      name: 'lookup',
      description: 'Read a user through the billing collection',
      source: `async function main(input, tools) {
  const r = await tools.call('billing', 'get_user', { id: input.text });
  if (!r.ok) throw new Error(r.error.code);
  return { said: 'ok' };
}`,
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      outputSchema: { type: 'object', properties: { said: { type: 'string' } }, required: ['said'] },
      tools: [{ server: 'billing', tool: 'get_user' }],
    });
    expect(saved.status).toBe(201);
    const { functionId, version, digest } = saved.json.version;
    expect(
      (await h.api('POST', `/functions/${functionId}/versions/${version}/approve`, reviewer, { digest })).status,
    ).toBe(200);
    const called = payload(
      await agent.callTool({ name: 'mcp_call_function', arguments: { name: 'lookup', input: { text: marker } } }),
    );
    expect(called.status).toBe('completed');

    const batch = payload(
      await agent.callTool({
        name: 'api_call_batch',
        arguments: {
          calls: [
            { server: 'billing', tool: 'get_user', arguments: { id: marker } },
            { server: 'billing', tool: 'error_echo', arguments: {} },
          ],
        },
      }),
    );
    expect(batch.summary.ok).toBe(1);

    const connectionId = (await h.db.prepare('SELECT id FROM upstream_connections').first<{ id: string }>())?.id;
    expect(
      (await h.api('PUT', `/connections/${connectionId}/history-settings`, manager, { payloads: true })).status,
    ).toBe(200);
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: marker } },
    });
    const recorded = (await h.api('GET', '/api-history?limit=1', manager)).json.items[0] as Payload;
    const replayed = (await agent.callTool({ name: 'api_history_replay', arguments: { id: recorded.id } })) as {
      isError?: boolean;
    };
    expect(replayed.isError).toBeFalsy();

    // The credential and the marker reached the upstream: what follows is redaction.
    expect(rest.requests.some((request) => request.headers.authorization === `Bearer ${CANARY}`)).toBe(true);
    expect(rest.requests.some((request) => request.path.includes(marker))).toBe(true);
    // A failure line whose error, code and correlation carry the credential: exported by shape only.
    const leaky = new Error(`Bearer ${CANARY}`);
    leaky.name = 'UpstreamError';
    writeLog({
      severity: 'error',
      component: 'gateway.api_vault',
      event: 'send_failed',
      outcome: 'error',
      errorCode: CANARY,
      error: leaky,
      correlation: { requestId: CANARY, connectionId },
    });
    await exported(h, collector, [...SIGNALS, '/v1/logs']);
    await expectAbsent(h, collector, logs, [...canaryForms(CANARY), marker]);
    // Each chain kind is exported as a label, never with its id.
    const kinds = new Set(
      exportedSpans(collector)
        .map((span) => (attributeOf(span, 'gateway.chain.kind') as Payload | undefined)?.stringValue)
        .filter(Boolean),
    );
    expect(kinds).toEqual(new Set(['code_run', 'function_call', 'batch', 'replay']));
    const exportedText = collector.text();
    for (const id of [run.runId, batch.batch.id, recorded.id, connectionId, called.callId].filter(Boolean)) {
      expect(exportedText).not.toContain(id);
    }
  });

  it('exports nothing of a sync log’s secrets', async () => {
    const logs = captureLogs();
    const rest = createFakeRest();
    const collector = createCollector();
    const h = await createGatewayHarness(
      { API_VAULT_ENABLED: 'true', API_VAULT_SYNC_ENABLED: 'true', GATEWAY_MONITORING_ENABLED: 'true', ...OTEL },
      { resolver: async () => ['93.184.216.34'] },
      { intercept: rest.handle, otlpFetch: collector.otlpFetch, traceStore: { random: () => 0 } },
    );
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: DEVICE_OPERATIONS.slice(0, 1),
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;
    const marker = argumentMarker();
    const entry = {
      request: {
        method: 'GET',
        url: `${REST_BASE_URL}/accounts/${marker}?token=${encodeURIComponent(CANARY)}`,
        headers: [
          { name: 'Authorization', value: `Bearer ${CANARY}` },
          { name: 'Cookie', value: `session=${CANARY}` },
        ],
        cookies: [{ name: 'session', value: CANARY }],
        queryString: [{ name: 'token', value: CANARY }],
      },
      response: {
        status: 200,
        headers: [{ name: 'Set-Cookie', value: `session=${CANARY}` }],
        content: { mimeType: 'application/json', text: JSON.stringify({ id: 'a1', owner: 'ada' }) },
      },
    };
    const log = { log: { version: '1.2', creator: { name: 'test', version: '1' }, entries: [entry] } };
    const answer = await h.api('POST', `/connections/${id}/sync/evidence`, manager, { log });
    expect([200, 201]).toContain(answer.status);
    // A REST management request exports its trace; it records no API Vault call to measure.
    await exported(h, collector, ['/v1/traces']);
    const haystack = [collector.text(), await localTraces(h), logs.join('\n')].join('\n');
    for (const form of [...canaryForms(CANARY), marker]) expect(haystack).not.toContain(form);
  });
});

describe('API Vault telemetry redaction: device route', () => {
  let d: DeviceHarness | undefined;
  afterEach(() => {
    d?.restoreTiming();
    d = undefined;
  });

  it('exports no AK Vault secret or argument value of a device call', async () => {
    const collector = createCollector();
    d = await setupDevice({
      vars: deviceEnv(OTEL),
      app: { otlpFetch: collector.otlpFetch, traceStore: { random: () => 0 } },
    });
    const device = await d.enrollDevice();
    expect((await d.personalRoute(device.id)).status).toBe(200);
    await d.approveAll(d.connectionId);
    const marker = argumentMarker();
    for (const [tool, args] of [
      ['get_user', { id: marker }],
      ['echo_secret', {}],
    ] as const) {
      const pending = d.call(tool, args);
      await device.pollOnce(2000);
      expect((await pending).isError).toBeFalsy();
    }
    expect(d.counts.deviceSends).toBe(2);
    const routes = (await d.db.prepare('SELECT route FROM api_call_history').all<Payload>()).results;
    expect(routes.map((row) => row.route)).toEqual(['device', 'device']);
    await exported(d, collector);
    await expectAbsent(d, collector, d.logs, [...canaryForms(CANARY), marker]);
    // The device route is exported as the runtime label only.
    const runtimes = exportedSpans(collector)
      .map((span) => (attributeOf(span, 'gateway.execution.runtime') as Payload | undefined)?.stringValue)
      .filter(Boolean);
    expect(runtimes).toContain('device');
    expect(collector.text()).not.toContain(device.id);
  });
});

describe('API Vault telemetry redaction: workspace isolation', () => {
  it('exports no owner, member, workspace or connection id, and keeps each local trace with its caller', async () => {
    const logs = captureLogs();
    const rest = createFakeRest();
    const collector = createCollector();
    const h = await createGatewayHarness(
      { API_VAULT_ENABLED: 'true', API_VAULT_SHARING_ENABLED: 'true', ...OTEL },
      { resolver: async () => ['93.184.216.34'] },
      { intercept: rest.handle, otlpFetch: collector.otlpFetch, traceStore: { random: () => 0 } },
    );
    const owner = await h.token(MANAGE, 'owner-1', 'console');
    const created = await h.api('POST', '/connections', owner, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: DEVICE_OPERATIONS.slice(0, 1),
    });
    expect(created.status).toBe(201);
    const connectionId = created.json.connection.id as string;
    await approveAll(h, connectionId, await h.token(MANAGE, 'owner-1', 'console-review'));
    const ws = await h.api('POST', '/api-workspaces', owner, { slug: 'acme', name: 'Acme' });
    expect(ws.status).toBe(201);
    const workspaceId = ws.json.workspace.id as string;
    for (const subject of ['alice', 'bob']) {
      const added = await h.api('POST', `/api-workspaces/${workspaceId}/members`, owner, {
        subject,
        roles: ['caller'],
      });
      expect(added.status).toBe(201);
    }
    const shared = await h.api('POST', `/api-workspaces/${workspaceId}/shares`, owner, {
      connectionId,
      name: 'billing',
      pinned: ['get_user'],
    });
    expect(shared.status).toBe(201);
    const environmentId = (
      (await h.api('GET', `/connections/${connectionId}/environments`, owner)).json.items as Payload[]
    )[0]?.id;
    const base = `/api-workspaces/${workspaceId}/shares/${shared.json.share.id}`;
    const credential = await h.api(
      'PUT',
      `${base}/credentials/${environmentId}`,
      await h.token(MANAGE, 'alice', 'console'),
      { credential: { type: 'bearer', token: CANARY_MEMBER } },
    );
    expect(credential.status).toBe(200);

    const marker = argumentMarker();
    const alice = await h.mcp(await h.token(AGENT, 'alice', 'agent-alice'));
    const memberCall = (await alice.callTool({
      name: 'mcp_call_tool',
      arguments: { server: shared.json.share.server, tool: 'get_user', arguments: { id: marker } },
    })) as { isError?: boolean };
    expect(memberCall.isError).toBeFalsy();
    const ownerAgent = await h.mcp(await h.token(AGENT, 'owner-1', 'agent-owner'));
    await ownerAgent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_user', arguments: { id: marker } },
    });
    await exported(h, collector);

    // Both calls are in the owner's history, each with its own trace.
    const rows = (
      await h.db.prepare('SELECT caller_subject, trace_id FROM api_call_history ORDER BY at, rowid').all<Payload>()
    ).results;
    expect(rows.map((row) => row.caller_subject)).toEqual(['alice', null]);
    const [memberTrace, ownerTrace] = rows.map((row) => row.trace_id as string);

    // Exported telemetry names no subject, workspace, share or connection: only hashes and labels.
    const exportedText = collector.text();
    for (const id of ['owner-1', 'alice', 'bob', workspaceId, shared.json.share.id, connectionId]) {
      expect(exportedText, id).not.toContain(id);
    }
    // The member's local request trace is theirs: the owner reads the call in the chain view, never
    // the member's own request trace, and another member reads neither.
    const read = async (subject: string, path: string) =>
      (await h.api('GET', path, await h.token(READ, subject, 'console'))).status;
    expect(await read('alice', `/observability/traces/${memberTrace}`)).toBe(200);
    expect(await read('owner-1', `/observability/traces/${memberTrace}`)).toBe(404);
    expect(await read('owner-1', `/observability/api-vault/chains/${memberTrace}`)).toBe(200);
    expect(await read('bob', `/observability/traces/${memberTrace}`)).toBe(404);
    expect(await read('bob', `/observability/api-vault/chains/${memberTrace}`)).toBe(404);
    expect(await read('alice', `/observability/api-vault/chains/${ownerTrace}`)).toBe(404);
    expect(await read('alice', `/observability/traces/${ownerTrace}`)).toBe(404);

    await expectAbsent(
      h,
      collector,
      logs,
      [...canaryForms(CANARY), ...canaryForms(CANARY_MEMBER), marker],
      ['owner-1', 'alice'],
    );
  });
});
