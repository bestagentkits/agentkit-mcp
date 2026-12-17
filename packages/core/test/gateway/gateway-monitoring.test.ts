import { describe, expect, it } from 'vitest';
import { incidentIdFor } from '../../src/modules/gateway/attention-inbox.js';
import { fingerprintOf } from '../../src/modules/gateway/attention-signals.js';
import { affectedProfiles } from '../../src/modules/gateway/monitoring-impact.js';
import { monitoredState } from '../../src/modules/gateway/monitoring-view.js';
import { BUILTIN_DEFAULT_PROFILE, type ExposureProfile } from '../../src/modules/gateway/profile-store.js';
import { API_KEY } from '../upstream/fake-upstream.js';
import { createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/** Connection monitoring: breaking upstream changes, their impact and monitored connection health. */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';
const ON = { OBSERVABILITY_ENABLED: 'true', GATEWAY_MONITORING_ENABLED: 'true' };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const CHANGED_TEXT = 'Echo text back, now with a required locale';

async function setup(env: Record<string, string> = ON) {
  const outage = { on: false };
  const h = await createGatewayHarness(
    env,
    {},
    {
      intercept: (request) => {
        if (outage.on && new URL(request.url).hostname === 'upstream.test') throw new TypeError('fetch failed');
        return undefined;
      },
    },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { ...h, outage, manager, connectionId: added.json.connection.id as string };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** Remove `fails` upstream and redefine `echo`, then refresh. */
async function breakUpstream(h: Harness) {
  h.tools.current = h.tools.current
    .filter((tool) => tool.name !== 'fails')
    .map((tool) => (tool.name === 'echo' ? { ...tool, description: CHANGED_TEXT } : tool));
  const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
  expect(refreshed.status).toBe(200);
  expect(refreshed.json.catalog).toMatchObject({ changed: 1, removed: 1 });
}

async function incidents(h: Harness, status = 'active', sub = 'user-1'): Promise<Payload[]> {
  const page = await h.api('GET', `/observability/incidents?status=${status}`, await h.token(READ, sub));
  expect(page.status).toBe(200);
  return page.json.items;
}

async function toolStates(h: Harness) {
  const listed = await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager);
  return Object.fromEntries(listed.json.items.map((tool: Payload) => [tool.name, tool.state]));
}

describe('connection monitoring', () => {
  it('raises one breaking-change incident with its affected references and recovers once reviewed', async () => {
    const h = await setup();
    const profile = await h.api('POST', '/profiles', h.manager, {
      name: 'agents',
      pinned: [`${h.connectionId}/echo`],
    });
    expect(profile.status).toBe(201);
    await breakUpstream(h);

    const [incident, ...others] = await incidents(h);
    expect(others).toEqual([]);
    expect(incident).toMatchObject({
      rule: 'breaking_change',
      severity: 'error',
      status: 'open',
      resource: { type: 'connection', id: h.connectionId, name: 'upstream' },
      facts: {
        removedTools: 1,
        changedTools: 1,
        profilesReferencing: 1,
        profilesExposing: 0,
        skillDependencies: 'unknown',
        impactPath: `/api/v1/connections/${h.connectionId}/impact`,
        reviewPath: `/console/connections/${h.connectionId}`,
      },
      nextStep: { method: 'GET', path: `/api/v1/connections/${h.connectionId}/impact` },
    });
    expect(incident?.nextStep.description).toContain(`PATCH /api/v1/connections/${h.connectionId}/tools/{name}`);

    // Repeated checks keep the one incident.
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const again = await incidents(h);
    expect(again.map((row) => [row.id, row.rule, row.reopenCount])).toEqual([[incident?.id, 'breaking_change', 0]]);

    const impact = await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager);
    expect(impact.status).toBe(200);
    expect(impact.json.impact).toMatchObject({
      connectionId: h.connectionId,
      health: { state: 'healthy', category: 'healthy', credential: { type: 'api_key', state: 'valid' } },
      catalog: { stale: false, refreshFailures: 0 },
      change: { id: incident?.facts.changeId, removed: 1, changed: 1, truncated: false },
      profiles: [{ name: 'agents', relation: 'pinned', tools: ['echo'] }],
      skills: { status: 'unknown' },
      review: { toolsPath: `/api/v1/connections/${h.connectionId}/tools` },
      incident: { id: incident?.id, status: 'open', path: `/api/v1/observability/incidents/${incident?.id}` },
    });
    const tools = impact.json.impact.change.tools as Payload[];
    expect(tools.map((tool) => [tool.name, tool.change])).toEqual([
      ['echo', 'changed'],
      ['fails', 'removed'],
    ]);
    // Gateway-written facts only: no credential and no upstream text.
    for (const body of [JSON.stringify(impact.json), JSON.stringify(await incidents(h))]) {
      expect(body).not.toContain(API_KEY);
      expect(body).not.toContain(CHANGED_TEXT);
    }

    // Nothing is applied for the owner: the changed tool stays quarantined, the removed one stale.
    expect(await toolStates(h)).toMatchObject({ echo: 'quarantined', fails: 'stale' });
    const agent = await h.mcp(await h.token(AGENT));
    const call = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: {} },
    });
    expect(payload(call).error).toBeDefined();

    // Approving the reviewed definition and disabling the removed tool recovers the incident.
    const echo = tools.find((tool) => tool.name === 'echo');
    const approved = await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: echo?.fingerprint,
    });
    expect(approved.status).toBe(200);
    expect((await incidents(h))[0]?.facts).toMatchObject({ removedTools: 1, changedTools: 0 });
    await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, { enabled: false });
    expect(await incidents(h)).toEqual([]);
    const [resolved] = await incidents(h, 'resolved');
    expect(resolved).toMatchObject({ id: incident?.id, status: 'resolved', resolution: 'recovered' });
    expect((await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact.change).toMatchObject({
      id: null,
      tools: [],
    });
  });

  it('leads from a breaking change to the recent failed calls of the affected tools, with their trace ids', async () => {
    const h = await setup();
    const agent = await h.mcp(await h.token(AGENT));
    const echo = () =>
      agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });
    // Two calls fail while the upstream is down; one succeeds after it is back.
    h.outage.on = true;
    await echo();
    await echo();
    h.outage.on = false;
    await echo();
    await breakUpstream(h);
    const impact = (await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact;
    const failures = impact.recentFailures as Payload[];
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure).toMatchObject({ tool: 'echo', invocationId: expect.any(String), chainPath: null });
      expect(failure.traceId).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(failures[0]?.traceId).not.toBe(failures[1]?.traceId);
    // Each trace id is the stored trace of that call.
    const reader = await h.token(READ);
    expect((await h.api('GET', `/observability/traces/${failures[0]?.traceId}`, reader)).status).toBe(200);
    // Another owner's impact read is refused, so their failures never show.
    expect((await h.api('GET', `/connections/${h.connectionId}/impact`, await h.token(MANAGE, 'user-2'))).status).toBe(
      404,
    );
  });

  it('recovers when the upstream restores the approved definitions', async () => {
    const h = await setup();
    const original = h.tools.current;
    await breakUpstream(h);
    expect((await incidents(h)).map((row) => row.rule)).toEqual(['breaking_change']);
    h.tools.current = original;
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(await incidents(h)).toEqual([]);
    expect(await toolStates(h)).toMatchObject({ echo: 'active', fails: 'active' });
  });

  it('keeps the previous catalog during an upstream outage instead of reporting tools removed', async () => {
    const h = await setup();
    h.outage.on = true;
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.status).toBe(502);
    expect(await toolStates(h)).toEqual({ echo: 'active', fails: 'active', search_pull_requests: 'active' });

    const impact = (await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact;
    expect(impact.health).toMatchObject({ state: 'unreachable', category: 'offline', status: 'error' });
    expect(impact.catalog).toMatchObject({ stale: true, refreshFailures: 1 });
    expect(impact.change).toMatchObject({ removed: 0, changed: 0, tools: [] });
    expect((await incidents(h)).map((row) => row.rule)).toEqual(['connection_failure']);
  });

  it('refuses a tool list none of whose definitions can be read, keeping the catalog', async () => {
    const h = await setup();
    h.tools.current = [{ name: 'not a valid name!', inputSchema: OBJECT }];
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.status).toBe(502);
    expect(refreshed.json.error).toBe('protocol_error');
    expect(refreshed.json.message).not.toContain('not a valid name!');
    expect(await toolStates(h)).toEqual({ echo: 'active', fails: 'active', search_pull_requests: 'active' });
    const impact = (await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact;
    expect(impact.health).toMatchObject({ state: 'service_failed', category: 'failing' });
    expect(impact.catalog.stale).toBe(true);
    expect((await incidents(h)).map((row) => row.rule)).toEqual(['connection_failure']);

    // A readable app-only definition does not make the model-visible list readable.
    const appOnly = { name: 'app_view', inputSchema: OBJECT, _meta: { ui: { visibility: ['app'] } } };
    h.tools.current = [{ name: 'not a valid name!', inputSchema: OBJECT }, appOnly];
    const mixed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(mixed.status).toBe(502);
    expect(mixed.json.error).toBe('protocol_error');
    expect(await toolStates(h)).toEqual({ echo: 'active', fails: 'active', search_pull_requests: 'active' });

    // An empty list is a real answer and still applied.
    h.tools.current = [];
    expect((await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager)).json.catalog).toMatchObject({
      total: 0,
      removed: 3,
    });
  });

  it('reports a connection never checked as neither healthy nor failed', async () => {
    const h = await setup();
    await h.db
      .prepare(
        "UPDATE upstream_connections SET status = 'pending', last_success_at = NULL, last_error_at = NULL WHERE id = ?",
      )
      .bind(h.connectionId)
      .run();
    const impact = (await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact;
    expect(impact.health).toMatchObject({ state: 'unchecked', category: 'unknown', status: 'pending' });
  });

  it('offers no incident route while observability is off', async () => {
    const h = await setup({ GATEWAY_MONITORING_ENABLED: 'true' });
    await breakUpstream(h);
    // An incident raised while observability was on is still named, without the route it lacks now.
    const fingerprint = fingerprintOf({
      rule: 'breaking_change',
      resourceType: 'connection',
      resourceId: h.connectionId,
    });
    const id = await incidentIdFor('user-1', fingerprint);
    await h.db
      .prepare(
        `INSERT INTO attention_incidents (id, owner, fingerprint, rule, severity, resource_type, resource_id, status,
           detail, first_seen_at, last_seen_at, updated_at)
         VALUES (?, 'user-1', ?, 'breaking_change', 'error', 'connection', ?, 'open', '{}', 1, 1, 1)`,
      )
      .bind(id, fingerprint, h.connectionId)
      .run();
    const impact = (await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).json.impact;
    expect(impact.change).toMatchObject({ removed: 1, changed: 1 });
    expect(impact.incident).toEqual({ id, status: 'open' });
  });

  it("keeps another owner's connection, impact and incident out of reach", async () => {
    const h = await setup();
    await breakUpstream(h);
    expect(await incidents(h)).toHaveLength(1);
    const other = await h.token(MANAGE, 'user-2', 'console');
    const refused = await h.api('GET', `/connections/${h.connectionId}/impact`, other);
    expect(refused.status).toBe(404);
    expect(refused.json.error).toBe('not_found');
    expect(await incidents(h, 'all', 'user-2')).toEqual([]);
  });

  it('changes nothing with the flag off', async () => {
    const h = await setup({ OBSERVABILITY_ENABLED: 'true' });
    await breakUpstream(h);
    expect((await h.api('GET', `/connections/${h.connectionId}/impact`, h.manager)).status).toBe(404);
    expect((await incidents(h)).map((row) => row.rule)).toEqual(['schema_drift']);
    // An unreadable list is applied as before: every tool leaves the catalog.
    h.tools.current = [{ name: 'not a valid name!', inputSchema: OBJECT }];
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.catalog).toMatchObject({ total: 0, skipped: 1 });
  });
});

