import { describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import {
  eventStatements,
  MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION,
  toolSchemaChangedEvent,
} from '../../src/events/outbox.js';
import { redactWebhookUrl } from '../../src/events/subscription-store.js';
import { IMMEDIATE_RETRY_DELAY_MS, MAX_DELIVERY_ATTEMPTS, RETRY_BASE_MS } from '../../src/events/webhook-delivery.js';
import { verifyWebhook } from '../../src/events/webhook-signature.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { createConnectionStore } from '../../src/upstream/connection-store.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import {
  countingDatabase,
  createGatewayHarness,
  KEYRING,
  type Payload,
  payload,
  stubResolver,
} from './../gateway/gateway-harness.js';
import { ISSUER, RESOURCE } from '../helpers.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const HOOK_URL = 'https://hooks.example.com/agentkit?team=ops';
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const ENV = { MCP_EVENTS_ENABLED: 'true' };

interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Responder = (request: Received) => Response | Promise<Response>;

/** Echoes verification challenges and accepts deliveries unless a test queues other answers. */
function createReceiver() {
  const received: Received[] = [];
  const queue: Responder[] = [];
  const echo: Responder = (request) => {
    const body = JSON.parse(request.body) as { type?: string; challenge?: string };
    return body.type === 'verification'
      ? Response.json({ challenge: body.challenge })
      : new Response(null, { status: 204 });
  };
  async function handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const record: Received = {
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    };
    received.push(record);
    return (queue.shift() ?? echo)(record);
  }
  const deliveries = () => received.filter((r) => !r.body.includes('"type":"verification"'));
  return { received, queue, handle, deliveries, echo };
}

/**
 * `background: true` gives the request-serving module a runtime hook, as the Worker and Node adapters
 * do, so committed events are delivered right away; `settle()` waits for those attempts.
 */
async function setup(
  extraEnv: Record<string, string> = ENV,
  options: { background?: boolean; separateEventsFetch?: boolean } = {},
) {
  const clock = { now: T0 };
  const now = () => clock.now;
  const receiver = createReceiver();
  const upstreamState = { down: false };
  let upstreamFetch: typeof fetch | undefined;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname.endsWith('.example.com')) {
      // With a separate webhook fetch, the upstream one must never carry a webhook request.
      if (options.separateEventsFetch) throw new TypeError('webhook request on the upstream fetch');
      return receiver.handle(input, init);
    }
    if (upstreamState.down) throw new TypeError('connection refused');
    return (upstreamFetch as typeof fetch)(input, init);
  }) as typeof fetch;
  const sleeps: number[] = [];
  // Waits pass on the test clock: the immediate retry finds its delivery due.
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock.now += ms;
  };
  const moduleOptions = {
    fetch: fetchImpl,
    ...(options.separateEventsFetch ? { eventsFetch: receiver.handle as typeof fetch } : {}),
    resolver: stubResolver,
    now,
    sleep,
  };
  const inFlight: Promise<unknown>[] = [];
  // Immediate delivery attempts handed to the runtime hook, and every statement the app prepared.
  const kicks = { count: 0 };
  let appStatements: string[] = [];
  const h = await createGatewayHarness(
    extraEnv,
    {
      ...moduleOptions,
      ...(options.background
        ? {
            background: (work: Promise<unknown>) => {
              kicks.count += 1;
              inFlight.push(work);
            },
          }
        : {}),
    },
    {
      wrapDb: (db) => {
        const counting = countingDatabase(db);
        appStatements = counting.counter.statements;
        return counting.db;
      },
    },
  );
  /** Delivery claims the app ran since the last call. */
  const claimsSince = (() => {
    let seen = 0;
    return () => {
      const fresh = appStatements
        .slice(seen)
        .filter((sql) => sql.startsWith('UPDATE event_deliveries SET lease_until'));
      seen = appStatements.length;
      return fresh.length;
    };
  })();
  const settle = async () => {
    while (inFlight.length > 0) await Promise.all(inFlight.splice(0));
  };
  upstreamFetch = h.upstream.fetch;
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  const scheduler = createGatewayModule(moduleOptions);
  const services: ModuleServices = {
    config: parseConfig(
      {
        MCP_RESOURCE_URL: RESOURCE,
        OAUTH_ISSUER: ISSUER,
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ...extraEnv,
      },
      { version: 'test' },
    ),
    db: h.db,
    audit: sqlAuditSink(h.db),
    authenticate: async () => new Response(null, { status: 401 }),
  };
  const run = (options: { eventDeliveryLimit?: number } = {}) =>
    scheduler.runScheduled(services, { now: clock.now, ...options });

  /** Ask for an approval of the risky `fails` tool as an agent of `sub`. */
  async function requestApproval(sub = 'user-1', args: Record<string, unknown> = { text: 'hello' }) {
    const agent = await h.mcp(await h.token(AGENT, sub, 'agent'));
    const result = payload(
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'fails', arguments: args },
      }),
    );
    expect(result.status).toBe('approval_required');
    return result.approvalId as string;
  }

  /** Create and verify a subscription; returns its id and secret. */
  async function subscribe(bearer = manager, url = HOOK_URL, types = ['approval.required']) {
    const created = await h.api('POST', '/events/subscriptions', bearer, { url, types });
    expect(created.status).toBe(201);
    const verified = await h.api('POST', `/events/subscriptions/${created.json.subscription.id}/verify`, bearer);
    expect(verified.status).toBe(200);
    expect(verified.json.subscription.status).toBe('active');
    return { id: created.json.subscription.id as string, secret: created.json.secret as string };
  }

  async function deliveryRows() {
    return (
      await h.db.prepare('SELECT * FROM event_deliveries ORDER BY created_at, id').all<{
        id: string;
        event_id: string;
        subscription_id: string;
        status: string;
        attempts: number;
        next_attempt_at: number;
        last_error_code: string | null;
        owner: string;
      }>()
    ).results;
  }

  async function outboxRows() {
    return (await h.db.prepare('SELECT * FROM event_outbox ORDER BY occurred_at, id').all<Payload>()).results;
  }

  /** Run a connection health check; returns the connection's status afterwards. */
  async function testConnection(bearer = manager, id = connectionId) {
    const res = await h.api('POST', `/connections/${id}/test`, bearer);
    expect(res.status).toBe(200);
    return res.json.connection.status as string;
  }

  return {
    ...h,
    clock,
    receiver,
    upstreamState,
    sleeps,
    inFlight,
    kicks,
    claimsSince,
    settle,
    testConnection,
    manager,
    connectionId,
    run,
    requestApproval,
    subscribe,
    deliveryRows,
    outboxRows,
  };
}

