import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ArtifactStorage } from '../../src/artifacts/storage.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { parseConfig } from '../../src/config.js';
import { EMA_EXTENSION_ID, ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT } from '../../src/enterprise/ema-model.js';
import { enterpriseScopedContext } from '../../src/enterprise/ema-scope.js';
import { RUN_STEP_QUERIES } from '../../src/modules/gateway/background-runs.js';
import { REFRESH_COOLDOWN_MS } from '../../src/modules/gateway/catalog-refresh-jobs.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { POLICY_SUMMARY_URI, readFirstParty } from '../../src/modules/gateway/first-party-resources.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../../src/protocol/eras.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { r2Fixture } from '../artifacts/artifact-fixtures.js';
import { RESOURCE, rpc } from '../helpers.js';
import { losingDatabase } from './background-harness.js';
import {
  auditRows,
  countingDatabase,
  countRows,
  createGatewayHarness,
  KEYRING,
  payload,
  stubResolver,
} from './gateway-harness.js';

/**
 * Enterprise-Managed Authorization end to end, against fake enterprise IdPs whose keys are generated
 * per test: organization setup, explicit linking, the ID-JAG token exchange with each refusal, the
 * enterprise principal's narrowed reach, and every revocation path.
 */

const EMA_ISSUER = 'https://gw.test/ema';
const TOKEN_URL = 'https://gw.test/api/v1/ema/token';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OTHER_URL = 'https://other.test/mcp';

type Alg = 'RS256' | 'ES256' | 'PS256';

/** A fake enterprise IdP: an issuer with a published key set it can rotate, minting ID-JAGs. */

/** A consent echo that matches no policy, for requests refused before consent is compared. */
const NO_CONSENT = { scopes: [], servers: [], profile: null };

/** Preview a link code as the person would, then confirm it echoing exactly what the preview showed. */
async function confirmLink(h: Awaited<ReturnType<typeof createGatewayHarness>>, token: string, code: string) {
  const preview = await h.api('POST', '/ema/links/preview', token, { code });
  const { organization: _organization, role: _role, ...consent } = preview.json.consent ?? NO_CONSENT;
  return h.api('POST', '/ema/links/confirm', token, { code, consent });
}

async function createIdp(issuer: string, alg: Alg) {
  let generation = 0;
  let current: { kid: string; privateKey: CryptoKey; jwk: JWK };
  const rotate = async () => {
    generation += 1;
    const { publicKey, privateKey } = await generateKeyPair(alg);
    const kid = `${new URL(issuer).hostname}-key-${generation}`;
    current = { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' } };
  };
  await rotate();
  let jti = 0;
  return {
    issuer,
    jwksUrl: `${issuer}/jwks`,
    fetches: 0,
    jwks: () => ({ keys: [current.jwk] }),
    rotate,
    /** An ID-JAG for `sub`; `claims` override the defaults (an `undefined` value removes the claim). */
    async sign(
      sub: string,
      clientId: string,
      claims: JWTPayload = {},
      header: { typ?: string; key?: CryptoKey; alg?: string } = {},
    ) {
      const now = Math.floor(Date.now() / 1000);
      jti += 1;
      const body: JWTPayload = {
        iss: issuer,
        sub,
        aud: EMA_ISSUER,
        client_id: clientId,
        jti: `${new URL(issuer).hostname}-jti-${jti}-${crypto.randomUUID()}`,
        iat: now,
        exp: now + 300,
        resource: RESOURCE,
        scope: AGENT,
        ...claims,
      };
      for (const [key, value] of Object.entries(body)) if (value === undefined) delete body[key];
      return new SignJWT(body)
        .setProtectedHeader({ alg: header.alg ?? alg, typ: header.typ ?? 'oauth-id-jag+jwt', kid: current.kid })
        .sign(header.key ?? current.privateKey);
    },
    get privateKey() {
      return current.privateKey;
    },
  };
}

type Idp = Awaited<ReturnType<typeof createIdp>>;

interface Setup {
  /**
   * Supplies the deployment's entitlement hook, entitling exactly these AgentKit users; without it
   * the gateway uses its default, the organization registry.
   */
  entitled?: Set<string>;
  env?: Record<string, string>;
  /**
   * Runs inside the deployment's entitlement hook (which then entitles everyone), after the token
   * endpoint read the issuer, client, link and policy and before it issues the grant.
   */
  duringEntitlement?: () => Promise<void>;
  /** Runs each time the gateway fetches a fake IdP's key set, while the ID-JAG is being verified. */
  duringJwksFetch?: () => Promise<void>;
  /** Artifact storage, for a gateway that serves artifacts (with ARTIFACTS_ENABLED in `env`). */
  storage?: ArtifactStorage;
  /** Runs before an outbound `tools/call` reaches the fake upstream, with the called tool's name. */
  duringToolCall?: (tool: string) => Promise<void>;
  wrapDb?: (db: SqlDatabase) => SqlDatabase;
  /** Options of the gateway module. */
  options?: Parameters<typeof createGatewayHarness>[1];
}

/**
 * Stops the date at the start of the current minute until the test ends. A repeated denial is recorded
 * once per epoch-aligned minute, so a test that counts them calls this first. The harness clock still
 * moves 1 ms per read, which keeps a whole test inside the minute only from its start.
 */
function stopDateAtMinuteStart() {
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/**
 * A gateway with EMA on, two fake IdPs reachable through the outbound fetch, and a movable clock that
 * never answers the same millisecond twice, as two requests a real client makes one after the other
 * never share one.
 */
async function emaHarness(setup: Setup = {}) {
  const idps = {
    a: await createIdp('https://idp-a.test', 'RS256'),
    b: await createIdp('https://idp-b.test', 'ES256'),
    c: await createIdp('https://idp-c.test', 'PS256'),
  };
  const { entitled, duringEntitlement, duringJwksFetch } = setup;
  /** Every call the supplied hook received. */
  const hookCalls: { subject: string; organizationId: string }[] = [];
  const clock = { offset: 0, last: 0 };
  const hook =
    entitled || duringEntitlement
      ? async (subject: string, request: { organizationId: string }) => {
          hookCalls.push({ subject, organizationId: request.organizationId });
          if (duringEntitlement) await duringEntitlement();
          return entitled ? entitled.has(subject) : true;
        }
      : undefined;
  const h = await createGatewayHarness(
    { EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'admin-a,admin-b', ...setup.env },
    {
      now: () => {
        clock.last = Math.max(Date.now() + clock.offset, clock.last + 1);
        return clock.last;
      },
      ...(hook ? { enterprise: { checkEntitlement: hook } } : {}),
      ...setup.options,
    },
    {
      ...(setup.storage ? { artifactStorage: setup.storage } : {}),
      ...(setup.wrapDb ? { wrapDb: setup.wrapDb } : {}),
      intercept: async (request) => {
        const idp = Object.values(idps).find((candidate) => request.url === candidate.jwksUrl);
        if (!idp) {
          if (setup.duringToolCall && request.method === 'POST') {
            const name = /"method":"tools\/call".*?"name":"([^"]+)"/.exec(await request.clone().text())?.[1];
            if (name) await setup.duringToolCall(name);
          }
          return undefined;
        }
        idp.fetches += 1;
        if (duringJwksFetch) await duringJwksFetch();
        return Response.json(idp.jwks());
      },
    },
  );
  return { h, idps, entitled, hookCalls, clock };
}

type EmaHarness = Awaited<ReturnType<typeof emaHarness>>;

interface Org {
  orgId: string;
  issuerId: string;
  client: { id: string; secret: string };
  rowId: string;
  linkId: string;
}

/**
 * One organization end to end: trust `idp`, register a client, define the `engineer` role reaching
 * the fake upstream's origin, and link `enterpriseSubject` to `user`, who confirms the code.
 */
async function setUpOrg(
  { h }: EmaHarness,
  idp: Idp,
  options: {
    admin: string;
    name: string;
    clientId: string;
    enterpriseSubject: string;
    user: string;
    tenant?: string;
    algorithms?: string[];
    scopes?: string[];
  },
): Promise<Org> {
  const admin = await h.token(MANAGE, options.admin, 'console');
  const org = await h.api('POST', '/ema/orgs', admin, { name: options.name });
  expect(org.status).toBe(201);
  const orgId = org.json.org.id as string;
  const issuer = await h.api('POST', `/ema/orgs/${orgId}/issuers`, admin, {
    issuer: idp.issuer,
    jwksUrl: idp.jwksUrl,
    ...(options.tenant ? { tenant: options.tenant } : {}),
    ...(options.algorithms ? { algorithms: options.algorithms } : {}),
  });
  expect(issuer.status).toBe(201);
  const client = await h.api('POST', `/ema/orgs/${orgId}/clients`, admin, { clientId: options.clientId });
  expect(client.status).toBe(201);
  const policy = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, {
    role: 'engineer',
    scopes: options.scopes ?? ['mcp:discover', 'mcp:invoke'],
    servers: ['https://upstream.test'],
  });
  expect(policy.status).toBe(201);
  const link = await h.api('POST', `/ema/orgs/${orgId}/links`, admin, {
    issuerId: issuer.json.issuer.id,
    enterpriseSubject: options.enterpriseSubject,
    role: 'engineer',
  });
  expect(link.status).toBe(201);
  expect(link.json.link.status).toBe('pending');
  const confirmed = await confirmLink(h, await h.token(MANAGE, options.user, 'console'), link.json.linkCode);
  expect(confirmed.status).toBe(200);
  expect(confirmed.json.link).toMatchObject({ status: 'active', agentkitSubject: options.user });
  // The person consented to exactly what the role offered when they confirmed.
  expect(confirmed.json.consent).toEqual({
    organization: { id: orgId, name: options.name },
    role: 'engineer',
    scopes: options.scopes ?? ['mcp:discover', 'mcp:invoke'],
    servers: ['https://upstream.test'],
    profile: null,
  });
  expect(confirmed.json.link.consent).toEqual({
    scopes: options.scopes ?? ['mcp:discover', 'mcp:invoke'],
    servers: ['https://upstream.test'],
    profile: null,
  });
  return {
    orgId,
    issuerId: issuer.json.issuer.id,
    client: { id: options.clientId, secret: client.json.clientSecret },
    rowId: client.json.client.id,
    linkId: link.json.link.id,
  };
}

