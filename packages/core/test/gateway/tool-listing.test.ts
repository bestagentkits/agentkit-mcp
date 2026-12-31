import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { buildWithAkModule } from '../../src/modules/build-with-ak/index.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { TOOL_GROUPS } from '../../src/modules/gateway/listed-tools.js';
import { sshModule } from '../../src/modules/ssh/index.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { connectClient, createTestApp, ISSUER } from '../helpers.js';
import { hostedEnv } from '../hosted-env.js';
import { APPROVED_PRESET } from '../swarm/swarm-harness.js';
import { KEYRING, type Payload, payload } from './gateway-harness.js';

const OWNER = 'user-1';
const AGENT = `${SCOPES.mcpDiscover} ${SCOPES.mcpInvoke}`;
/** Every scope one person's token can hold here: no operator or device scope (and SSH tools are not
 * registered for a token that can also manage or approve SSH). */
const EVERYTHING = Object.values(SCOPES)
  .filter((scope) => !/tenant|operator|report|api-vault:device|ssh:(manage|approve)/.test(scope))
  .join(' ');
const CONNECTION = { owner: OWNER, url: 'https://x.test', auth_type: 'none', status: 'connected' };
/** A tool a new owner's agent is not listed: nothing is connected to search. */
const UNLISTED = 'capabilities_search';

