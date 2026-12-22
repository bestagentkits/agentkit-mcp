import { describe, expect, it } from 'vitest';
import { effectiveScopes, enterpriseLabel } from '../../src/auth/principal.js';
import {
  OPERATOR_VIEW_TOOL_NAMES,
  TENANT_VIEW_TOOL_NAMES,
} from '../../src/modules/gateway/observability-view-tools.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { auditRows, countRows, createGatewayHarness, payload, stoppedClock } from './gateway-harness.js';

/**
 * The tenant and operator diagnostics views beside the person's own: each is served only when the
 * instance turns it on, needs its own scope (never observability:read), answers only to the person
 * the instance names for it, and never mixes into the person's own answers.
 */

const READ = 'observability:read';
const TENANT = 'observability:tenant';
const OPERATOR = 'observability:operator';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const ALL_VIEWS = {
  ...ON,
  EMA_ENABLED: 'true',
  EMA_ADMIN_SUBJECTS: 'admin-1',
  OBSERVABILITY_OPERATOR_SUBJECTS: 'op-1',
};
const ORG = '7d0f6a52-6d43-4a39-9c8e-3f1f4c2b9a10';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** A client credentials token, its client id built at runtime. */
const serviceToken = (h: Harness, scope: string) => {
  const client = `aksvc_${'C'.repeat(22)}`;
  return h.issuer.sign(
    { sub: client, client_id: client, principal_type: 'service', owner_type: 'user', owner_id: 'op-1', scope },
    { expiresIn: '60s' },
  );
};
const delegatedToken = (h: Harness, sub: string, scope: string) =>
  h.issuer.sign({ sub, client_id: 'console', scope, act: { sub: 'bot' } });

/** An organization `admin-1` registered, with `members` active links and one pending one. */
async function seedOrg(h: Harness, members: string[], orgId = ORG, owner = 'admin-1') {
  await ensureSchema(h.db);
  const now = Date.now();
  await h.db
    .prepare(
      "INSERT INTO ema_orgs (id, owner, name, audience, created_at, updated_at) VALUES (?, ?, ?, 'https://gw.test/ema', ?, ?)",
    )
    .bind(orgId, owner, `org-${orgId.slice(0, 4)}`, now, now)
    .run();
  const links = [...members.map((member) => ({ member, status: 'active' })), { member: null, status: 'pending' }];
  await h.db.batch(
    links.map(({ member, status }, i) =>
      h.db
        .prepare(
          `INSERT INTO ema_links (id, org_id, issuer_id, enterprise_subject, role, agentkit_subject, status, created_at, updated_at)
           VALUES (?, ?, 'issuer', ?, 'engineer', ?, ?, ?, ?)`,
        )
        .bind(`${orgId}-link-${i}`, orgId, `person-${i}@${orgId}`, member, status, now, now),
    ),
  );
}

/** One audit row of `subject`, through organization `orgId` when it names one. */
async function seedAudit(h: Harness, subject: string, orgId: string | null, outcome = 'success') {
  await ensureSchema(h.db);
  const enterprise = orgId ? enterpriseLabel({ orgId, linkId: `${orgId}-link-0`, grantId: crypto.randomUUID() }) : null;
  await h.db
    .prepare(
      `INSERT INTO audit_events (id, at, subject, client_id, action, target, outcome, detail, principal_kind, enterprise)
       VALUES (?, ?, ?, 'client', 'gateway.tool.invoke', NULL, ?, '{"code":"boom"}', ?, ?)`,
    )
    .bind(crypto.randomUUID(), Date.now() - 60_000, subject, outcome, orgId ? 'enterprise' : 'user', enterprise)
    .run();
}

