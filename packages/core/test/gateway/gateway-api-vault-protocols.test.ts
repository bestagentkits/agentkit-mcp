import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseApiProtocols } from '../../src/apivault/protocols/protocol-flags.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import type { ModuleServices } from '../../src/modules/module.js';
import {
  createFakeProtocols,
  HMAC_TEMPLATE,
  PROTO_BASE_URL,
  PROTO_HOST,
  PROTO_TOKEN_URL,
} from '../upstream/fake-protocols.js';
import { countingDatabase, createGatewayHarness, KEYRING, type Payload, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ALL = 'oauth,login,cookies,hmac,graphql,webhooks';
const START_AT = Date.UTC(2026, 11, 17, 12, 0, 0);

type CallResult = { isError?: boolean; structuredContent?: Payload };

const OPERATIONS = [
  { name: 'get_me', method: 'GET', path: '/me', risk: 'read' },
  { name: 'rotate', method: 'GET', path: '/rotate', risk: 'read' },
];

const GRAPHQL_OPERATIONS = [
  {
    name: 'gql_me',
    method: 'POST',
    path: '/graphql',
    risk: 'read',
    graphql: {
      document: 'query Other { other } query Me { me { ...F } } fragment F on User { id name }',
      operationName: 'Me',
    },
  },
  {
    name: 'gql_add',
    method: 'POST',
    path: '/graphql',
    risk: 'write',
    graphql: { document: 'mutation Add($n: Int!) { add(n: $n) { id } }' },
  },
];

afterEach(() => vi.restoreAllMocks());

async function setup(protocols: string | null = ALL, credential?: (s: ReturnType<typeof secretsOf>) => unknown) {
  const clock = { now: START_AT };
  const fake = createFakeProtocols(clock);
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const env: Record<string, string> = { API_VAULT_ENABLED: 'true' };
  if (protocols !== null) env.API_VAULT_PROTOCOLS = protocols;
  let counting: ReturnType<typeof countingDatabase> | undefined;
  const h = await createGatewayHarness(
    env,
    { now: () => clock.now },
    {
      intercept: fake.handle,
      wrapDb: (db) => {
        counting = countingDatabase(db);
        return counting.db;
      },
    },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const results: string[] = [];
  const call = async (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'proto', tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const tools = async (id: string) =>
    (await h.api('GET', `/connections/${id}/tools?limit=100`, manager)).json.items as Payload[];
  const approveAll = async (id: string) => {
    for (const item of (await tools(id)).filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  const create = async (body: Record<string, unknown> = {}) => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      ...(credential ? { credential: credential(fake.secrets) } : {}),
      operations: OPERATIONS,
      ...body,
    });
    if (created.status === 201) await approveAll(created.json.connection.id);
    return created;
  };
  /** No secret, token, session or cookie value in any answer, tool result, audit row, stored row or log. */
  const expectNoLeak = async () => {
    const audit = await h.db.prepare('SELECT * FROM audit_events').all();
    const history = await h.db.prepare('SELECT * FROM api_call_history').all();
    const sessions = await h.db.prepare('SELECT * FROM api_protocol_sessions').all();
    const haystack = [...h.bodies, ...results, ...logs, JSON.stringify([audit, history, sessions])].join('\n');
    for (const value of fake.issued()) expect(haystack).not.toContain(value);
  };
  return {
    ...h,
    clock,
    fake,
    logs,
    manager,
    reviewer,
    call,
    tools,
    approveAll,
    create,
    expectNoLeak,
    counter: () => counting?.counter,
  };
}

const secretsOf = (s: { clientSecret: string; password: string; hmacKey: string; cookie: string }) => s;

const clientCredentials = (s: ReturnType<typeof secretsOf>) => ({
  type: 'oauth2_client_credentials',
  tokenUrl: PROTO_TOKEN_URL,
  clientId: 'proto-client',
  clientSecret: s.clientSecret,
  scope: 'read',
});

const tokenLogin = (s: ReturnType<typeof secretsOf>) => ({
  type: 'login',
  request: { path: '/login', fields: { user: 'ada', password: '{{password}}' } },
  values: { password: s.password },
  session: { from: 'json', pointer: '/data/token' },
  expiresInPointer: '/expires_in',
});

const hmac = (s: ReturnType<typeof secretsOf>) => ({
  type: 'hmac',
  secret: s.hmacKey,
  header: 'X-Signature',
  canonical: HMAC_TEMPLATE,
  timestamp: { header: 'X-Timestamp' },
});

describe('API Vault protocols: staging', () => {
  it('parses the protocol list and refuses an unknown name', () => {
    expect(parseApiProtocols(undefined)).toEqual([]);
    expect(parseApiProtocols(' oauth , graphql ')).toEqual(['oauth', 'graphql']);
    expect(() => parseApiProtocols('oauth,saml')).toThrow();
  });

  it('refuses every protocol credential, GraphQL operation and webhook route while unstaged, sending nothing', async () => {
    const h = await setup(null, clientCredentials);
    const created = await h.create();
    expect(created.status).toBe(400);
    expect(created.json.error).toBe('protocol_disabled');
    const plain = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      operations: GRAPHQL_OPERATIONS,
    });
    expect(plain.status).toBe(400);
    expect(plain.json.error).toBe('protocol_disabled');
    const bare = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      operations: OPERATIONS,
    });
    expect(bare.status).toBe(201);
    const id = bare.json.connection.id;
    expect((await h.api('GET', `/connections/${id}/webhooks`, h.manager)).json.error).toBe('protocol_disabled');
    const inbound = await h.fetchApp(`https://gw.test/api/v1/api-hooks/whr_${'0'.repeat(32)}`, {
      method: 'POST',
      body: '{}',
    });
    expect(inbound.status).toBe(404);
    // OAuth on a REST collection needs the oauth protocol.
    const started = await h.api('POST', `/connections/${id}/oauth/start`, h.manager, {
      issuer: 'https://auth.proto.test',
    });
    expect(started.status).toBe(409);
    expect(started.json.error).toBe('oauth_not_supported');
    expect(h.fake.requests).toHaveLength(0);
  });

  it('stages each protocol on its own: hmac alone refuses a client credentials secret', async () => {
    const h = await setup('hmac', clientCredentials);
    const created = await h.create();
    expect(created.json.error).toBe('protocol_disabled');
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe('API Vault protocols: OAuth client credentials', () => {
  it('obtains a token once, reuses it, renews it after expiry and retries once on a 401', async () => {
    const h = await setup(ALL, clientCredentials);
    const created = await h.create();
    expect(created.status).toBe(201);
    expect(created.json.connection).toMatchObject({ authType: 'protocol' });

    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.tokenCalls).toBe(1);
    const token = h.fake.requests.find((request) => request.path === '/oauth/token');
    expect(token?.body).toContain('grant_type=client_credentials');
    expect(token?.headers.authorization).toMatch(/^Basic /);

    // Expired locally (the 60 s skew included): a new token before the call, no 401 first.
    h.clock.now += 61_000;
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.tokenCalls).toBe(2);

    // Revoked upstream before its expiry: the 401 is answered by one renewal and one retry.
    h.fake.revokeAll();
    const before = h.fake.requests.filter((request) => request.path === '/v1/me').length;
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.tokenCalls).toBe(3);
    expect(h.fake.requests.filter((request) => request.path === '/v1/me').length).toBe(before + 2);
    await h.expectNoLeak();
  });

  it('refuses a call with auth_required when the token endpoint refuses, then pauses renewals', async () => {
    const h = await setup(ALL, clientCredentials);
    expect((await h.create()).status).toBe(201);
    h.fake.state.failToken = true;
    for (let i = 0; i < 4; i += 1) {
      const refused = payload(await h.call('get_me'));
      expect(['auth_required', 'renewal_busy']).toContain(refused.error.code);
    }
    // At most three attempts before the pause, never one per call.
    expect(h.fake.state.tokenCalls).toBe(3);
    expect(h.fake.requests.filter((request) => request.path === '/v1/me')).toHaveLength(0);
    await h.expectNoLeak();
  });

  it('moves operations back to quarantine when the token endpoint changes, not when only the secret rotates', async () => {
    const h = await setup(ALL, clientCredentials);
    const id = (await h.create()).json.connection.id;
    const rotated = await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { ...clientCredentials(h.fake.secrets), clientSecret: `${h.fake.secrets.clientSecret}-next` },
    });
    expect(rotated.status).toBe(200);
    expect((await h.tools(id)).every((tool) => tool.state !== 'quarantined')).toBe(true);
    const moved = await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { ...clientCredentials(h.fake.secrets), tokenUrl: `https://${PROTO_HOST}/oauth/v2/token` },
    });
    expect(moved.status).toBe(200);
    expect((await h.tools(id)).every((tool) => tool.state === 'quarantined')).toBe(true);
    // A quarantined operation is not offered to the agent.
    expect(payload(await h.call('get_me')).error.code).toBe('tool_quarantined');
    await h.expectNoLeak();
  });

  it('never accepts a protocol credential over MCP management tools', async () => {
    const h = await setup(ALL, clientCredentials);
    const managed = await h.mcp(await h.token(MANAGE, 'user-1', 'console'));
    const result = (await managed.callTool({
      name: 'api_collections',
      arguments: {
        action: 'create',
        name: 'proto',
        environment: { baseUrl: PROTO_BASE_URL },
        credential: clientCredentials(h.fake.secrets),
      },
    })) as CallResult;
    expect(result.isError).toBe(true);
    expect(payload(result).error.code).toBe('credential_not_accepted');
  });
});