async function hosted(env: Record<string, string> = {}, wrapDb?: (db: SqlDatabase) => SqlDatabase) {
  const db = openNodeSqlite();
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [], now: Date.now });
  const { issuer, fetchApp } = await createTestApp(
    { ...hostedEnv(), ...env, DATA_ENCRYPTION_KEYS: KEYRING },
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

const groupTools = (...groups: string[]) =>
  TOOL_GROUPS.filter((group) => groups.includes(group.group)).flatMap((group) => group.tools);

const serverInfo = async (h: Hosted, scope = AGENT) =>
  payload(await (await h.client(scope)).callTool({ name: 'server_info', arguments: {} }));

describe('tool listing: the hosted gateway', () => {
  it('lists a new owner far fewer tools than the gateway has', async () => {
    const h = await hosted();
    const all = await hosted({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    // Estimated tokens (characters / 4) of the `tools/list` answer, measured with the hosted flags:
    //                       before ADR 0086 (= "show all")   a new owner after
    //   discover + invoke    34 tools,  5,269                 15 tools, 1,870
    //   every scope         116 tools, 23,468                 45 tools, 8,987
    // "Show all" counts `tool_listing` itself; without it the agent token read 33 tools, 5,177.
    const listed = measure(await h.listed());
    expect(listed.tokens).toBeLessThan(2_000);
    expect(measure(await all.listed()).tools).toBeGreaterThanOrEqual(34);
    const everything = measure(await h.listed(EVERYTHING));
    expect(everything.tokens).toBeLessThan(9_500);
    expect(everything.tools).toBeLessThan(measure(await all.listed(EVERYTHING)).tools / 2);
  });

  it('adds only what one API collection brings', async () => {
    const h = await hosted();
    await h.names(); // The first request creates the schema.
    await row(h, 'upstream_connections', { ...CONNECTION, id: 'c1', name: 'one', kind: 'rest' });
    //                       before (= "show all")            one API collection, nothing else
    //   discover + invoke    34 tools,  5,269                 23 tools, 3,432
    //   every scope         116 tools, 23,468                 63 tools, 14,264
    expect(measure(await h.listed()).tokens).toBeLessThan(3_600);
    expect(measure(await h.listed(EVERYTHING)).tokens).toBeLessThan(15_000);
  });

  it('lists each feature once its owner set it up, and every grouped name is a real tool', async () => {
    // Scheduled subscription checks are off on the hosted gateway; on here so that every grouped name exists.
    const env = { SUBSCRIPTION_SCHEDULING_ENABLED: 'true' };
    const h = await hosted(env);
    const all = await (await hosted({ ...env, GATEWAY_LIST_ALL_TOOLS: 'true' })).names(EVERYTHING);
    for (const tool of TOOL_GROUPS.flatMap((group) => group.tools)) expect(all).toContain(tool);

    const hidden = async () => {
      const listed = new Set(await h.names(EVERYTHING));
      return all.filter((name) => !listed.has(name)).sort();
    };
    let left = await hidden();
    expect(left).toEqual(TOOL_GROUPS.flatMap((group) => group.tools).sort());

    const steps: ReadonlyArray<[table: string, values: Record<string, string | number>, groups: string[]]> = [
      ['upstream_connections', { ...CONNECTION, id: 'c1', name: 'one', kind: 'mcp' }, ['connected_tools']],
      [
        'upstream_connections',
        { ...CONNECTION, id: 'c2', name: 'two', kind: 'rest' },
        ['api_collections', 'function_management'],
      ],
      ['gateway_functions', { owner: OWNER }, ['saved_functions']],
      ['gateway_workflows', { owner: OWNER }, ['workflows']],
      ['swarm_channels', { owner: OWNER }, ['swarm_channels']],
      ['ssh_runners', { issuer: ISSUER, owner: OWNER, status: 'active' }, ['ssh']],
      ['subscription_accounts', { owner: OWNER }, ['subscriptions']],
      ['audit_events', { subject: OWNER, action: 'build_with_ak.tool.call' }, ['build_with_ak']],
      ['decision_configs', { owner: OWNER }, ['decision_layer']],
      ['approvals', { owner: OWNER }, ['approval_detail']],
      ['attention_incidents', { owner: OWNER }, ['incidents']],
      ['diagnostic_share_recipients', { recipient: OWNER }, ['diagnostic_shares']],
      ['artifacts', { owner: OWNER }, ['artifacts']],
    ];
    for (const [table, values, groups] of steps) {
      await row(h, table, values);
      const unlocked = new Set(groupTools(...groups));
      const now = await hidden();
      expect(now, table).toEqual(left.filter((name) => !unlocked.has(name)));
      left = now;
    }
    // What is left only "show all tools", or an instance setting, lists.
    expect(left).toEqual(groupTools('diagnostic_detail', 'artifact_transfer').sort());
  });

  it('lists artifact_pull only where a transfer host is allowed', async () => {
    const h = await hosted({ ARTIFACTS_TRANSFER_HOSTS: 'files.example.com' });
    expect(await h.names()).toContain('artifact_pull');
    expect(await (await hosted()).names()).not.toContain('artifact_pull');
  });

  it("does not list a feature for another owner's setup", async () => {
    const h = await hosted();
    const before = await h.names(EVERYTHING);
    await row(h, 'subscription_accounts', { owner: 'someone-else' });
    await row(h, 'ssh_runners', { issuer: 'https://other.example', owner: OWNER, status: 'active' });
    expect(await h.names(EVERYTHING)).toEqual(before);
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

    const info = await serverInfo(h, EVERYTHING);
    expect(info.unlistedTools.listAll).toContain('tool_listing');
    const ssh = info.unlistedTools.groups.find((group: Payload) => group.group === 'ssh');
    expect(ssh).toMatchObject({
      unlockedBy: 'pairing an SSH runner',
      tools: expect.arrayContaining(['ssh_read_file']),
    });
  });

  it('lists everything after the owner asks from chat, and follows the setup again after', async () => {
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

  it('lists everything when the setup cannot be read', async () => {
    const h = await hosted({}, (db) => ({
      ...db,
      prepare: (sql: string) => {
        if (sql.includes('tool_listing_preferences WHERE owner')) throw new Error('unavailable');
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    }));
    expect(await h.names()).toContain(UNLISTED);
  });

  it('reads the setup in one query that only searches indexes', async () => {
    const queries: string[] = [];
    const h = await hosted({}, (db) => ({
      ...db,
      prepare: (sql: string) => {
        if (sql.includes('tool_listing_preferences WHERE owner')) queries.push(sql);
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    }));
    await h.names();
    expect(queries).toHaveLength(1);
    const sql = queries[0] as string;
    const { results } = await h.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...Array.from({ length: sql.split('?').length - 1 }, () => OWNER))
      .all<{ detail: string }>();
    const scans = results.map((entry) => entry.detail).filter((detail) => /^SCAN (?!CONSTANT)/.test(detail));
    expect(scans).toEqual([]);
  });
});
