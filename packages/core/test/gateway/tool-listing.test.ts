import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { buildWithAkModule } from '../../src/modules/build-with-ak/index.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { GATEWAY_CORE_TOOLS } from '../../src/modules/gateway/listed-tools.js';
import type { GatewayModule } from '../../src/modules/module.js';
import { sshModule } from '../../src/modules/ssh/index.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { jsonResult } from '../../src/tools/tool-results.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { connectClient, createTestApp } from '../helpers.js';
import { hostedEnv } from '../hosted-env.js';
import { APPROVED_PRESET } from '../swarm/swarm-harness.js';
import { KEYRING, type Payload, payload } from './gateway-harness.js';

const OWNER = 'user-1';
const AGENT = `${SCOPES.mcpDiscover} ${SCOPES.mcpInvoke}`;
/** The whole of a person's listing, whatever modules, servers and API collections they have. */
const CORE = ['server_info', 'skills_read', 'skills_search', ...GATEWAY_CORE_TOOLS].sort();
/** Every scope one person's token can hold here: no operator or device scope (and SSH tools are not
 * registered for a token that can also manage or approve SSH). */
const EVERYTHING = Object.values(SCOPES)
  .filter((scope) => !/tenant|operator|report|api-vault:device|ssh:(manage|approve)/.test(scope))
  .join(' ');
const CONNECTION = { owner: OWNER, url: 'https://x.test', auth_type: 'none', status: 'connected' };
/** A tool outside the core. */
const UNLISTED = 'capabilities_search';

async function hosted(
  env: Record<string, string> = {},
  wrapDb?: (db: SqlDatabase) => SqlDatabase,
  more: readonly GatewayModule[] = [],
) {
  const settings = hostedEnv();
  const db = openNodeSqlite();
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [], now: Date.now });
  const { issuer, fetchApp } = await createTestApp(
    {
      ...settings,
      MODULES: [settings.MODULES, ...more.map((module) => module.id)].join(),
      ...env,
      DATA_ENCRYPTION_KEYS: KEYRING,
    },
    {
      db: wrapDb ? wrapDb(db) : db,
      // SSH needs audit evidence, which only a stored audit log gives.
      audit: sqlAuditSink(db),
      artifactStorage: createR2ArtifactStorage(memoryR2Bucket().bucket),
      consoleAssets: { index: '<html></html>', files: {} },
      modules: [
        sshModule,
        createSwarmModule({ runtime: fake.runtime, preset: APPROVED_PRESET }),
        createGatewayModule(),
        buildWithAkModule,
        ...more,
      ],
    },
  );
  const token = (scope: string, sub = OWNER, clientId = 'agent') =>
    issuer.sign({ scope, sub, client_id: clientId, grant_id: 'grant-1' });
  const client = async (scope = AGENT, sub = OWNER, clientId = 'agent') =>
    connectClient(fetchApp, await token(scope, sub, clientId));
  const listed = async (scope = AGENT, sub = OWNER, clientId = 'agent') =>
    (await (await client(scope, sub, clientId)).listTools()).tools;
  const names = async (scope = AGENT, sub = OWNER, clientId = 'agent') =>
    (await listed(scope, sub, clientId)).map((tool) => tool.name);
  /** One management API call. A service client's token carries no grant, so `bearer` can be given. */
  async function api(method: string, path: string, bearer: string, body?: unknown) {
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Payload };
  }
  const service = (scope: string) => issuer.sign({ scope, sub: 'svc', client_id: 'svc' });
  const manager = () => issuer.sign({ scope: SCOPES.mcpManage, sub: OWNER, client_id: 'console' });
  const serviceNames = async (scope: string) =>
    (await (await connectClient(fetchApp, await service(scope))).listTools()).tools.map((tool) => tool.name);
  return { db, api, token, service, serviceNames, client, listed, names, manager };
}

type Hosted = Awaited<ReturnType<typeof hosted>>;

const measure = (tools: readonly unknown[]) => ({
  tools: tools.length,
  tokens: Math.ceil(JSON.stringify({ tools }).length / 4),
});