describe('tenant and operator views: served only when turned on', () => {
  it('serves neither view, nor advertises its scope, with only OBSERVABILITY_ENABLED', async () => {
    const h = await createGatewayHarness(ON);
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.scopes_supported).toContain(READ);
    expect(prm.scopes_supported).not.toContain(TENANT);
    expect(prm.scopes_supported).not.toContain(OPERATOR);
    for (const path of [`/observability/tenant/${ORG}/overview`, '/observability/operator/overview']) {
      // Answered without reading the token, like observability_disabled.
      const res = await h.api('GET', path);
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe('view_disabled');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const tools = (await (await h.mcp(await h.token(`${TENANT} ${OPERATOR}`))).listTools()).tools.map((t) => t.name);
    for (const name of [...TENANT_VIEW_TOOL_NAMES, ...OPERATOR_VIEW_TOOL_NAMES]) expect(tools).not.toContain(name);
  });

  it('answers observability_disabled for the views too with observability off', async () => {
    const h = await createGatewayHarness({ EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'admin-1' });
    const res = await h.api('GET', `/observability/tenant/${ORG}/overview`, await h.token(TENANT, 'admin-1'));
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('observability_disabled');
  });

  it('advertises each scope and its own tools once its view is on', async () => {
    const h = await createGatewayHarness(ALL_VIEWS);
    const prm = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.scopes_supported).toEqual(expect.arrayContaining([READ, TENANT, OPERATOR]));
    const capabilities = (await h.api('GET', '/capabilities')).json;
    const tools = capabilities.tools as { name: string; scopes: string[]; enterprisePrincipals?: boolean }[];
    for (const name of TENANT_VIEW_TOOL_NAMES) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({ scopes: [TENANT], enterprisePrincipals: false });
    }
    for (const name of OPERATOR_VIEW_TOOL_NAMES) {
      expect(tools.find((tool) => tool.name === name)).toMatchObject({
        scopes: [OPERATOR],
        enterprisePrincipals: false,
      });
    }
    // Each scope lists only its own view's tools: the person's tools stay behind observability:read.
    const listed = async (scope: string, sub: string) =>
      (await (await h.mcp(await h.token(scope, sub))).listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('observability_'))
        .sort();
    expect(await listed(TENANT, 'admin-1')).toEqual([...TENANT_VIEW_TOOL_NAMES].sort());
    expect(await listed(OPERATOR, 'op-1')).toEqual([...OPERATOR_VIEW_TOOL_NAMES].sort());
  });
});