/** POST an RFC 7523 token request; `basic` authenticates with HTTP Basic, else in the body. */
async function exchange(
  { h }: EmaHarness,
  assertion: string,
  client: { id: string; secret: string },
  extra: Record<string, string> = {},
  method: 'basic' | 'post' = 'basic',
) {
  const form = new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion, client_id: client.id, ...extra });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (method === 'basic') {
    headers.authorization = `Basic ${btoa(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`)}`;
  } else {
    form.set('client_secret', client.secret);
  }
  const res = await h.fetchApp(TOKEN_URL, { method: 'POST', headers, body: form.toString() });
  return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
}

/** A user's two connections: the approved origin and one the organization never approved. */
async function addConnections({ h }: EmaHarness, user: string) {
  const owner = await h.token(MANAGE, user, 'console');
  expect((await h.addConnection(owner, 'upstream')).status).toBe(201);
  expect((await h.addConnection(owner, 'other', OTHER_URL)).status).toBe(201);
}

async function serverNames(h: EmaHarness['h'], bearer: string): Promise<string[]> {
  const client = await h.mcp(bearer);
  const result = payload(await client.callTool({ name: 'mcp_list_servers', arguments: {} }));
  return (result.servers as { name: string }[]).map((server) => server.name).sort();
}

/** A token request answered with an access token. */
async function accessToken(t: EmaHarness, idp: Idp, org: Org, sub: string, claims: JWTPayload = {}) {
  const res = await exchange(t, await idp.sign(sub, org.client.id, claims), org.client);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.access_token as string;
}

async function denials(h: EmaHarness['h']) {
  return (await auditRows(h, 'ema.token.issue'))
    .filter((row) => row.outcome === 'denied')
    .map((row) => row.detail.reason);
}

describe('enterprise-managed authorization: disabled', () => {
  it('changes nothing while EMA_ENABLED is off', async () => {
    const h = await createGatewayHarness();
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.authorization_servers).toEqual(['https://as.test']);
    expect((await h.fetchApp('https://gw.test/.well-known/oauth-authorization-server/ema')).status).toBe(404);
    // The token path is an ordinary authenticated management route: unknown, behind the bearer gate.
    const token = await h.fetchApp(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent(JWT_BEARER_GRANT)}&assertion=x`,
    });
    const unknown = await h.fetchApp('https://gw.test/api/v1/no-such-route', { method: 'POST' });
    expect(token.status).toBe(unknown.status);
    expect((await h.api('GET', '/ema/orgs', await h.token(MANAGE, 'admin-a'))).status).toBe(404);
    const capabilities = (await h.api('GET', '/capabilities')).json;
    // The registry still lists the extension, as not served and not yet verified.
    expect(capabilities.extensions).toContainEqual(
      expect.objectContaining({ id: EMA_EXTENSION_ID, enabled: false, protocolVersions: [], verified: false }),
    );
    expect(capabilities.auth.enterpriseManaged).toBeNull();
    expect(capabilities.auth.authorizationServers).toEqual(['https://as.test']);
    // A bearer shaped like an EMA access token is verified as a JWT, and fails like any bad token.
    const shaped = `akema_${'A'.repeat(43)}`;
    expect((await h.api('GET', '/connections', shaped)).status).toBe(401);
    const client = await h.mcp(await h.token(AGENT));
    expect(client.getServerCapabilities()?.extensions?.[EMA_EXTENSION_ID]).toBeUndefined();
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ema_grants'")).toBe(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_orgs')).toBe(0);
  });
});

describe('enterprise-managed authorization: discovery', () => {
  it('advertises its authorization server, the grant profile and the unverified extension only when on, never in MCP capabilities', async () => {
    const { h } = await emaHarness();
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.authorization_servers).toEqual(['https://as.test', EMA_ISSUER]);
    const metadata = await (await h.fetchApp('https://gw.test/.well-known/oauth-authorization-server/ema')).json();
    expect(metadata).toMatchObject({
      issuer: EMA_ISSUER,
      token_endpoint: TOKEN_URL,
      grant_types_supported: [JWT_BEARER_GRANT],
      authorization_grant_profiles_supported: [ID_JAG_GRANT_PROFILE],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    });
    // The metadata never reveals which issuers are trusted.
    expect(JSON.stringify(metadata)).not.toContain('idp-');
    const capabilities = (await h.api('GET', '/capabilities')).json;
    // Served from the registry: an authorization extension, enabled by EMA_ENABLED, still unverified.
    expect(capabilities.extensions).toContainEqual(
      expect.objectContaining({
        id: EMA_EXTENSION_ID,
        enabled: true,
        compatibilityTools: [],
        stage: 'stable',
        negotiation: 'authorization',
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        upstream: 'not-forwarded',
        condition: expect.stringContaining('EMA_ENABLED'),
        verified: false,
      }),
    );
    expect(capabilities.auth.enterpriseManaged).toMatchObject({ issuer: EMA_ISSUER, verified: false });
    const gateway = capabilities.modules.find((module: { id: string }) => module.id === 'gateway');
    expect(gateway.enterprisePrincipals).toBe(true);
    // Negotiated in authorization metadata: the MCP capabilities never carry it.
    const client = await h.mcp(await h.token(AGENT));
    expect(client.getServerCapabilities()?.extensions?.[EMA_EXTENSION_ID]).toBeUndefined();
  });
});