describe('monitored connection state', () => {
  const now = 1_800_000_000_000;
  const base = {
    enabled: true,
    status: 'connected' as const,
    lastErrorCode: null,
    lastSuccessAt: now - 1000,
    lastErrorAt: null,
    authType: 'oauth' as const,
  };
  const grant = (expiresAt: number | null, refreshable = false) => ({
    issuer: 'https://issuer.test',
    resource: 'https://upstream.test/mcp',
    scope: null,
    expiresAt,
    refreshable,
    registration: 'dynamic' as const,
    obtainedAt: now - 10_000,
  });
  const day = 86_400_000;

  it('tells an expired or expiring grant from a healthy or renewable one', () => {
    expect(monitoredState(base, grant(now - 1), now, day)).toEqual({
      state: 'credential_expired',
      credential: 'expired',
    });
    expect(monitoredState(base, grant(now + 3_600_000), now, day)).toEqual({
      state: 'credential_expiring',
      credential: 'expiring',
    });
    expect(monitoredState(base, grant(now - 1, true), now, day)).toEqual({ state: 'healthy', credential: 'valid' });
    expect(monitoredState(base, null, now, day)).toEqual({ state: 'healthy', credential: 'unknown' });
  });

  it('keeps authentication failures, service failures and offline upstreams apart', () => {
    expect(monitoredState({ ...base, status: 'auth_required' }, null, now, day)).toEqual({
      state: 'auth_failed',
      credential: 'rejected',
    });
    const error = { ...base, authType: 'api_key' as const, status: 'error' as const };
    expect(monitoredState({ ...error, lastErrorCode: 'invalid_grant' }, null, now, day).state).toBe('auth_failed');
    expect(monitoredState({ ...error, lastErrorCode: 'timeout' }, null, now, day).state).toBe('unreachable');
    expect(monitoredState({ ...error, lastErrorCode: 'protocol_error' }, null, now, day).state).toBe('service_failed');
    expect(monitoredState({ ...error, lastErrorCode: 'blocked_destination' }, null, now, day).state).toBe(
      'service_failed',
    );
    // A held renewal lease or a cancelled check says nothing about the upstream.
    expect(monitoredState({ ...error, lastErrorCode: 'renewal_busy' }, null, now, day).state).toBe('unknown');
    expect(monitoredState({ ...error, lastErrorCode: 'cancelled' }, null, now, day).state).toBe('unknown');
    expect(monitoredState({ ...base, enabled: false }, null, now, day).state).toBe('disabled');
    expect(
      monitoredState({ ...base, status: 'pending', lastSuccessAt: null, lastErrorAt: null }, null, now, day).state,
    ).toBe('unchecked');
  });
});