describe('MCP Events: feature flag', () => {
  it('mounts no routes and writes no outbox rows while MCP_EVENTS_ENABLED is off', async () => {
    const s = await setup({});
    for (const [method, path] of [
      ['GET', '/events/types'],
      ['GET', '/events/subscriptions'],
      ['POST', '/events/subscriptions'],
    ] as const) {
      const res = await s.api(method, path, s.manager, method === 'POST' ? { url: HOOK_URL, types: [] } : undefined);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    await s.requestApproval();
    s.tools.current = s.tools.current.map((tool) => ({ ...tool, description: `${tool.description} v2` }));
    expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    expect(await s.testConnection()).toBe('connected');
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    expect(await s.outboxRows()).toEqual([]);
    expect((await s.run()).events).toBeNull();
    expect(s.receiver.received).toEqual([]);
  });

  it('never advertises the native Events extension, whether the webhook gateway is on or off', async () => {
    const native = 'io.modelcontextprotocol/events';
    for (const env of [{}, ENV]) {
      const s = await setup(env);
      const registry = (await (await s.fetchApp('https://gw.test/api/v1/capabilities')).json()) as {
        extensions: { id: string; enabled: boolean; protocolVersions: string[] }[];
      };
      // Listed as known and not served, so no host is told otherwise.
      expect(registry.extensions.find((extension) => extension.id === native)).toMatchObject({
        enabled: false,
        protocolVersions: [],
      });
      const client = await s.mcp(s.manager);
      expect(client.getServerCapabilities()?.extensions ?? {}).not.toHaveProperty([native]);
      // The webhook routes follow the flag alone.
      expect((await s.api('GET', '/events/types', s.manager)).status).toBe(env === ENV ? 200 : 404);
    }
  });

  it('refuses MCP_EVENTS_ENABLED without the gateway module', () => {
    expect(() =>
      parseConfig({ MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, MCP_EVENTS_ENABLED: 'true' }, { version: 't' }),
    ).toThrow(/needs the gateway module/);
  });
});

describe('MCP Events: subscriptions', () => {
  it('shows the secret once, never in reads or audit, and lists the catalog', async () => {
    const s = await setup();
    const types = await s.api('GET', '/events/types', s.manager);
    expect(types.json.items.map((t: Payload) => t.type)).toEqual([
      'approval.required',
      'mcp.tool.schema_changed',
      'mcp.server.disconnected',
      'attention.incident.opened',
      'run.finished',
      'run.stuck',
    ]);
    const created = await s.api('POST', '/events/subscriptions', s.manager, {
      url: HOOK_URL,
      types: ['approval.required'],
    });
    expect(created.status).toBe(201);
    const secret = created.json.secret as string;
    expect(secret).toMatch(/^whsec_/);
    expect(created.json.subscription).toMatchObject({ status: 'pending_verification', types: ['approval.required'] });
    const id = created.json.subscription.id as string;
    const read = await s.api('GET', `/events/subscriptions/${id}`, s.manager);
    const listed = await s.api('GET', '/events/subscriptions', s.manager);
    expect(JSON.stringify([read.json, listed.json])).not.toContain(secret.slice(6));
    // The full URL is answered once, at creation; reads keep scheme, host and port only.
    expect(created.json.subscription.url).toBe(HOOK_URL);
    expect(read.json.subscription.url).toBe('https://hooks.example.com/REDACTED');
    expect(listed.json.items.map((item: Payload) => item.url)).toEqual(['https://hooks.example.com/REDACTED']);
    const verified = await s.api('POST', `/events/subscriptions/${id}/verify`, s.manager);
    expect(verified.json.subscription).toMatchObject({ status: 'active', url: 'https://hooks.example.com/REDACTED' });
    expect(JSON.stringify([read.json, listed.json, verified.json])).not.toMatch(/team=ops|\/agentkit/);
    const audit = await s.db.prepare('SELECT * FROM audit_events').all<Payload>();
    expect(JSON.stringify(audit.results)).not.toContain(secret.slice(6));
    expect(JSON.stringify(audit.results)).not.toContain('team=ops');
    const stored = await s.db.prepare('SELECT * FROM event_subscriptions').all<Payload>();
    expect(JSON.stringify(stored.results)).not.toContain(secret.slice(6));
  });

  it('redacts the path and query of a webhook URL, keeping scheme, host and port', () => {
    expect(redactWebhookUrl('https://hooks.example.com/agentkit?team=ops')).toBe('https://hooks.example.com/REDACTED');
    expect(redactWebhookUrl('https://hooks.example.com:8443/t/abc')).toBe('https://hooks.example.com:8443/REDACTED');
    expect(redactWebhookUrl('https://hooks.example.com/?k=v')).toBe('https://hooks.example.com/REDACTED');
    expect(redactWebhookUrl('https://hooks.example.com/')).toBe('https://hooks.example.com/');
    expect(redactWebhookUrl('not a url')).toBe('REDACTED');
  });

  it('sends verification and deliveries through the webhook fetch, never the upstream one', async () => {
    const s = await setup(ENV, { background: true, separateEventsFetch: true });
    await s.subscribe();
    await s.requestApproval();
    await s.settle();
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(s.receiver.deliveries()).toHaveLength(1);
  });

  it('requires a person without mcp:invoke and caps subscriptions per owner', async () => {
    const s = await setup();
    // A client credentials token: its subject is its own client id.
    const service = await s.token(MANAGE, 'svc-client', 'svc-client');
    const refused = await s.api('POST', '/events/subscriptions', service, {
      url: HOOK_URL,
      types: ['approval.required'],
    });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('principal_not_allowed');
    // A verified service principal and a delegated actor are refused by their principal kind.
    const servicePrincipal = await s.issuer.sign(
      {
        sub: 'aksvc_events',
        client_id: 'aksvc_events',
        principal_type: 'service',
        owner_type: 'user',
        owner_id: 'user-1',
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    const delegated = await s.issuer.sign({ sub: 'user-1', client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    for (const bearer of [servicePrincipal, delegated]) {
      const res = await s.api('POST', '/events/subscriptions', bearer, { url: HOOK_URL, types: ['approval.required'] });
      expect([res.status, res.json.error]).toEqual([403, 'principal_not_allowed']);
    }
    const kinds = await s.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.events.subscription.create' ORDER BY at, rowid")
      .all<{ detail: string }>();
    expect(kinds.results.map((row) => JSON.parse(row.detail).kind)).toEqual(['service', 'service', 'delegated']);
    // Verifying and deleting follow the same rule, even on the person's own subscription.
    const pending = await s.api('POST', '/events/subscriptions', s.manager, {
      url: HOOK_URL,
      types: ['approval.required'],
    });
    const pendingId = pending.json.subscription.id as string;
    for (const bearer of [servicePrincipal, delegated]) {
      for (const method of ['verify', 'delete'] as const) {
        const res =
          method === 'verify'
            ? await s.api('POST', `/events/subscriptions/${pendingId}/verify`, bearer)
            : await s.api('DELETE', `/events/subscriptions/${pendingId}`, bearer);
        expect([res.status, res.json.error], method).toEqual([403, 'principal_not_allowed']);
      }
    }
    expect(s.receiver.received).toEqual([]);
    expect((await s.api('GET', `/events/subscriptions/${pendingId}`, s.manager)).json.subscription.status).toBe(
      'pending_verification',
    );
    const refusals = await s.db
      .prepare(
        `SELECT action, target, detail FROM audit_events
         WHERE action IN ('gateway.events.subscription.verify', 'gateway.events.subscription.remove') ORDER BY at, rowid`,
      )
      .all<{ action: string; target: string; detail: string }>();
    expect(
      refusals.results.map((row) => [
        row.action,
        row.target,
        JSON.parse(row.detail).reason,
        JSON.parse(row.detail).kind,
      ]),
    ).toEqual([
      ['gateway.events.subscription.verify', pendingId, 'principal_not_allowed', 'service'],
      ['gateway.events.subscription.remove', pendingId, 'principal_not_allowed', 'service'],
      ['gateway.events.subscription.verify', pendingId, 'principal_not_allowed', 'delegated'],
      ['gateway.events.subscription.remove', pendingId, 'principal_not_allowed', 'delegated'],
    ]);
    const agent = await s.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    const sod = await s.api('POST', '/events/subscriptions', agent, { url: HOOK_URL, types: ['approval.required'] });
    expect(sod.json.error).toBe('separation_of_duties');
    const noManage = await s.token('mcp:discover', 'user-1', 'console');
    expect((await s.api('GET', '/events/subscriptions', noManage)).status).toBe(403);
    // One subscription exists already: nine more reach the cap.
    for (let i = 0; i < 9; i++) {
      const res = await s.api('POST', '/events/subscriptions', s.manager, {
        url: HOOK_URL,
        types: ['approval.required'],
      });
      expect(res.status).toBe(201);
    }
    const capped = await s.api('POST', '/events/subscriptions', s.manager, {
      url: HOOK_URL,
      types: ['approval.required'],
    });
    expect(capped.status).toBe(409);
    expect(capped.json.error).toBe('limit_reached');
  });

  it('refuses unsafe destinations before storing them', async () => {
    const s = await setup();
    const cases: [string, string][] = [
      ['http://hooks.example.com/x', 'insecure_scheme'],
      ['https://10.0.0.1/x', 'blocked_destination'],
      ['https://169.254.169.254/latest', 'blocked_destination'],
      ['https://[::1]/x', 'blocked_destination'],
      ['https://localhost/x', 'blocked_destination'],
      ['https://intranet/x', 'blocked_destination'],
      ['https://rebind.test/x', 'blocked_destination'],
      ['https://gw.test/api/v1/connections', 'blocked_destination'],
      ['https://staging.mcp.agentkit.best/x', 'blocked_destination'],
      ['https://user:pass@hooks.example.com/x', 'blocked_destination'],
      ['https://hooks.example.com/x#frag', 'invalid_url'],
      ['not a url', 'invalid_url'],
    ];
    for (const [url, error] of cases) {
      const res = await s.api('POST', '/events/subscriptions', s.manager, { url, types: ['approval.required'] });
      expect([res.status, res.json.error], url).toEqual([400, error]);
    }
    expect((await s.api('GET', '/events/subscriptions', s.manager)).json.items).toEqual([]);
    expect(s.receiver.received).toEqual([]);
  });

  it('activates only after the endpoint echoes a signed challenge, without following redirects', async () => {
    const s = await setup();
    const created = await s.api('POST', '/events/subscriptions', s.manager, {
      url: HOOK_URL,
      types: ['approval.required'],
    });
    const { id } = created.json.subscription;
    const secret = created.json.secret as string;

    s.receiver.queue.push(() => Response.json({ challenge: 'wrong' }));
    const wrong = await s.api('POST', `/events/subscriptions/${id}/verify`, s.manager);
    expect([wrong.status, wrong.json.error]).toEqual([422, 'challenge_failed']);

    s.receiver.queue.push(
      () => new Response(null, { status: 302, headers: { location: 'https://other.example.com/' } }),
    );
    const redirected = await s.api('POST', `/events/subscriptions/${id}/verify`, s.manager);
    expect(redirected.status).toBe(422);
    expect((await s.api('GET', `/events/subscriptions/${id}`, s.manager)).json.subscription).toMatchObject({
      status: 'pending_verification',
      lastErrorCode: 'redirect_refused',
    });
    expect(s.receiver.received.every((r) => r.url.startsWith('https://hooks.example.com/'))).toBe(true);

    // An unverified subscription receives nothing.
    await s.requestApproval();
    expect(await s.deliveryRows()).toEqual([]);

    const ok = await s.api('POST', `/events/subscriptions/${id}/verify`, s.manager);
    expect(ok.json.subscription.status).toBe('active');
    const challenge = s.receiver.received.at(-1) as Received;
    expect(JSON.parse(challenge.body)).toMatchObject({ type: 'verification' });
    const verified = await verifyWebhook(
      secret,
      {
        id: challenge.headers['webhook-id'] ?? null,
        timestamp: challenge.headers['webhook-timestamp'] ?? null,
        signature: challenge.headers['webhook-signature'] ?? null,
      },
      challenge.body,
      { nowSeconds: Math.floor(T0 / 1000) },
    );
    expect(verified).toEqual({ ok: true });
    const audit = await s.db
      .prepare(
        "SELECT outcome FROM audit_events WHERE action = 'gateway.events.subscription.verify' ORDER BY at, rowid",
      )
      .all<{ outcome: string }>();
    expect(audit.results.map((r) => r.outcome)).toEqual(['denied', 'denied', 'success']);
  });

  it('isolates tenants: no reads, verification, deletion or deliveries across owners', async () => {
    const s = await setup();
    const mine = await s.subscribe();
    const other = await s.token(MANAGE, 'user-2', 'console');
    expect((await s.api('GET', `/events/subscriptions/${mine.id}`, other)).status).toBe(404);
    expect((await s.api('POST', `/events/subscriptions/${mine.id}/verify`, other)).status).toBe(404);
    expect((await s.api('GET', `/events/subscriptions/${mine.id}/deliveries`, other)).status).toBe(404);
    expect((await s.api('DELETE', `/events/subscriptions/${mine.id}`, other)).status).toBe(404);
    expect((await s.api('GET', '/events/subscriptions', other)).json.items).toEqual([]);
    // user-2's approval never reaches user-1's subscription.
    expect((await s.addConnection(other)).status).toBe(201);
    await s.requestApproval('user-2');
    expect(await s.outboxRows()).toHaveLength(1);
    expect(await s.deliveryRows()).toEqual([]);
    await s.run();
    expect(s.receiver.deliveries()).toEqual([]);
  });
});

describe('MCP Events: delivery', () => {
  it('delivers approval.required once, signed, with a minimal native-shaped envelope', async () => {
    const s = await setup();
    const sub = await s.subscribe();
    s.clock.now += 1_000;
    const approvalId = await s.requestApproval('user-1', { text: 'do-not-leak-this-argument' });
    // Asking again for the same pending call stores nothing new: one fact, one event.
    expect(await s.requestApproval('user-1', { text: 'do-not-leak-this-argument' })).toBe(approvalId);
    expect(await s.outboxRows()).toHaveLength(1);
    expect(await s.deliveryRows()).toHaveLength(1);

    const result = await s.run();
    expect(result.events).toMatchObject({ claimed: 1, delivered: 1, retried: 0, dead: 0, cancelled: 0 });
    const [delivery] = s.receiver.deliveries();
    if (!delivery) throw new Error('no delivery');
    expect(delivery.headers['x-mcp-subscription-id']).toBe(sub.id);
    expect(delivery.headers['content-type']).toBe('application/json');
    expect(
      await verifyWebhook(
        sub.secret,
        {
          id: delivery.headers['webhook-id'] ?? null,
          timestamp: delivery.headers['webhook-timestamp'] ?? null,
          signature: delivery.headers['webhook-signature'] ?? null,
        },
        delivery.body,
        { nowSeconds: Math.floor(s.clock.now / 1000) },
      ),
    ).toEqual({ ok: true });
    const envelope = JSON.parse(delivery.body);
    expect(envelope).toEqual({
      eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/),
      name: 'approval.required',
      timestamp: new Date(T0 + 1_000).toISOString(),
      data: {
        approvalId,
        connectionId: s.connectionId,
        toolName: 'fails',
        expiresAt: expect.any(String),
      },
      cursor: null,
      _meta: {
        'best.agentkit/event': { version: 1, source: 'https://gw.test', subject: `approvals/${approvalId}` },
      },
    });
    expect(delivery.body).not.toContain('do-not-leak-this-argument');
    expect(delivery.body).not.toContain('user-1');

    const listed = await s.api('GET', `/events/subscriptions/${sub.id}/deliveries`, s.manager);
    expect(listed.json.items).toMatchObject([
      { status: 'delivered', attempts: 1, lastStatus: 204, type: 'approval.required' },
    ]);
    expect((await s.api('GET', `/events/subscriptions/${sub.id}`, s.manager)).json.subscription.lastDeliveryAt).toBe(
      s.clock.now,
    );
    // Nothing is due any more.
    expect((await s.run()).events).toMatchObject({ claimed: 0 });
    expect(s.receiver.deliveries()).toHaveLength(1);
  });

  it('retries with exponential backoff, keeping the webhook-id, then recovers', async () => {
    const s = await setup();
    await s.subscribe();
    await s.requestApproval();
    s.receiver.queue.push(() => new Response('down', { status: 503 }));
    expect((await s.run()).events).toMatchObject({ claimed: 1, retried: 1 });
    let [row] = await s.deliveryRows();
    expect(row).toMatchObject({ status: 'pending', attempts: 1, last_error_code: 'http_503' });
    expect(row?.next_attempt_at).toBe(s.clock.now + RETRY_BASE_MS);

    // Not due yet: nothing is sent.
    expect((await s.run()).events).toMatchObject({ claimed: 0 });

    s.clock.now += RETRY_BASE_MS;
    s.receiver.queue.push(() => {
      throw new TypeError('connection reset');
    });
    expect((await s.run()).events).toMatchObject({ retried: 1 });
    [row] = await s.deliveryRows();
    expect(row).toMatchObject({ attempts: 2, last_error_code: 'transport_error' });
    expect(row?.next_attempt_at).toBe(s.clock.now + 2 * RETRY_BASE_MS);

    s.clock.now += 2 * RETRY_BASE_MS;
    expect((await s.run()).events).toMatchObject({ delivered: 1 });
    const sent = s.receiver.deliveries();
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((r) => r.headers['webhook-id'])).size).toBe(1);
    expect(sent[0]?.headers['webhook-timestamp']).not.toBe(sent[2]?.headers['webhook-timestamp']);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'delivered', attempts: 3 });
  });

  it('dead-letters after the attempt cap, on 410 Gone, on a redirect and at expiry', async () => {
    const s = await setup();
    await s.subscribe();
    await s.requestApproval();
    // Backoff (1, 2, 4, 8 minutes) outlives a 10-minute approval, so give this event a day.
    await s.db
      .prepare('UPDATE event_deliveries SET expires_at = ?')
      .bind(T0 + 24 * 60 * 60_000)
      .run();
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      s.receiver.queue.push(() => new Response(null, { status: 500 }));
      await s.run();
      s.clock.now += 16 * RETRY_BASE_MS;
    }
    expect((await s.deliveryRows())[0]).toMatchObject({
      status: 'dead',
      attempts: MAX_DELIVERY_ATTEMPTS,
      last_error_code: 'max_attempts',
    });
    expect(s.receiver.deliveries()).toHaveLength(MAX_DELIVERY_ATTEMPTS);

    const gone = await setup();
    await gone.subscribe();
    await gone.requestApproval();
    gone.receiver.queue.push(() => new Response(null, { status: 410 }));
    expect((await gone.run()).events).toMatchObject({ dead: 1 });
    expect((await gone.deliveryRows())[0]).toMatchObject({ status: 'dead', last_error_code: 'http_410' });

    const redirect = await setup();
    await redirect.subscribe();
    await redirect.requestApproval();
    redirect.receiver.queue.push(
      () => new Response(null, { status: 307, headers: { location: 'https://169.254.169.254/' } }),
    );
    await redirect.run();
    expect((await redirect.deliveryRows())[0]).toMatchObject({ status: 'dead', last_error_code: 'redirect_refused' });
    expect(redirect.receiver.received.every((r) => r.url.startsWith('https://hooks.example.com/'))).toBe(true);

    // An approval notice expires with the approval (24 hours for a call).
    const late = await setup();
    await late.subscribe();
    await late.requestApproval();
    late.clock.now += 24 * 60 * 60_000;
    expect((await late.run()).events).toMatchObject({ dead: 1 });
    expect((await late.deliveryRows())[0]).toMatchObject({ status: 'dead', last_error_code: 'expired', attempts: 0 });
    expect(late.receiver.deliveries()).toEqual([]);
  });

  it('rechecks access at delivery time: a deleted subscription or subject delivers nothing', async () => {
    const s = await setup();
    const sub = await s.subscribe();
    await s.requestApproval();
    expect((await s.api('DELETE', `/events/subscriptions/${sub.id}`, s.manager)).status).toBe(204);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'cancelled', last_error_code: 'subscription_deleted' });
    expect((await s.run()).events).toMatchObject({ claimed: 0 });

    const revoked = await setup();
    await revoked.subscribe();
    await revoked.requestApproval();
    // Deleting the connection deletes its approvals: the event's subject is gone.
    expect((await revoked.api('DELETE', `/connections/${revoked.connectionId}`, revoked.manager)).status).toBe(204);
    expect((await revoked.run()).events).toMatchObject({ claimed: 1, cancelled: 1 });
    expect((await revoked.deliveryRows())[0]).toMatchObject({ status: 'cancelled', last_error_code: 'access_revoked' });
    expect(revoked.receiver.deliveries()).toEqual([]);

    // A destination that turns private after verification is refused at delivery time.
    const rebound = await setup();
    await rebound.subscribe(rebound.manager, 'https://rebind-later.example.com/hook');
    await rebound.requestApproval();
    await rebound.db.prepare("UPDATE event_subscriptions SET url = 'https://rebind.test/hook'").run();
    await rebound.run();
    expect((await rebound.deliveryRows())[0]).toMatchObject({ status: 'dead', last_error_code: 'blocked_destination' });
  });

  it('records each fact once and dead-letters past the per-subscription quota', async () => {
    const s = await setup();
    const sub = await s.subscribe();
    const event = {
      id: 'evt_00000000000000000000000000000001',
      owner: 'user-1',
      type: 'approval.required' as const,
      subject: 'approvals/a1',
      data: { approvalId: 'a1', connectionId: s.connectionId, toolName: 'fails', expiresAt: 'x' },
      occurredAt: s.clock.now + 1,
      expiresAt: s.clock.now + 60_000,
    };
    await s.db.batch(eventStatements(s.db, event));
    await s.db.batch(eventStatements(s.db, event));
    expect(await s.outboxRows()).toHaveLength(1);
    expect(await s.deliveryRows()).toHaveLength(1);

    const fill = [];
    for (let i = 1; i < MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION; i++) {
      fill.push(
        s.db
          .prepare(
            `INSERT INTO event_deliveries (id, event_id, subscription_id, owner, status, next_attempt_at, created_at,
               updated_at, expires_at) VALUES (?, ?, ?, 'user-1', 'pending', ?, ?, ?, ?)`,
          )
          .bind(
            `msg_fill_${i}`,
            `evt_fill_${i}`,
            sub.id,
            s.clock.now + 10_000_000,
            s.clock.now,
            s.clock.now,
            s.clock.now,
          ),
      );
    }
    await s.db.batch(fill);
    await s.db.batch(eventStatements(s.db, { ...event, id: 'evt_00000000000000000000000000000002' }));
    const over = (await s.deliveryRows()).find((row) => row.event_id === 'evt_00000000000000000000000000000002');
    expect(over).toMatchObject({ status: 'dead', last_error_code: 'quota_exceeded' });
  });

  it('shares each run fairly across owners', async () => {
    const s = await setup();
    const one = await s.subscribe();
    const other = await s.token(MANAGE, 'user-2', 'console');
    await s.subscribe(other);
    const insertEvent = async (owner: string, n: number) => {
      await s.db.batch(
        eventStatements(s.db, {
          id: `evt_${owner}_${n}`,
          owner,
          type: 'approval.required',
          subject: `approvals/${n}`,
          data: { approvalId: `a${n}`, connectionId: 'c', toolName: 't', expiresAt: 'x' },
          occurredAt: s.clock.now + n,
          expiresAt: s.clock.now + 60 * 60_000,
        }),
      );
    };
    for (let n = 1; n <= 5; n++) await insertEvent('user-1', n);
    await insertEvent('user-2', 9);
    s.clock.now += 1_000;
    const result = await s.run({ eventDeliveryLimit: 3 });
    // The subjects do not exist, so each claimed delivery is cancelled; what matters is who was claimed.
    expect(result.events).toMatchObject({ claimed: 3, cancelled: 3 });
    const owners = (await s.deliveryRows()).filter((row) => row.status !== 'pending').map((row) => row.owner);
    expect(owners.sort()).toEqual(['user-1', 'user-1', 'user-2']);
    expect(one.id).toBeTruthy();
  });

  it('emits mcp.tool.schema_changed only when a refresh commits new definitions', async () => {
    const s = await setup();
    const sub = await s.subscribe(s.manager, HOOK_URL, ['mcp.tool.schema_changed']);
    s.clock.now += 1_000;
    // Unchanged refresh: no event.
    expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    expect(await s.outboxRows()).toEqual([]);
    s.tools.current = s.tools.current.map((tool) =>
      tool.name === 'echo' ? { ...tool, description: 'Echo text back, louder' } : tool,
    );
    expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    const events = await s.outboxRows();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.data as string)).toMatchObject({
      connectionId: s.connectionId,
      tools: [{ name: 'echo', fingerprint: expect.any(String) }],
      changedCount: 1,
    });
    // An approval event is not delivered to a schema-only subscription.
    await s.requestApproval();
    expect(await s.deliveryRows()).toHaveLength(1);
    await s.run();
    const [delivery] = s.receiver.deliveries();
    expect(JSON.parse(delivery?.body ?? '{}')).toMatchObject({ name: 'mcp.tool.schema_changed' });
    expect(delivery?.headers['x-mcp-subscription-id']).toBe(sub.id);
  });
});

