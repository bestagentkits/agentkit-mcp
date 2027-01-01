import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportableValue } from '../../src/apivault/literal-secrets.js';
import { validateOperation } from '../../src/apivault/model.js';
import { readEnvironmentCredential } from '../../src/apivault/rest-connection-ops.js';
import { createApiVaultStore } from '../../src/apivault/store.js';
import type { GatewayContext } from '../../src/modules/gateway/context.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { decodeEscapes, revealsSecret } from '../../src/upstream/upstream-error.js';
import { fsFixture, type StorageFixture } from '../artifacts/artifact-fixtures.js';
import { rpc } from '../helpers.js';
import {
  ALT_REST_HOST,
  CANARY,
  CANARY_ALT,
  canaryForms,
  createFakeRest,
  REST_BASE_URL,
} from '../upstream/fake-rest.js';
import {
  countingDatabase,
  createGatewayHarness,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  KEYRING,
  type Payload,
  payload,
} from './gateway-harness.js';

/** A Stripe-shaped synthetic key, built at runtime so secret scanners never see the literal. */
const STRIPE_SHAPED = ['sk', 'live', '51HxAbCdEfGhIjKl'].join('_');

/**
 * Hardening of REST collections and their execution controls (ADR 0034): a projection never hides
 * that a write ran, no stored artifact holds any form of the credential, a call stops reading pages
 * once its credential or environment is revoked, `pagination.next` follows the page actually read,
 * a next link stays under the environment's base path, a 403 or another environment's 401 never
 * marks the connection, environment credentials re-seal on read, and no literal secret is stored
 * in a definition or exported.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const ALT_BASE_URL = `https://${ALT_REST_HOST}/v1`;

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

const OPERATIONS = [
  {
    name: 'create_item',
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object' } },
    risk: 'write',
  },
  {
    name: 'get_user',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  { name: 'deep', method: 'GET', path: '/deep', risk: 'read' },
  { name: 'deep_full', method: 'GET', path: '/deep-full', risk: 'read' },
  { name: 'forbidden', method: 'GET', path: '/forbidden', risk: 'read' },
  { name: 'pdf', method: 'GET', path: '/report.pdf', risk: 'read' },
  {
    name: 'list_cursor',
    method: 'GET',
    path: '/paged/cursor',
    risk: 'read',
    pagination: { style: 'cursor', cursorPath: 'next', cursorParam: 'cursor', itemsPath: 'data' },
  },
  {
    // `page` is also a declared argument: the summary's next must follow the page it read.
    name: 'list_pages_arg',
    method: 'GET',
    path: '/paged/page',
    risk: 'read',
    parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
    pagination: { style: 'page', perPage: 2, itemsPath: 'items' },
  },
];

/** A 70-deep JSON body padded past a 16 KiB result cap, holding the canary behind escapes. */
function deepBody(escapeAll: boolean): string {
  const hidden = escapeAll
    ? Array.from(CANARY, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
    : `\\u0063${CANARY.slice(1)}`;
  return `{"pad":"${'x'.repeat(40_000)}","d":${'{"a":'.repeat(70)}"${hidden}"${'}'.repeat(70)}}`;
}

interface SetupOptions {
  env?: Record<string, string>;
  storage?: StorageFixture;
  /** Runs on every request to the REST hosts, before it is answered. */
  onRequest?: (url: URL) => Promise<void>;
}

async function setup({ env = ON, storage, onRequest }: SetupOptions = {}) {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const seen: { host: string; path: string; auth: string | null }[] = [];
  /** Set to answer the next REST request with 401, as an upstream that rejected the credential once. */
  const reject = { next: false };
  const intercept = async (request: Request) => {
    const url = new URL(request.url);
    if (url.hostname.endsWith('.rest.test')) {
      seen.push({ host: url.hostname, path: url.pathname + url.search, auth: request.headers.get('authorization') });
      if (onRequest) await onRequest(url);
      if (reject.next) {
        reject.next = false;
        return new Response('{"error":"unauthorized"}', { status: 401 });
      }
      if (url.pathname === '/v1/deep' || url.pathname === '/v1/deep-full') {
        return new Response(deepBody(url.pathname === '/v1/deep-full'), {
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return rest.handle(request);
  };
  let counter: { calls: number } | undefined;
  const h = await createGatewayHarness(
    env,
    { resolver: async () => ['93.184.216.34'], approvalWaitMs: 0 },
    {
      intercept,
      ...(storage ? { artifactStorage: storage.storage } : {}),
      wrapDb: (db: SqlDatabase) => {
        const counting = countingDatabase(db);
        counter = counting.counter;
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
      arguments: { server: 'billing', tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const created = await h.api('POST', '/connections', manager, {
    kind: 'rest',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    credential: { type: 'bearer', token: CANARY },
    operations: OPERATIONS,
  });
  expect(created.status).toBe(201);
  const id = created.json.connection.id as string;
  /** Approve every quarantined operation from a client that did not edit it. */
  const approveAll = async () => {
    const items = (await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  await approveAll();
  const addDev = async () => {
    const added = await h.api('POST', `/connections/${id}/environments`, manager, {
      name: 'dev',
      baseUrl: ALT_BASE_URL,
      credential: { type: 'bearer', token: CANARY_ALT },
    });
    expect(added.status).toBe(201);
    return added.json.environment as Payload;
  };
  const status = async () => (await h.api('GET', `/connections/${id}`, manager)).json.connection.status as string;
  const environment = async (envId: string) =>
    (await h.api('GET', `/connections/${id}/environments/${envId}`, manager)).json.environment as Payload;
  /** No form of `secret` in any answer or log line, nor once their escapes are decoded. */
  const expectNoSecret = (secret: string, extra: string[] = []) => {
    for (const text of [...h.bodies, ...results, ...logs, ...extra]) {
      expect(revealsSecret(text, [secret])).toBe(false);
      for (const form of canaryForms(secret)) expect(decodeEscapes(decodeEscapes(text))).not.toContain(form);
    }
  };
  return {
    ...h,
    rest,
    seen,
    reject,
    manager,
    reviewer,
    agent,
    call,
    id,
    approveAll,
    addDev,
    status,
    environment,
    expectNoSecret,
    queries: () => counter?.calls ?? 0,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault: a projection never hides that a call ran', () => {
  it('refuses a projection on a write before anything is sent or held for approval', async () => {
    const h = await setup();
    const projection = { syntax: 'jmespath', expression: 'keys(created.label)' };
    const refused = payload(await h.call('create_item', { body: { label: 'x' } }, { projection }));
    expect(refused.error.code).toBe('projection_refused');
    expect(refused.status).toBeUndefined();
    expect(h.rest.count()).toBe(0);
    expect((await h.api('GET', '/approvals', h.manager)).json.items).toEqual([]);
  });

  it('reports a projection that fails on the answer as failed after sending, with the status', async () => {
    const h = await setup();
    const result = await h.call(
      'get_user',
      { id: '1' },
      { projection: { syntax: 'jmespath', expression: 'keys(name)' } },
    );
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({
      code: 'projection_failed_after_send',
      status: 200,
      outcome: 'sent',
    });
    expect(h.rest.count()).toBe(1);
  });

  it('refuses, after sending, a projection on a binary answer instead of dropping it', async () => {
    const h = await setup();
    const result = await h.call('pdf', {}, { projection: { syntax: 'jmespath', expression: 'a' } });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({
      code: 'projection_failed_after_send',
      status: 200,
      outcome: 'sent',
      reason: 'binary',
    });
    expect(h.rest.count()).toBe(1);
  });
});

describe('API Vault: no artifact holds any form of the credential', () => {
  let fixture: StorageFixture;
  afterEach(() => fixture?.cleanup());

  it('stores a deep escaped echo only once every decoded form of its bytes is free of the secret', async () => {
    fixture = await fsFixture();
    const h = await setup({
      env: { ...ON, ARTIFACTS_ENABLED: 'true', UPSTREAM_MAX_RESULT_BYTES: '16384' },
      storage: fixture,
    });
    // Partly escaped: the scrubber removes the readable run, and the stored bytes are checked whole.
    const partly = (await h.call('deep')).structuredContent as Payload;
    expect(partly.status).toBe(200);
    expect(partly.bodyOmitted).toBe('too_large');
    const download = await h.fetchApp(partly.artifact.download.url, { headers: partly.artifact.download.headers });
    const text = await download.text();
    // Parsing the stored JSON decodes its escapes: still no form of the secret.
    const downloads = [text, JSON.stringify(JSON.parse(text))];
    // Every character escaped: no scrubbing can patch it, so nothing is stored.
    const full = (await h.call('deep_full')).structuredContent as Payload;
    expect(full).toMatchObject({ status: 200, body: null, bodyOmitted: 'redacted' });
    expect(full.artifact).toBeUndefined();
    const stored = await h.db.prepare('SELECT COUNT(*) AS n FROM artifacts').first<{ n: number }>();
    expect(stored?.n).toBe(1);
    h.expectNoSecret(CANARY, downloads);
  });
});

describe('API Vault: a call stops reading pages once it is revoked', () => {
  const cases: {
    name: string;
    environment?: 'dev';
    revoke: (h: Awaited<ReturnType<typeof setup>>, dev: Payload | null) => Promise<{ status: number }>;
  }[] = [
    {
      name: "the connection's credential is replaced",
      revoke: (h) =>
        h.api('PATCH', `/connections/${h.id}`, h.manager, {
          credential: { type: 'bearer', token: 'rotated-value-123456' },
        }),
    },
    {
      name: "the environment's own credential is replaced",
      environment: 'dev',
      revoke: (h, dev) =>
        h.api('PUT', `/connections/${h.id}/environments/${dev?.id}/credential`, h.manager, {
          credential: { type: 'bearer', token: 'rotated-value-123456' },
        }),
    },
    {
      name: 'the environment is set to deny',
      environment: 'dev',
      revoke: (h, dev) => h.api('PATCH', `/connections/${h.id}/environments/${dev?.id}`, h.manager, { invoke: 'deny' }),
    },
    {
      name: 'the environment is deleted',
      environment: 'dev',
      revoke: (h, dev) => h.api('DELETE', `/connections/${h.id}/environments/${dev?.id}`, h.manager),
    },
  ];

  for (const { name, environment, revoke } of cases) {
    it(`stops before the next page when ${name} during the first`, async () => {
      let armed = false;
      let revoked = 0;
      let self: { h: Awaited<ReturnType<typeof setup>>; dev: Payload | null } | undefined;
      const h = await setup({
        onRequest: async (url) => {
          if (!armed || url.pathname !== '/v1/paged/cursor' || !self) return;
          armed = false;
          revoked = (await revoke(self.h, self.dev)).status;
        },
      });
      const dev = environment ? await h.addDev() : null;
      self = { h, dev };
      armed = true;
      const result = await h.call('list_cursor', {}, { page: { follow: 3 }, ...(environment ? { environment } : {}) });
      expect(revoked).toBeLessThan(300);
      expect(result.structuredContent?.status).toBe(200);
      expect(result.structuredContent?.pagination).toMatchObject({
        pages: 1,
        stop: 'revoked',
        more: false,
        next: null,
      });
      expect(result.structuredContent?.body).toHaveLength(2);
      expect(h.seen.filter((request) => request.path.startsWith('/v1/paged/cursor'))).toHaveLength(1);
    });
  }

  it('follows every page while nothing changes', async () => {
    const h = await setup();
    const result = await h.call('list_cursor', {}, { page: { follow: 3 } });
    expect(result.structuredContent?.pagination).toMatchObject({ pages: 3, more: false });
    expect(h.seen.filter((request) => request.path.startsWith('/v1/paged/cursor'))).toHaveLength(3);
  });
});

describe('API Vault: pagination follows the page actually read', () => {
  it('computes next from a page given as an argument', async () => {
    const h = await setup();
    const result = await h.call('list_pages_arg', { page: 2 });
    expect(result.structuredContent?.body).toEqual({
      items: [expect.objectContaining({ id: 'c' }), expect.objectContaining({ id: 'd' })],
    });
    expect(result.structuredContent?.pagination).toMatchObject({ next: { page: 3 }, more: true });
    const following = await h.call('list_pages_arg', {}, { page: { page: 3 } });
    expect(following.structuredContent?.body).toEqual({ items: [expect.objectContaining({ id: 'e' })] });
  });
});

describe("API Vault: a next link stays under the environment's base path", () => {
  const rootLink = {
    name: 'list_root_link',
    method: 'GET',
    path: '/paged/link',
    risk: 'read',
    pagination: { style: 'link', pathPrefix: '/' },
  };

  it('refuses a path prefix outside a base path when the operation or the environment is saved', async () => {
    const h = await setup();
    const added = await h.api('POST', `/connections/${h.id}/operations`, h.manager, rootLink);
    expect(added.status).toBe(400);
    expect(added.json.message).toContain('pathPrefix must stay under the base path /v1');
    const dotted = await h.api('POST', `/connections/${h.id}/operations`, h.manager, {
      ...rootLink,
      pagination: { style: 'link', pathPrefix: '/v1/../admin' },
    });
    expect(dotted.status).toBe(400);
    // An operation inside /v1 keeps every environment under /v1.
    const inside = await h.api('POST', `/connections/${h.id}/operations`, h.manager, {
      ...rootLink,
      name: 'list_link',
      pagination: { style: 'link', pathPrefix: '/v1/paged' },
    });
    expect(inside.status).toBe(201);
    const env = (await h.api('GET', `/connections/${h.id}/environments`, h.manager)).json.items[0] as Payload;
    const moved = await h.api('PATCH', `/connections/${h.id}/environments/${env.id}`, h.manager, {
      baseUrl: `https://${ALT_REST_HOST}/v2`,
    });
    expect(moved.status).toBe(400);
    const another = await h.api('POST', `/connections/${h.id}/environments`, h.manager, {
      name: 'other',
      baseUrl: `https://${ALT_REST_HOST}/api`,
    });
    expect(another.status).toBe(400);
  });

  it('refuses a call whose stored link prefix leaves the base path, with zero sends', async () => {
    const h = await setup();
    // A definition stored before the rule (written past the route's check).
    const store = createApiVaultStore(h.db);
    const operation = { ...validateOperation({ ...rootLink, pagination: undefined } as never) };
    operation.pagination = { style: 'link', pathPrefix: '/', maxPages: 10, maxItems: 1000 };
    await h.db.batch(store.insertOperations('user-1', h.id, [operation], { subject: 'user-1', clientId: 'console' }));
    await h.api('POST', `/connections/${h.id}/refresh`, h.manager);
    await h.approveAll();
    const result = await h.call('list_root_link', {}, { page: { follow: 1 } });
    expect(payload(result).error.code).toBe('invalid_pagination');
    expect(h.seen).toEqual([]);
  });
});

describe('API Vault: health follows the credential that failed', () => {
  it('answers a 403 as upstream_forbidden in any environment and leaves every status alone', async () => {
    const h = await setup();
    const dev = await h.addDev();
    for (const extra of [{}, { environment: 'dev' }]) {
      const result = await h.call('forbidden', {}, extra);
      expect(payload(result).error).toMatchObject({ code: 'upstream_forbidden', status: 403, outcome: 'sent' });
    }
    expect(await h.status()).toBe('connected');
    expect((await h.environment(dev.id)).authStatus).toBeNull();
  });

  it('records a 401 in a non-active environment on that environment only, and a later answer clears it', async () => {
    const h = await setup();
    const dev = await h.addDev();
    h.reject.next = true;
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe('auth_required');
    expect(await h.status()).toBe('connected');
    expect((await h.environment(dev.id)).authStatus).toBe('auth_required');
    // The active environment still works, and its connection status is untouched.
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect((await h.environment(dev.id)).authStatus).toBe('auth_required');
    expect((await h.call('get_user', { id: '1' }, { environment: 'dev' })).structuredContent?.status).toBe(200);
    expect((await h.environment(dev.id)).authStatus).toBeNull();
    // A new credential clears a recorded refusal too.
    h.reject.next = true;
    await h.call('get_user', { id: '1' }, { environment: 'dev' });
    expect((await h.environment(dev.id)).authStatus).toBe('auth_required');
    await h.api('PUT', `/connections/${h.id}/environments/${dev.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY_ALT },
    });
    expect((await h.environment(dev.id)).authStatus).toBeNull();
  });

  it("restores the connection after a 401 once the active environment's own credential is accepted again", async () => {
    const h = await setup();
    const env = (await h.api('GET', `/connections/${h.id}/environments`, h.manager)).json.items[0] as Payload;
    const own = await h.api('PUT', `/connections/${h.id}/environments/${env.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY },
    });
    expect(own.status).toBe(200);
    // The secret reference moved: the operations are approved again by another client.
    await h.approveAll();
    h.reject.next = true;
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('auth_required');
    expect(await h.status()).toBe('auth_required');
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect(await h.status()).toBe('connected');
  });
});

describe('API Vault: environment credentials re-seal on read', () => {
  it('re-seals a credential sealed under a retired key with the current one', async () => {
    const h = await setup();
    const dev = await h.addDev();
    const store = createApiVaultStore(h.db);
    const before = await store.environmentCredential('user-1', h.id, dev.id);
    expect(before?.sealed.keyId).toBe('k1');
    const rotated = createCredentialVault(
      await parseKeyring(
        { ...JSON.parse(KEYRING), k2: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) },
        'k2',
      ),
    );
    const ctx = { vault: rotated } as unknown as GatewayContext;
    const environment = await store.getEnvironment('user-1', h.id, dev.id);
    if (!environment) throw new Error('no environment');
    // Without reseal the slot is only read.
    expect((await readEnvironmentCredential(ctx, store, 'user-1', h.id, environment))?.headers).toEqual({
      Authorization: `Bearer ${CANARY_ALT}`,
    });
    expect((await store.environmentCredential('user-1', h.id, dev.id))?.sealed.keyId).toBe('k1');
    const read = await readEnvironmentCredential(ctx, store, 'user-1', h.id, environment, { reseal: true });
    expect(read?.headers).toEqual({ Authorization: `Bearer ${CANARY_ALT}` });
    const after = await store.environmentCredential('user-1', h.id, dev.id);
    expect(after?.sealed.keyId).toBe('k2');
    // Not an edit: the environment's revision (and so any call in progress) is unchanged.
    expect((await store.getEnvironment('user-1', h.id, dev.id))?.updatedAt).toBe(environment.updatedAt);
    // The retired key is no longer needed to open it.
    const onlyNew = createCredentialVault(
      await parseKeyring({ k2: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) }),
    );
    expect(
      await readEnvironmentCredential(
        { vault: onlyNew } as unknown as GatewayContext,
        store,
        'user-1',
        h.id,
        environment,
      ),
    ).toMatchObject({ headers: { Authorization: `Bearer ${CANARY_ALT}` } });
  });
});

describe('API Vault: no literal secret in a definition', () => {
  it('refuses credential names and credential-looking values in fixed headers and query values', () => {
    const base = { name: 'h', method: 'GET' as const, path: '/x', risk: 'read' as const };
    for (const headers of <Record<string, string>[]>[
      { 'X-Auth-Token': 'value' },
      { 'Api-Key': '{{key}}' },
      { 'X-Access-Token': 'v' },
      { 'X-Note': 'Bearer abcdefghijklmnop' },
      { 'X-Note': STRIPE_SHAPED },
    ]) {
      expect(() => validateOperation({ ...base, headers }), JSON.stringify(headers)).toThrow(/credential/);
    }
    for (const query of <Record<string, string>[]>[
      { access_token: 'x' },
      { api_key: '{{key}}' },
      { q: STRIPE_SHAPED },
    ]) {
      expect(() => validateOperation({ ...base, query }), JSON.stringify(query)).toThrow(/credential/);
    }
    // Ordinary fixed values and pagination parameter names stay accepted.
    const ok = validateOperation({
      ...base,
      headers: { 'X-Api-Version': '{{version}}', 'X-Tenant': 'tenant-{{tenant}}' },
      query: { region: '{{region}}', page_token: '{{start}}' },
    });
    expect(ok.headers['X-Api-Version']).toBe('{{version}}');
  });

  it('refuses a secret-like variable and never exports one stored before the rule', async () => {
    const h = await setup();
    const env = (await h.api('GET', `/connections/${h.id}/environments`, h.manager)).json.items[0] as Payload;
    for (const variables of [{ api_key: 'abc' }, { tenant: STRIPE_SHAPED }]) {
      const refused = await h.api('PATCH', `/connections/${h.id}/environments/${env.id}`, h.manager, { variables });
      expect(refused.status, JSON.stringify(variables)).toBe(400);
      expect(refused.json.message).toContain('environment credential');
    }
    const added = await h.api('POST', `/connections/${h.id}/environments`, h.manager, {
      name: 'other',
      baseUrl: ALT_BASE_URL,
      variables: { token: 'abc' },
    });
    expect(added.status).toBe(400);
    await h.db
      .prepare('UPDATE api_environments SET variables = ? WHERE id = ?')
      .bind(JSON.stringify({ tenant: 'acme', api_key: 'plain', note: STRIPE_SHAPED }), env.id)
      .run();
    const exported = await h.api('GET', `/connections/${h.id}/export`, h.manager);
    expect(exported.json.environments[0].variables).toEqual({
      tenant: 'acme',
      api_key: '[redacted]',
      note: '[redacted]',
    });
    expect(JSON.stringify(exported.json)).not.toContain(STRIPE_SHAPED);
    expect(exportableValue('region', 'eu')).toBe('eu');
  });
});

describe('API Vault: flag off, client refresh and query budget', () => {
  /**
   * SHA-256 of each tool's serialized listing (name, title, description, input schema, annotations,
   * `_meta`) taken with the flag off: the flag-off listing must stay byte for byte what it was. The
   * gateway tools' digests were retaken when their listing became compact (ADR 0047), which applies
   * whatever the flag, and again when every listed object schema gained a `properties` map (ChatGPT
   * refuses an object schema without one), and when parameter descriptions were shortened (ADR 0051), when `mcp_call_tool` gained
   * `idempotencyKey` (ADR 0057), when listed text was cut to
   * fit the tool list budget, and when both tools came to reach the gateway's own tools too (ADR 0091);
   * the direct tool's is the one taken before the REST
   * collection controls landed.
   */
  const FLAG_OFF_LISTING = {
    mcp_call_tool: '77166249468d3795553122ee67951d18f563fa4c942f1b2830d426eacc0914b1',
    mcp_search_tools: '8f705ffd94e5052107efedbbb74145b16aeb937c9ce5bfc3820ab04b84b4b0ef',
    upstream__echo: '0fc256949abbb26a9e65241d0f75888367cefc641b109697c0614d97ec34cfb6',
  };

  async function directHarness(env: Record<string, string> = {}) {
    const h = await createGatewayHarness(env);
    h.tools.current = defaultTools();
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.addConnection(manager)).status).toBe(201);
    expect((await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, mode: 'direct' })).status).toBe(
      201,
    );
    return { h, agent: await h.mcp(await h.token(AGENT, 'user-1', 'agent')) };
  }

  it('lists mcp_call_tool, mcp_search_tools and a direct tool byte for byte as before while the flag is off', async () => {
    const { agent } = await directHarness();
    const tools = (await agent.listTools()).tools;
    for (const [name, digest] of Object.entries(FLAG_OFF_LISTING)) {
      const tool = tools.find((entry) => entry.name === name);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(tool)));
      const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
      expect(hex, name).toBe(digest);
    }
    // No REST control in either meta-tool, listed or in its full definition.
    const call = tools.find((entry) => entry.name === 'mcp_call_tool');
    expect(Object.keys(call?.inputSchema.properties ?? {}).sort()).toEqual(
      ['approvalId', 'arguments', 'fingerprint', 'idempotencyKey', 'projection', 'server', 'tool'].sort(),
    );
    for (const name of ['mcp_call_tool', 'mcp_search_tools']) {
      const full = payload(await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: name } }));
      const properties = Object.keys(full.inputSchema.properties);
      for (const control of ['environment', 'page', 'tags']) expect(properties, name).not.toContain(control);
    }
  });

  it('ignores REST controls in _meta on a direct call while the flag is off, as any unknown _meta key', async () => {
    const { agent } = await directHarness();
    const plain = await agent.callTool({ name: 'upstream__echo', arguments: { text: 'hi' } });
    for (const meta of [
      { 'best.agentkit/environment': 'prod' },
      { 'best.agentkit/projection': { syntax: 'jmespath', expression: 'a[' } },
      { 'best.agentkit/page': { follow: 99 } },
    ]) {
      const result = await agent.callTool({ name: 'upstream__echo', arguments: { text: 'hi' }, _meta: meta });
      expect(result.isError, JSON.stringify(meta)).toBeFalsy();
      expect(result.content).toEqual(plain.content);
    }
  });

  it('notifies a listening client that the tool list changed when an operation is added and approved', async () => {
    const rest = createFakeRest();
    const h = await createGatewayHarness(
      ON,
      { resolver: async () => ['93.184.216.34'] },
      { intercept: rest.handle, listen: { intervalMs: 10 } },
    );
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [OPERATIONS[1]],
    });
    const id = created.json.connection.id as string;
    const agentToken = await h.token(AGENT, 'user-1', 'agent');
    const request = rpc(
      'subscriptions/listen',
      {
        notifications: { toolsListChanged: true },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
      9,
    );
    const response = await h.fetchApp('https://gw.test/mcp', {
      ...request,
      headers: {
        ...request.headers,
        authorization: `Bearer ${agentToken}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
      },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const next = async (): Promise<Payload | undefined> => {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('');
          if (data) return JSON.parse(data) as Payload;
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return undefined;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    expect((await next())?.method).toBe('notifications/subscriptions/acknowledged');
    const added = await h.api('POST', `/connections/${id}/operations`, manager, {
      name: 'lookup_user',
      method: 'GET',
      path: '/users/{id}',
      parameters: [{ name: 'id', in: 'path' }],
      risk: 'read',
    });
    expect(added.status).toBe(201);
    const items = (await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
    }
    const notified = await next();
    expect(notified?.method).toBe('notifications/tools/list_changed');
    expect(notified?.params?._meta).toMatchObject({ 'io.modelcontextprotocol/subscriptionId': 9 });
    await reader.cancel();
  });

  it('keeps a read, a read in a selected environment, a paged read and an artifact call within the Workers Free query limit', async () => {
    const fixture = await fsFixture();
    try {
      const h = await setup({
        env: { ...ON, ARTIFACTS_ENABLED: 'true', UPSTREAM_MAX_RESULT_BYTES: '16384' },
        storage: fixture,
      });
      await h.addDev();
      await h.call('get_user', { id: '1' });
      const measure = async (run: () => Promise<unknown>) => {
        const before = h.queries();
        await run();
        return h.queries() - before;
      };
      const read = await measure(() => h.call('get_user', { id: '1' }));
      const environmentRead = await measure(() => h.call('get_user', { id: '1' }, { environment: 'dev' }));
      const paged = await measure(() => h.call('list_cursor', {}, { page: { follow: 3 } }));
      const artifact = await measure(() => h.call('deep'));
      for (const used of [read, environmentRead, paged, artifact]) {
        expect(used).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
      }
      // Pinned so a change that adds queries to the REST path is seen (each followed page costs one
      // query to check the call is still current; the history row and the payload opt-in two more).
      expect({ read, environmentRead, paged, artifact }).toMatchInlineSnapshot(`
        {
          "artifact": 28,
          "environmentRead": 16,
          "paged": 16,
          "read": 14,
        }
      `);
    } finally {
      await fixture.cleanup();
    }
  });
});