describe('enterprise-managed authorization: token exchange and reach', () => {
  it('keeps functions of an organization client under review in Automatic mode: other clients reach more', async () => {
    const t = await emaHarness({
      env: { GATEWAY_FUNCTIONS_ENABLED: 'true', GATEWAY_CODE_MODE_ENABLED: 'true', PERMISSION_PRESET: 'automatic' },
    });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice@acme',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const own = await h.mcp(await h.token(AGENT, 'user-1'));
    const enterprise = await h.mcp(await accessToken(t, idps.a, org, 'alice@acme'));
    const say = (server: string) => ({
      name: 'say',
      description: 'Echo a text',
      source: `async function main(input, tools) {
        const r = await tools.call('${server}', 'echo', { text: 'hi' });
        return { ok: r.ok };
      }`,
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      tools: [{ server, tool: 'echo' }],
    });
    const run = async (client: typeof own, name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));

    expect(await run(own, 'mcp_propose_function', say('upstream'))).toMatchObject({ status: 'active', version: 1 });
    // `other` is a server the organization's role does not reach, and the person's own agent does.
    expect(await run(enterprise, 'mcp_propose_function', say('other'))).toMatchObject({ status: 'proposed' });
    expect((await run(enterprise, 'mcp_rollback_function', { name: 'say' })).error.code).toBe('review_mode');
    expect(await run(own, 'mcp_call_function', { name: 'say', input: {} })).toMatchObject({ version: 1 });
  });

  it('serves two organizations and users, each narrowed to its own approved servers, never forwarding the token', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const orgA = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice@acme',
      user: 'user-1',
    });
    const orgB = await setUpOrg(t, idps.b, {
      admin: 'admin-b',
      name: 'globex',
      clientId: 'globex-agent',
      enterpriseSubject: 'bob@globex',
      user: 'user-2',
    });
    await addConnections(t, 'user-1');
    await addConnections(t, 'user-2');

    const issued = await exchange(t, await idps.a.sign('alice@acme', orgA.client.id), orgA.client);
    expect(issued.status).toBe(200);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    expect(issued.json).toMatchObject({ token_type: 'Bearer', expires_in: 300, scope: AGENT });
    expect(issued.json).not.toHaveProperty('refresh_token');
    const alice = issued.json.access_token as string;
    expect(alice).toMatch(/^akema_[A-Za-z0-9_-]{43}$/);
    const bob = await accessToken(t, idps.b, orgB, 'bob@globex');

    // Each acts as its linked user, and sees only the connection whose origin the role approves.
    expect(await serverNames(h, alice)).toEqual(['upstream']);
    expect(await serverNames(h, bob)).toEqual(['upstream']);
    const own = await h.token(AGENT, 'user-1');
    expect(await serverNames(h, own)).toEqual(['other', 'upstream']);

    const agent = await h.mcp(alice);
    // Discovery reads the narrowed profile too: no tool of the unapproved connection is found.
    const search = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } }));
    expect(search.results.length).toBeGreaterThan(0);
    expect(new Set(search.results.map((hit: { server: string }) => hit.server))).toEqual(new Set(['upstream']));
    const listOther = payload(await agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'other' } }));
    expect(listOther.error.code).toBe('server_not_found');
    const info = payload(await agent.callTool({ name: 'server_info', arguments: {} }));
    expect(info.principal).toEqual({
      subject: 'user-1',
      clientId: 'acme-agent',
      kind: 'enterprise',
      scopes: AGENT.split(' '),
    });
    const echo = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
    });
    expect(echo.isError).not.toBe(true);
    const unapproved = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'other', tool: 'echo', arguments: {} } }),
    );
    expect(unapproved.error.code).toBe('server_not_found');
    // The upstream got the user's stored credential, never the enterprise access token.
    expect(h.upstream.requests.some((headers) => (headers.get('authorization') ?? '').includes('akema_'))).toBe(false);

    // Audited with the grant behind the call.
    const { results } = await h.db
      .prepare("SELECT subject, principal_kind, enterprise FROM audit_events WHERE action = 'gateway.tool.invoke'")
      .all<{ subject: string; principal_kind: string; enterprise: string | null }>();
    expect(
      results.some(
        (row) =>
          row.principal_kind === 'enterprise' &&
          row.enterprise?.startsWith(`org:${orgA.orgId}/link:${orgA.linkId}/grant:`),
      ),
    ).toBe(true);
    const issuances = (await auditRows(h, 'ema.token.issue')).filter((row) => row.outcome === 'success');
    expect(issuances).toHaveLength(2);
    expect(JSON.stringify(issuances)).not.toContain('akema_');

    // Admins see only their own organization.
    expect((await h.api('GET', `/ema/orgs/${orgA.orgId}`, await h.token(MANAGE, 'admin-b', 'console'))).status).toBe(
      404,
    );
    const grants = await h.api('GET', `/ema/orgs/${orgA.orgId}/grants`, await h.token(MANAGE, 'admin-a', 'console'));
    expect(grants.json.items).toHaveLength(1);
    expect(JSON.stringify(grants.json)).not.toMatch(/akema_|token_hash|tokenHash/);
  });

  it('accepts client_secret_post and refuses requests without client authentication', async () => {
    const t = await emaHarness();
    const org = await setUpOrg(t, t.idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const post = await exchange(t, await t.idps.a.sign('alice', org.client.id), org.client, {}, 'post');
    expect(post.status).toBe(200);
    const anonymous = await t.h.fetchApp(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: JWT_BEARER_GRANT,
        assertion: await t.idps.a.sign('alice', org.client.id),
      }).toString(),
    });
    expect(anonymous.status).toBe(401);
    expect((await anonymous.json()).error).toBe('invalid_client');
    const wrongGrant = await exchange(t, 'x', org.client, { grant_type: 'client_credentials' });
    expect(wrongGrant.json.error).toBe('unsupported_grant_type');
    const wrongSecret = await exchange(t, await t.idps.a.sign('alice', org.client.id), {
      id: org.client.id,
      secret: 'akemacs_wrong',
    });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.json.error).toBe('invalid_client');
    expect(wrongSecret.headers.get('www-authenticate')).toContain('Basic');
  });

  it('refuses an expired or replayed ID-JAG, and a revoked grant at its next request', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const now = Math.floor(Date.now() / 1000);
    const expired = await exchange(
      t,
      await idps.a.sign('alice', org.client.id, { iat: now - 400, exp: now - 100 }),
      org.client,
    );
    expect(expired.status).toBe(400);
    expect(expired.json).toEqual({
      error: 'invalid_grant',
      error_description:
        'The assertion is invalid, expired, replayed, not issued for this server, or not for an identity authorized here',
    });
    const tooLong = await exchange(t, await idps.a.sign('alice', org.client.id, { exp: now + 3600 }), org.client);
    expect(tooLong.json.error).toBe('invalid_grant');

    const assertion = await idps.a.sign('alice', org.client.id);
    expect((await exchange(t, assertion, org.client)).status).toBe(200);
    expect((await exchange(t, assertion, org.client)).json.error).toBe('invalid_grant');
    expect(await denials(h)).toEqual(expect.arrayContaining(['expired', 'lifetime_too_long', 'replayed']));

    const token = await accessToken(t, idps.a, org, 'alice');
    expect(await serverNames(h, token)).toEqual(['upstream']);
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const grants = (await h.api('GET', `/ema/orgs/${org.orgId}/grants`, admin)).json.items as { id: string }[];
    // Newest first: the grant behind `token`.
    const latest = grants[0]?.id as string;
    expect((await h.api('POST', `/ema/orgs/${org.orgId}/grants/${latest}/revoke`, admin)).json).toEqual({
      revoked: true,
    });
    expect((await h.api('POST', `/ema/orgs/${org.orgId}/grants/${latest}/revoke`, admin)).status).toBe(404);
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(
      401,
    );
    expect((await auditRows(h, 'ema.grant.revoke'))[0]?.detail).toEqual({ grant: latest });
  });

  it.each([
    ['its request', {}],
    ['the background', { callBackground: 'in-process', callBackgroundWaitMs: 1 } as const],
  ])('stops a workflow run in %s at its next step once its grant is revoked mid-run', async (_where, options) => {
    const revoke: { current: (() => Promise<void>) | null } = { current: null };
    const t = await emaHarness({
      env: { GATEWAY_WORKFLOWS_ENABLED: 'true' },
      options,
      duringToolCall: async (tool) => {
        const run = revoke.current;
        revoke.current = null;
        if (tool === 'echo' && run) await run();
      },
    });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const echo = (id: string) => ({ id, server: 'upstream', tool: 'echo', arguments: { text: id } });
    const saved = await h.api('POST', '/workflows', await h.token(MANAGE, 'user-1', 'console'), {
      name: 'two_reads',
      steps: [echo('first'), echo('second')],
    });
    expect(saved.status).toBe(201);
    const token = await accessToken(t, idps.a, org, 'alice');
    const client = await h.mcp(token);
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const grant = ((await h.api('GET', `/ema/orgs/${org.orgId}/grants`, admin)).json.items as { id: string }[])[0]
      ?.id as string;
    const run = async () => {
      const { runId, status } = payload(
        await client.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'two_reads' } }),
      );
      if ('callBackground' in options) expect(status).toBe('running');
      // The owner sees how it ends, also once the client's own token is refused.
      return vi.waitFor(async () => {
        const manager = await h.token(MANAGE, 'user-1', 'console');
        const { json } = await h.api('GET', `/workflows/${saved.json.workflow.id}/runs/${runId}`, manager);
        expect(json.run.status).not.toBe('running');
        return json;
      });
    };
    // Unrevoked, the run completes.
    const done = await run();
    expect(done.run.status).toBe('completed');

    revoke.current = async () => {
      expect((await h.api('POST', `/ema/orgs/${org.orgId}/grants/${grant}/revoke`, admin)).status).toBe(200);
    };
    const stopped = await run();
    expect(stopped.run).toMatchObject({ status: 'failed', errorCode: 'grant_revoked', failedStep: 'second' });
    expect(stopped.steps.map((step: { stepId: string; status: string }) => [step.stepId, step.status])).toEqual([
      ['first', 'completed'],
    ]);
    // The second step never reached the governed call path.
    const calls = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(calls).toHaveLength(3);
  });

  it('offers an organization client no way to save a workflow', async () => {
    const t = await emaHarness({ env: { GATEWAY_WORKFLOWS_ENABLED: 'true', GATEWAY_LIST_ALL_TOOLS: 'true' } });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const names = async (token: string) => (await (await h.mcp(token)).listTools()).tools.map((tool) => tool.name);
    expect(await names(await h.token(AGENT, 'user-1'))).toContain('mcp_save_workflow');
    const listed = await names(await accessToken(t, idps.a, org, 'alice'));
    expect(listed).toContain('mcp_run_workflow');
    expect(listed).not.toContain('mcp_save_workflow');
  });

  it("does not find a run of the person's own sign-in by its key, nor the other way round", async () => {
    const t = await emaHarness({
      env: { GATEWAY_WORKFLOWS_ENABLED: 'true' },
      options: { callBackground: 'in-process', callBackgroundWaitMs: 10_000 },
    });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const steps = [{ id: 'one', server: 'upstream', tool: 'echo', arguments: { text: 'one' } }];
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.api('POST', '/workflows', manager, { name: 'reads', steps })).status).toBe(201);
    const own = async (grant_id: string) => h.mcp(await h.token(AGENT, 'user-1', 'acme-agent', { grant_id }));
    const organization = async () => h.mcp(await accessToken(t, idps.a, org, 'alice'));
    const run = async (client: Awaited<ReturnType<typeof own>>, idempotencyKey: string) => {
      const args = { workflow: 'reads', idempotencyKey };
      const answer = payload(await client.callTool({ name: 'mcp_run_workflow', arguments: args }));
      expect(answer.status).toBe('completed');
      return answer.runId as string;
    };
    const mine = await run(await own('g1'), 'k');
    const theirs = await run(await organization(), 'k');
    expect(theirs).not.toBe(mine);
    // Each finds its own again after a new sign-in.
    expect(await run(await own('g2'), 'k')).toBe(mine);
    expect(await run(await organization(), 'k')).toBe(theirs);
    const first = await run(await organization(), 'other');
    expect(await run(await own('g1'), 'other')).not.toBe(first);
  });

  it.each([
    ['its request', {}],
    ['the background', { callBackground: 'in-process', callBackgroundWaitMs: 10_000 } as const],
  ])('resumes a run that waited for an approval in %s only from the sign-in it belongs to', async (_where, options) => {
    const t = await emaHarness({ env: { GATEWAY_WORKFLOWS_ENABLED: 'true' }, options });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const steps = [{ id: 'one', server: 'upstream', tool: 'fails', arguments: { text: 'one' } }];
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.api('POST', '/workflows', manager, { name: 'risky', steps })).status).toBe(201);
    const own = async (grant_id: string) => h.mcp(await h.token(AGENT, 'user-1', 'acme-agent', { grant_id }));
    const organization = async () => h.mcp(await accessToken(t, idps.a, org, 'alice'));
    type Client = Awaited<ReturnType<typeof own>>;
    const call = async (client: Client, args: Record<string, unknown>) =>
      payload(await client.callTool({ name: 'mcp_run_workflow', arguments: args }));
    for (const [mine, others] of [
      [own, organization],
      [organization, own],
    ] as const) {
      const run = await call(await mine('g1'), { workflow: 'risky' });
      expect(run.status).toBe('blocked');
      const resume = { runId: run.runId, approvalId: run.approvalId };
      // Starting again would repeat what its finished steps did, so that is not the first advice.
      expect((await call(await others('g1'), resume)).error).toMatchObject({
        code: 'run_not_found',
        remediation: expect.stringMatching(/^Resume it with the client and the sign-in that started it/),
      });
      // It still waits for its own, also after a new sign-in.
      expect(await call(await mine('g2'), resume)).toMatchObject({ runId: run.runId, status: 'blocked' });
    }
  });

  it('goes on with a background run once it can check the grant again', async () => {
    const lossy = losingDatabase();
    const sent: string[] = [];
    const t = await emaHarness({
      env: { GATEWAY_WORKFLOWS_ENABLED: 'true' },
      options: { callBackground: 'in-process', callBackgroundWaitMs: 10_000 },
      wrapDb: lossy.wrap,
      duringToolCall: async (tool) => {
        sent.push(tool);
        if (sent.length === 1) Object.assign(lossy.next, { sql: /AS live\s+FROM ema_grants/, early: true, times: 2 });
      },
    });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const echo = (id: string) => ({ id, server: 'upstream', tool: 'echo', arguments: { text: id } });
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const saved = await h.api('POST', '/workflows', manager, { name: 'reads', steps: [echo('first'), echo('second')] });
    expect(saved.status).toBe(201);
    const client = await h.mcp(await accessToken(t, idps.a, org, 'alice'));
    const run = await client.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'reads' } });
    expect(lossy.next.sql).toBeNull();
    expect(payload(run).status).toBe('completed');
    expect(sent).toHaveLength(2);
  });

  it('asks the database for no more than one step of a background run may', async () => {
    const counters: { calls: number }[] = [];
    const queries = () => counters.reduce((sum, { calls }) => sum + calls, 0);
    let begin: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (begin = resolve));
    const at: number[] = [];
    const t = await emaHarness({
      env: { GATEWAY_WORKFLOWS_ENABLED: 'true' },
      options: { callBackground: 'in-process', callBackgroundWaitMs: 1 },
      wrapDb: (db) => {
        const counting = countingDatabase(db);
        counters.push(counting.counter);
        return counting.db;
      },
      duringToolCall: async () => {
        await started;
        at.push(queries());
      },
    });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const echo = (id: string) => ({ id, server: 'upstream', tool: 'echo', arguments: { text: id } });
    const steps = [echo('first'), echo('second'), echo('third')];
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.api('POST', '/workflows', manager, { name: 'reads', steps })).status).toBe(201);
    const client = await h.mcp(await accessToken(t, idps.a, org, 'alice'));
    const run = await client.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'reads' } });
    expect(payload(run).status).toBe('running');
    // From here on only the run asks the database for anything.
    begin();
    await vi.waitFor(() => expect(at).toHaveLength(3));
    for (const step of [1, 2]) {
      const spent = (at[step] ?? 0) - (at[step - 1] ?? 0);
      expect(spent).toBeGreaterThan(5);
      expect(spent).toBeLessThanOrEqual(RUN_STEP_QUERIES);
    }
  });

  it('refuses issuer confusion and audience mismatch', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    // Signed by a key the trusted issuer never published, while naming that issuer.
    const attacker = await generateKeyPair('RS256');
    const forged = await exchange(
      t,
      await idps.a.sign('alice', org.client.id, {}, { key: attacker.privateKey }),
      org.client,
    );
    expect(forged.json.error).toBe('invalid_grant');
    // An issuer no organization trusts: refused before any lookup is written down.
    const unknown = await exchange(t, await idps.b.sign('alice', org.client.id), org.client);
    expect(unknown.json.error).toBe('invalid_grant');
    // Another audience, such as another gateway's EMA issuer or this gateway's resource.
    for (const aud of ['https://other-gateway.test/ema', RESOURCE, [EMA_ISSUER, 'https://x.test']]) {
      const res = await exchange(t, await idps.a.sign('alice', org.client.id, { aud }), org.client);
      expect(res.json.error, JSON.stringify(aud)).toBe('invalid_grant');
    }
    // A token of another type (an ID token) presented as an ID-JAG.
    const idToken = await exchange(t, await idps.a.sign('alice', org.client.id, {}, { typ: 'JWT' }), org.client);
    expect(idToken.json.error).toBe('invalid_grant');
    // A resource this gateway does not serve, in the assertion or the request.
    expect(
      (
        await exchange(
          t,
          await idps.a.sign('alice', org.client.id, { resource: 'https://elsewhere.test/mcp' }),
          org.client,
        )
      ).json.error,
    ).toBe('invalid_grant');
    expect(
      (
        await exchange(t, await idps.a.sign('alice', org.client.id), org.client, {
          resource: 'https://elsewhere.test/mcp',
        })
      ).json.error,
    ).toBe('invalid_target');
    // A sender-constrained assertion is refused rather than accepted unbound.
    expect(
      (await exchange(t, await idps.a.sign('alice', org.client.id, { cnf: { jkt: 'x' } }), org.client)).json.error,
    ).toBe('invalid_grant');
    expect(await denials(h)).toEqual(
      expect.arrayContaining([
        'bad_signature',
        'audience_mismatch',
        'resource_mismatch',
        'proof_of_possession_unsupported',
      ]),
    );
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_grants')).toBe(0);
  });

  it('refuses a cross-organization grant attempt', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const orgA = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const orgB = await setUpOrg(t, idps.b, {
      admin: 'admin-b',
      name: 'globex',
      clientId: 'globex-agent',
      enterpriseSubject: 'bob',
      user: 'user-2',
    });
    // Organization B's client presents organization A's assertion (as A's client or as itself): it
    // authenticates, but A's issuer is not one B trusts.
    const asA = await exchange(t, await idps.a.sign('alice', orgA.client.id), orgB.client);
    expect(asA.json.error).toBe('invalid_grant');
    const asB = await exchange(t, await idps.a.sign('alice', orgB.client.id), orgB.client);
    expect(asB.json.error).toBe('invalid_grant');
    // B's secret under A's client ID authenticates nobody.
    const mixed = await exchange(t, await idps.a.sign('alice', orgA.client.id), {
      id: orgA.client.id,
      secret: orgB.client.secret,
    });
    expect(mixed.json.error).toBe('invalid_client');
    // A's IdP vouching for B's enterprise subject reaches no link: links are per issuer.
    const foreignSubject = await exchange(t, await idps.a.sign('bob', orgA.client.id), orgA.client);
    expect(foreignSubject.json.error).toBe('invalid_grant');
    // The ID-JAG names a different client than the one authenticating (client binding).
    const otherClient = await h.api(
      'POST',
      `/ema/orgs/${orgA.orgId}/clients`,
      await h.token(MANAGE, 'admin-a', 'console'),
      { clientId: 'acme-other' },
    );
    const mismatch = await exchange(t, await idps.a.sign('alice', 'acme-other'), orgA.client);
    expect(mismatch.json.error).toBe('invalid_grant');
    expect(otherClient.status).toBe(201);
    // Organization B cannot trust A's issuer too, and cannot touch A's rows.
    const adminB = await h.token(MANAGE, 'admin-b', 'console');
    const steal = await h.api('POST', `/ema/orgs/${orgB.orgId}/issuers`, adminB, {
      issuer: idps.a.issuer,
      jwksUrl: idps.a.jwksUrl,
    });
    expect(steal.status).toBe(409);
    expect(steal.json.error).toBe('issuer_taken');
    expect((await h.api('DELETE', `/ema/orgs/${orgA.orgId}/links/${orgA.linkId}`, adminB)).status).toBe(404);
    expect(
      (
        await h.api('POST', `/ema/orgs/${orgA.orgId}/links`, adminB, {
          issuerId: orgA.issuerId,
          enterpriseSubject: 'mallory',
          role: 'engineer',
        })
      ).status,
    ).toBe(404);
    expect(await denials(h)).toEqual(
      expect.arrayContaining(['untrusted_issuer', 'wrong_client_secret', 'not_linked', 'client_mismatch']),
    );
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_grants')).toBe(0);
  });

  it('narrows scopes to the role and the request, and refuses a scope it cannot grant', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const manage = await exchange(t, await idps.a.sign('alice', org.client.id, { scope: 'mcp:manage' }), org.client);
    expect(manage.status).toBe(400);
    expect(manage.json.error).toBe('invalid_scope');
    // skills:read is grantable in principle but not by this role.
    expect(
      (await exchange(t, await idps.a.sign('alice', org.client.id, { scope: 'skills:read' }), org.client)).json.error,
    ).toBe('invalid_scope');
    const narrowed = await exchange(
      t,
      await idps.a.sign('alice', org.client.id, { scope: 'mcp:discover mcp:invoke mcp:manage' }),
      org.client,
      {
        scope: 'mcp:discover',
      },
    );
    expect(narrowed.json.scope).toBe('mcp:discover');
    const discoverOnly = await h.mcp(narrowed.json.access_token as string);
    const names = (await discoverOnly.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('mcp_list_servers');
    expect(names).not.toContain('mcp_call_tool');
    // An enterprise token never manages the gateway, even its own linked user's settings.
    const rest = await h.api('GET', '/connections', narrowed.json.access_token as string);
    expect(rest.status).toBe(403);
    expect(rest.json.error).toBe('insufficient_scope');
  });

  it('never manages webhook subscriptions, while the events its calls cause belong to the linked user', async () => {
    const t = await emaHarness({ env: { MCP_EVENTS_ENABLED: 'true' } });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const alice = await accessToken(t, idps.a, org, 'alice');
    // An enterprise principal is an organization's client acting for the user, not the person
    // acting directly: it never holds mcp:manage, so it cannot list, create, verify or delete where
    // the user's events go, even when the webhook routes are mounted.
    const attempts = [
      await h.api('GET', '/events/subscriptions', alice),
      await h.api('POST', '/events/subscriptions', alice, {
        url: 'https://hooks.example.com/agentkit',
        types: ['approval.required'],
      }),
      await h.api('POST', '/events/subscriptions/sub-1/verify', alice),
      await h.api('DELETE', '/events/subscriptions/sub-1', alice),
    ];
    expect(attempts.map((res) => [res.status, res.json.error])).toEqual(
      Array.from({ length: 4 }, () => [403, 'insufficient_scope']),
    );
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM event_subscriptions')).toBe(0);
    // A risky call it makes waits for the linked user's approval, and the event that announces the
    // approval is the user's, delivered only to subscriptions the user made.
    const agent = await h.mcp(alice);
    const call = payload(
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'fails', arguments: { text: 'hello' } },
      }),
    );
    expect(call.status).toBe('approval_required');
    const events = await h.db
      .prepare('SELECT owner, type, subject FROM event_outbox')
      .all<{ owner: string; type: string; subject: string }>();
    expect(events.results).toEqual([
      { owner: 'user-1', type: 'approval.required', subject: `approvals/${call.approvalId}` },
    ]);
  });

  it('entitles, by default, an organization a current EMA admin registered', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const capabilities = (await h.api('GET', '/capabilities')).json;
    expect(capabilities.auth.enterpriseManaged).toMatchObject({
      entitlement: 'organization-registry',
      verified: false,
    });
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).status).toBe(200);
    // An organization whose admin is no longer in EMA_ADMIN_SUBJECTS is not entitled any more.
    await h.db.prepare("UPDATE ema_orgs SET owner = 'former-admin' WHERE id = ?").bind(org.orgId).run();
    const orphaned = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(orphaned.status).toBe(400);
    expect(orphaned.json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('no_entitlement');
  });

  it('lets a supplied entitlement hook replace the default', async () => {
    const t = await emaHarness({ entitled: new Set() });
    const { h, idps, hookCalls } = t;
    expect((await h.api('GET', '/capabilities')).json.auth.enterpriseManaged.entitlement).toBe('deployment-hook');
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    // The registry would entitle this organization; the hook says no, and wins.
    const res = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('no_entitlement');
    t.entitled?.add('user-1');
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).status).toBe(200);
    expect(hookCalls).toEqual([
      { subject: 'user-1', organizationId: org.orgId },
      { subject: 'user-1', organizationId: org.orgId },
    ]);
  });

  it('honors the owner pin: only the owner administers, links and gets grants', async () => {
    const t = await emaHarness({ env: { GATEWAY_OWNER_SUBJECT: 'admin-a' } });
    const { h, idps } = t;
    // Another subject's token is refused outright on a pinned instance.
    expect((await h.api('GET', '/ema/orgs', await h.token(MANAGE, 'admin-b'))).status).toBe(401);
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'admin-a',
    });
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).status).toBe(200);
    // A link bound to anyone else (for example from before the pin) gets no grant.
    await h.db.prepare("UPDATE ema_links SET agentkit_subject = 'user-1' WHERE id = ?").bind(org.linkId).run();
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('owner_pin');
  });
});