/** Stores one row of `table`, filling every column it requires: what a set-up feature leaves behind. */
async function row(h: Hosted, table: string, values: Record<string, string | number>) {
  await h.db.prepare('PRAGMA foreign_keys = OFF').run();
  await h.db.prepare('PRAGMA ignore_check_constraints = ON').run();
  const { results } = await h.db
    .prepare('SELECT name, type, "notnull" AS required, dflt_value, pk FROM pragma_table_info(?)')
    .bind(table)
    .all<{ name: string; type: string; required: number; dflt_value: unknown; pk: number }>();
  const columns: Record<string, string | number> = {};
  for (const column of results) {
    if ((column.required || column.pk) && column.dflt_value === null) {
      columns[column.name] = /INT|REAL/i.test(column.type) ? 1 : `${table}-1`;
    }
  }
  Object.assign(columns, values);
  await h.db
    .prepare(
      `INSERT INTO ${table} (${Object.keys(columns).join(', ')}) VALUES (${Object.keys(columns)
        .map(() => '?')
        .join(', ')})`,
    )
    .bind(...Object.values(columns))
    .run();
}

const serverInfo = async (h: Hosted, scope = AGENT) =>
  payload(await (await h.client(scope)).callTool({ name: 'server_info', arguments: {} }));

/** A module nobody has written yet: two tools, and no word to the listing about them. */
const futureCalls: unknown[] = [];
const futureModule: GatewayModule = {
  id: 'future',
  description: 'A module of tomorrow',
  scopes: [],
  available: () => ({ ok: true }),
  registerTools(server) {
    server.registerTool(
      'future_weather_read',
      {
        title: 'Read the weather',
        description: 'Weather of a city.\n\nMore detail.',
        inputSchema: z.object({ city: z.string().min(2) }).strict(),
        annotations: { readOnlyHint: true },
      },
      ({ city }) => jsonResult({ city, sunny: true }),
    );
    server.registerTool(
      'future_weather_change',
      { description: 'Change the weather of a city.', inputSchema: z.object({ city: z.string() }).strict() },
      (input) => {
        futureCalls.push(input);
        return jsonResult({ changed: true });
      },
    );
  },
};