describe('tenant and operator views: who may read them', () => {
  it('narrows both view scopes away from every principal but a person signed in directly', () => {
    const scopes = [TENANT, OPERATOR, 'mcp:discover'];
    expect(effectiveScopes('user', scopes)).toEqual(scopes);
    for (const kind of ['delegated', 'service', 'enterprise'] as const) {
      expect(effectiveScopes(kind, scopes), kind).toEqual(['mcp:discover']);
    }
  });

  it('refuses a token without the view scope, a delegated actor and a service principal', async () => {
    const h = await createGatewayHarness(ALL_VIEWS);
    await seedOrg(h, ['user-1']);
    const cases: [string, string, string][] = [
      [`/observability/tenant/${ORG}/overview`, TENANT, 'admin-1'],
      [`/observability/tenant/${ORG}/audit`, TENANT, 'admin-1'],
      ['/observability/operator/overview', OPERATOR, 'op-1'],
      ['/observability/operator/health', OPERATOR, 'op-1'],
    ];
    for (const [path, scope, sub] of cases) {
      expect((await h.api('GET', path)).status, path).toBe(401);
      // observability:read, mcp:manage or the other view's scope never stand in for this one.
      const other = scope === TENANT ? OPERATOR : TENANT;
      for (const held of [READ, `${MANAGE} ${AGENT}`, other]) {
        const refused = await h.api('GET', path, await h.token(held, sub));
        expect(refused.status, `${path} ${held}`).toBe(403);
        expect(refused.json.error).toBe('insufficient_scope');
        expect(refused.headers.get('www-authenticate')).toContain(`scope="${scope}"`);
      }
      // The scope is narrowed away from a delegated actor and a service principal.
      for (const bearer of [await delegatedToken(h, sub, scope), await serviceToken(h, scope)]) {
        const refused = await h.api('GET', path, bearer);
        expect(refused.status, path).toBe(403);
        expect(refused.json.error).toBe('insufficient_scope');
      }
      const allowed = await h.api('GET', path, await h.token(scope, sub));
      expect(allowed.status, path).toBe(200);
      expect(allowed.headers.get('cache-control')).toBe('no-store');
    }
    // Read only: no other method is served.
    expect((await h.api('POST', '/observability/operator/overview', await h.token(OPERATOR, 'op-1'))).status).toBe(404);
  });

  it('refuses a person the instance does not name for the view, and audits it', async () => {
    const h = await createGatewayHarness(ALL_VIEWS);
    await seedOrg(h, ['user-1']);
    const tenant = await h.api('GET', `/observability/tenant/${ORG}/overview`, await h.token(TENANT, 'user-1'));
    expect(tenant.status).toBe(403);
    expect(tenant.json.error).toBe('principal_not_allowed');
    const operator = await h.api('GET', '/observability/operator/overview', await h.token(OPERATOR, 'admin-1'));
    expect(operator.status).toBe(403);
    expect(operator.json.error).toBe('principal_not_allowed');
    const client = await h.mcp(await h.token(OPERATOR, 'user-1'));
    const tool = payload(await client.callTool({ name: 'observability_operator_get_health', arguments: {} }));
    expect(tool.error.code).toBe('principal_not_allowed');
    expect(tool.error.remediation).toContain('OBSERVABILITY_OPERATOR_SUBJECTS');
    expect((await auditRows(h, 'gateway.observability.tenant.query')).map((row) => row.outcome)).toEqual(['denied']);
    expect((await auditRows(h, 'gateway.observability.operator.query')).map((row) => row.detail.reason)).toEqual([
      'principal_not_allowed',
      'principal_not_allowed',
    ]);
  });

  it("answers another admin's organization like a missing one", async () => {
    const h = await createGatewayHarness({ ...ALL_VIEWS, EMA_ADMIN_SUBJECTS: 'admin-1,admin-2' });
    const other = crypto.randomUUID();
    await seedOrg(h, ['user-1']);
    await seedOrg(h, ['user-2'], other, 'admin-2');
    await seedAudit(h, 'user-2', other);
    const bearer = await h.token(TENANT, 'admin-1');
    const foreign = await h.api('GET', `/observability/tenant/${other}/audit`, bearer);
    const missing = await h.api('GET', `/observability/tenant/${crypto.randomUUID()}/audit`, bearer);
    const malformed = await h.api('GET', '/observability/tenant/not%20an%20id/audit', bearer);
    expect(foreign.status).toBe(404);
    expect(foreign.json).toEqual(missing.json);
    expect(malformed.json).toEqual(missing.json);
  });

  it('charges every view read, refused ones included, to the observability_query limit', async () => {
    const h = await createGatewayHarness(ALL_VIEWS, {
      now: stoppedClock(),
      rateLimits: { observability_query: [{ windowMs: 60_000, limit: 2 }] },
    });
    const bearer = await h.token(OPERATOR, 'op-1');
    expect((await h.api('GET', '/observability/operator/health', bearer)).status).toBe(200);
    expect((await h.api('GET', '/observability/operator/overview', bearer)).status).toBe(200);
    const refused = await h.api('GET', '/observability/operator/health', bearer);
    expect(refused.status).toBe(429);
    expect(refused.json.error).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await auditRows(h, 'gateway.observability.query')).toHaveLength(1);
  });
});