describe('MCP Events: mcp.tool.schema_changed identity', () => {
  it('records each change of a definition that flips back and forth (A, B, A, B)', async () => {
    const s = await setup();
    const original = s.tools.current;
    const flipped = original.map((tool) =>
      tool.name === 'echo' ? { ...tool, description: 'Echo text back, louder' } : tool,
    );
    for (const tools of [flipped, original, flipped, flipped]) {
      s.clock.now += 1_000;
      s.tools.current = tools;
      expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    }
    // Three changes (A to B, B to A, A to B again); the last refresh changed nothing.
    const events = await s.outboxRows();
    expect(events).toHaveLength(3);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);
  });

  it('derives the same id for a retried write of the same change, and a new one per revision', async () => {
    const s = await setup();
    const change = { name: 'echo', previousFingerprint: 'fp-a', fingerprint: 'fp-b', previousRevision: 1 };
    const first = await toolSchemaChangedEvent(s.db, 'user-1', s.connectionId, [change], T0);
    const retried = await toolSchemaChangedEvent(s.db, 'user-1', s.connectionId, [change], T0 + 5_000);
    const later = await toolSchemaChangedEvent(
      s.db,
      'user-1',
      s.connectionId,
      [{ ...change, previousRevision: 3 }],
      T0,
    );
    expect(retried?.eventId).toBe(first?.eventId);
    expect(later?.eventId).not.toBe(first?.eventId);
  });
});