describe('enterprise-managed authorization: lifecycle', () => {
  it('ends grants on a membership change and applies the new role to the next exchange', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const before = await accessToken(t, idps.a, org, 'alice');
    expect(await serverNames(h, before)).toEqual(['upstream']);
    const viewer = await h.api('POST', `/ema/orgs/${org.orgId}/policies`, admin, {
      role: 'viewer',
      scopes: ['mcp:discover'],
      servers: ['https://other.test'],
    });
    expect(viewer.status).toBe(201);
    const moved = await h.api('PATCH', `/ema/orgs/${org.orgId}/links/${org.linkId}`, admin, { role: 'viewer' });
    expect(moved.status).toBe(200);
    expect(moved.json.revoked).toBe(1);
    expect(
      (await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${before}` } })).status,
    ).toBe(401);
    const after = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(after.json.scope).toBe('mcp:discover');
    const token = after.json.access_token as string;
    // The person never consented to the new role's server: it is not reached until they do.
    expect(await serverNames(h, token)).toEqual([]);
    const person = await h.token(MANAGE, 'user-1', 'console');
    // Consenting again without echoing what the role offers now is refused.
    expect((await h.api('POST', `/ema/links/${org.linkId}/consent`, person, {})).status).toBe(400);
    const listed = await h.api('GET', '/ema/links', person);
    const offeredNow = listed.json.items.find((item: { id: string }) => item.id === org.linkId).offered;
    const { organization: _organization, role: _role, ...echo } = offeredNow;
    const consented = await h.api('POST', `/ema/links/${org.linkId}/consent`, person, { consent: echo });
    expect(consented.status).toBe(200);
    expect(consented.json.consent).toMatchObject({ role: 'viewer', servers: ['https://other.test'] });
    // Consenting widens what the live token reaches; it needs no new token.
    expect(await serverNames(h, token)).toEqual(['other']);
    const audit = await auditRows(h, 'ema.link.update');
    expect(audit[0]?.detail).toMatchObject({ role: 'viewer', revoked: 1 });
    expect(
      (await h.api('PATCH', `/ema/orgs/${org.orgId}/links/${org.linkId}`, admin, { role: 'ghost' })).json.error,
    ).toBe('unknown_role');
  });

  it('ends grants when the policy changes or is deleted', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const policyId = (await h.api('GET', `/ema/orgs/${org.orgId}`, admin)).json.policies[0].id as string;
    const first = await accessToken(t, idps.a, org, 'alice');
    const patched = await h.api('PATCH', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin, { servers: [] });
    expect(patched.json.revoked).toBe(1);
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${first}` } })).status).toBe(
      401,
    );
    await accessToken(t, idps.a, org, 'alice');
    const deleted = await h.api('DELETE', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin);
    expect(deleted.json.revoked).toBe(1);
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('no_policy');
  });

  it('ends grants when the user unlinks, and lets only the linked user see and remove the link', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const token = await accessToken(t, idps.a, org, 'alice');
    const user = await h.token(MANAGE, 'user-1', 'console');
    const mine = await h.api('GET', '/ema/links', user);
    expect(mine.json.items.map((link: { id: string }) => link.id)).toEqual([org.linkId]);
    expect((await h.api('GET', '/ema/links', await h.token(MANAGE, 'user-2', 'console'))).json.items).toEqual([]);
    expect((await h.api('DELETE', `/ema/links/${org.linkId}`, await h.token(MANAGE, 'user-2', 'console'))).status).toBe(
      404,
    );
    const unlinked = await h.api('DELETE', `/ema/links/${org.linkId}`, user);
    expect(unlinked.json).toEqual({ removed: true, revoked: 1 });
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(
      401,
    );
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe('invalid_grant');
    expect((await auditRows(h, 'ema.link.unlink'))[0]?.detail).toMatchObject({ revoked: 1 });
  });

  it('confirms a link code once, only for a person signed in as themselves', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const orgId = (await h.api('POST', '/ema/orgs', admin, { name: 'acme' })).json.org.id as string;
    const issuerId = (
      await h.api('POST', `/ema/orgs/${orgId}/issuers`, admin, { issuer: idps.a.issuer, jwksUrl: idps.a.jwksUrl })
    ).json.issuer.id as string;
    const noRole = await h.api('POST', `/ema/orgs/${orgId}/links`, admin, {
      issuerId,
      enterpriseSubject: 'alice',
      role: 'engineer',
    });
    expect(noRole.json.error).toBe('unknown_role');
    await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, {
      role: 'engineer',
      scopes: ['mcp:discover'],
      servers: [],
    });
    const link = await h.api('POST', `/ema/orgs/${orgId}/links`, admin, {
      issuerId,
      enterpriseSubject: 'alice',
      role: 'engineer',
    });
    const code = link.json.linkCode as string;
    expect(code).toMatch(/^akemalc_/);
    // A delegated token (a person acting through an agent) cannot confirm.
    const delegated = await h.issuer.sign({
      sub: 'user-1',
      client_id: 'agent',
      scope: MANAGE,
      principal_type: 'delegated',
      act: { sub: 'agent' },
    });
    const refused = await h.api('POST', '/ema/links/confirm', delegated, { code, consent: NO_CONSENT });
    expect([403, 401]).toContain(refused.status);
    expect(
      (
        await h.api('POST', '/ema/links/confirm', await h.token(MANAGE, 'user-1'), {
          code: 'akemalc_wrong',
          consent: NO_CONSENT,
        })
      ).json.error,
    ).toBe('invalid_link_code');
    // Confirming without echoing what the preview showed is refused: nothing is agreed to unseen.
    expect((await h.api('POST', '/ema/links/confirm', await h.token(MANAGE, 'user-1'), { code })).status).toBe(400);
    expect((await confirmLink(h, await h.token(MANAGE, 'user-1'), code)).status).toBe(200);
    const again = await h.api('POST', '/ema/links/confirm', await h.token(MANAGE, 'user-2'), {
      code,
      consent: NO_CONSENT,
    });
    expect(again.json.error).toBe('invalid_link_code');
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM ema_links WHERE agentkit_subject = 'user-1'")).toBe(1);
    // Codes and secrets are stored only as hashes.
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_links WHERE code_hash IS NOT NULL')).toBe(0);
  });

  it('picks up a rotated IdP key, and an admin rotation ends live grants and refetches the keys', async () => {
    const t = await emaHarness();
    const { h, idps, clock } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const token = await accessToken(t, idps.a, org, 'alice');
    expect(idps.a.fetches).toBe(1);
    await idps.a.rotate();
    // Within the refetch interval an unknown key id is refused without a fetch storm.
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe('invalid_grant');
    expect(idps.a.fetches).toBe(1);
    clock.offset = 31_000;
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).status).toBe(200);
    expect(idps.a.fetches).toBe(2);

    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const rotated = await h.api('POST', `/ema/orgs/${org.orgId}/issuers/${org.issuerId}/rotate`, admin, {});
    expect(rotated.status).toBe(200);
    expect(rotated.json.revoked).toBe(2);
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(
      401,
    );
    await idps.a.rotate();
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).status).toBe(200);
    expect(idps.a.fetches).toBe(3);
    expect((await auditRows(h, 'ema.issuer.rotate'))[0]?.detail).toMatchObject({ revoked: 2, jwksChanged: false });
  });

  it('ends grants when an issuer, a client or the organization is removed', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await accessToken(t, idps.a, org, 'alice');
    const client = await h.api('DELETE', `/ema/orgs/${org.orgId}/clients/${org.rowId}`, admin);
    expect(client.json).toEqual({ removed: true, revoked: 1 });
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe(
      'invalid_client',
    );

    const second = await setUpOrg(t, idps.b, {
      admin: 'admin-a',
      name: 'second',
      clientId: 'second-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await accessToken(t, idps.b, second, 'alice');
    const issuer = await h.api('DELETE', `/ema/orgs/${second.orgId}/issuers/${second.issuerId}`, admin);
    expect(issuer.json).toEqual({ removed: true, revoked: 1 });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_links WHERE org_id = ?', second.orgId)).toBe(0);

    const deleted = await h.api('DELETE', `/ema/orgs/${org.orgId}`, admin);
    expect(deleted.json.deleted).toBe(true);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_grants WHERE org_id = ?', org.orgId)).toBe(0);
    for (const action of ['ema.client.remove', 'ema.issuer.remove', 'ema.org.delete']) {
      expect((await auditRows(h, action)).length, action).toBe(1);
    }
  });

  it('disables an organization: its ID-JAGs and live tokens are refused until re-enabled', async () => {
    // A hook that entitles the user: disabling refuses whatever the entitlement decision says.
    const t = await emaHarness({ entitled: new Set(['user-1']) });
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const live = await accessToken(t, idps.a, org, 'alice');
    expect(await serverNames(h, live)).toEqual(['upstream']);

    // Only the organization's own admin can disable it.
    const other = await h.api('PATCH', `/ema/orgs/${org.orgId}`, await h.token(MANAGE, 'admin-b', 'console'), {
      disabled: true,
    });
    expect(other.status).toBe(404);
    const disabled = await h.api('PATCH', `/ema/orgs/${org.orgId}`, admin, { disabled: true });
    expect(disabled.status).toBe(200);
    expect(disabled.json.revoked).toBe(1);
    expect(disabled.json.org.disabledAt).toEqual(expect.any(Number));
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${live}` } })).status).toBe(
      401,
    );
    const refused = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('org_disabled');
    expect((await auditRows(h, 'ema.org.disable'))[0]?.detail).toEqual({ revoked: 1 });

    // Re-enabling admits new ID-JAGs; the revoked token stays dead.
    const enabled = await h.api('PATCH', `/ema/orgs/${org.orgId}`, admin, { disabled: false });
    expect(enabled.json).toMatchObject({ org: { disabledAt: null }, revoked: 0 });
    expect((await auditRows(h, 'ema.org.enable')).length).toBe(1);
    const fresh = await accessToken(t, idps.a, org, 'alice');
    expect(await serverNames(h, fresh)).toEqual(['upstream']);
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${live}` } })).status).toBe(
      401,
    );

    // The resource server checks the organization itself on every request, not only the revocation.
    await h.db.prepare('UPDATE ema_orgs SET disabled_at = ? WHERE id = ?').bind(Date.now(), org.orgId).run();
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${fresh}` } })).status).toBe(
      401,
    );
    expect((await h.api('PATCH', `/ema/orgs/${org.orgId}`, admin, {})).status).toBe(400);
  });

  it('refuses the live tokens and ID-JAGs of a removed organization', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const live = await accessToken(t, idps.a, org, 'alice');
    const deleted = await h.api('DELETE', `/ema/orgs/${org.orgId}`, await h.token(MANAGE, 'admin-a', 'console'));
    expect(deleted.json).toEqual({ deleted: true, revoked: 1 });
    expect((await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${live}` } })).status).toBe(
      401,
    );
    // Its client is gone with it, and its issuer is trusted by no organization any more.
    expect((await exchange(t, await idps.a.sign('alice', org.client.id), org.client)).json.error).toBe(
      'invalid_client',
    );
  });

  it('keeps organization management to the configured admins', async () => {
    const t = await emaHarness();
    const { h } = t;
    const stranger = await h.api('POST', '/ema/orgs', await h.token(MANAGE, 'user-1', 'console'), { name: 'acme' });
    expect(stranger.status).toBe(403);
    expect(stranger.json.error).toBe('principal_not_allowed');
    expect((await h.api('GET', '/ema/orgs', await h.token(MANAGE, 'user-1', 'console'))).status).toBe(403);
    const invoker = await h.api('POST', '/ema/orgs', await h.token(`${MANAGE} mcp:invoke`, 'admin-a'), {
      name: 'acme',
    });
    expect(invoker.json.error).toBe('separation_of_duties');
    const copied = await h.api('POST', '/ema/orgs', await h.token(MANAGE, 'admin-a'), {
      name: 'acme',
      audience: 'https://other.test/ema',
    });
    expect(copied.status).toBe(400);
    const badIssuer = await h.api('POST', '/ema/orgs', await h.token(MANAGE, 'admin-a'), { name: 'Bad Name' });
    expect(badIssuer.status).toBe(400);
    expect((await auditRows(h, 'ema.org.create')).map((row) => row.outcome)).toEqual(['denied']);
  });
});

