import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { parseConfig } from '../../src/config.js';
import { DEFAULT_DECISION_CONFIG, type DecisionRule } from '../../src/decisions/decision-config.js';
import { MAX_TOOL_CANDIDATES, mcpAccess } from '../../src/modules/gateway/capability-candidates.js';
import { contextLoader, type GatewayContext } from '../../src/modules/gateway/context.js';
import { readVisibleDecisionConfig, testDecision } from '../../src/modules/gateway/decision-service.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { RESOURCE } from '../helpers.js';
import {
  auditRows,
  countRows,
  createGatewayHarness,
  KEYRING,
  type Payload,
  payload,
  stoppedClock,
  stubResolver,
} from './gateway-harness.js';

/**
 * Unified capability search and the Decision Layer, end to end: answers only ever name capabilities
 * the caller may use (scopes, enabled state, policy, exposure profile, owner), the config changes
 * only with its durable audit record, and searches and routes count against their own limit.
 */

const OWNER = 'user-1';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const AGENT_WITH_SKILLS = 'mcp:discover mcp:invoke skills:read';
const SERVICE_CLIENT = 'aksvc_DDDDDDDDDDDDDDDDDDDDDD';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

afterEach(() => vi.restoreAllMocks());

async function setup(module: GatewayModuleOptions = {}, env: Record<string, string> = {}) {
  const h = await createGatewayHarness(env, module, { content: { calls: [] } });
  const manager = await h.token(MANAGE, OWNER, 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  expect((await h.api('PATCH', `/connections/${connectionId}`, manager, { autoApproveContent: true })).status).toBe(
    200,
  );
  expect((await h.api('POST', `/connections/${connectionId}/refresh`, manager)).status).toBe(200);
  return { ...h, manager, connectionId };
}

async function search(h: Harness, scope: string, query: string, extra: Payload = {}, sub = OWNER) {
  const client = await h.mcp(await h.token(scope, sub, 'agent'));
  return payload(await client.callTool({ name: 'capabilities_search', arguments: { query, ...extra } }));
}

const idsOf = (entries: Payload[]) => entries.map((entry) => entry.id as string);

const SEARCH_PR = 'tool:upstream/search_pull_requests';

describe('decision tools', () => {
  it('are listed for mcp:discover only', async () => {
    // Listing everything: the test and config reads are otherwise listed once a config is saved.
    const h = await setup({}, { GATEWAY_LIST_ALL_TOOLS: 'true' });
    const names = async (scope: string) =>
      (await (await h.mcp(await h.token(scope, OWNER, 'agent'))).listTools()).tools.map((tool) => tool.name);
    for (const name of ['capabilities_search', 'decisions_route', 'decisions_test', 'decisions_get_config']) {
      expect(await names(AGENT)).toContain(name);
      expect(await names('skills:read')).not.toContain(name);
    }
    const listed = (await (await h.mcp(await h.token(AGENT, OWNER, 'agent'))).listTools()).tools;
    const route = listed.find((tool) => tool.name === 'decisions_route');
    expect(route?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  it('searches tools, skills, resources and prompts in one ranked list', async () => {
    const h = await setup();
    const tools = await search(h, AGENT_WITH_SKILLS, 'search pull requests');
    expect(tools.results[0]).toMatchObject({
      kind: 'tool',
      id: SEARCH_PR,
      connection: 'upstream',
      trust: { level: 'upstream', risk: 'read', approvalRequired: false },
      use: { via: 'mcp_call_tool', ref: { server: 'upstream', tool: 'search_pull_requests' } },
    });
    const skills = await search(h, AGENT_WITH_SKILLS, 'conventional commits');
    expect(skills.results[0]).toMatchObject({ kind: 'skill', name: 'conventional-commits' });
    const gatewayPrompt = await search(h, AGENT_WITH_SKILLS, 'find a connected tool', { kinds: ['prompt'] });
    expect(idsOf(gatewayPrompt.results)).toContain('prompt:gateway_find_tool');
    const upstreamPrompt = await search(h, AGENT_WITH_SKILLS, 'summarize a text', { kinds: ['prompt'] });
    expect(upstreamPrompt.results[0]).toMatchObject({ kind: 'prompt', name: 'summarize', connection: 'upstream' });
    const upstreamResource = await search(h, AGENT_WITH_SKILLS, 'read me', { kinds: ['resource'] });
    expect(upstreamResource.results[0]).toMatchObject({ kind: 'resource', name: 'readme', connection: 'upstream' });
    expect(upstreamResource.results.every((entry: Payload) => entry.kind === 'resource')).toBe(true);
  });

  it('narrows the candidate set to what the token grants', async () => {
    const h = await setup();
    // Without skills:read no skill; with discover alone no upstream tool or content either.
    expect(idsOf((await search(h, AGENT, 'conventional commits')).results)).toEqual([]);
    const discoverOnly = await search(h, 'mcp:discover skills:read', 'search pull requests summarize read me');
    expect(discoverOnly.results.some((entry: Payload) => entry.connection !== null)).toBe(false);
    // The policy summary shows the whole rule set, so it needs mcp:manage as reading it does.
    const agentOnly = await search(h, AGENT, 'policy rules');
    expect(agentOnly.results.some((entry: Payload) => entry.name === 'gateway_policy_summary')).toBe(false);
    const managing = await search(h, `${AGENT} ${MANAGE}`, 'policy rules');
    expect(managing.results.some((entry: Payload) => entry.name === 'gateway_policy_summary')).toBe(true);
  });

  it('flags a tool that needs approval and drops one a policy denies', async () => {
    const h = await setup();
    const risky = await search(h, AGENT, 'unknown risk');
    expect(risky.results[0]).toMatchObject({ id: 'tool:upstream/fails', trust: { approvalRequired: true } });
    const denied = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/search_pull_requests`,
      action: 'invoke',
      effect: 'deny',
    });
    expect(denied.status).toBe(201);
    expect(idsOf((await search(h, AGENT, 'search pull requests')).results)).not.toContain(SEARCH_PR);
  });

  it('drops a disabled tool, a disabled connection and a tool outside the exposure profile', async () => {
    const h = await setup();
    const disabledTool = await h.api('PATCH', `/connections/${h.connectionId}/tools/search_pull_requests`, h.manager, {
      enabled: false,
    });
    expect(disabledTool.status).toBe(200);
    expect(idsOf((await search(h, AGENT, 'search pull requests')).results)).not.toContain(SEARCH_PR);

    const profile = await h.api('POST', '/profiles', h.manager, {
      name: 'echo-only',
      tools: [`${h.connectionId}/echo`],
      isDefault: true,
    });
    expect(profile.status).toBe(201);
    const outside = await search(h, AGENT, 'echo text unknown risk', { kinds: ['tool'] });
    expect(idsOf(outside.results)).toEqual(['tool:upstream/echo']);

    expect((await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false })).status).toBe(200);
    expect((await search(h, AGENT, 'echo text', { kinds: ['tool'] })).results).toEqual([]);
  });

  it('never shows another owner’s capabilities or config', async () => {
    const h = await setup();
    const put = await h.api('PUT', '/decisions/config', h.manager, {
      ...DEFAULT_DECISION_CONFIG,
      rules: [{ effect: 'prefer', kind: 'skill', weight: 3 }],
    });
    expect(put.status).toBe(200);
    const stranger = await h.mcp(await h.token(AGENT_WITH_SKILLS, 'user-2', 'agent'));
    const found = payload(
      await stranger.callTool({ name: 'capabilities_search', arguments: { query: 'search pull requests echo' } }),
    );
    expect(found.results.some((entry: Payload) => entry.connection !== null)).toBe(false);
    const routed = payload(
      await stranger.callTool({ name: 'decisions_route', arguments: { task: 'search pull requests' } }),
    );
    expect(routed.recommendations.some((entry: Payload) => entry.kind === 'tool')).toBe(false);
    const config = payload(await stranger.callTool({ name: 'decisions_get_config', arguments: {} }));
    expect(config).toMatchObject({ isDefault: true, revision: 0, config: DEFAULT_DECISION_CONFIG });
    const strangerManager = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/decisions/config', strangerManager)).json.revision).toBe(0);
    expect((await h.api('GET', '/capability-search?query=echo', strangerManager)).json.results).toEqual([]);
  });

  it('routes with an explanation and applies stored preference rules', async () => {
    const h = await setup();
    const agent = await h.mcp(await h.token(AGENT_WITH_SKILLS, OWNER, 'agent'));
    const route = async () =>
      payload(await agent.callTool({ name: 'decisions_route', arguments: { task: 'search pull requests' } }));
    const plain = await route();
    expect(plain).toMatchObject({ strategy: 'deterministic', fallback: null, truncated: false });
    expect(plain.recommendations[0]).toMatchObject({
      rank: 1,
      id: SEARCH_PR,
      identity: { digest: expect.any(String) },
      rationale: { relevance: 1, rules: [] },
    });
    expect(
      (
        await h.api('PUT', '/decisions/config', h.manager, {
          ...DEFAULT_DECISION_CONFIG,
          rules: [{ effect: 'avoid', connection: 'upstream', weight: 10 }],
        })
      ).status,
    ).toBe(200);
    const avoided = await route();
    const tool = avoided.recommendations.find((entry: Payload) => entry.id === SEARCH_PR);
    expect(tool?.rationale.rules).toEqual([{ index: 0, effect: 'avoid', adjustment: -1 }]);
  });

  it('dry-runs a config without storing it', async () => {
    const h = await setup();
    const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
    const config = { maxRecommendations: 1, kinds: ['tool'], rules: [] };
    const result = payload(
      await agent.callTool({ name: 'decisions_test', arguments: { task: 'search pull requests', config } }),
    );
    expect(result).toMatchObject({ dryRun: true, configSource: 'supplied', config });
    expect(idsOf(result.recommendations)).toEqual([SEARCH_PR]);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_configs')).toBe(0);
    const rest = await h.api('POST', '/decisions/test', h.manager, { task: 'search pull requests' });
    expect(rest.status).toBe(200);
    expect(rest.json).toMatchObject({ dryRun: true, configSource: 'default' });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_configs')).toBe(0);
  });
});

describe('decision REST routes', () => {
  it('search and route behind mcp:manage, skills only with skills:read', async () => {
    const h = await setup();
    const agentToken = await h.token(AGENT, OWNER, 'agent');
    expect((await h.api('GET', '/capability-search?query=echo', agentToken)).status).toBe(403);
    const found = await h.api('GET', '/capability-search?query=search%20pull%20requests&kinds=tool,skill', h.manager);
    expect(found.status).toBe(200);
    expect(found.json.results[0].id).toBe(SEARCH_PR);
    expect(found.json.results.some((entry: Payload) => entry.kind === 'skill')).toBe(false);
    const withSkills = await h.token(`${MANAGE} skills:read`, OWNER, 'console');
    const skills = await h.api('GET', '/capability-search?query=conventional%20commits', withSkills);
    expect(skills.json.results[0]).toMatchObject({ kind: 'skill', name: 'conventional-commits' });
    const routed = await h.api('GET', '/decisions/route?task=search%20pull%20requests&limit=1', h.manager);
    expect(routed.status).toBe(200);
    expect(idsOf(routed.json.recommendations)).toEqual([SEARCH_PR]);
    for (const query of [
      '',
      '?query=a&query=b',
      '?query=x&limit=0',
      '?query=x&kinds=tool,widget',
      '?query=x&other=1',
    ]) {
      const refused = await h.api('GET', `/capability-search${query}`, h.manager);
      expect(refused.status, query).toBe(400);
      expect(refused.json.error).toBe('invalid_request');
    }
  });

  it('changes the config with one audit record, refusing a stale revision and invalid rules', async () => {
    const h = await setup();
    const before = await h.api('GET', '/decisions/config', h.manager);
    expect(before.json).toMatchObject({ revision: 0, isDefault: true, updatedAt: null });
    const config = { maxRecommendations: 3, kinds: ['tool', 'skill'], rules: [{ effect: 'prefer', kind: 'skill' }] };
    const first = await h.api('PUT', '/decisions/config', h.manager, { ...config, revision: 0 });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ revision: 1, isDefault: false, config });
    expect(await auditRows(h, 'gateway.decisions.config.update')).toEqual([
      {
        outcome: 'success',
        target: 'decision_config',
        detail: expect.objectContaining({ maxRecommendations: 3, kinds: 'tool,skill', rules: 1 }),
      },
    ]);
    const stale = await h.api('PUT', '/decisions/config', h.manager, { ...config, revision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('conflict');
    const second = await h.api('PUT', '/decisions/config', h.manager, {
      ...config,
      maxRecommendations: 4,
      revision: 1,
    });
    expect(second.json, JSON.stringify(second.json)).toMatchObject({ revision: 2 });
    const blind = await h.api('PUT', '/decisions/config', h.manager, config);
    expect(blind.json.revision).toBe(3);
    expect(await auditRows(h, 'gateway.decisions.config.update')).toHaveLength(3);

    for (const invalid of [
      { ...config, rules: [{ effect: 'prefer' }] },
      { ...config, rules: [{ effect: 'allow', kind: 'tool' }] },
      { ...config, maxRecommendations: 26 },
      { ...config, policy: 'allow everything' },
    ]) {
      const refused = await h.api('PUT', '/decisions/config', h.manager, invalid);
      expect(refused.status).toBe(400);
    }
    expect(await auditRows(h, 'gateway.decisions.config.update')).toHaveLength(3);
    expect((await h.api('GET', '/decisions/config', h.manager)).json.revision).toBe(3);
  });

  it('refuses a config change from an invoking token and from a service principal', async () => {
    const h = await setup();
    const both = await h.token(`${MANAGE} mcp:invoke`, OWNER, 'console');
    const invoker = await h.api('PUT', '/decisions/config', both, DEFAULT_DECISION_CONFIG);
    expect(invoker.status).toBe(403);
    const service = await h.issuer.sign(
      {
        sub: SERVICE_CLIENT,
        client_id: SERVICE_CLIENT,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    const refused = await h.api('PUT', '/decisions/config', service, DEFAULT_DECISION_CONFIG);
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('principal_not_allowed');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_configs')).toBe(0);
  });

  it('applies nothing when the audit record cannot be stored', async () => {
    const h = await setup();
    await h.db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.decisions.config.update' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = await h.api('PUT', '/decisions/config', h.manager, {
      ...DEFAULT_DECISION_CONFIG,
      maxRecommendations: 2,
    });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_configs')).toBe(0);
    await h.db.prepare('DROP TRIGGER fail_audit').run();
    const applied = await h.api('PUT', '/decisions/config', h.manager, {
      ...DEFAULT_DECISION_CONFIG,
      maxRecommendations: 2,
    });
    expect(applied.status).toBe(200);
    expect(applied.json.revision).toBe(1);
    expect(await auditRows(h, 'gateway.decisions.config.update')).toHaveLength(1);
  });
});

describe('decision rate limits', () => {
  const limited = { now: stoppedClock(), rateLimits: { decision_query: [{ windowMs: 60_000, limit: 2 }] } };

  it('limits MCP searches and routes per owner, auditing the first refusal', async () => {
    const h = await setup(limited);
    const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
    await agent.callTool({ name: 'capabilities_search', arguments: { query: 'echo' } });
    await agent.callTool({ name: 'decisions_route', arguments: { task: 'echo' } });
    const refused = await agent.callTool({ name: 'decisions_route', arguments: { task: 'echo' } });
    expect(refused.isError).toBe(true);
    expect(payload(refused).error).toMatchObject({ code: 'rate_limited', retryAfter: expect.any(Number) });
    await agent.callTool({ name: 'capabilities_search', arguments: { query: 'echo' } });
    expect((await auditRows(h, 'gateway.decisions.route')).map((row) => row.outcome)).toEqual(['denied']);
    expect(await auditRows(h, 'gateway.decisions.search')).toEqual([]);
    // Reading the config is not a query and stays available.
    const config = await agent.callTool({ name: 'decisions_get_config', arguments: {} });
    expect(config.isError).toBeFalsy();
    // Another owner has its own budget.
    const other = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    expect((await other.callTool({ name: 'capabilities_search', arguments: { query: 'echo' } })).isError).toBeFalsy();
  });

  it('answers REST searches over the limit with 429 and Retry-After', async () => {
    const h = await setup(limited);
    expect((await h.api('GET', '/capability-search?query=echo', h.manager)).status).toBe(200);
    expect((await h.api('GET', '/decisions/route?task=echo', h.manager)).status).toBe(200);
    const refused = await h.api('GET', '/capability-search?query=echo', h.manager);
    expect(refused.status).toBe(429);
    expect(refused.json.error).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await h.api('POST', '/decisions/test', h.manager, { task: 'echo' })).status).toBe(429);
  });
});

describe('decision service principals', () => {
  /** A client credentials token of a service client owned by OWNER, working in its own tenant. */
  const serviceToken = (h: Harness, scope: string) =>
    h.issuer.sign(
      {
        sub: SERVICE_CLIENT,
        client_id: SERVICE_CLIENT,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope,
      },
      { expiresIn: '60s' },
    );

  it('never recommends a tool that needs approval, over MCP or in the REST preview', async () => {
    const h = await createGatewayHarness({}, {}, { content: { calls: [] } });
    const manager = await serviceToken(h, MANAGE);
    expect((await h.addConnection(manager)).status).toBe(201);
    const agent = await h.mcp(await serviceToken(h, AGENT));
    const tools = async () => {
      const found = payload(
        await agent.callTool({
          name: 'capabilities_search',
          arguments: { query: 'echo text unknown risk', kinds: ['tool'] },
        }),
      );
      const routed = payload(
        await agent.callTool({
          name: 'decisions_route',
          arguments: { task: 'echo text unknown risk', kinds: ['tool'] },
        }),
      );
      const preview = await h.api('GET', '/capability-search?query=echo%20text%20unknown%20risk&kinds=tool', manager);
      expect(preview.status).toBe(200);
      return { mcp: idsOf(found.results), route: idsOf(routed.recommendations), rest: idsOf(preview.json.results) };
    };
    // `fails` has no risk hint, so calling it needs approval, which the invoke path refuses a service.
    const before = await tools();
    for (const ids of Object.values(before)) {
      expect(ids).toContain('tool:upstream/echo');
      expect(ids).not.toContain('tool:upstream/fails');
    }
    // A rule that puts echo behind approval drops it too.
    const approve = await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'approve' });
    expect(approve.status).toBe(201);
    for (const ids of Object.values(await tools())) expect(ids).toEqual([]);
  });
});

describe('decision config of an enterprise principal', () => {
  it('leaves out rules naming a connection its organization does not approve', async () => {
    const h = await setup();
    const rules: DecisionRule[] = [
      { effect: 'prefer', kind: 'skill', weight: 2 },
      { effect: 'prefer', connection: 'upstream' },
      { effect: 'avoid', connection: 'private-crm', weight: 5 },
      { effect: 'avoid', connection: 'private-crm', tag: 'risk:write' },
    ];
    expect((await h.api('PUT', '/decisions/config', h.manager, { ...DEFAULT_DECISION_CONFIG, rules })).status).toBe(
      200,
    );

    const ctx = await contextLoader({ resolver: stubResolver })({
      config: parseConfig(
        {
          MCP_RESOURCE_URL: RESOURCE,
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
        },
        { version: '0.0.0-test' },
      ),
      db: h.db,
      audit: sqlAuditSink(h.db),
      authenticate: async () => new Response(null, { status: 401 }),
    });
    // The organization approves only `upstream`, as enterpriseScopedContext narrows the listing.
    const scoped: GatewayContext = {
      ...ctx,
      connections: {
        ...ctx.connections,
        list: async (owner) => (await ctx.connections.list(owner)).filter((c) => c.name === 'upstream'),
      },
    };
    const base = { subject: OWNER, clientId: 'acme-agent', scopes: AGENT.split(' '), expiresAt: 0 };
    const enterprise: Principal = {
      ...base,
      kind: 'enterprise',
      enterprise: { orgId: 'org', linkId: 'link', grantId: 'grant' },
    };
    const person: Principal = { ...base, kind: 'user' };

    const visible = rules.slice(0, 2);
    const read = await readVisibleDecisionConfig(scoped, enterprise);
    expect(read).toMatchObject({ revision: 1, isDefault: false, config: { rules: visible } });
    expect(JSON.stringify(read)).not.toContain('private-crm');
    expect((await readVisibleDecisionConfig(scoped, person)).config.rules).toEqual(rules);

    const caller = { ctx: scoped, principal: enterprise, skills: undefined, access: mcpAccess(enterprise) };
    const dryRun = await testDecision(caller, { task: 'search pull requests' });
    expect(dryRun).toMatchObject({ configSource: 'stored', config: { rules: visible } });
    expect(JSON.stringify(dryRun)).not.toContain('private-crm');
    // A supplied config is the caller's own and comes back as sent.
    const supplied = { ...DEFAULT_DECISION_CONFIG, rules };
    expect((await testDecision(caller, { task: 'echo', config: supplied })).config).toEqual(supplied);
  });
});

describe('decision tool cap', () => {
  it('holds at most MAX_TOOL_CANDIDATES upstream tools and says the set was truncated', async () => {
    const h = await setup();
    // Copies of the approved `echo` tool, named to sort before every original tool.
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO catalog_tools (connection_id, owner, name, revision, title, description, input_schema,
           output_schema, annotations, fingerprint, approved_fingerprint, risk, state, enabled, pinned, discovered_at)
         SELECT t.connection_id, t.owner, printf('bulk_%05d', n.i), t.revision, t.title, 'bulk copy',
           t.input_schema, t.output_schema, t.annotations, t.fingerprint, t.approved_fingerprint, t.risk, t.state,
           t.enabled, t.pinned, t.discovered_at
         FROM catalog_tools t, n WHERE t.owner = ? AND t.name = 'echo'`,
      )
      .bind(MAX_TOOL_CANDIDATES, OWNER)
      .run();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM catalog_tools WHERE owner = ?', OWNER)).toBeGreaterThan(
      MAX_TOOL_CANDIDATES,
    );
    const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
    const bulk = payload(
      await agent.callTool({ name: 'capabilities_search', arguments: { query: 'bulk copy', kinds: ['tool'] } }),
    );
    expect(bulk.truncated).toBe(true);
    expect(bulk.results[0].id).toMatch(/^tool:upstream\/bulk_\d{5}$/);
    // The originals sort after the copies, past the cap, so they drop out of this set.
    const original = payload(
      await agent.callTool({ name: 'decisions_route', arguments: { task: 'search pull requests', kinds: ['tool'] } }),
    );
    expect(original.truncated).toBe(true);
    expect(idsOf(original.recommendations)).not.toContain(SEARCH_PR);
  });
});