describe('MCP Events: immediate delivery', () => {
  it('delivers a committed approval.required before the cron, and the cron does not send it again', async () => {
    const s = await setup(ENV, { background: true });
    const sub = await s.subscribe();
    s.clock.now += 1_000;
    await s.requestApproval();
    await s.settle();
    const sent = s.receiver.deliveries();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? '{}')).toMatchObject({ name: 'approval.required' });
    expect(sent[0]?.headers['x-mcp-subscription-id']).toBe(sub.id);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect((await s.run()).events).toMatchObject({ claimed: 0 });
    expect(s.receiver.deliveries()).toHaveLength(1);
  });

  it('holds the claim while the attempt runs, so a concurrent cron run skips it', async () => {
    const s = await setup(ENV, { background: true });
    await s.subscribe();
    let release: (response: Response) => void = () => undefined;
    s.receiver.queue.push(() => new Promise<Response>((resolve) => (release = resolve)));
    await s.requestApproval();
    await vi.waitFor(() => expect(s.receiver.deliveries()).toHaveLength(1));
    // The immediate attempt is mid-request: its lease keeps the cron away from the row.
    expect((await s.run()).events).toMatchObject({ claimed: 0 });
    release(new Response(null, { status: 204 }));
    await s.settle();
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect((await s.run()).events).toMatchObject({ claimed: 0 });
    expect(s.receiver.deliveries()).toHaveLength(1);
  });

  it('retries a failed immediate attempt once after a short pause, then leaves it to the cron', async () => {
    const s = await setup(ENV, { background: true });
    await s.subscribe();
    s.receiver.queue.push(() => new Response('down', { status: 503 }));
    await s.requestApproval();
    await s.settle();
    // The second attempt, after the pause, is delivered: same webhook-id, one delivery row.
    expect(s.sleeps).toEqual([IMMEDIATE_RETRY_DELAY_MS]);
    const sent = s.receiver.deliveries();
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((r) => r.headers['webhook-id'])).size).toBe(1);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'delivered', attempts: 2 });
    expect((await s.run()).events).toMatchObject({ claimed: 0 });

    const twice = await setup(ENV, { background: true });
    await twice.subscribe();
    twice.receiver.queue.push(
      () => new Response('down', { status: 503 }),
      () => {
        throw new TypeError('connection reset');
      },
    );
    await twice.requestApproval();
    await twice.settle();
    // Two failed immediate attempts: the scheduled backoff takes over (2 minutes after attempt 2).
    let [row] = await twice.deliveryRows();
    expect(row).toMatchObject({ status: 'pending', attempts: 2, last_error_code: 'transport_error' });
    expect(row?.next_attempt_at).toBe(twice.clock.now + 2 * RETRY_BASE_MS);
    expect((await twice.run()).events).toMatchObject({ claimed: 0 });
    twice.clock.now += 2 * RETRY_BASE_MS;
    expect((await twice.run()).events).toMatchObject({ claimed: 1, delivered: 1 });
    [row] = await twice.deliveryRows();
    expect(row).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(twice.receiver.deliveries()).toHaveLength(3);
  });

  it('does not retry an immediate attempt the endpoint refused for good', async () => {
    const s = await setup(ENV, { background: true });
    await s.subscribe();
    s.receiver.queue.push(() => new Response(null, { status: 410 }));
    await s.requestApproval();
    await s.settle();
    expect(s.sleeps).toEqual([]);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'dead', attempts: 1, last_error_code: 'http_410' });
  });

  it('leaves deliveries past the per-owner bound to the cron', async () => {
    const s = await setup(ENV, { background: true });
    for (const path of ['a', 'b', 'c']) await s.subscribe(s.manager, `https://hooks.example.com/${path}`);
    await s.requestApproval();
    await s.settle();
    // Two attempts right away; the third subscription waits for the scheduled run.
    expect(s.receiver.deliveries()).toHaveLength(2);
    expect((await s.deliveryRows()).map((row) => row.status).sort()).toEqual(['delivered', 'delivered', 'pending']);
    expect((await s.run()).events).toMatchObject({ claimed: 1, delivered: 1 });
    expect((await s.deliveryRows()).every((row) => row.status === 'delivered')).toBe(true);
    expect(s.receiver.deliveries()).toHaveLength(3);
  });

  it('applies the destination check and access recheck to immediate attempts', async () => {
    const s = await setup(ENV, { background: true });
    await s.subscribe(s.manager, 'https://rebind-later.example.com/hook');
    await s.db.prepare("UPDATE event_subscriptions SET url = 'https://rebind.test/hook'").run();
    await s.requestApproval();
    await s.settle();
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'dead', last_error_code: 'blocked_destination' });
    expect(s.receiver.deliveries()).toEqual([]);
  });

  it('starts no attempt and runs no delivery query when a commit recorded nothing to deliver', async () => {
    const s = await setup(ENV, { background: true });
    await s.subscribe(s.manager, HOOK_URL, ['mcp.server.disconnected']);
    expect(await s.testConnection()).toBe('connected');
    s.clock.now += 1_000;
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    await s.settle();
    expect([s.kicks.count, s.claimsSince()]).toEqual([1, 1]);
    // Still failing: the guard records no second event, so nothing is attempted or queried.
    s.clock.now += 1_000;
    expect(await s.testConnection()).toBe('error');
    await s.settle();
    expect([s.kicks.count, s.claimsSince()]).toEqual([1, 0]);
    // A schema change is recorded, but no subscription takes that type: no delivery to attempt.
    s.upstreamState.down = false;
    expect(await s.testConnection()).toBe('connected');
    s.tools.current = s.tools.current.map((tool) =>
      tool.name === 'echo' ? { ...tool, description: 'Echo text back, louder' } : tool,
    );
    expect((await s.api('POST', `/connections/${s.connectionId}/refresh`, s.manager)).status).toBe(200);
    await s.settle();
    expect((await s.outboxRows()).map((event) => event.type)).toEqual([
      'mcp.server.disconnected',
      'mcp.tool.schema_changed',
    ]);
    expect([s.kicks.count, s.claimsSince()]).toEqual([1, 0]);
    expect(s.receiver.deliveries()).toHaveLength(1);
  });

  it('attempts nothing immediately when the runtime offers no background hook', async () => {
    const s = await setup();
    await s.subscribe();
    await s.requestApproval();
    expect(s.receiver.deliveries()).toEqual([]);
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });
});