describe('API Vault protocols: dynamic login and cookies', () => {
  it('logs in once, reuses the session, logs in again on expiry and after a 401, with bounded retries', async () => {
    const h = await setup(ALL, tokenLogin);
    expect((await h.create()).status).toBe(201);
    const first = await h.call('get_me');
    expect(first.structuredContent?.status).toBe(200);
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.loginCalls).toBe(1);
    const login = h.fake.requests.find((request) => request.path === '/v1/login');
    expect(JSON.parse(login?.body ?? '{}')).toMatchObject({ user: 'ada' });

    h.clock.now += 121_000;
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.loginCalls).toBe(2);

    h.fake.revokeAll();
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.state.loginCalls).toBe(3);

    // A login the API refuses: at most two logins in one call, then auth_required.
    h.fake.revokeAll();
    h.fake.state.failLogin = true;
    const refused = payload(await h.call('get_me'));
    expect(refused.error.code).toBe('auth_required');
    expect(h.fake.state.loginCalls).toBeLessThanOrEqual(5);
    await h.expectNoLeak();
  });

  it('keeps a cookie jar per environment, sends it only on its path, and stores a rotated cookie', async () => {
    const h = await setup(ALL, (s) => ({ type: 'cookie', cookies: { sid: s.cookie } }));
    expect((await h.create()).status).toBe(201);
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.requests.at(-1)?.headers.cookie).toBe(`sid=${h.fake.secrets.cookie}`);
    expect((await h.call('rotate')).structuredContent?.status).toBe(200);
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    const sent = h.fake.requests.at(-1)?.headers.cookie ?? '';
    expect(sent).toMatch(/^sid=ck-/);
    // The rotated value is sealed in the session store, never stored in clear.
    const stored = JSON.stringify((await h.db.prepare('SELECT * FROM api_protocol_sessions').all()).results);
    expect(stored).not.toContain(sent.slice(4));
    // The Set-Cookie answer is not shown to the agent.
    expect(h.bodies.join('\n')).not.toContain('set-cookie');
    await h.expectNoLeak();
  });
});