/** The status the MCP endpoint answers a bearer with: 401 when the token is refused. */
async function resourceStatus(h: EmaHarness['h'], bearer: string): Promise<number> {
  return (await h.fetchApp(RESOURCE, { method: 'POST', headers: { authorization: `Bearer ${bearer}` } })).status;
}

describe('enterprise-managed authorization: changes racing an issuance', () => {
  /** An organization whose `change` runs once, while the next token request is being decided. */
  async function racing(where: 'entitlement' | 'jwks') {
    const race: { change?: () => Promise<void> } = {};
    const fire = async () => {
      const change = race.change;
      race.change = undefined;
      await change?.();
    };
    const t = await emaHarness(where === 'entitlement' ? { duringEntitlement: fire } : { duringJwksFetch: fire });
    const org = await setUpOrg(t, t.idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const admin = await t.h.token(MANAGE, 'admin-a', 'console');
    const policyId = (await t.h.api('GET', `/ema/orgs/${org.orgId}`, admin)).json.policies[0].id as string;
    return { t, org, admin, policyId, race };
  }

  /** The token endpoint refuses a grant whose organization changed while it was being decided. */
  async function refusedMidIssuance(t: EmaHarness, org: Awaited<ReturnType<typeof setUpOrg>>) {
    const raced = await exchange(t, await t.idps.a.sign('alice', org.client.id), org.client);
    expect(raced.status).toBe(400);
    expect(raced.json.error).toBe('invalid_grant');
    expect(raced.json.access_token).toBeUndefined();
    expect(await denials(t.h)).toContain('changed_during_issuance');
    expect(await countRows(t.h, 'SELECT COUNT(*) AS n FROM ema_grants WHERE revoked_at IS NULL')).toBe(0);
  }

  it('issues no token while its policy is being narrowed', async () => {
    const { t, org, admin, policyId, race } = await racing('entitlement');
    race.change = async () => {
      const patched = await t.h.api('PATCH', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin, { servers: [] });
      // The grant does not exist yet, so the revocation statement misses it.
      expect(patched.json.revoked).toBe(0);
    };
    await refusedMidIssuance(t, org);
    expect(race.change).toBeUndefined();
    // A token requested after the change works, under the narrowed policy.
    const fresh = await accessToken(t, t.idps.a, org, 'alice');
    expect(await resourceStatus(t.h, fresh)).not.toBe(401);
  });

  it('issues no token with the old role while its link moves to another role', async () => {
    const { t, org, admin, race } = await racing('entitlement');
    expect(
      (
        await t.h.api('POST', `/ema/orgs/${org.orgId}/policies`, admin, {
          role: 'viewer',
          scopes: ['mcp:discover'],
          servers: ['https://upstream.test'],
        })
      ).status,
    ).toBe(201);
    race.change = async () => {
      const moved = await t.h.api('PATCH', `/ema/orgs/${org.orgId}/links/${org.linkId}`, admin, { role: 'viewer' });
      expect(moved.json.revoked).toBe(0);
    };
    await refusedMidIssuance(t, org);
    expect(race.change).toBeUndefined();
  });

  it('issues no token while its issuer is being rotated', async () => {
    const { t, org, admin, race } = await racing('jwks');
    race.change = async () => {
      const rotated = await t.h.api('POST', `/ema/orgs/${org.orgId}/issuers/${org.issuerId}/rotate`, admin, {});
      expect(rotated.json.revoked).toBe(0);
    };
    await refusedMidIssuance(t, org);
    expect(race.change).toBeUndefined();
  });

  it("stops a removed client's tokens at once, and issues none while it is being removed", async () => {
    const { t, org, admin, race } = await racing('entitlement');
    const live = await accessToken(t, t.idps.a, org, 'alice');
    race.change = async () => {
      const removed = await t.h.api('DELETE', `/ema/orgs/${org.orgId}/clients/${org.rowId}`, admin);
      expect(removed.json).toEqual({ removed: true, revoked: 1 });
    };
    await refusedMidIssuance(t, org);
    expect(race.change).toBeUndefined();
    expect(await resourceStatus(t.h, live)).toBe(401);
    // Registering the same client ID again does not revive the old grant.
    const again = await t.h.api('POST', `/ema/orgs/${org.orgId}/clients`, admin, { clientId: org.client.id });
    expect(again.status).toBe(201);
    expect(await resourceStatus(t.h, live)).toBe(401);
    const renewed = { id: org.client.id, secret: again.json.clientSecret as string };
    const fresh = await accessToken(t, t.idps.a, { ...org, client: renewed }, 'alice');
    expect(await resourceStatus(t.h, fresh)).not.toBe(401);
  });

  it('issues no token when a racing change was stamped by an instance whose clock runs behind', async () => {
    const { t, org, race } = await racing('entitlement');
    race.change = async () => {
      // The change carries an older timestamp than the one read, as a lagging clock would write.
      await t.h.db.prepare("UPDATE ema_policies SET servers = '[]', updated_at = updated_at - 1").run();
    };
    await refusedMidIssuance(t, org);
    expect(race.change).toBeUndefined();
  });

  it('refuses at first use a token whose policy changed after it was issued, even if no revocation ran', async () => {
    const { t, org } = await racing('entitlement');
    const token = await accessToken(t, t.idps.a, org, 'alice');
    expect(await resourceStatus(t.h, token)).not.toBe(401);
    // A change the revocation statements did not reach still invalidates the grant by its timestamp.
    await t.h.db.prepare('UPDATE ema_policies SET updated_at = updated_at + 3600000').run();
    expect(await resourceStatus(t.h, token)).toBe(401);
  });
});

describe('enterprise-managed authorization: client lookup', () => {
  it('authenticates a client by its secret however many older organizations reuse its client ID', async () => {
    const t = await emaHarness();
    // The first request applies the schema.
    expect((await t.h.api('GET', '/ema/orgs', await t.h.token(MANAGE, 'admin-b', 'console'))).status).toBe(200);
    // More older organizations than one lookup returns, each with its own secret for the same client ID.
    for (let i = 0; i < 25; i += 1) {
      await t.h.db
        .prepare(
          "INSERT INTO ema_orgs (id, owner, name, audience, created_at, updated_at) VALUES (?, ?, 'crowd', ?, 0, 0)",
        )
        .bind(`crowd-${i}`, `owner-${i}`, `https://crowd-${i}.test`)
        .run();
      await t.h.db
        .prepare(
          "INSERT INTO ema_clients (id, org_id, client_id, secret_hash, created_at, updated_at) VALUES (?, ?, 'shared-agent', ?, 0, 0)",
        )
        .bind(`crowd-client-${i}`, `crowd-${i}`, `hash-${i}`)
        .run();
    }
    const org = await setUpOrg(t, t.idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'shared-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const token = await accessToken(t, t.idps.a, org, 'alice');
    expect(await resourceStatus(t.h, token)).not.toBe(401);
    // A wrong secret is still refused.
    const wrong = await exchange(t, await t.idps.a.sign('alice', org.client.id), { ...org.client, secret: 'nope' });
    expect(wrong.status).toBe(401);
  });
});

describe('enterprise-managed authorization: consent', () => {
  it('previews what a code would consent to, and confirms only the policy the person was shown', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const user = await h.token(MANAGE, 'user-1', 'console');
    const orgId = (await h.api('POST', '/ema/orgs', admin, { name: 'acme' })).json.org.id as string;
    const issuerId = (
      await h.api('POST', `/ema/orgs/${orgId}/issuers`, admin, { issuer: idps.a.issuer, jwksUrl: idps.a.jwksUrl })
    ).json.issuer.id as string;
    const policy = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, {
      role: 'engineer',
      scopes: ['mcp:discover'],
      servers: ['https://upstream.test'],
    });
    const code = (
      await h.api('POST', `/ema/orgs/${orgId}/links`, admin, { issuerId, enterpriseSubject: 'alice', role: 'engineer' })
    ).json.linkCode as string;

    const preview = await h.api('POST', '/ema/links/preview', user, { code });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('cache-control')).toBe('no-store');
    const shown = {
      organization: { id: orgId, name: 'acme' },
      role: 'engineer',
      scopes: ['mcp:discover'],
      servers: ['https://upstream.test'],
      profile: null,
    };
    expect(preview.json).toEqual({ consent: shown });
    expect((await h.api('POST', '/ema/links/preview', user, { code: 'akemalc_wrong' })).json.error).toBe(
      'invalid_link_code',
    );
    // Previewing changes nothing.
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM ema_links WHERE status = 'pending'")).toBe(1);

    // The organization widens the role after the person looked: confirming what they saw is refused,
    // and the code stays redeemable.
    await h.api('PATCH', `/ema/orgs/${orgId}/policies/${policy.json.policy.id}`, admin, {
      scopes: ['mcp:discover', 'mcp:invoke'],
    });
    const { organization: _organization, role: _role, ...seen } = shown;
    const stale = await h.api('POST', '/ema/links/confirm', user, { code, consent: seen });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('consent_mismatch');
    const current = await h.api('POST', '/ema/links/preview', user, { code });
    expect(current.json.consent.scopes).toEqual(['mcp:discover', 'mcp:invoke']);
    const { organization: _o, role: _r, ...offered } = current.json.consent;
    const confirmed = await h.api('POST', '/ema/links/confirm', user, { code, consent: offered });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.consent).toEqual(current.json.consent);
    expect(confirmed.json.link.consent).toEqual(offered);
    expect((await h.api('POST', '/ema/links/preview', user, { code })).json.error).toBe('invalid_link_code');
  });

  it('never applies a later widening until the linked person consents again; narrowing needs no consent', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
      scopes: ['mcp:discover'],
    });
    await addConnections(t, 'user-1');
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const user = await h.token(MANAGE, 'user-1', 'console');
    const policyId = (await h.api('GET', `/ema/orgs/${org.orgId}`, admin)).json.policies[0].id as string;
    const widened = await h.api('PATCH', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin, {
      scopes: ['mcp:discover', 'mcp:invoke'],
      servers: ['https://upstream.test', 'https://other.test'],
    });
    expect(widened.status).toBe(200);

    const narrow = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(narrow.json.scope).toBe('mcp:discover');
    expect(await serverNames(h, narrow.json.access_token as string)).toEqual(['upstream']);
    // The person sees what the role offers now next to what they consented to.
    const mine = (await h.api('GET', '/ema/links', user)).json.items[0];
    expect(mine.consent).toEqual({ scopes: ['mcp:discover'], servers: ['https://upstream.test'], profile: null });
    expect(mine.offered).toEqual({
      organization: { id: org.orgId, name: 'acme' },
      role: 'engineer',
      scopes: ['mcp:discover', 'mcp:invoke'],
      servers: ['https://upstream.test', 'https://other.test'],
      profile: null,
    });

    // Only the linked person, signed in as themselves, consents again.
    const alice = narrow.json.access_token as string;
    expect((await h.api('POST', `/ema/links/${org.linkId}/consent`, alice, { consent: NO_CONSENT })).status).toBe(403);
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('POST', `/ema/links/${org.linkId}/consent`, stranger, { consent: NO_CONSENT })).status).toBe(
      404,
    );
    const mismatch = await h.api('POST', `/ema/links/${org.linkId}/consent`, user, {
      consent: { scopes: ['mcp:discover', 'mcp:invoke'], servers: ['https://upstream.test'], profile: null },
    });
    expect(mismatch.json.error).toBe('consent_mismatch');
    const { organization: _organization, role: _role, ...offered } = mine.offered;
    const consented = await h.api('POST', `/ema/links/${org.linkId}/consent`, user, { consent: offered });
    expect(consented.status).toBe(200);
    expect(consented.json.link.consent).toEqual(offered);
    expect((await auditRows(h, 'ema.link.consent'))[0]?.detail).toMatchObject({ link: org.linkId, servers: 2 });

    const wide = await exchange(t, await idps.a.sign('alice', org.client.id), org.client);
    expect(wide.json.scope).toBe(AGENT);
    expect(await serverNames(h, wide.json.access_token as string)).toEqual(['other', 'upstream']);

    // Narrowing applies at once, without asking.
    await h.api('PATCH', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin, { servers: ['https://other.test'] });
    expect(await serverNames(h, await accessToken(t, idps.a, org, 'alice'))).toEqual(['other']);
    // A role that now names another profile cannot be told apart from a widening: it exposes nothing.
    await h.api('PATCH', `/ema/orgs/${org.orgId}/policies/${policyId}`, admin, { profile: 'restricted' });
    expect(await serverNames(h, await accessToken(t, idps.a, org, 'alice'))).toEqual([]);
  });
});