describe('MCP Events: attention.incident.opened', () => {
  it('delivers a signed notice once when a read opens an incident, and nothing for unsubscribed types', async () => {
    const s = await setup({ ...ENV, OBSERVABILITY_ENABLED: 'true' }, { background: true });
    const sub = await s.subscribe(s.manager, HOOK_URL, ['attention.incident.opened']);
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    await s.settle();
    expect(s.receiver.deliveries()).toEqual([]);

    const reader = await s.token('observability:read');
    const page = await s.api('GET', '/observability/incidents', reader);
    expect(page.json.items).toHaveLength(1);
    const incidentId = page.json.items[0].id as string;
    await s.settle();
    const [delivery, ...rest] = s.receiver.deliveries();
    expect(rest).toEqual([]);
    expect(delivery?.headers['x-mcp-subscription-id']).toBe(sub.id);
    expect(
      await verifyWebhook(
        sub.secret,
        {
          id: delivery?.headers['webhook-id'] ?? null,
          timestamp: delivery?.headers['webhook-timestamp'] ?? null,
          signature: delivery?.headers['webhook-signature'] ?? null,
        },
        delivery?.body ?? '',
        { nowSeconds: Math.floor(s.clock.now / 1000) },
      ),
    ).toEqual({ ok: true });
    expect(JSON.parse(delivery?.body ?? '{}')).toMatchObject({
      name: 'attention.incident.opened',
      data: {
        incidentId,
        rule: 'connection_failure',
        severity: 'error',
        resourceType: 'connection',
        resourceId: s.connectionId,
        reopenCount: 0,
      },
      _meta: { 'best.agentkit/event': { subject: `observability/incidents/${incidentId}` } },
    });
    // Reading the same open incident again notifies nothing more.
    s.clock.now += 10 * 60_000;
    await s.api('GET', '/observability/health/snapshot', reader);
    await s.settle();
    expect(s.receiver.deliveries()).toHaveLength(1);
  });
});