describe('tenant and operator views: what they show', () => {
  it("shows the operator instance-wide aggregates and exact process health, never an owner's records", async () => {
    const h = await createGatewayHarness(ALL_VIEWS);
    for (const sub of ['user-1', 'user-2']) {
      expect((await h.addConnection(await h.token(MANAGE, sub, 'console'))).status).toBe(201);
      const agent = await h.mcp(await h.token(AGENT, sub));
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });
    }
    await seedAudit(h, 'user-1', null, 'error');
    await seedAudit(h, 'user-2', null, 'error');
    const bearer = await h.token(OPERATOR, 'op-1');
    const overview = await h.api('GET', '/observability/operator/overview', bearer);
    expect(overview.status).toBe(200);
    const rows = await countRows(h, 'SELECT COUNT(*) AS n FROM audit_events');
    expect(overview.json).toMatchObject({
      schema: 'diagnostics/v1',
      outcomes: { total: rows },
      connections: { total: 2 },
      approvals: { pending: 0 },
      jobs: { failed: 0 },
      eventDeliveries: null,
    });
    expect(overview.json.activeOwners).toBeGreaterThanOrEqual(2);
    expect(overview.json.errors).toContainEqual(
      expect.objectContaining({ action: 'gateway.tool.invoke', errorCode: 'boom', count: 2 }),
    );
    // Aggregates only: no record, record id or owner id.
    const text = JSON.stringify(overview.json);
    expect(text).not.toMatch(/user-1|user-2|sampleId|recentErrors|"items"/);

    const health = await h.api('GET', '/observability/operator/health', bearer);
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      recording: { scope: 'process', droppedSecurityRecords: 0 },
      exporter: { traces: null, metrics: null, logs: null },
      connections: { total: 2, healthy: 2 },
    });
    expect(JSON.stringify(health.json)).not.toMatch(/user-1|user-2/);

    const client = await h.mcp(bearer);
    const tool = payload(await client.callTool({ name: 'observability_operator_get_overview', arguments: {} }));
    const { window: _toolWindow, ...toolRest } = tool;
    const { window: _restWindow, ...restRest } = overview.json;
    expect(toolRest).toEqual(restRest);
  });

  it("keeps the person's own view unchanged and free of other owners", async () => {
    const h = await createGatewayHarness(ALL_VIEWS);
    await seedOrg(h, ['user-1']);
    await seedAudit(h, 'user-1', ORG);
    await seedAudit(h, 'user-1', null);
    await seedAudit(h, 'user-2', null);
    // The person sees all of their own rows (through the organization too), and nobody else's.
    const own = await h.api('GET', '/observability/audit', await h.token(READ, 'user-1'));
    expect(own.json.items).toHaveLength(2);
    // The admin's own view holds none of the members' rows, and the tenant view none of the admin's.
    const admin = await h.api('GET', '/observability/audit', await h.token(READ, 'admin-1'));
    expect(admin.json.items).toEqual([]);
    const tenant = await h.api('GET', `/observability/tenant/${ORG}/audit`, await h.token(TENANT, 'admin-1'));
    expect(tenant.json.items).toHaveLength(1);
    expect(tenant.json.items[0].principal.enterprise.startsWith(`org:${ORG}/`)).toBe(true);
  });

  it('binds no member list and at most 100 values in any statement, however many members an organization has', async () => {
    let largest = 0;
    let membersBound = false;
    const measured = (db: SqlDatabase): SqlDatabase => ({
      prepare: (sql) => {
        const statement = db.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values) => {
          largest = Math.max(largest, values.length);
          if (values.some((value) => typeof value === 'string' && value.startsWith('member-'))) membersBound = true;
          return bind(...values);
        };
        return statement;
      },
      batch: (statements: SqlStatement[]) => db.batch(statements),
    });
    const h = await createGatewayHarness(ALL_VIEWS, {}, { wrapDb: measured });
    const members = Array.from({ length: 150 }, (_, i) => `member-${i}`);
    // Seeded through the raw database, so only the view's own statements are measured.
    await seedOrg(h, members);
    for (const member of members.slice(0, 120)) await seedAudit(h, member, ORG);
    const bearer = await h.token(TENANT, 'admin-1');
    const overview = await h.api('GET', `/observability/tenant/${ORG}/overview`, bearer);
    expect(overview.json).toMatchObject({ members: { active: 150, pending: 1 }, outcomes: { total: 120 } });
    const filtered = await h.api(
      'GET',
      `/observability/tenant/${ORG}/audit?limit=100&action=gateway.tool.*&outcome=success&tool=echo`,
      bearer,
    );
    expect(filtered.status).toBe(200);
    const page = await h.api('GET', `/observability/tenant/${ORG}/audit?limit=100`, bearer);
    expect(page.json.items).toHaveLength(100);
    const next = await h.api(
      'GET',
      `/observability/tenant/${ORG}/audit?cursor=${encodeURIComponent(page.json.nextCursor)}`,
      bearer,
    );
    expect(next.json.items).toHaveLength(20);
    // A tenant cursor never opens in the same admin's person Audit Explorer.
    const crossed = await h.api(
      'GET',
      `/observability/audit?cursor=${encodeURIComponent(page.json.nextCursor)}`,
      await h.token(READ, 'admin-1'),
    );
    expect(crossed.status).toBe(400);
    expect(crossed.json.error).toBe('invalid_cursor');
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThanOrEqual(100);
    expect(membersBound).toBe(false);
  });
});