describe('enterprise-managed authorization: token endpoint hardening', () => {
  it('authenticates the client before reading the assertion, so bad credentials never reveal a trusted issuer', async () => {
    stopDateAtMinuteStart();
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const wrong = { id: org.client.id, secret: `akemacs_${crypto.randomUUID()}` };
    const unknownClient = { id: 'nobody', secret: `akemacs_${crypto.randomUUID()}` };
    // A trusted issuer, an untrusted one and no assertion at all all look the same without credentials.
    for (const assertion of [await idps.a.sign('alice', org.client.id), await idps.b.sign('alice', 'nobody'), 'x']) {
      for (const client of [wrong, unknownClient]) {
        for (const method of ['basic', 'post'] as const) {
          const res = await exchange(t, assertion, client, {}, method);
          expect(res.status).toBe(401);
          expect(res.json.error).toBe('invalid_client');
          expect(res.headers.get('www-authenticate') !== null).toBe(method === 'basic');
        }
      }
    }
    // A wrong secret is audited for the organization whose client ID it named; an unknown client ID
    // writes nothing.
    expect(await denials(h)).toEqual(['wrong_client_secret']);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_grants')).toBe(0);
  });

  it('routes a multi-tenant issuer by its tenant claim and refuses a tenant mismatch', async () => {
    stopDateAtMinuteStart();
    const t = await emaHarness();
    const { h, idps } = t;
    const tenant1 = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
      tenant: 'tenant-1',
    });
    const tenant2 = await setUpOrg(t, idps.a, {
      admin: 'admin-b',
      name: 'globex',
      clientId: 'globex-agent',
      enterpriseSubject: 'bob',
      user: 'user-2',
      tenant: 'tenant-2',
    });
    await accessToken(t, idps.a, tenant1, 'alice', { tenant: 'tenant-1' });
    await accessToken(t, idps.a, tenant2, 'bob', { tenant: 'tenant-2' });
    // The same issuer under the other tenant belongs to the other organization.
    const crossed = await exchange(
      t,
      await idps.a.sign('alice', tenant1.client.id, { tenant: 'tenant-2' }),
      tenant1.client,
    );
    expect(crossed.json.error).toBe('invalid_grant');
    // Without a tenant claim the assertion names the single-tenant issuer, which no organization trusts.
    expect((await exchange(t, await idps.a.sign('alice', tenant1.client.id), tenant1.client)).json.error).toBe(
      'invalid_grant',
    );
    expect(
      (await exchange(t, await idps.a.sign('alice', tenant1.client.id, { tenant: 'tenant-3' }), tenant1.client)).json
        .error,
    ).toBe('invalid_grant');
    expect(await denials(h)).toEqual(['untrusted_issuer']);
  });

  it('refuses an algorithm outside the issuer allowlist and an assertion issued or valid only in the future', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const strict = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
      algorithms: ['PS256'],
    });
    // Signed with RS256 by the issuer's own published key, which the issuer is not configured for.
    const rs256 = await exchange(t, await idps.a.sign('alice', strict.client.id), strict.client);
    expect(rs256.json.error).toBe('invalid_grant');
    expect(await denials(h)).toEqual(['bad_signature']);

    const org = await setUpOrg(t, idps.b, {
      admin: 'admin-b',
      name: 'globex',
      clientId: 'globex-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [{ iat: now + 60, exp: now + 300 }, { nbf: now + 60 }]) {
      const res = await exchange(t, await idps.b.sign('alice', org.client.id, claims), org.client);
      expect(res.json.error, JSON.stringify(claims)).toBe('invalid_grant');
    }
    // Within the allowed skew both are accepted.
    await accessToken(t, idps.b, org, 'alice', { iat: now + 2, nbf: now + 2 });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_grants')).toBe(1);
  });

  it('accepts the ID-JAG type in its long form and in any case', async () => {
    const t = await emaHarness();
    const org = await setUpOrg(t, t.idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    for (const typ of ['application/oauth-id-jag+jwt', 'OAuth-ID-JAG+JWT', 'Application/OAUTH-ID-JAG+JWT']) {
      const res = await exchange(t, await t.idps.a.sign('alice', org.client.id, {}, { typ }), org.client);
      expect(res.status, typ).toBe(200);
    }
    for (const typ of ['JWT', 'application/jwt', 'oauth-id-jag']) {
      const res = await exchange(t, await t.idps.a.sign('alice', org.client.id, {}, { typ }), org.client);
      expect(res.json.error, typ).toBe('invalid_grant');
    }
  });

  it('refuses a replayed ID-JAG after its issuer was removed and trusted again', async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const assertion = await idps.a.sign('alice', org.client.id);
    expect((await exchange(t, assertion, org.client)).status).toBe(200);
    // An expired replay record is pruned when the next assertion is accepted.
    await h.db
      .prepare("INSERT INTO ema_jti_replay (issuer, tenant, jti, expires_at) VALUES ('https://old.test', '', 'old', 1)")
      .run();

    expect((await h.api('DELETE', `/ema/orgs/${org.orgId}/issuers/${org.issuerId}`, admin)).status).toBe(200);
    const issuerId = (
      await h.api('POST', `/ema/orgs/${org.orgId}/issuers`, admin, { issuer: idps.a.issuer, jwksUrl: idps.a.jwksUrl })
    ).json.issuer.id as string;
    const link = await h.api('POST', `/ema/orgs/${org.orgId}/links`, admin, {
      issuerId,
      enterpriseSubject: 'alice',
      role: 'engineer',
    });
    const user = await h.token(MANAGE, 'user-1', 'console');
    expect((await confirmLink(h, user, link.json.linkCode)).status).toBe(200);

    const replayed = await exchange(t, assertion, org.client);
    expect(replayed.json.error).toBe('invalid_grant');
    expect(await denials(h)).toContain('replayed');
    await accessToken(t, idps.a, org, 'alice');
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM ema_jti_replay WHERE jti = 'old'")).toBe(0);
    // Deleting the organization keeps the replay records.
    expect((await h.api('DELETE', `/ema/orgs/${org.orgId}`, admin)).json.deleted).toBe(true);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM ema_jti_replay')).toBe(2);
  });

  it('answers rate limiting with 429, Retry-After and a standard error code', async () => {
    const t = await emaHarness();
    const org = await setUpOrg(t, t.idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    let limited: Awaited<ReturnType<typeof exchange>> | undefined;
    for (let attempt = 0; attempt < 200 && !limited; attempt++) {
      const res = await exchange(t, 'x', org.client);
      if (res.status === 429) limited = res;
    }
    expect(limited?.json.error).toBe('invalid_request');
    expect(limited?.json.error_description).toContain('Retry-After');
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('enterprise-managed authorization: what an enterprise principal reaches', () => {
  it('gets no artifact tools or routes, and the capability document says so', async () => {
    const fixture = r2Fixture();
    try {
      const env = { ARTIFACTS_ENABLED: 'true', GATEWAY_LIST_ALL_TOOLS: 'true' };
      const t = await emaHarness({ env, storage: fixture.storage });
      const { h, idps } = t;
      const org = await setUpOrg(t, idps.a, {
        admin: 'admin-a',
        name: 'acme',
        clientId: 'acme-agent',
        enterpriseSubject: 'alice',
        user: 'user-1',
      });
      const alice = await accessToken(t, idps.a, org, 'alice');
      const own = (await (await h.mcp(await h.token(AGENT, 'user-1'))).listTools()).tools.map((tool) => tool.name);
      const artifactTools = own.filter((name) => name.startsWith('artifact_'));
      expect(artifactTools.length).toBeGreaterThan(0);
      const enterprise = (await (await h.mcp(alice)).listTools()).tools.map((tool) => tool.name);
      expect(enterprise).toContain('mcp_list_servers');
      expect(enterprise.filter((name) => name.startsWith('artifact_'))).toEqual([]);
      // An organization's client works under the person's permission settings and never changes them.
      expect(own).toContain('permission_mode');
      expect(enterprise).not.toContain('permission_mode');
      const tools = (await h.api('GET', '/capabilities')).json.tools as {
        name: string;
        enterprisePrincipals?: false;
      }[];
      for (const name of artifactTools) {
        expect(tools.find((tool) => tool.name === name)?.enterprisePrincipals, name).toBe(false);
      }
      expect(tools.find((tool) => tool.name === 'mcp_list_servers')).not.toHaveProperty('enterprisePrincipals');
      for (const [method, path] of [
        ['GET', '/artifacts'],
        ['POST', '/artifacts/pull'],
      ] as const) {
        const res = await h.api(
          method,
          path,
          alice,
          method === 'POST' ? { url: 'https://files.test/a.txt' } : undefined,
        );
        expect(res.status, path).toBe(403);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('keeps its jobs across token refreshes, bound to its link', async () => {
    const t = await emaHarness({ env: { MCP_TASKS_ENABLED: 'true' } });
    const { h, idps, clock } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    // Adding the connections refreshed them; start past the refresh cooldown.
    clock.offset += REFRESH_COOLDOWN_MS;
    const call = async (bearer: string, method: string, params: Record<string, unknown>) => {
      const request = rpc(method, {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
        },
      });
      const name = method === 'tools/call' ? params.name : params.taskId;
      const res = await h.fetchApp(RESOURCE, {
        ...request,
        headers: {
          ...request.headers,
          authorization: `Bearer ${bearer}`,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
          'mcp-name': String(name),
        },
      });
      const text = await res.text();
      const json = res.headers.get('content-type')?.includes('text/event-stream')
        ? text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .at(-1)
        : text;
      return JSON.parse(json ?? '{}') as { result?: Record<string, unknown>; error?: unknown };
    };
    const first = await accessToken(t, idps.a, org, 'alice');
    const task = (await call(first, 'tools/call', { name: 'mcp_refresh_catalog', arguments: { server: 'upstream' } }))
      .result;
    expect(task?.resultType).toBe('task');
    const taskId = task?.taskId as string;
    // The next token of the same link and client still reaches the job.
    const second = await accessToken(t, idps.a, org, 'alice');
    await vi.waitFor(
      async () => {
        expect((await call(second, 'tasks/get', { taskId })).result?.status).toBe('completed');
      },
      { timeout: 3000, interval: 20 },
    );
    const bound = await h.db
      .prepare('SELECT grant_id FROM jobs WHERE id = ?')
      .bind(taskId)
      .first<{ grant_id: string }>();
    expect(bound?.grant_id).toBe(`ema-link:${org.linkId}`);
    // The linked user's own token is another principal and does not see it.
    expect((await call(await h.token(AGENT, 'user-1', 'acme-agent'), 'tasks/get', { taskId })).result).toBeUndefined();
  });

  it("shows only the policy rules of connections its organization's policy allows", async () => {
    const t = await emaHarness();
    const { h, idps } = t;
    const org = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice',
      user: 'user-1',
    });
    await addConnections(t, 'user-1');
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const connections = (await h.api('GET', '/connections', manager)).json.items as { id: string; name: string }[];
    const id = (name: string) => connections.find((connection) => connection.name === name)?.id as string;
    for (const rule of [
      { level: 'user', action: 'invoke', effect: 'approve' },
      { level: 'connection', target: id('upstream'), action: 'invoke', effect: 'allow' },
      { level: 'connection', target: id('other'), action: 'invoke', effect: 'deny' },
      { level: 'tool', target: `${id('other')}/secret_tool`, action: 'discover', effect: 'deny' },
    ]) {
      expect((await h.api('POST', '/policies', manager, rule)).status).toBe(201);
    }
    // An enterprise token never holds mcp:manage, which reading the summary over MCP needs.
    const alice = await accessToken(t, idps.a, org, 'alice');
    const agent = await h.mcp(alice);
    await expect(agent.readResource({ uri: POLICY_SUMMARY_URI })).rejects.toThrow();

    // The summary itself, read with the context such a principal's requests run with, names nothing else.
    const services = {
      config: parseConfig(
        {
          MCP_RESOURCE_URL: RESOURCE,
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          EMA_ENABLED: 'true',
          EMA_ADMIN_SUBJECTS: 'admin-a',
        },
        { version: '0.0.0-test' },
      ),
      db: h.db,
      audit: sqlAuditSink(h.db),
      authenticate: async () => new Response(null, { status: 401 }),
    };
    const ctx = await contextLoader({ resolver: stubResolver })(services);
    const principal: Principal = {
      subject: 'user-1',
      clientId: org.client.id,
      scopes: AGENT.split(' '),
      expiresAt: 0,
      kind: 'enterprise',
      enterprise: { orgId: org.orgId, linkId: org.linkId, grantId: 'grant' },
    };
    const summary = async (scoped: boolean) => {
      const read = scoped
        ? await readFirstParty(await enterpriseScopedContext(ctx, principal), 'user-1', POLICY_SUMMARY_URI, principal)
        : await readFirstParty(ctx, 'user-1', POLICY_SUMMARY_URI);
      if (!read) throw new Error('policy summary not readable');
      const text = (read.contents[0] as { text: string }).text;
      return JSON.parse(text).rules as { level: string; connection: string | null; tool: string | null }[];
    };
    expect((await summary(false)).map((rule) => [rule.level, rule.connection])).toHaveLength(4);
    const scoped = await summary(true);
    expect(scoped.map((rule) => [rule.level, rule.connection])).toEqual(
      expect.arrayContaining([
        ['user', null],
        ['connection', 'upstream'],
      ]),
    );
    expect(scoped).toHaveLength(2);
    expect(JSON.stringify(scoped)).not.toMatch(/other|secret_tool/);
  });
});

describe('enterprise-managed authorization: tenant diagnostics view', () => {
  const TENANT = 'observability:tenant';

  /** Two organizations; each member calls a tool through their organization and user-1 also directly. */
  async function tenantSetup() {
    const t = await emaHarness({ env: { OBSERVABILITY_ENABLED: 'true' } });
    const { h, idps } = t;
    const orgA = await setUpOrg(t, idps.a, {
      admin: 'admin-a',
      name: 'acme',
      clientId: 'acme-agent',
      enterpriseSubject: 'alice@acme',
      user: 'user-1',
    });
    const orgB = await setUpOrg(t, idps.b, {
      admin: 'admin-b',
      name: 'globex',
      clientId: 'globex-agent',
      enterpriseSubject: 'bob@globex',
      user: 'user-2',
    });
    await addConnections(t, 'user-1');
    await addConnections(t, 'user-2');
    const alice = await accessToken(t, idps.a, orgA, 'alice@acme');
    const bob = await accessToken(t, idps.b, orgB, 'bob@globex');
    for (const bearer of [alice, bob, await h.token(AGENT, 'user-1')]) {
      const agent = await h.mcp(bearer);
      const echo = await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
      });
      expect(echo.isError).not.toBe(true);
    }
    return { ...t, orgA, orgB, alice };
  }

  const orgRows = async (h: EmaHarness['h'], orgId: string) =>
    (await countRows(h, 'SELECT COUNT(*) AS n FROM audit_events WHERE enterprise LIKE ?', `org:${orgId}/%`)) ?? 0;

  it("shows an admin only what their own organization's grants did for its active members", async () => {
    const { h, orgA, orgB } = await tenantSetup();
    const adminA = await h.token(TENANT, 'admin-a', 'console');
    const adminB = await h.token(TENANT, 'admin-b', 'console');

    const audit = await h.api('GET', `/observability/tenant/${orgA.orgId}/audit?limit=100`, adminA);
    expect(audit.status).toBe(200);
    expect(audit.headers.get('cache-control')).toBe('no-store');
    const items = audit.json.items as { principal: { kind: string; enterprise: string | null } }[];
    expect(items.length).toBeGreaterThan(0);
    // Exactly the organization's rows: none of user-1's direct activity, none of the other organization.
    expect(items).toHaveLength(await orgRows(h, orgA.orgId));
    for (const item of items) {
      expect(item.principal.kind).toBe('enterprise');
      expect(item.principal.enterprise?.startsWith(`org:${orgA.orgId}/link:${orgA.linkId}/grant:`)).toBe(true);
    }
    expect(
      await countRows(
        h,
        "SELECT COUNT(*) AS n FROM audit_events WHERE subject = 'user-1' AND enterprise IS NULL AND action = 'gateway.tool.invoke'",
      ),
    ).toBeGreaterThan(0);
    expect(JSON.stringify(audit.json)).not.toContain(orgB.orgId);

    const overview = await h.api('GET', `/observability/tenant/${orgA.orgId}/overview`, adminA);
    expect(overview.status).toBe(200);
    expect(overview.json).toMatchObject({
      schema: 'diagnostics/v1',
      organization: { id: orgA.orgId, name: 'acme', disabled: false },
      members: { active: 1, pending: 0 },
      outcomes: { total: await orgRows(h, orgA.orgId) },
    });
    // No process-wide figure is part of a tenant answer.
    expect(overview.json).not.toHaveProperty('telemetry');
    expect(JSON.stringify(overview.json)).not.toContain('"scope":"process"');

    // Another admin's organization answers exactly like a missing one, on every route.
    for (const path of ['overview', 'audit']) {
      const foreign = await h.api('GET', `/observability/tenant/${orgB.orgId}/${path}`, adminA);
      const missing = await h.api('GET', `/observability/tenant/${crypto.randomUUID()}/${path}`, adminA);
      expect(foreign.status).toBe(404);
      expect(foreign.json).toEqual(missing.json);
    }
    const own = await h.api('GET', `/observability/tenant/${orgB.orgId}/audit?limit=100`, adminB);
    expect(own.json.items).toHaveLength(await orgRows(h, orgB.orgId));
    expect(JSON.stringify(own.json)).not.toContain(orgA.orgId);
    expect(JSON.stringify(own.json)).not.toContain('user-1');
  });

  it('serves the same rows through separate tools, and a cursor of one organization never opens another', async () => {
    const { h, orgA, orgB } = await tenantSetup();
    const adminA = await h.token(TENANT, 'admin-a', 'console');
    const client = await h.mcp(adminA);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(['observability_tenant_get_overview', 'observability_tenant_search_audit']),
    );
    // Separate from the person's own view: a tenant token gets none of the observability:read tools.
    expect(names).not.toContain('observability_get_overview');
    expect(names).not.toContain('observability_search_audit');

    const rest = await h.api('GET', `/observability/tenant/${orgA.orgId}/audit?limit=1`, adminA);
    const tool = payload(
      await client.callTool({ name: 'observability_tenant_search_audit', arguments: { orgId: orgA.orgId, limit: 1 } }),
    );
    expect(tool.items).toEqual(rest.json.items);
    expect(rest.json.nextCursor).toEqual(expect.any(String));
    const foreign = payload(
      await client.callTool({ name: 'observability_tenant_get_overview', arguments: { orgId: orgB.orgId } }),
    );
    expect(foreign.error.code).toBe('not_found');

    // A tenant cursor opens neither in the person's own Audit Explorer nor for another organization.
    const cursor = encodeURIComponent(rest.json.nextCursor as string);
    const person = await h.api(
      'GET',
      `/observability/audit?cursor=${cursor}`,
      await h.token('observability:read', 'admin-a'),
    );
    expect(person.status).toBe(400);
    expect(person.json.error).toBe('invalid_cursor');
    const adminB = await h.token(TENANT, 'admin-b', 'console');
    const other = await h.api('GET', `/observability/tenant/${orgB.orgId}/audit?cursor=${cursor}`, adminB);
    expect(other.json.error).toBe('invalid_cursor');
  });

  it('refuses the enterprise principal, a member, and drops a member who unlinks', async () => {
    const { h, orgA, alice } = await tenantSetup();
    // An enterprise token never holds the scope, whatever its organization's role grants.
    const enterprise = await h.api('GET', `/observability/tenant/${orgA.orgId}/overview`, alice);
    expect(enterprise.status).toBe(403);
    expect(enterprise.json.error).toBe('insufficient_scope');
    // A linked member holding the scope is not the organization's admin.
    const member = await h.api('GET', `/observability/tenant/${orgA.orgId}/overview`, await h.token(TENANT, 'user-1'));
    expect(member.status).toBe(403);
    expect(member.json.error).toBe('principal_not_allowed');

    expect(
      (await h.api('DELETE', `/ema/links/${orgA.linkId}`, await h.token(MANAGE, 'user-1', 'console'))).status,
    ).toBe(200);
    const adminA = await h.token(TENANT, 'admin-a', 'console');
    const after = await h.api('GET', `/observability/tenant/${orgA.orgId}/audit`, adminA);
    expect(after.status).toBe(200);
    expect(after.json.items).toEqual([]);
    const overview = await h.api('GET', `/observability/tenant/${orgA.orgId}/overview`, adminA);
    expect(overview.json).toMatchObject({ members: { active: 0 }, outcomes: { total: 0 } });
  });
});