describe('API Vault protocols: HMAC', () => {
  it('signs each request at send time and never shows the signature or key', async () => {
    const h = await setup(ALL, hmac);
    expect((await h.create()).status).toBe(201);
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    const signed = h.fake.requests.at(-1);
    expect(signed?.headers['x-signature']).toMatch(/^[0-9a-f]{64}$/);
    expect(signed?.headers['x-timestamp']).toBe(String(Math.floor(START_AT / 1000)));
    const signature = signed?.headers['x-signature'] ?? '';
    expect([...h.bodies, ...h.logs].join('\n')).not.toContain(signature);
    // A second call is signed again with the clock of its send.
    h.clock.now += 5_000;
    expect((await h.call('get_me')).structuredContent?.status).toBe(200);
    expect(h.fake.requests.at(-1)?.headers['x-signature']).not.toBe(signature);
    await h.expectNoLeak();
  });
});

describe('API Vault protocols: GraphQL', () => {
  it('sends the stored document, holds a mutation for approval and validates variables', async () => {
    const h = await setup(ALL, hmac);
    const created = await h.create({ operations: GRAPHQL_OPERATIONS });
    expect(created.status).toBe(201);
    const read = await h.call('gql_me');
    expect(read.structuredContent?.status).toBe(200);
    const sent = JSON.parse(h.fake.requests.at(-1)?.body ?? '{}');
    expect(sent).toMatchObject({ operationName: 'Me' });
    expect(sent.query).toContain('fragment F on User');

    const held = payload(await h.call('gql_add', { variables: { n: 2 } }));
    expect(held.status).toBe('approval_required');
    const before = h.fake.requests.length;
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    const done = await h.call('gql_add', { variables: { n: 2 } }, { approvalId: held.approvalId });
    expect(done.structuredContent?.status).toBe(200);
    expect(h.fake.requests.length).toBe(before + 1);
    expect(JSON.parse(h.fake.requests.at(-1)?.body ?? '{}')).toMatchObject({ variables: { n: 2 } });

    const wrong = payload(await h.call('gql_add', { variables: { n: 'two' } }));
    expect(wrong.error.code).toBe('invalid_arguments');
    expect(h.fake.requests.length).toBe(before + 1);
  });

  it('refuses a read holding a mutation, a mutation declared read, a subscription and unasked introspection', async () => {
    const h = await setup(ALL, hmac);
    const refusal = async (operation: Record<string, unknown>) => {
      const answer = await h.api('POST', '/connections', h.manager, {
        kind: 'rest',
        name: 'proto',
        environment: { baseUrl: PROTO_BASE_URL },
        operations: [{ name: 'op', method: 'POST', path: '/graphql', ...operation }],
      });
      expect(answer.status).toBe(400);
      return JSON.stringify(answer.json);
    };
    expect(
      await refusal({ risk: 'read', graphql: { document: 'query A { a } mutation B { b }', operationName: 'A' } }),
    ).toContain('queries only');
    expect(await refusal({ risk: 'read', graphql: { document: 'mutation M { m }' } })).toContain('queries only');
    expect(await refusal({ risk: 'write', graphql: { document: 'subscription S { s }' } })).toContain('subscription');
    expect(await refusal({ risk: 'read', graphql: { document: '{ __schema { types { name } } }' } })).toContain(
      'introspection',
    );
    expect(await refusal({ risk: 'read', method: 'GET', graphql: { document: '{ ok }' } })).toContain('POST');
    const allowed = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      credential: hmac(h.fake.secrets),
      operations: [
        {
          name: 'schema',
          method: 'POST',
          path: '/graphql',
          risk: 'read',
          graphql: { document: '{ __schema { types { name } } }', introspection: true },
        },
        {
          name: 'persisted',
          method: 'POST',
          path: '/graphql',
          risk: 'read',
          graphql: { document: 'query P { ok }', persisted: true },
        },
      ],
    });
    expect(allowed.status).toBe(201);
    await h.approveAll(allowed.json.connection.id);
    expect((await h.call('persisted')).structuredContent?.status).toBe(200);
    const persisted = JSON.parse(h.fake.requests.at(-1)?.body ?? '{}');
    expect(persisted.extensions.persistedQuery).toMatchObject({ version: 1 });
    expect(persisted.extensions.persistedQuery.sha256Hash).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.query).toBeUndefined();
  });
});