describe('MCP Events: mcp.server.disconnected', () => {
  it('records one event when a connected upstream fails, in the same batch as the status change', async () => {
    const s = await setup(ENV, { background: true });
    const sub = await s.subscribe(s.manager, HOOK_URL, ['mcp.server.disconnected']);
    // A pending connection that never worked is not a disconnection.
    await s.db.prepare("UPDATE upstream_connections SET status = 'pending'").run();
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    expect(await s.outboxRows()).toEqual([]);
    s.upstreamState.down = false;
    expect(await s.testConnection()).toBe('connected');

    s.clock.now += 1_000;
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    // Still failing: already `error`, so no second event.
    s.clock.now += 1_000;
    expect(await s.testConnection()).toBe('error');
    await s.settle();
    const events = await s.outboxRows();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.data as string)).toEqual({
      connectionId: s.connectionId,
      status: 'error',
      errorCode: 'transport_error',
    });
    expect(events[0]).toMatchObject({ type: 'mcp.server.disconnected', subject: `connections/${s.connectionId}` });
    const [delivery] = s.receiver.deliveries();
    expect(JSON.parse(delivery?.body ?? '{}')).toMatchObject({
      name: 'mcp.server.disconnected',
      data: { connectionId: s.connectionId, status: 'error' },
    });
    expect(delivery?.headers['x-mcp-subscription-id']).toBe(sub.id);
    expect(delivery?.body).not.toContain('connection refused');

    // Recovered, then lost again: a new transition, a new event.
    s.upstreamState.down = false;
    expect(await s.testConnection()).toBe('connected');
    s.clock.now += 1_000;
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    await s.settle();
    expect(await s.outboxRows()).toHaveLength(2);
    expect(s.receiver.deliveries()).toHaveLength(2);
    expect((await s.run()).events).toMatchObject({ claimed: 0 });
  });

  it('is delivered by the cron without a background hook and cancelled once the connection is deleted', async () => {
    const s = await setup();
    await s.subscribe(s.manager, HOOK_URL, ['mcp.server.disconnected']);
    expect(await s.testConnection()).toBe('connected');
    s.clock.now += 1_000;
    s.upstreamState.down = true;
    expect(await s.testConnection()).toBe('error');
    expect(await s.deliveryRows()).toHaveLength(1);
    expect((await s.api('DELETE', `/connections/${s.connectionId}`, s.manager)).status).toBe(204);
    expect((await s.run()).events).toMatchObject({ claimed: 1, cancelled: 1 });
    expect((await s.deliveryRows())[0]).toMatchObject({ status: 'cancelled', last_error_code: 'access_revoked' });
    expect(s.receiver.deliveries()).toEqual([]);
  });

  it('commits the failure and its event together or not at all', async () => {
    const s = await setup();
    expect(await s.testConnection()).toBe('connected');
    const vault = createCredentialVault(await parseKeyring(KEYRING));
    const store = createConnectionStore(s.db, vault, () => s.clock.now, {
      onFailure: async () => ({ statements: [s.db.prepare('INSERT INTO no_such_table VALUES (1)')] }),
    });
    await expect(
      store.recordFailure('user-1', s.connectionId, {
        status: 'error',
        lastError: 'down',
        lastErrorCode: 'transport_error',
      }),
    ).rejects.toThrow();
    expect((await store.get('user-1', s.connectionId))?.status).toBe('connected');
  });
});

