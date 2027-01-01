import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import type { ConsoleAssets } from '../../src/console/assets.js';
import { isConsoleAssets } from '../../src/console/assets.js';
import {
  bodyFieldsAllowed,
  CONSOLE_CSP,
  consoleAllow,
  consoleChange,
  consoleOrigins,
} from '../../src/console/routes.js';
import {
  CONSOLE_SESSION_MAX_SECONDS,
  consoleCookieName,
  createConsoleSessionSealer,
  timingSafeEqual,
} from '../../src/console/session.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { r2Fixture } from '../artifacts/artifact-fixtures.js';
import {
  auditRows,
  CONSOLE_CLIENT_ID,
  createGatewayHarness,
  KEYRING,
  SUBSCRIPTIONS_ON,
  stoppedClock,
} from '../gateway/gateway-harness.js';
import { createTestApp, ISSUER, RESOURCE } from '../helpers.js';
import { SWARM_ON } from '../swarm/swarm-harness.js';

const ORIGIN = 'https://gw.test';
const COOKIE = consoleCookieName(RESOURCE);
const ASSETS: ConsoleAssets = {
  index:
    '<!doctype html><html lang="en"><head><script type="module" src="/console/assets/app-abc123.js"></script></head><body></body></html>',
  files: {
    'app-abc123.js': { contentType: 'text/javascript; charset=utf-8', body: 'console.log(1)' },
    'app-abc123.css': { contentType: 'text/css; charset=utf-8', body: 'body{}' },
  },
};
const ON = { CONSOLE_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const READ = 'observability:read';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

async function harness(
  extra: Parameters<typeof createGatewayHarness>[2] = {},
  moduleOptions: Parameters<typeof createGatewayHarness>[1] = {},
) {
  return createGatewayHarness(ON, moduleOptions, { consoleAssets: ASSETS, ...extra });
}

/** Make inserting an audit row of `action` fail, as a storage outage on that table would. */
async function breakAudit(h: Harness, action: string) {
  // Any module route prepares the schema first.
  expect((await h.api('GET', '/connections', await h.token(MANAGE))).status).toBe(200);
  await h.db
    .prepare(
      `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
       WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
    )
    .run();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
}

function req(h: Harness, method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  return h.fetchApp(`${ORIGIN}${path}`, {
    method,
    headers: { host: 'gw.test', ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

/** Signs in with `token`; returns the response, the cookie pair and the CSRF token. */
async function signIn(h: Harness, token: string) {
  const res = await req(h, 'POST', '/console/session', {
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ token }),
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  const json = (await res.json()) as { session?: { csrf: string }; error?: string };
  return { res, setCookie, cookie, json, csrf: json.session?.csrf ?? '' };
}

function expectSecurityHeaders(res: Response, cache: string) {
  expect(res.headers.get('content-security-policy')).toBe(CONSOLE_CSP);
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  expect(res.headers.get('cache-control')).toBe(cache);
}

describe('console configuration', () => {
  const base = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER };

  it('is off by default and every console path answers 404', async () => {
    const { fetchApp } = await createTestApp();
    for (const path of ['/console', '/console/overview', '/console/session', '/console/api/v1/connections']) {
      const res = await fetchApp(`${ORIGIN}${path}`, { headers: { host: 'gw.test' } });
      expect(res.status).toBe(404);
    }
  });

  it('needs the gateway module and the keyring', () => {
    expect(() => parseConfig({ ...base, CONSOLE_ENABLED: 'true' }, { version: '0' })).toThrow(/gateway module/);
    expect(() => parseConfig({ ...base, CONSOLE_ENABLED: 'true', MODULES: 'gateway' }, { version: '0' })).toThrow(
      /DATA_ENCRYPTION_KEYS/,
    );
    const config = parseConfig(
      { ...base, CONSOLE_ENABLED: 'true', MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { version: '0' },
    );
    expect(config.consoleEnabled).toBe(true);
    expect(() => parseConfig({ ...base, CONSOLE_ENABLED: 'yes' }, { version: '0' })).toThrow(/true or false/);
  });

  it('trusts only its own origin, plus loopback aliases on a loopback resource', () => {
    expect(consoleOrigins('https://gw.test/mcp')).toEqual(['https://gw.test']);
    expect(consoleOrigins('http://127.0.0.1:8787/mcp')).toEqual([
      'http://127.0.0.1:8787',
      'http://localhost:8787',
      'http://[::1]:8787',
    ]);
  });

  it('recognizes a well-formed bundle only', () => {
    expect(isConsoleAssets(ASSETS)).toBe(true);
    expect(isConsoleAssets({ index: '', files: { '../x': { contentType: 'a', body: '' } } })).toBe(false);
    expect(isConsoleAssets({ index: 1, files: {} })).toBe(false);
  });
});

describe('console shell and assets', () => {
  it('serves the shell for every page path with a strict CSP and no caching', async () => {
    const h = await harness();
    for (const path of ['/console', '/console/', '/console/observability/audit']) {
      const res = await req(h, 'GET', path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      // no-transform keeps an edge from injecting scripts the CSP would refuse.
      expectSecurityHeaders(res, 'no-store, no-transform');
      expect(await res.text()).toBe(ASSETS.index);
    }
    expect(CONSOLE_CSP).not.toMatch(/unsafe-inline|unsafe-eval|https?:/);
    expect(CONSOLE_CSP).toContain("frame-ancestors 'none'");
    expect(CONSOLE_CSP).toContain("script-src 'self'");
  });

  it('serves hashed assets as immutable and refuses unknown or escaping names', async () => {
    const h = await harness();
    const res = await req(h, 'GET', '/console/assets/app-abc123.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expectSecurityHeaders(res, 'public, max-age=31536000, immutable');
    for (const path of ['/console/assets/missing.js', '/console/assets/..%2fsecret', '/console/assets/constructor']) {
      const miss = await req(h, 'GET', path);
      expect(miss.status).toBe(404);
      expect(miss.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('answers 503 with a build hint when the bundle is missing', async () => {
    const h = await createGatewayHarness(ON);
    const res = await req(h, 'GET', '/console');
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/console build/);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('console session', () => {
  it('signs in a person with a manage token and seals it into a strict cookie', async () => {
    const h = await harness();
    const token = await h.token(`${MANAGE} ${READ}`, 'user-1', 'ak-cli');
    const { res, setCookie, json } = await signIn(h, token);
    expect(res.status).toBe(201);
    expectSecurityHeaders(res, 'no-store');
    expect(setCookie).toMatch(new RegExp(`^${COOKIE}=v1~`));
    for (const attribute of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/']) expect(setCookie).toContain(attribute);
    expect(setCookie).toMatch(/Max-Age=\d+/);
    expect(COOKIE.startsWith('__Host-')).toBe(true);
    // The token never comes back, neither in the body nor readable in the cookie.
    expect(JSON.stringify(json)).not.toContain(token);
    expect(setCookie).not.toContain(token);
    expect(json.session).toMatchObject({ subject: 'user-1', clientId: 'ak-cli', scopes: [MANAGE, READ] });
    expect((await auditRows(h, 'console.session.create')).map((row) => row.outcome)).toEqual(['success']);
  });

  it('names the trusted approval page and the resource, so pending approvals link there', async () => {
    const h = await harness();
    const { json } = await signIn(h, await h.token(MANAGE));
    const session = json.session as unknown as { approvalPageUrl: string; resourceUrl: string };
    expect(session.resourceUrl).toBe(RESOURCE);
    expect(session).toMatchObject({
      sharedSkills: {
        builtin: expect.arrayContaining([
          'agentkit-mcp-getting-started',
          'database-setup',
          'database-query',
          'database-debug',
        ]),
        configured: [],
      },
    });
    expect(session.approvalPageUrl).toBe(`${ISSUER}/account/mcp/approvals`);
  });

  it('accepts a pasted value with a Bearer prefix', async () => {
    const h = await harness();
    const { res } = await signIn(h, `Bearer ${await h.token(READ)}`);
    expect(res.status).toBe(201);
  });

  it('refuses cross-site, non-JSON and oversized sign-in requests', async () => {
    const h = await harness();
    const token = await h.token(MANAGE);
    const body = JSON.stringify({ token });
    const json = { 'content-type': 'application/json' };
    const cases: [Record<string, string>, string, number][] = [
      [json, body, 403], // no Origin
      [{ ...json, origin: 'https://evil.test' }, body, 403],
      [{ ...json, origin: ORIGIN, 'sec-fetch-site': 'cross-site' }, body, 403],
      [{ 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN }, `token=${token}`, 415],
      [{ ...json, origin: ORIGIN }, 'not json', 400],
      [{ ...json, origin: ORIGIN }, JSON.stringify({ token, extra: 1 }), 400],
      [{ ...json, origin: ORIGIN }, JSON.stringify({ token: 'x'.repeat(9000) }), 413],
      [{ ...json, origin: ORIGIN }, JSON.stringify({ token: 'x'.repeat(3000) }), 400],
    ];
    for (const [headers, payload, status] of cases) {
      const res = await req(h, 'POST', '/console/session', { headers, body: payload });
      expect(res.status, JSON.stringify(headers)).toBe(status);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('refuses invalid tokens, agent tokens, non-person principals and tokens without a console scope', async () => {
    const h = await harness();
    const cases: [string, number, string][] = [
      ['not-a-jwt', 401, 'invalid_token'],
      [await h.issuer.sign({ scope: MANAGE, aud: 'https://other.test/mcp' }), 401, 'invalid_token'],
      [await h.token(`${MANAGE} mcp:invoke`), 403, 'separation_of_duties'],
      [
        await h.issuer.sign({ sub: 'user-1', client_id: 'agent', scope: MANAGE, act: { sub: 'bot' } }),
        403,
        'principal_not_allowed',
      ],
      [await h.token('mcp:discover skills:read'), 403, 'insufficient_scope'],
    ];
    for (const [token, status, error] of cases) {
      const { res, json, setCookie } = await signIn(h, token);
      expect(res.status, error).toBe(status);
      expect(json.error).toBe(error);
      expect(setCookie).toBe('');
    }
    const denied = await auditRows(h, 'console.session.create');
    expect(denied.map((row) => [row.outcome, row.detail.reason])).toEqual([
      ['denied', 'separation_of_duties'],
      ['denied', 'principal_not_allowed'],
      ['denied', 'insufficient_scope'],
    ]);
  });

  it('reports the session without the token, and drops a forged or expired cookie', async () => {
    let now = Math.floor(Date.now() / 1000);
    const h = await harness({ consoleNow: () => now });
    const token = await h.token(MANAGE);
    const { cookie, csrf } = await signIn(h, token);
    const ok = await req(h, 'GET', '/console/session', { headers: { cookie } });
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(text).not.toContain(token);
    expect(JSON.parse(text).session.csrf).toBe(csrf);

    const forged = await req(h, 'GET', '/console/session', { headers: { cookie: `${cookie.slice(0, -4)}AAA=` } });
    expect(forged.status).toBe(401);
    expect(forged.headers.get('set-cookie')).toMatch(/Max-Age=0/);

    now += CONSOLE_SESSION_MAX_SECONDS + 1;
    const expired = await req(h, 'GET', '/console/session', { headers: { cookie } });
    expect(expired.status).toBe(401);
  });

  it('never outlives the token it was opened with', async () => {
    const h = await harness();
    const token = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '2m' });
    const { json } = await signIn(h, token);
    const session = json.session as unknown as { expiresAt: number };
    expect(session.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 120);
  });

  it('signs out with the CSRF token and clears the cookie', async () => {
    const h = await harness();
    const { cookie, csrf } = await signIn(h, await h.token(MANAGE));
    const headers = { cookie, origin: ORIGIN };
    expect((await req(h, 'DELETE', '/console/session', { headers })).status).toBe(403);
    const res = await req(h, 'DELETE', '/console/session', { headers: { ...headers, 'x-console-csrf': csrf } });
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=; .*Max-Age=0`));
    expect((await auditRows(h, 'console.session.end')).map((row) => row.outcome)).toEqual(['success']);
  });

  it('opens no session when the sign-in cannot be audited', async () => {
    const h = await harness();
    await breakAudit(h, 'console.session.create');
    const { res, json, setCookie } = await signIn(h, await h.token(MANAGE));
    expect(res.status).toBe(503);
    expect(json.error).toBe('audit_unavailable');
    expect(setCookie).toBe('');
    expect(await auditRows(h, 'console.session.create')).toEqual([]);
  });

  it('keeps refused sign-ins best effort: the refusal answers the same when its record is lost', async () => {
    const h = await harness();
    await breakAudit(h, 'console.session.create');
    const { res, json } = await signIn(h, await h.token(`${MANAGE} mcp:invoke`));
    expect(res.status).toBe(403);
    expect(json.error).toBe('separation_of_duties');
  });

  it('signs out even when the sign-out cannot be audited', async () => {
    const h = await harness();
    const { cookie, csrf } = await signIn(h, await h.token(MANAGE));
    await breakAudit(h, 'console.session.end');
    const res = await req(h, 'DELETE', '/console/session', {
      headers: { cookie, origin: ORIGIN, 'x-console-csrf': csrf },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);
  });

  it('charges each sign-in of a verified token, refused ones included, to the management limit', async () => {
    const h = await harness(
      {},
      { now: stoppedClock(), rateLimits: { api_mutation: [{ windowMs: 60_000, limit: 2 }] } },
    );
    expect((await signIn(h, await h.token(MANAGE))).res.status).toBe(201);
    expect((await signIn(h, await h.token(`${MANAGE} mcp:invoke`))).res.status).toBe(403);
    const limited = await signIn(h, await h.token(MANAGE));
    expect(limited.res.status).toBe(429);
    expect(limited.json.error).toBe('rate_limited');
    expect(Number(limited.res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(limited.setCookie).toBe('');
    // An invalid token costs nothing: it names no one to charge and writes nothing.
    expect((await signIn(h, 'not-a-jwt')).res.status).toBe(401);
    expect((await auditRows(h, 'console.session.create')).map((row) => [row.outcome, row.detail.reason])).toEqual([
      ['success', undefined],
      ['denied', 'separation_of_duties'],
      ['denied', 'rate_limited'],
    ]);
    // Another person has their own limit.
    expect((await signIn(h, await h.token(MANAGE, 'user-2'))).res.status).toBe(201);
  });

  it('binds the sealed session to the instance', async () => {
    const now = Math.floor(Date.now() / 1000);
    const session = {
      token: 't',
      csrf: 'c',
      subject: 'user-1',
      clientId: 'cli',
      scopes: [MANAGE],
      expiresAt: now + 60,
      issuedAt: now,
    };
    const a = createConsoleSessionSealer({ keys: KEYRING }, 'https://a.test/mcp');
    const b = createConsoleSessionSealer({ keys: KEYRING }, 'https://b.test/mcp');
    const sealed = await a.seal(session);
    expect(await a.open(sealed, now)).toEqual(session);
    expect(await b.open(sealed, now)).toBeNull();
    expect(await a.open(sealed, now + 61)).toBeNull();
    expect(await a.open('v2~k1~x~y', now)).toBeNull();
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('console API proxy', () => {
  it('tests and edits REST definitions without invoking them or granting the editor approval', async () => {
    const h = await createGatewayHarness({ ...ON, API_VAULT_ENABLED: 'true' }, {}, { consoleAssets: ASSETS });
    const { cookie, csrf } = await signIn(h, await h.token(MANAGE));
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const send = (method: string, path: string, body?: unknown) =>
      req(h, method, `/console/api/v1/connections${path}`, {
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const collection = {
      kind: 'rest',
      name: 'orders',
      environment: { name: 'dev', baseUrl: 'https://api.example.com' },
    };
    const document = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'orders', version: '1', description: 'x'.repeat(65536) },
      servers: [{ url: collection.environment.baseUrl }],
      paths: { '/orders': { get: { operationId: 'list_orders', responses: { '200': { description: 'OK' } } } } },
    });
    expect((await send('POST', '', { document })).status).toBe(413);
    const preview = await send('POST', '/rest-import/preview', { format: 'auto', document });
    expect(preview.status).toBe(200);
    const { digest } = (await preview.json()) as { digest: string };
    const tested = await send('POST', '/rest-import/apply?dryRun=true', {
      name: 'orders',
      format: 'auto',
      document,
      digest,
    });
    expect(await tested.json()).toMatchObject({ dryRun: true });
    const created = await send('POST', '', collection);
    expect(created.status).toBe(201);
    const {
      connection: { id },
    } = (await created.json()) as { connection: { id: string } };
    const base = `/${id}`;
    const path = `${base}/operations`;
    const operation = { name: 'list_orders', method: 'POST', risk: 'write', path: '/orders' };
    const body = { operations: [operation] };
    expect(await (await send('POST', `${path}?dryRun=true`, body)).json()).toMatchObject({ dryRun: true });
    expect(await (await send('GET', path)).json()).toMatchObject({ items: [] });
    expect((await send('POST', path, { ...body, approve: true })).status).toBe(403);
    expect((await send('POST', path, body)).status).toBe(201);
    const tools = (await (await send('GET', `${base}/tools`)).json()) as {
      items: { fingerprint: string; state: string }[];
    };
    expect(tools.items[0]?.state).toBe('quarantined');
    expect(
      (await send('PATCH', `${base}/tools/list_orders`, { approve: true, fingerprint: tools.items[0]?.fingerprint }))
        .status,
    ).toBe(403);
    expect((await send('PUT', `${path}/list_orders`, { ...operation, path: '/v2/orders' })).status).toBe(200);
    const envPath = `${base}/environments`;
    const env = await send('POST', envPath, { ...collection.environment, name: 'test' });
    expect(env.status).toBe(201);
    const { environment } = (await env.json()) as { environment: { id: string } };
    const envUrl = `${envPath}/${environment.id}`;
    expect((await send('PATCH', envUrl, { invoke: 'deny' })).status).toBe(200);
    expect((await send('DELETE', envUrl)).ok).toBe(true);
    expect((await send('DELETE', `${path}/list_orders`)).ok).toBe(true);
    expect((await send('DELETE', base)).ok).toBe(true);
  });

  it('replays reads with the session token and needs a session', async () => {
    const h = await harness();
    const manage = await h.token(MANAGE);
    expect((await h.addConnection(manage)).status).toBe(201);
    const { cookie } = await signIn(h, manage);
    const res = await req(h, 'GET', '/console/api/v1/connections?limit=10', {
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
    });
    expect(res.status).toBe(200);
    expectSecurityHeaders(res, 'no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = (await res.json()) as { items: { name: string }[] };
    expect(body.items.map((item) => item.name)).toEqual(['upstream']);

    const none = await req(h, 'GET', '/console/api/v1/connections');
    expect(none.status).toBe(401);
    expect(((await none.json()) as { error: string }).error).toBe('no_session');
    const crossSite = await req(h, 'GET', '/console/api/v1/connections', {
      headers: { cookie, 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
  });

  it('leaves authorization to the API: an observability-only session cannot read management routes', async () => {
    const h = await harness();
    const { cookie } = await signIn(h, await h.token(READ));
    const manage = await req(h, 'GET', '/console/api/v1/connections', { headers: { cookie } });
    expect(manage.status).toBe(403);
    expect(((await manage.json()) as { error: string }).error).toBe('insufficient_scope');
    const telemetry = await req(h, 'GET', '/console/api/v1/observability/telemetry', { headers: { cookie } });
    expect(telemetry.status).toBe(200);
  });

  it('needs the CSRF token and the console origin on every change', async () => {
    const h = await harness();
    const manage = await h.token(MANAGE, 'user-1', 'ak-cli');
    expect((await h.addConnection(manage)).status).toBe(201);
    const list = await h.api('GET', '/connections', manage);
    const id = list.json.items[0].id as string;
    const { cookie, csrf } = await signIn(h, manage);
    const path = `/console/api/v1/connections/${id}/test`;
    const cases: [Record<string, string>, number, string][] = [
      [{ cookie, origin: ORIGIN }, 403, 'csrf_failed'],
      [{ cookie, origin: ORIGIN, 'x-console-csrf': 'wrong' }, 403, 'csrf_failed'],
      [{ cookie, 'x-console-csrf': csrf }, 403, 'forbidden_origin'],
      [{ cookie, origin: 'https://evil.test', 'x-console-csrf': csrf }, 403, 'forbidden_origin'],
    ];
    for (const [headers, status, error] of cases) {
      const res = await req(h, 'POST', path, { headers });
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    }
    const ok = await req(h, 'POST', path, { headers: { cookie, origin: ORIGIN, 'x-console-csrf': csrf } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('proxies versioned Workers AI changes but refuses to remove the whole provider chain', async () => {
    const h = await createGatewayHarness({ ...ON, DECISION_RERANK_ENABLED: 'true' }, {}, { consoleAssets: ASSETS });
    const { cookie, csrf } = await signIn(h, await h.token(MANAGE, 'user-1', 'ak-cli'));
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const path = '/console/api/v1/decisions/provider';
    const key = btoa('synthetic-personal-token');
    const provider = { provider: 'workers_ai', accountId: 'a'.repeat(32), model: '@cf/example', key };
    const save = (revision: number, providerVersion?: string, model = provider.model) =>
      req(h, 'PUT', path, {
        headers,
        body: JSON.stringify({ providers: [{ ...provider, model }], revision, providerVersion }),
      });
    const remove = (revision: number, version: string) =>
      req(h, 'DELETE', `${path}?workersAiIndex=0&revision=${revision}&providerVersion=${version}`, { headers });
    const read = async () =>
      (await (await req(h, 'GET', path, { headers })).json()) as { providerVersion: string; revision: number };
    const empty = await read();
    expect(empty).toMatchObject({ configured: false, revision: 0, providerVersion: 'empty' });
    expect((await save(0)).status).toBe(400);
    const put = await save(0, empty.providerVersion);
    expect(put.status).toBe(200);
    expect(await put.text()).not.toContain(key);
    const first = await read();
    expect(first.revision).toBe(1);
    expect((await req(h, 'DELETE', path, { headers })).status).toBe(400);
    expect((await req(h, 'DELETE', `${path}?workersAiIndex=0&revision=1`, { headers })).status).toBe(400);
    expect((await remove(2, first.providerVersion)).status).toBe(409);
    expect((await remove(1, first.providerVersion)).status).toBe(204);
    expect((await save(0, empty.providerVersion, '@cf/new')).status).toBe(200);
    const second = await read();
    expect(second.revision).toBe(1);
    expect(second.providerVersion).not.toBe(first.providerVersion);
    // A tab still showing the original entry, or no entry, cannot change the replacement.
    expect((await save(0, empty.providerVersion)).status).toBe(409);
    expect((await save(1, first.providerVersion)).status).toBe(409);
    expect((await remove(1, first.providerVersion)).status).toBe(409);
    expect(await read()).toMatchObject({ providerVersion: second.providerVersion, providers: [{ model: '@cf/new' }] });
    expect((await save(1, second.providerVersion)).status).toBe(200);
    expect((await read()).revision).toBe(2);
  });

  it('replays only the changes its pages make; any other change is refused before the API', async () => {
    const h = await harness();
    const manage = await h.token(MANAGE, 'user-1', 'ak-cli');
    expect((await h.addConnection(manage)).status).toBe(201);
    const id = (await h.api('GET', '/connections', manage)).json.items[0].id as string;
    const { cookie, csrf } = await signIn(h, manage);
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const refused: [string, string, string][] = [
      ['PUT', `/connections/${id}`, 'PATCH, DELETE'],
      ['DELETE', '/profiles/p1', 'PATCH'],
      ['POST', '/policies', 'GET, HEAD'],
      ['DELETE', '/policies/p1', 'GET, HEAD'],
      ['POST', '/approvals/a1/decision', 'GET, HEAD'],
      ['PUT', '/skills/library', 'POST'],
      ['POST', '/jobs', 'GET, HEAD'],
      ['POST', '/events/subscriptions', 'GET, HEAD'],
      ['PUT', `/connections/${id}/test`, 'POST'],
      ['DELETE', `/connections/${id}/refresh`, 'POST'],
      ['PATCH', '/observability/incidents/00000000-0000-4000-8000-000000000000/resolve', 'POST'],
      ['POST', '/observability/attention/rules/connection_failure', 'PATCH'],
    ];
    for (const [method, path, allow] of refused) {
      const res = await req(h, method, `/console/api/v1${path}`, { headers, body: '{}' });
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(res.headers.get('allow'), `${method} ${path}`).toBe(allow);
      expect(((await res.json()) as { error: string }).error).toBe('method_not_allowed');
    }
    // Nothing reached the API: the connection is still there, and no change was audited.
    expect((await h.api('GET', `/connections/${id}`, manage)).status).toBe(200);
    expect(await auditRows(h, 'gateway.api.delete')).toEqual([]);
    const refresh = await req(h, 'POST', `/console/api/v1/connections/${id}/refresh`, { headers, body: '{}' });
    expect(refresh.status).not.toBe(405);
  });

  it('allows exactly the routes the console uses, each with its own method', () => {
    const allowed: [string, string][] = [
      ['POST', '/api/v1/databases'],
      ['POST', '/api/v1/databases/inspect'],
      ['POST', '/api/v1/databases/c1/operations'],
      ['POST', '/api/v1/databases/c1/rotate'],
      ['POST', '/api/v1/connections'],
      ['POST', '/api/v1/connections/import/preview'],
      ['POST', '/api/v1/connections/import/apply'],
      ['DELETE', '/api/v1/connections/c1'],
      ['PATCH', '/api/v1/connections/c1'],
      ['POST', '/api/v1/connections/c1/test'],
      ['POST', '/api/v1/connections/c1/refresh'],
      ['POST', '/api/v1/connections/c1/oauth/start'],
      ['POST', '/api/v1/connections/c1/oauth/complete'],
      ['POST', '/api/v1/connections/c1/oauth/renew'],
      ['POST', '/api/v1/connections/c1/quarantine'],
      ['PATCH', '/api/v1/connections/c1/tools/search%20docs'],
      ['POST', '/api/v1/resources/approve'],
      ['POST', '/api/v1/prompts/approve'],
      ['POST', '/api/v1/profiles'],
      ['PATCH', '/api/v1/profiles/p1'],
      ['POST', '/api/v1/observability/incidents/i1/acknowledge'],
      ['POST', '/api/v1/observability/incidents/i1/resolve'],
      ['PATCH', '/api/v1/observability/attention/rules/approval_waiting'],
      ['POST', '/api/v1/observability/exports'],
      ['POST', '/api/v1/observability/shares'],
      ['POST', '/api/v1/observability/shares/s1/revoke'],
      ['POST', '/api/v1/artifacts/a1/download'],
      ['POST', '/api/v1/subscriptions/owner/intents/si_1/decision'],
      ['POST', '/api/v1/subscriptions/owner/accounts/sa_1/refresh'],
      ['POST', '/api/v1/subscriptions/owner/accounts/sa_1/delete'],
      ['POST', '/api/v1/subscriptions/owner/bindings/sb_1/link'],
      ['POST', '/api/v1/subscriptions/owner/bindings/sb_1/unlink'],
      ['POST', '/api/v1/subscriptions/owner/grants/sg_1/revoke'],
      ['POST', '/api/v1/subscriptions/owner/clients/revoke'],
      ['POST', '/api/v1/subscriptions/devices/pairings/sd_1/decision'],
      ['DELETE', '/api/v1/subscriptions/devices/pairings/sd_1'],
      ['POST', '/api/v1/swarm/channels'],
      ['POST', '/api/v1/swarm/runs/r1/commands'],
      ['POST', '/api/v1/swarm/approvals/a1/decision'],
      ['POST', '/api/v1/swarm/controls/stop'],
      ['POST', '/api/v1/swarm/controls/resume'],
      ['POST', '/api/v1/swarm/limits/lower'],
      ['POST', '/api/v1/swarm/triggers'],
      ['POST', '/api/v1/swarm/triggers/swt_1/pause'],
      ['POST', '/api/v1/swarm/triggers/swt_1/resume'],
      ['POST', '/api/v1/swarm/triggers/swt_1/revoke'],
    ];
    for (const [method, path] of allowed) expect(consoleChange(method, path), `${method} ${path}`).toBeDefined();
    const refused: [string, string][] = [
      ['PATCH', '/api/v1/connections'],
      ['POST', '/api/v1/databases/c1/query'],
      ['POST', '/api/v1/databases/c1'],
      ['POST', '/api/v1/connections/c1'],
      ['POST', '/api/v1/connections/c1/tools/t1'],
      ['PATCH', '/api/v1/connections/c1/tools/t1/extra'],
      ['POST', '/api/v1/connections/c1/oauth/revoke'],
      ['POST', '/api/v1/approvals/a1/decision'],
      ['POST', '/api/v1/policies'],
      ['PUT', '/api/v1/permissions'],
      ['PUT', '/api/v1/permissions/overrides'],
      ['POST', '/api/v1/permissions'],
      ['PATCH', '/api/v1/profiles'],
      ['DELETE', '/api/v1/profiles/p1'],
      ['POST', '/api/v1/skills/library/p/s/remove'],
      ['POST', '/api/v1/artifacts'],
      ['POST', '/api/v1/artifacts/a1/finalize'],
      ['DELETE', '/api/v1/artifacts/a1'],
      ['POST', '/api/v1/observability/shares/s1'],
      ['POST', '/api/v1/connections/c1/release'],
      ['POST', '/api/v1/ema/orgs'],
      ['POST', '/api/v1/observability/incidents/i1/reopen'],
      // Asking for access is an agent's move, and a device's own calls are the device's.
      ['POST', '/api/v1/subscriptions/intents'],
      ['POST', '/api/v1/subscriptions/refresh'],
      ['POST', '/api/v1/subscriptions/sa_1/disconnect'],
      ['POST', '/api/v1/subscriptions/devices/pairings'],
      ['DELETE', '/api/v1/subscriptions/devices/grants/sd_1'],
      ['POST', '/api/v1/subscriptions/devices/grants/sd_1/snapshots'],
      ['DELETE', '/api/v1/subscriptions/owner/accounts/sa_1'],
      ['POST', '/api/v1/subscriptions/owner/accounts/sa_1/delete/extra'],
      // Starting a run is an agent's move; the console only decides on it.
      ['POST', '/api/v1/swarm/runs'],
      ['POST', '/api/v1/swarm/quotes'],
      ['POST', '/api/v1/swarm/clients/revoke'],
      ['POST', '/api/v1/swarm/controls/stop/extra'],
      ['POST', '/api/v1/swarm/limits'],
      ['PUT', '/api/v1/swarm/limits'],
      // A rule is made and then only paused, resumed or ended, never edited.
      ['PATCH', '/api/v1/swarm/triggers/swt_1'],
      ['DELETE', '/api/v1/swarm/triggers/swt_1'],
      ['POST', '/api/v1/swarm/triggers/swt_1/delete'],
    ];
    for (const [method, path] of refused) expect(consoleChange(method, path), `${method} ${path}`).toBeUndefined();
    expect(consoleAllow('/api/v1/connections/c1')).toBe('PATCH, DELETE');
    expect(consoleAllow('/api/v1/connections')).toBe('POST');
    expect(consoleAllow('/api/v1/policies')).toBe('GET, HEAD');
  });

  it('forwards draft consent only when the person connects GitHub', () => {
    const connect = consoleChange('POST', '/api/v1/swarm/github/connect')?.fields;
    const consent = JSON.stringify({ updatesDraft: true, reviewFeedback: true });
    expect(bodyFieldsAllowed(consent, connect)).toBe(true);
    expect(bodyFieldsAllowed(JSON.stringify({ forcePush: true }), connect)).toBe(false);
    for (const route of ['github/disconnect', 'github/complete', 'triggers', 'triggers/swt_1/resume']) {
      expect(bodyFieldsAllowed(consent, consoleChange('POST', `/api/v1/swarm/${route}`)?.fields)).toBe(false);
    }
  });

  it('replays a trigger rule with only the fields its form sends', () => {
    const { fields } = consoleChange('POST', '/api/v1/swarm/triggers') ?? {};
    const sent = {
      repository: 'acme/shop',
      triggers: ['labeled'],
      actors: [],
      perRunMicros: 1,
      perDayMicros: 1,
      perMonthMicros: 2,
      expiresInDays: 30,
      activate: false,
      updatesDraft: true,
    };
    expect(fields).toEqual(Object.keys(sent));
    expect(bodyFieldsAllowed(JSON.stringify(sent), fields)).toBe(true);
    expect(bodyFieldsAllowed(JSON.stringify({ ...sent, assignee: 'somebody' }), fields)).toBe(false);
    expect(consoleChange('POST', '/api/v1/swarm/triggers/swt_1/revoke')?.fields).toEqual([]);
  });

  it('sends only the body fields a change allows, so a page script cannot widen it', async () => {
    const h = await harness();
    const manage = await h.token(MANAGE, 'user-1', 'ak-cli');
    expect((await h.addConnection(manage)).status).toBe(201);
    const id = (await h.api('GET', '/connections', manage)).json.items[0].id as string;
    const { cookie, csrf } = await signIn(h, manage);
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    for (const body of [
      { enabled: true, trustAnnotations: true },
      { autoApproveContent: true },
      { appsFederation: true },
      { appsFederation: 'false' },
    ]) {
      const res = await req(h, 'PATCH', `/console/api/v1/connections/${id}`, { headers, body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('field_not_allowed');
    }
    const unchanged = await h.api('GET', `/connections/${id}`, manage);
    expect(unchanged.json.connection).toMatchObject({ trustAnnotations: false, autoApproveContent: false });
    // The credential forms name the host they showed: the proxy passes it on, the route decides.
    const credential = { type: 'api_key', headers: { Authorization: 'placeholder' } };
    for (const [method, path, body] of [
      ['PATCH', '/connections/gone', { credential, baseUrl: 'https://a.test' }],
      ['PUT', '/connections/gone/environments/gone/credential', { credential, baseUrl: 'https://a.test' }],
      ['POST', '/api-credential-requests/gone/fulfill', { credential, baseUrl: 'https://a.test' }],
      ['POST', '/api-credential-requests/gone/fulfill', { vaultReference: {}, baseUrl: 'https://a.test' }],
    ] as const) {
      const res = await req(h, method, `/console/api/v1${path}`, { headers, body: JSON.stringify(body) });
      expect([path, res.status]).toEqual([path, 404]);
    }
    const updates = await auditRows(h, 'gateway.connection.update');
    expect(updates.filter((row) => row.target === id)).toEqual([]);
    // Turning MCP Apps views off only narrows what the server may do, so the console can.
    const off = await req(h, 'PATCH', `/console/api/v1/connections/${id}`, {
      headers,
      body: JSON.stringify({ appsFederation: false }),
    });
    expect(off.status).toBe(200);

    const disable = await req(h, 'PATCH', `/console/api/v1/connections/${id}`, {
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disable.status).toBe(200);
    expect(((await disable.json()) as { connection: { enabled: boolean } }).connection.enabled).toBe(false);
    const changes = (await auditRows(h, 'gateway.connection.update')).filter((row) => row.target === id);
    expect(changes.map((row) => row.outcome)).toEqual(['success', 'success']);

    const widened = await req(h, 'POST', '/console/api/v1/profiles', {
      headers,
      body: JSON.stringify({ name: 'default', tools: [] }),
    });
    expect(widened.status).toBe(403);
    const pinned = await req(h, 'POST', '/console/api/v1/profiles', {
      headers,
      body: JSON.stringify({ name: 'default', mode: 'direct' }),
    });
    expect(pinned.status).toBe(201);
    // The owner's first profile is the default without the page asking for it.
    expect(((await pinned.json()) as { profile: { isDefault: boolean } }).profile.isDefault).toBe(true);
  });

  it('never lets a page replace a restricted default profile with an unrestricted one', async () => {
    const h = await createGatewayHarness(ON, {}, { consoleAssets: ASSETS });
    const manage = await h.token(MANAGE, 'user-1', 'ak-cli');
    const stored = await h.api('POST', '/profiles', manage, { name: 'narrow', tools: [], isDefault: true });
    expect(stored.status).toBe(201);
    const { cookie, csrf } = await signIn(h, manage);
    const create = (body: unknown) =>
      req(h, 'POST', '/console/api/v1/profiles', {
        headers: { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect((await create({ name: 'wide', isDefault: true })).status).toBe(403);
    const added = await create({ name: 'wide' });
    expect(added.status).toBe(201);
    expect(((await added.json()) as { profile: { isDefault: boolean } }).profile.isDefault).toBe(false);
    const { items } = (await h.api('GET', '/profiles', manage)).json as {
      items: { name: string; isDefault: boolean; tools: string[] | null }[];
    };
    expect(items.filter((item) => item.isDefault).map((item) => [item.name, item.tools])).toEqual([['narrow', []]]);
  });

  it('lets a page tighten the permission mode and never loosen it', async () => {
    const h = await createGatewayHarness({ ...ON, PERMISSION_PRESET: '' }, {}, { consoleAssets: ASSETS });
    const manage = await h.token(MANAGE, 'user-1', 'ak-cli');
    const { cookie, csrf } = await signIn(h, manage);
    const send = (method: string, path: string, body: unknown, token = csrf) =>
      req(h, method, `/console/api/v1${path}`, {
        headers: { cookie, origin: ORIGIN, 'x-console-csrf': token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const mode = async () => (await h.api('GET', '/permissions', manage)).json.mode;
    expect((await send('POST', '/permissions/tighten', { mode: 'default' }, 'wrong')).status).toBe(403);
    expect(await mode()).toBe('allow_all');
    expect((await send('POST', '/permissions/tighten', { mode: 'default' })).status).toBe(200);
    expect(await mode()).toBe('default');
    expect((await send('PUT', '/permissions', { mode: 'allow_all' })).status).toBe(405);
    expect((await send('PUT', '/permissions/overrides', { connectionId: 'c', mode: 'auto' })).status).toBe(405);
    expect((await send('POST', '/permissions/tighten', { mode: 'allow_all' })).status).toBe(400);
    expect(await mode()).toBe('default');
  });

  it('replays the subscription decision surface with only its body fields, a DELETE included', async () => {
    const sub = await createGatewayHarness({ ...ON, ...SUBSCRIPTIONS_ON }, {}, { consoleAssets: ASSETS });
    const token = await sub.token('subscriptions:manage mcp:manage', 'user-1', CONSOLE_CLIENT_ID);
    const { cookie, csrf } = await signIn(sub, token);
    expect(csrf).not.toBe('');
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const usage = await req(sub, 'GET', '/console/api/v1/subscriptions/owner/usage', { headers });
    expect(usage.status).toBe(200);
    const widened = await req(sub, 'POST', '/console/api/v1/subscriptions/owner/intents/si_1/decision', {
      headers,
      body: JSON.stringify({ approve: true, access: ['read', 'refresh'] }),
    });
    expect(widened.status).toBe(403);
    expect(((await widened.json()) as { error: string }).error).toBe('field_not_allowed');
    const missing = await req(
      sub,
      'DELETE',
      '/console/api/v1/subscriptions/devices/pairings/sd_aaaaaaaaaaaaaaaaaaaaaa',
      {
        headers,
      },
    );
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe('not_found');
  });

  it('offers trigger rules to the console only while the feature is on', async () => {
    const github = {
      ...SWARM_ON,
      SWARM_GITHUB_ENABLED: 'true',
      SWARM_GITHUB_WEBHOOK_SECRET: 'synthetic-webhook-secret-of-32-bytes',
      CONSOLE_OAUTH_CLIENT_ID: CONSOLE_CLIENT_ID,
    };
    const { runtime } = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }] });
    for (const on of [true, false]) {
      const h = await createGatewayHarness(
        { ...ON, ...github, SWARM_GITHUB_TRIGGERS_ENABLED: String(on) },
        {},
        { consoleAssets: ASSETS, extraModules: [createSwarmModule({ runtime })] },
      );
      const { json } = await signIn(h, await h.token('mcp:manage swarm:manage', 'user-1', CONSOLE_CLIENT_ID));
      expect((json.session as Record<string, unknown>).swarmGitHubTriggers).toBe(on ? true : undefined);
    }
  });

  it('takes a Swarm run from the request to the stop through the console alone', async () => {
    const { runtime } = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }] });
    const h = await createGatewayHarness(
      { ...ON, ...SWARM_ON, CONSOLE_OAUTH_CLIENT_ID: CONSOLE_CLIENT_ID },
      {},
      { consoleAssets: ASSETS, extraModules: [createSwarmModule({ runtime })] },
    );
    const agent = await h.token('swarm:read swarm:run');
    const work = { idempotencyKey: 'key-1', goal: 'Compare three sources' };
    const { cookie, csrf } = await signIn(
      h,
      await h.token('mcp:manage swarm:read swarm:manage', 'user-1', CONSOLE_CLIENT_ID),
    );
    // The console lists Swarm by this status: the owner scope is never advertised.
    const { modules } = (await h.api('GET', '/capabilities', agent)).json;
    expect(modules).toContainEqual(expect.objectContaining({ id: 'swarm', enabled: true }));
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const get = async (path: string) =>
      (await req(h, 'GET', `/console/api/v1/swarm${path}`, { headers })).json() as Promise<Record<string, unknown>>;
    const post = async (path: string, body: unknown = {}) => {
      const res = await req(h, 'POST', `/console/api/v1/swarm${path}`, { headers, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    // So little for the day that every start asks first.
    expect((await post('/limits/lower', { perDayMicros: 1_000_000 })).json).toMatchObject({ workingRuns: [] });
    expect((await h.api('POST', '/swarm/runs', agent, work)).json.status).toBe('approval_required');
    const [asked] = (await get('/approvals')).approvals as { approvalId: string }[];
    const decision = `/approvals/${asked?.approvalId}/decision`;
    expect((await post(decision, { decision: 'approved', capMicros: 1 })).json.error).toBe('field_not_allowed');
    expect((await post(decision, { decision: 'approved' })).json).toMatchObject({ state: 'approved' });

    const { runId } = (await h.api('POST', '/swarm/runs', agent, work)).json.run;
    expect((await get('/runs')).runs).toHaveLength(1);
    expect((await post('/channels', { action: 'read', runId })).json).toEqual({ channels: [] });
    expect((await post('/channels', { action: 'send', runId, from: runId })).json.error).toBe('field_not_allowed');
    const later = (await get(`/runs/${runId}/events?after=1`)).events as { seq: number }[];
    expect(later.every(({ seq }) => seq > 1)).toBe(true);
    expect((await post(`/runs/${runId}/commands`, { action: 'pause' })).json).toMatchObject({ pausedByOwner: true });
    expect((await post(`/runs/${runId}/commands`, { action: 'steer', text: 'x', owner: 'y' })).json.error).toBe(
      'field_not_allowed',
    );
    expect((await post('/limits/lower', { perDayMicros: 500_000 })).json).toMatchObject({
      perDayMicros: 500_000,
      workingRuns: [{ runId }],
    });
    expect((await post('/limits/lower', { perDayMicros: 6_000_000 })).json.error).toBe('limit_not_lowered');
    expect((await post('/limits/lower', { perDayMicros: 400_000, owner: 'x' })).json.error).toBe('field_not_allowed');
    // The limit of a month and that of one app pass too.
    expect((await post('/limits/lower', { perMonthMicros: 9_000_000 })).json).toMatchObject({
      perMonthMicros: 9_000_000,
    });
    expect((await post('/limits/lower', { perMonthMicros: 8_000_000, clientId: 'some-app' })).json).toMatchObject({
      apps: [{ clientId: 'some-app', perMonthMicros: 8_000_000 }],
    });
    const project = { projectRepositoryIds: [7001, 7002], perDayMicros: 9_000_000 };
    expect((await post('/limits/lower', project)).json).toMatchObject({ projects: [project] });
    expect((await post('/limits/lower', { ...project, repositoryId: 7001 })).status).toBe(400);
    expect((await h.api('POST', '/swarm/limits/lower', agent, project)).status).toBe(403);
    const repoLimit = { repositoryId: 7001, perDayMicros: 8_000_000 };
    expect((await post('/limits/lower', repoLimit)).json).toMatchObject({ repositories: [repoLimit] });
    expect((await post('/limits/lower', { ...repoLimit, clientId: 'some-app' })).status).toBe(400);
    expect((await post('/limits/lower', { ...repoLimit, repositoryId: 0 })).status).toBe(400);
    expect((await h.api('POST', '/swarm/limits/lower', agent, repoLimit)).status).toBe(403);
    // Raising has no way through the console, whatever its page sends.
    const raise = await req(h, 'PUT', '/console/api/v1/swarm/limits', {
      headers,
      body: JSON.stringify({ perRunMicros: null, perDayMicros: null, version: 4 }),
    });
    expect(raise.status).toBe(405);
    expect(await get('/limits')).toMatchObject({ perRunMicros: null, perDayMicros: 500_000 });
    const [{ clientId }] = (await get('/runs')).runs as [{ clientId: string }];
    expect((await post(`/clients/${encodeURIComponent(clientId)}/revoke`)).json).toEqual({ runs: 1 });
    expect((await h.api('POST', '/swarm/runs', agent, { ...work, idempotencyKey: 'key-2' })).json.error).toBe(
      'app_stopped',
    );
    expect((await get('/controls')).stoppedApps).toMatchObject([{ clientId }]);
    expect((await post(`/clients/${encodeURIComponent(clientId)}/allow`)).json).toMatchObject({ stoppedApps: [] });
    expect((await post('/controls/stop')).status).toBe(200);
    expect((await post('/controls/resume')).json).toEqual({ stoppedAt: null, stoppedApps: [] });
  });

  it('has no Swarm behind the console while the module is off', async () => {
    const h = await harness();
    const token = await h.token(MANAGE);
    const { cookie } = await signIn(h, token);
    expect((await req(h, 'GET', '/console/api/v1/swarm/runs', { headers: { cookie } })).status).toBe(404);
    const capabilities = (await h.api('GET', '/capabilities', token)).json;
    expect(capabilities.modules).not.toContainEqual(expect.objectContaining({ id: 'swarm', enabled: true }));
  });

  it('lets the route refuse a body that is not a JSON object', () => {
    expect(bodyFieldsAllowed('not json', ['enabled'])).toBe(true);
    expect(bodyFieldsAllowed('[1]', ['enabled'])).toBe(true);
    expect(bodyFieldsAllowed('{"enabled":true}', ['enabled'])).toBe(true);
    expect(bodyFieldsAllowed('{"__proto__":{}}', ['enabled'])).toBe(false);
    expect(bodyFieldsAllowed('{"anything":1}', undefined)).toBe(true);
  });

  it('replays Attention Inbox changes, which the observability gate still checks', async () => {
    const h = await harness();
    const manage = await h.token(`${MANAGE} ${READ}`, 'user-1', 'ak-cli');
    const { cookie, csrf } = await signIn(h, manage);
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const rule = await req(h, 'PATCH', '/console/api/v1/observability/attention/rules/approval_waiting', {
      headers,
      body: JSON.stringify({ threshold: 15 }),
    });
    expect(rule.status).toBe(200);
    expect(((await rule.json()) as { rule: { threshold: number } }).rule.threshold).toBe(15);
    const missing = await req(
      h,
      'POST',
      '/console/api/v1/observability/incidents/00000000-0000-4000-8000-000000000000/acknowledge',
      { headers, body: '{}' },
    );
    expect(missing.status).toBe(404);

    // A read-only session reaches the change, and the gate refuses it for want of mcp:manage.
    const reader = await signIn(h, await h.token(READ, 'user-1', 'ak-cli'));
    const denied = await req(h, 'PATCH', '/console/api/v1/observability/attention/rules/approval_waiting', {
      headers: { ...headers, cookie: reader.cookie, 'x-console-csrf': reader.csrf },
      body: JSON.stringify({ threshold: 20 }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toBe('insufficient_scope');
  });

  it('replays an artifact download only for a diagnostics artifact', async () => {
    const h = await createGatewayHarness(
      { ...ON, ARTIFACTS_ENABLED: 'true' },
      {},
      { consoleAssets: ASSETS, artifactStorage: r2Fixture().storage },
    );
    const token = await h.token(`${MANAGE} ${READ}`, 'user-1', 'ak-cli');
    const created = await h.api('POST', '/artifacts', token, {
      filename: 'notes.txt',
      mimeType: 'text/plain',
      size: 3,
    });
    expect(created.status).toBe(201);
    const id = created.json.artifact.id as string;
    const { cookie, csrf } = await signIn(h, token);
    const headers = { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' };
    const download = (artifact: string) =>
      req(h, 'POST', `/console/api/v1/artifacts/${artifact}/download`, { headers, body: '{}' });

    const upload = await download(id);
    expect(upload.status).toBe(403);
    expectSecurityHeaders(upload, 'no-store');
    expect(((await upload.json()) as { error: string }).error).toBe('artifact_not_allowed');
    // The API's own answer to the read comes back for an artifact the session cannot see.
    const missing = await download('nope');
    expect(missing.status).toBe(404);

    await h.db.prepare("UPDATE artifacts SET origin = 'diagnostics' WHERE id = ?").bind(id).run();
    const diagnostics = await download(id);
    // Replayed: the route itself answers, here because nothing was uploaded yet.
    expect(diagnostics.status).toBe(409);
    expect(((await diagnostics.json()) as { error: string }).error).toMatch(/^artifact_not_/);
  });

  it('never reaches outside /api/v1', async () => {
    const h = await harness();
    const { cookie } = await signIn(h, await h.token(MANAGE));
    // Dot segments, encoded or not, are resolved by the URL parser before routing, so they never
    // reach the proxy; encoded slashes stay inside the /api/v1 path and match no route.
    for (const path of ['/console/api/v2/connections', '/console/api/v1/..%2f..%2fmcp', '/console/api/v1/']) {
      const res = await req(h, 'GET', path, { headers: { cookie } });
      expect(res.status, path).toBe(404);
    }
  });

  it('ends the browser session once the token no longer verifies', async () => {
    let now = Math.floor(Date.now() / 1000);
    const h = await harness({ consoleNow: () => now });
    // The session cap is pinned by the test clock, the token's own expiry by the real one.
    const token = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '10s' });
    now -= 60;
    const { cookie, res } = await signIn(h, token);
    expect(res.status).toBe(201);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      const after = await req(h, 'GET', '/console/api/v1/connections', { headers: { cookie } });
      expect(after.status).toBe(401);
      expect(after.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('console database setup', () => {
  it('forwards a definition larger than the default body cap', async () => {
    const databaseRuntime = {
      engines: [],
      inspect: async () => [],
      create: () => {
        throw new Error('unused');
      },
    };
    const h = await harness({}, { databaseRuntime });
    const { cookie, csrf } = await signIn(h, await h.token(MANAGE, 'user-1', CONSOLE_CLIENT_ID));
    const send = (path: string) =>
      req(h, 'POST', `/console${path}`, {
        headers: { cookie, origin: ORIGIN, 'x-console-csrf': csrf, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(100_000) }),
      });
    // The route refuses the definition itself; the proxy no longer refuses its size.
    expect((await send('/api/v1/databases')).status).toBe(400);
    expect((await send('/api/v1/databases/inspect')).status).toBe(413);
  });
});