describe('affected profiles', () => {
  const profile = (fields: Partial<ExposureProfile>): ExposureProfile => ({
    ...BUILTIN_DEFAULT_PROFILE,
    id: 'p',
    isDefault: false,
    ...fields,
  });

  it('reports each profile once with its strongest relation to the broken tools', () => {
    const profiles = [
      profile({ name: 'pins', pinned: ['c1/echo'], tools: ['c1/fails'] }),
      profile({ name: 'lists', tools: ['c1/fails', 'c1/ok'] }),
      profile({ name: 'all' }),
      profile({ name: 'other', connections: ['c2'] }),
      profile({ name: 'unrelated', tools: ['c1/ok'], isDefault: true }),
    ];
    expect(affectedProfiles(profiles, BUILTIN_DEFAULT_PROFILE, 'c1', ['echo', 'fails'])).toEqual([
      { id: 'p', name: 'pins', isDefault: false, relation: 'pinned', tools: ['echo', 'fails'] },
      { id: 'p', name: 'lists', isDefault: false, relation: 'listed', tools: ['fails'] },
      { id: 'p', name: 'all', isDefault: false, relation: 'connection', tools: [] },
    ]);
    // Without a stored default the built-in default serves the owner and exposes every connection,
    // whether no profile is stored or only non-default ones are.
    const builtin = { id: null, name: 'default', isDefault: true, relation: 'connection', tools: [] };
    expect(affectedProfiles([], BUILTIN_DEFAULT_PROFILE, 'c1', ['echo'])).toEqual([builtin]);
    expect(
      affectedProfiles([profile({ name: 'other', connections: ['c2'] })], BUILTIN_DEFAULT_PROFILE, 'c1', ['echo']),
    ).toEqual([builtin]);
    expect(affectedProfiles(profiles, BUILTIN_DEFAULT_PROFILE, 'c1', [])).toEqual([]);
  });
});