describe('MCP Events: runs', () => {
  const WORKFLOWS = { ...ENV, GATEWAY_WORKFLOWS_ENABLED: 'true' };
  const sent = (s: Awaited<ReturnType<typeof setup>>) =>
    s.receiver.deliveries().map((delivery) => {
      const { name: type, data } = JSON.parse(delivery.body);
      return { type, ...data };
    });

  it('tells the owner when a saved workflow waits for them, and how it ended', async () => {
    const s = await setup(WORKFLOWS, { background: true });
    await s.subscribe(s.manager, HOOK_URL, ['run.finished', 'run.stuck']);
    const step = (tool: string) => ({ id: tool, server: 'upstream', tool, arguments: { text: 'a private sentence' } });
    const save = async (name: string, tool: string) => {
      const saved = await s.api('POST', '/workflows', s.manager, { name, steps: [step(tool)] });
      expect(saved.status).toBe(201);
      return saved.json.workflow.id as string;
    };
    const agent = await s.mcp(await s.token(AGENT, 'user-1', 'agent'));
    const run = async (args: Record<string, unknown>) =>
      payload(await agent.callTool({ name: 'mcp_run_workflow', arguments: args }));

    const reads = await save('reads', 'echo');
    const done = await run({ workflow: 'reads' });
    expect(done.status).toBe('completed');
    await s.settle();
    const kind = 'workflow';
    const finished = { type: 'run.finished', kind, runId: done.runId, workflowId: reads, status: 'completed' };
    expect(sent(s)).toEqual([{ ...finished, errorCode: null }]);

    const writes = await save('writes', 'fails');
    const held = await run({ workflow: 'writes' });
    expect(held.status).toBe('blocked');
    await s.settle();
    expect(sent(s).slice(1)).toEqual([
      { type: 'run.stuck', kind, runId: held.runId, workflowId: writes, reason: 'approval' },
    ]);

    // The workflow changes while the run waits: the run can only end.
    const changed = await s.api('PUT', `/workflows/${writes}`, s.manager, { name: 'writes', steps: [step('echo')] });
    expect(changed.status).toBe(200);
    expect((await run({ runId: held.runId, approvalId: held.approvalId })).error.code).toBe('workflow_changed');
    await run({ runId: held.runId, approvalId: held.approvalId });
    await s.settle();
    expect(sent(s).slice(2)).toEqual([
      { ...finished, runId: held.runId, workflowId: writes, status: 'failed', errorCode: 'workflow_changed' },
    ]);
    expect(JSON.stringify(sent(s))).not.toContain('private sentence');
  });

  it('records nothing while MCP Events are off', async () => {
    const s = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const steps = [{ id: 'read', server: 'upstream', tool: 'echo', arguments: { text: 'x' } }];
    expect((await s.api('POST', '/workflows', s.manager, { name: 'reads', steps })).status).toBe(201);
    const agent = await s.mcp(await s.token(AGENT, 'user-1', 'agent'));
    await agent.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'reads' } });
    expect(await s.db.prepare('SELECT COUNT(*) AS n FROM event_outbox').first()).toEqual({ n: 0 });
  });
});