describe('tool listing: a fixed core', () => {
  // Estimated tokens (characters / 4) of the `tools/list` answer, measured with the hosted flags:
  //                       "show all"          the core
  //   discover + invoke    38 tools, ~5,100   11 tools, ~1,350
  //   every scope         120 tools, ~23,600  11 tools, ~1,350
  it('lists the same few tools whatever the scopes, servers, collections and modules', async () => {
    const h = await hosted({}, undefined, [futureModule]);
    const offered = new Set(await (await hosted({ GATEWAY_LIST_ALL_TOOLS: 'true' })).names());
    // Each core tool this instance serves (`artifact_upload`, for one, needs the file extension).
    const core = CORE.filter((name) => offered.has(name));
    expect(core).toEqual(expect.arrayContaining(['mcp_search_tools', 'mcp_read_tool', 'mcp_call_tool', 'memory']));
    expect((await h.names()).sort()).toEqual(core);
    const before = measure(await h.listed(EVERYTHING));
    expect(before.tools).toBe(core.length);
    expect(before.tokens).toBeLessThan(2_000);
    for (const [n, kind] of (['mcp', 'rest', 'database'] as const).entries()) {
      await row(h, 'upstream_connections', { ...CONNECTION, id: `c${n}`, name: `s${n}`, kind });
      await row(h, 'catalog_tools', {
        connection_id: `c${n}`,
        owner: OWNER,
        name: 'op',
        state: 'active',
        enabled: 1,
        risk: 'read',
        use_count: 50,
        input_schema: '{"type":"object"}',
        fingerprint: 'f',
        approved_fingerprint: 'f',
      });
    }
    for (const table of ['approvals', 'attention_incidents', 'decision_configs', 'gateway_functions']) {
      await row(h, table, { owner: OWNER });
    }
    expect(measure(await h.listed(EVERYTHING))).toEqual(before);
    const all = await hosted({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect((await all.names(EVERYTHING)).length).toBeGreaterThan(100);
  }, 60_000);

  it('finds and runs a tool of a new module with no change to the listing', async () => {
    const h = await hosted({}, undefined, [futureModule]);
    const agent = await h.client();
    const call = async (name: string, args: Record<string, unknown>) =>
      payload(await agent.callTool({ name, arguments: args }));
    const { results } = await call('mcp_search_tools', { query: 'weather city' });
    const read = results.find((hit: Payload) => hit.tool === 'future_weather_read');
    expect(read).toMatchObject({ callWith: 'mcp_read_tool', risk: 'read', inputSchema: { required: ['city'] } });
    expect(read).not.toHaveProperty('server');
    const change = results.find((hit: Payload) => hit.tool === 'future_weather_change');
    expect(change).toMatchObject({ callWith: 'mcp_call_tool' });
    expect(await call('mcp_read_tool', { tool: 'future_weather_read', arguments: { city: 'Hue' } })).toEqual({
      city: 'Hue',
      sunny: true,
    });
    // The tool's own input validation applies.
    const bad = await agent.callTool({
      name: 'mcp_read_tool',
      arguments: { tool: 'future_weather_read', arguments: { city: 'H' } },
    });
    expect(bad.isError).toBe(true);
    // A tool that may write is refused by the read caller, before it runs.
    const args = { tool: 'future_weather_change', arguments: { city: 'Hue' } };
    expect((await call('mcp_read_tool', args)).error.code).toBe('not_read_only');
    expect(futureCalls).toEqual([]);
    expect(await call('mcp_call_tool', args)).toEqual({ changed: true });
    expect(futureCalls).toEqual([{ city: 'Hue' }]);
    // The search tool says what the modules are about.
    const search = (await h.listed()).find((tool) => tool.name === 'mcp_search_tools');
    expect(search?.description).toContain('future');
  });

  it('finds the tool of each module by the words a person uses', async () => {
    const h = await hosted();
    const agent = await h.client(EVERYTHING);
    const found = async (query: string) =>
      payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query } })).results.map(
        (hit: Payload) => hit.tool,
      );
    const wanted = {
      'run a command on my server': 'ssh_run_action',
      'check disk usage on a server': 'ssh_run_action',
      'restart nginx service': 'ssh_run_action',
      'read a log file on my server': 'ssh_read_file',
      'run a research task overnight': 'swarm_start',
      'what happened with yesterday’s work': 'swarm_status',
      'start a cloud agent': 'swarm_start',
      'create a new skill with scripts': 'skills_create',
      'import an API from OpenAPI': 'api_import',
      'list recent errors': 'observability_list_errors',
      'run a saved workflow': 'mcp_run_workflow',
      'download an artifact file': 'artifact_get',
      'subscription usage': 'subscription_usage',
    };
    const missed: Record<string, string[]> = {};
    for (const [query, tool] of Object.entries(wanted)) {
      const hits = await found(query);
      if (!hits.includes(tool)) missed[`${query} -> ${tool}`] = hits;
    }
    expect(missed).toEqual({});
  });

  it('offers no gateway tool in a search by a caller that is listed them all', async () => {
    const h = await hosted();
    const search = { name: 'mcp_search_tools', arguments: { query: 'diagnose server' } };
    // Without mcp:invoke there is no tool to call a hit with.
    const reader = await h.client(SCOPES.mcpDiscover);
    expect(payload(await reader.callTool(search)).results).toEqual([]);
    const agent = await h.client();
    expect(payload(await agent.callTool(search)).results).not.toEqual([]);
    await agent.callTool({ name: 'tool_listing', arguments: { showAll: true } });
    expect(payload(await agent.callTool(search)).results).toEqual([]);
  });

  it('runs no write through the read caller, and audits each refusal', async () => {
    const h = await hosted();
    const connections = [
      // An API operation declared a write, and a server's tool with nothing but its own claim to read.
      { name: 'shop', kind: 'rest', risk: 'write', annotations: '{}' },
      { name: 'claims', kind: null, risk: 'read', annotations: '{"readOnlyHint":true}' },
    ];
    await h.names();
    for (const { name, kind, risk, annotations } of connections) {
      await row(h, 'upstream_connections', { ...CONNECTION, id: name, name, ...(kind ? { kind } : {}) });
      await row(h, 'catalog_tools', {
        connection_id: name,
        owner: OWNER,
        name: 'op',
        state: 'active',
        enabled: 1,
        risk,
        annotations,
        input_schema: '{"type":"object"}',
        fingerprint: 'f',
        approved_fingerprint: 'f',
      });
    }
    const agent = await h.client();
    const refused = async (args: Record<string, unknown>) =>
      payload(await agent.callTool({ name: 'mcp_read_tool', arguments: args })).error?.code;
    expect(await refused({ server: 'shop', tool: 'op', arguments: {} })).toBe('not_read_only');
    expect(await refused({ server: 'claims', tool: 'op', arguments: {} })).toBe('not_read_only');
    expect(await refused({ tool: 'tool_listing', arguments: { showAll: true } })).toBe('not_read_only');
    const { results } = await h.db
      .prepare(
        "SELECT target FROM audit_events WHERE action = 'gateway.tool.invoke' AND outcome = 'denied' AND detail LIKE '%not_read_only%' ORDER BY target",
      )
      .all<{ target: string }>();
    expect(results.map(({ target }) => target)).toEqual(['claims/op', 'shop/op', 'tool_listing']);
  });

  it('refuses what a gateway tool cannot take through a caller tool', async () => {
    const h = await hosted();
    const agent = await h.client();
    const code = async (name: string, args: Record<string, unknown>) =>
      payload(await agent.callTool({ name, arguments: args })).error?.code;
    expect(await code('mcp_call_tool', { tool: 'nope' })).toBe('tool_not_found');
    expect(await code('mcp_call_tool', { tool: 'mcp_call_tool', arguments: { tool: 'server_info' } })).toBe(
      'invalid_arguments',
    );
    expect(await code('mcp_read_tool', { tool: 'mcp_call_tool', arguments: {} })).toBe('invalid_arguments');
    expect(await code('mcp_call_tool', { tool: 'server_info', approvalId: 'a1' })).toBe('invalid_arguments');
  });

  it('meets the scope check of the tool it names, like a call by name', async () => {
    const h = await hosted();
    // Registered for everyone signed in, and challenged by scope when called.
    for (const scope of [AGENT, SCOPES.mcpInvoke]) {
      const agent = await h.client(scope);
      const outcome = async (params: { name: string; arguments: Record<string, unknown> }) =>
        agent.callTool(params).then(
          (result) => JSON.stringify(result.content),
          (error: Error) => `${error.name}: ${error.message}`,
        );
      const named = await outcome({ name: 'skills_list_available', arguments: {} });
      expect(named, scope).toMatch(/scope|403|forbidden/i);
      expect(
        await outcome({ name: 'mcp_call_tool', arguments: { tool: 'skills_list_available', arguments: {} } }),
        scope,
      ).toBe(named);
    }
    // A tool another scope registers does not exist for this token.
    const agent = await h.client();
    const missing = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { tool: 'observability_get_overview', arguments: {} },
    });
    expect(payload(missing).error.code).toBe('tool_not_found');
  });

  it('audits and limits the named tool as itself', async () => {
    const h = await hosted();
    const agent = await h.client();
    await agent.callTool({ name: 'mcp_call_tool', arguments: { tool: 'tool_listing', arguments: { showAll: true } } });
    const audited = await h.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.tool_listing.set' AND subject = ?")
      .bind(OWNER)
      .first<{ n: number }>();
    expect(audited?.n).toBe(1);
    const limited = await h.db
      .prepare("SELECT SUM(count) AS n FROM rate_limit_counters WHERE bucket = 'tool_call'")
      .first<{ n: number }>();
    await agent.callTool({ name: 'tool_listing', arguments: { showAll: false } });
    const after = await h.db
      .prepare("SELECT SUM(count) AS n FROM rate_limit_counters WHERE bucket = 'tool_call'")
      .first<{ n: number }>();
    expect(after?.n).toBe((limited?.n ?? 0) * 2);
  });

  it('keeps an unlisted tool callable, under the same checks, and names it in server_info', async () => {
    const h = await hosted();
    expect(await h.names()).not.toContain('api_history');
    const agent = await h.client();
    const called = await agent.callTool({ name: 'capabilities_search', arguments: { query: 'echo' } });
    expect(called.isError).toBeFalsy();
    // Listing never widens a scope: a token without the tool's scope is still refused.
    const narrow = await h.client(SCOPES.skillsRead);
    const refused = await narrow.callTool({ name: 'capabilities_search', arguments: { query: 'echo' } }).then(
      (result) => result.isError === true,
      () => true,
    );
    expect(refused).toBe(true);

    // It is described too, so an agent that reads about it can call it.
    const described = await agent.callTool({
      name: 'mcp_get_tool',
      arguments: { tool: 'capabilities_search' },
    });
    expect(described.isError).toBeFalsy();

    const info = await serverInfo(h, EVERYTHING);
    expect(info.unlistedTools.use).toContain('mcp_search_tools');
    const gateway = info.unlistedTools.groups.find((group: Payload) => group.module === 'gateway');
    expect(gateway.tools).toEqual(expect.arrayContaining(['api_history', 'capabilities_search']));
    const grouped = info.unlistedTools.groups.flatMap((group: Payload) => group.tools);
    expect(grouped.filter((name: string) => CORE.includes(name))).toEqual([]);
  });

  it('lists everything after the owner asks from chat, and the core again after', async () => {
    const h = await hosted();
    const start = await h.names();
    const agent = await h.client();
    const read = payload(await agent.callTool({ name: 'tool_listing', arguments: {} }));
    expect(read).toEqual({ showAll: false });
    const set = payload(await agent.callTool({ name: 'tool_listing', arguments: { showAll: true } }));
    expect(set).toMatchObject({ showAll: true, next: expect.any(String) });
    expect((await h.names()).length).toBeGreaterThan(start.length);
    expect(await serverInfo(h)).not.toHaveProperty('unlistedTools');
    // The choice is the owner's: every client of theirs, and nobody else's.
    expect(await h.names(AGENT, OWNER, 'another-client')).toContain(UNLISTED);
    expect(await h.names(AGENT, 'user-2')).not.toContain(UNLISTED);
    await agent.callTool({ name: 'tool_listing', arguments: { showAll: false } });
    expect(await h.names()).toEqual(start);
    const audited = await h.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.tool_listing.set' AND subject = ?")
      .bind(OWNER)
      .first<{ n: number }>();
    expect(audited?.n).toBe(2);
  });

  it('is switched from the management API too, and moves the listing revision', async () => {
    const h = await hosted();
    const manager = await h.manager();
    const revision = async () =>
      (await h.db.prepare('SELECT tools FROM catalog_revisions WHERE owner = ?').bind(OWNER).first<{ tools: number }>())
        ?.tools ?? 0;
    expect((await h.api('GET', '/tool-listing', manager)).json).toEqual({ showAll: false, source: 'default' });
    const before = await revision();
    const put = await h.api('PUT', '/tool-listing', manager, { showAll: true });
    expect([put.status, put.json]).toEqual([200, { showAll: true, source: 'owner' }]);
    expect(await revision()).toBeGreaterThan(before);
    expect(await h.names()).toContain(UNLISTED);
    expect((await h.api('PUT', '/tool-listing', manager, { showAll: 'yes' })).status).toBe(400);
    // Managing is not something an agent's invoke token can do here.
    const agent = await h.token(AGENT);
    expect((await h.api('PUT', '/tool-listing', agent, { showAll: false })).status).toBe(403);
    const service = await h.service(SCOPES.mcpManage);
    expect((await h.api('PUT', '/tool-listing', service, { showAll: true })).status).toBe(403);
  });

  it('lists a service client, and a token that cannot discover, everything it may call', async () => {
    const h = await hosted();
    const all = await hosted({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await h.serviceNames(AGENT)).toEqual(await all.serviceNames(AGENT));
    expect(await h.names(SCOPES.mcpInvoke)).toEqual(await all.names(SCOPES.mcpInvoke));
  });

  it("lets the owner's choice override the instance's default", async () => {
    const h = await hosted({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    expect(await h.names()).toContain(UNLISTED);
    const manager = await h.manager();
    expect((await h.api('PUT', '/tool-listing', manager, { showAll: false })).json).toEqual({
      showAll: false,
      source: 'owner',
    });
    expect(await h.names()).not.toContain(UNLISTED);
  });

  it('lists the core when the choice cannot be read', async () => {
    const h = await hosted({}, (db) => ({
      ...db,
      prepare: (sql: string) => {
        if (sql.includes('tool_listing_preferences WHERE owner')) throw new Error('unavailable');
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    }));
    const names = await h.names();
    expect(names).toContain('mcp_call_tool');
    expect(names.filter((name) => !CORE.includes(name))).toEqual([]);
  });
});