describe('API Vault protocols: inbound webhooks', () => {
  const signStandard = async (secret: string, id: string, timestamp: number, body: string) => {
    const key = await crypto.subtle.importKey(
      'raw',
      Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)),
    );
    return `v1,${btoa(String.fromCharCode(...mac))}`;
  };

  it('verifies, stores once, suppresses duplicates and refuses stale, unsigned and oversized deliveries', async () => {
    const h = await setup(ALL);
    const created = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      operations: OPERATIONS,
    });
    const id = created.json.connection.id;
    const dry = await h.api('POST', `/connections/${id}/webhooks?dryRun=true`, h.manager, { name: 'events' });
    expect(dry.json).toMatchObject({ dryRun: true, effects: ['webhook_receiver_created', 'credential_sealed'] });
    const made = await h.api('POST', `/connections/${id}/webhooks`, h.manager, { name: 'events' });
    expect(made.status).toBe(201);
    const secret = made.json.secret as string;
    expect(secret).toMatch(/^whsec_/);
    const receiver = made.json.receiver;
    expect(receiver.url).toMatch(/\/api\/v1\/api-hooks\/whr_[0-9a-f]{32}$/);
    // The secret is answered once: never on a read.
    expect(
      JSON.stringify((await h.api('GET', `/connections/${id}/webhooks/${receiver.id}`, h.manager)).json),
    ).not.toContain(secret);

    const deliver = async (body: string, headers: Record<string, string>) => {
      const res = await h.fetchApp(receiver.url.replace(/^https:\/\/[^/]+/, 'https://gw.test'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
      return { status: res.status, json: await res.json() };
    };
    const body = JSON.stringify({ event: 'invoice.paid', echo: secret });
    const at = Math.floor(START_AT / 1000);
    const headers = {
      'webhook-id': 'msg_1',
      'webhook-timestamp': String(at),
      'webhook-signature': await signStandard(secret, 'msg_1', at, body),
    };
    const counter = h.counter();
    const callsBefore = counter?.calls ?? 0;
    expect(await deliver(body, headers)).toMatchObject({ status: 202, json: { received: true, duplicate: false } });
    // D1: the receiver read, the rate limit, the insert; nothing else on a delivery.
    expect((counter?.calls ?? 0) - callsBefore).toBeLessThanOrEqual(4);
    expect(await deliver(body, headers)).toMatchObject({ status: 200, json: { duplicate: true } });

    expect((await deliver(body, { ...headers, 'webhook-signature': 'v1,AAAA' })).status).toBe(401);
    expect((await deliver(body, { 'webhook-id': 'msg_2', 'webhook-timestamp': String(at) })).json.error).toBe(
      'missing_signature',
    );
    const stale = at - 600;
    expect(
      (
        await deliver(body, {
          'webhook-id': 'msg_3',
          'webhook-timestamp': String(stale),
          'webhook-signature': await signStandard(secret, 'msg_3', stale, body),
        })
      ).json.error,
    ).toBe('stale_timestamp');
    const huge = 'x'.repeat(1024 * 1024 + 1);
    expect((await deliver(huge, headers)).status).toBe(413);

    const listed = await h.api('GET', `/connections/${id}/webhooks/${receiver.id}/deliveries`, h.manager);
    expect(listed.json).toMatchObject({ total: 1, items: [{ deliveryId: 'msg_1' }] });
    const read = await h.api('GET', `/connections/${id}/webhooks/${receiver.id}/deliveries/msg_1`, h.manager);
    expect(read.json.payload.event).toBe('invoice.paid');
    // The receiver's own secret is scrubbed from a stored payload.
    expect(JSON.stringify(read.json)).not.toContain(secret);
    // The stored payload is sealed.
    const raw = JSON.stringify((await h.db.prepare('SELECT * FROM api_webhook_deliveries').all()).results);
    expect(raw).not.toContain('invoice.paid');

    // The MCP tool lists metadata, and cannot create a receiver.
    const managed = await h.mcp(await h.token(MANAGE, 'user-1', 'console'));
    const deliveries = (await managed.callTool({
      name: 'api_webhooks',
      arguments: { action: 'deliveries', collection: 'proto', receiver: receiver.id },
    })) as CallResult;
    expect(JSON.stringify(deliveries)).toContain('msg_1');
    expect(JSON.stringify(deliveries)).not.toContain('invoice.paid');

    // Past its retention a delivery is gone, and the scheduled purge deletes it.
    h.clock.now += 8 * 24 * 3600 * 1000;
    expect((await h.api('GET', `/connections/${id}/webhooks/${receiver.id}/deliveries`, h.manager)).json.total).toBe(0);
    const services = (protocols: string): ModuleServices => ({
      config: parseConfig(
        {
          MCP_RESOURCE_URL: 'https://gw.test/mcp',
          OAUTH_ISSUER: 'https://as.test',
          AUTH_MODE: 'required',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          API_VAULT_ENABLED: 'true',
          ...(protocols ? { API_VAULT_PROTOCOLS: protocols } : {}),
        },
        { version: '0.0.0-test' },
      ),
      db: h.db,
      audit: sqlAuditSink(h.db),
      authenticate: async () => new Response(null, { status: 401 }),
    });
    const unstaged = await createGatewayModule({}).runScheduled(services(''), { now: h.clock.now });
    expect(unstaged.apiWebhookDeliveriesPurged).toBeUndefined();
    const purged = await createGatewayModule({}).runScheduled(services('webhooks'), { now: h.clock.now });
    expect(purged.apiWebhookDeliveriesPurged).toBe(1);
    expect(purged.failed).toEqual([]);

    const removed = await h.api('DELETE', `/connections/${id}/webhooks/${receiver.id}`, h.manager);
    expect(removed.status).toBe(204);
    expect((await deliver(body, headers)).status).toBe(404);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM api_webhook_deliveries').first<{ n: number }>())?.n).toBe(0);
  });

  it('refuses a receiver from an invoking token (separation of duties) and caps receivers', async () => {
    const h = await setup(ALL);
    const created = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'proto',
      environment: { baseUrl: PROTO_BASE_URL },
      operations: OPERATIONS,
    });
    const id = created.json.connection.id;
    const both = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'mixed');
    expect((await h.api('POST', `/connections/${id}/webhooks`, both, { name: 'x' })).json.error).toBe(
      'separation_of_duties',
    );
    for (let i = 0; i < 10; i += 1) {
      expect((await h.api('POST', `/connections/${id}/webhooks`, h.manager, { name: `r${i}` })).status).toBe(201);
    }
    expect((await h.api('POST', `/connections/${id}/webhooks`, h.manager, { name: 'r10' })).json.error).toBe(
      'limit_reached',
    );
    expect((await h.api('POST', `/connections/${id}/webhooks`, h.manager, { name: 'r1' })).status).toBe(409);
  });
});
