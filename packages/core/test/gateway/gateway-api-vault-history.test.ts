import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyInsert, purgeHistoryBefore } from '../../src/apivault/history.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS } from '../../src/store/sql.js';
import {
  ALT_REST_HOST,
  CANARY,
  CANARY_ALT,
  canaryForms,
  createFakeRest,
  REST_BASE_URL,
} from '../upstream/fake-rest.js';
import { createGatewayHarness, KEYRING, onlyAgentSends, type Payload, payload } from './gateway-harness.js';

/**
 * Policy and history of REST collections (ADR 0036): Auto/Ask/Deny at the collection, endpoint and
 * environment levels on the one policy lattice, the
 * environment binding moved into policy rows, call history with its tracing fields, retention,
 * opt-in sealed payloads, search, compare and replay under the current grants.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const ALT_BASE_URL = `https://${ALT_REST_HOST}/v1`;
const DAY = 24 * 60 * 60_000;

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Payload };

const OPERATIONS = [
  {
    name: 'get_user',
    description: 'Read one user by id',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  {
    name: 'create_item',
    description: 'Create an item',
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
    risk: 'write',
  },
  { name: 'echo_secret', method: 'GET', path: '/echo', risk: 'read' },
  { name: 'inspect', method: 'GET', path: '/inspect', risk: 'read' },
];

async function setup(env: Record<string, string> = ON) {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(env, { resolver: async () => ['93.184.216.34'] }, { intercept: rest.handle });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const results: string[] = [];
  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    client = agent,
  ) => {
    const result = (await client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool, arguments: args, ...extra },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const replay = async (args: Record<string, unknown>) => {
    const result = (await agent.callTool({ name: 'api_history_replay', arguments: args })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  async function approveAll(connectionId: string) {
    const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, reviewer)).json
      .items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  }
  const create = async () => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: OPERATIONS,
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;
    await approveAll(id);
    return id;
  };
  const addDev = async (id: string, extra: Record<string, unknown> = {}) => {
    const added = await h.api('POST', `/connections/${id}/environments`, manager, {
      name: 'dev',
      baseUrl: ALT_BASE_URL,
      credential: { type: 'bearer', token: CANARY_ALT },
      ...extra,
    });
    expect(added.status).toBe(201);
    return added.json.environment as Payload;
  };
  const mode = (id: string, body: Record<string, unknown>) => h.api('PUT', `/connections/${id}/policy`, manager, body);
  const history = async (query = '') =>
    (await h.api('GET', `/api-history${query}`, manager)).json as { items: Payload[]; nextOffset: number | null };
  // The agent sends each approved call itself here; the gateway sending it is gateway-approved-call's.
  const decide = async (approvalId: string, decision: 'approved' | 'denied') => {
    await onlyAgentSends(h);
    return h.api('POST', `/approvals/${approvalId}/decision`, manager, { decision });
  };
  /** No form of either secret in any answer, tool result, audit row, history row or log line. */
  const expectNoCanary = async () => {
    const tables = await Promise.all(
      ['audit_events', 'audit_payloads', 'api_call_history', 'policies'].map(async (table) =>
        JSON.stringify((await h.db.prepare(`SELECT * FROM ${table}`).all()).results),
      ),
    );
    for (const form of [...canaryForms(CANARY), ...canaryForms(CANARY_ALT)]) {
      for (const text of [...h.bodies, ...results, ...tables, ...logs]) expect(text).not.toContain(form);
    }
  };
  return {
    ...h,
    rest,
    logs,
    manager,
    reviewer,
    agent,
    call,
    replay,
    create,
    addDev,
    approveAll,
    mode,
    history,
    decide,
    expectNoCanary,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault policy: Auto, Ask and Deny on the policy lattice', () => {
  it('applies a collection Deny, an endpoint Ask and an environment Deny, each with zero sends when refused', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);

    // Collection Deny: every operation is refused before anything is sent.
    expect((await h.mode(id, { mode: 'deny' })).json.collection).toBe('deny');
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(0);
    expect((await h.mode(id, { mode: 'inherit' })).json.collection).toBe('inherit');

    // Endpoint Ask: even a read waits for a person.
    const asked = await h.mode(id, { operation: 'get_user', mode: 'ask' });
    expect(asked.json.operations.find((op: Payload) => op.name === 'get_user')).toMatchObject({
      mode: 'ask',
      imported: false,
    });
    const held = payload(await h.call('get_user', { id: '1' }));
    expect(held).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    expect(h.rest.count()).toBe(0);
    await h.mode(id, { operation: 'get_user', mode: 'inherit' });

    // Environment Deny: dev is refused, prod still runs.
    const denied = await h.mode(id, { environment: dev.id, mode: 'deny' });
    expect(denied.json.environments.find((env: Payload) => env.id === dev.id)?.mode).toBe('deny');
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(0);
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect(h.rest.count()).toBe(1);

    // Environment Ask holds a read in that environment only.
    await h.mode(id, { environment: dev.id, mode: 'ask' });
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' }))).toMatchObject({
      status: 'approval_required',
    });
    expect(h.rest.count()).toBe(1);
    // The environment view reads the same rule.
    const environments = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(environments.find((env) => env.id === dev.id)?.invoke).toBe('approve');
    await h.expectNoCanary();
  });

  it('reports in capability search what a call in the active environment gets', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);
    const prod = ((await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[]).find(
      (env) => env.name === 'prod',
    );
    const found = async () => {
      const result = await h.agent.callTool({ name: 'capabilities_search', arguments: { query: 'read one user' } });
      return (payload(result).results as Payload[]).find((entry) => entry.id === 'tool:billing/get_user') ?? null;
    };
    // A rule on another environment changes nothing.
    await h.mode(id, { environment: dev.id, mode: 'deny' });
    expect(await found()).toMatchObject({ trust: { approvalRequired: false } });

    await h.mode(id, { environment: prod?.id, mode: 'ask' });
    expect(await found()).toMatchObject({ trust: { approvalRequired: true } });
    expect(payload(await h.call('get_user', { id: '1' }))).toMatchObject({ status: 'approval_required' });

    await h.mode(id, { environment: prod?.id, mode: 'deny' });
    expect(await found()).toBeNull();
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
  });

  it('lets Deny win at any level and lets Auto run a write without approval', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id);

    // Collection Auto, endpoint Deny: denied.
    await h.mode(id, { mode: 'auto' });
    await h.mode(id, { operation: 'get_user', mode: 'deny' });
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
    // Endpoint Auto, environment Deny: denied in that environment.
    await h.mode(id, { operation: 'get_user', mode: 'auto' });
    await h.mode(id, { environment: dev.id, mode: 'deny' });
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe('policy_denied');
    // A user-level deny beats a collection Auto too.
    const userDeny = await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'deny' });
    expect(payload(await h.call('get_user', { id: '1' })).error.code).toBe('policy_denied');
    await h.api('DELETE', `/policies/${userDeny.json.policy.id}`, h.manager);
    expect(h.rest.count()).toBe(0);

    // Endpoint Auto on a write: an explicit override of the risk default, sent without approval.
    await h.mode(id, { operation: 'create_item', mode: 'auto' });
    const created = await h.call('create_item', { body: { label: 'x' } });
    expect(created.structuredContent?.status).toBe(201);
    // An Ask anywhere still holds it: Ask beats Auto.
    await h.mode(id, { environment: dev.id, mode: 'inherit' });
    await h.mode(id, { mode: 'ask' });
    expect(payload(await h.call('create_item', { body: { label: 'x' } }))).toMatchObject({
      status: 'approval_required',
    });
  });

  it('refuses a mode for an unknown operation or environment, both at once, Auto from a service principal and an invoker token', async () => {
    const h = await setup();
    const id = await h.create();
    expect((await h.mode(id, { operation: 'nope', mode: 'ask' })).status).toBe(404);
    expect((await h.mode(id, { environment: 'nope', mode: 'ask' })).status).toBe(404);
    expect((await h.mode(id, { operation: 'get_user', environment: 'x', mode: 'ask' })).status).toBe(400);
    const both = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent-7');
    expect((await h.api('PUT', `/connections/${id}/policy`, both, { mode: 'auto' })).status).toBe(403);
    // A service principal (its own tenant) may tighten its collection's modes but never set Auto.
    const service = await h.issuer.sign(
      {
        sub: 'aksvc_A',
        client_id: 'aksvc_A',
        principal_type: 'service',
        owner_type: 'user',
        owner_id: 'user-1',
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    const own = await h.api('POST', '/connections', service, {
      kind: 'rest',
      name: 'svc',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      operations: [OPERATIONS[0]],
    });
    expect(own.status).toBe(201);
    const svcId = own.json.connection.id as string;
    const refused = await h.api('PUT', `/connections/${svcId}/policy`, service, { mode: 'auto' });
    expect(refused).toMatchObject({ status: 403, json: { error: 'principal_not_allowed' } });
    expect((await h.api('PUT', `/connections/${svcId}/policy`, service, { mode: 'ask' })).status).toBe(200);
    // Another owner never sees the collection.
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/connections/${id}/policy`, other)).status).toBe(404);
    expect((await h.api('PUT', `/connections/${id}/policy`, other, { mode: 'deny' })).status).toBe(404);
    // A policy rule at the environment level must name an environment of the owner's REST connection.
    const bad = await h.api('POST', '/policies', h.manager, {
      level: 'environment',
      target: `${id}/missing`,
      action: 'invoke',
      effect: 'deny',
    });
    expect(bad.status).toBe(400);
  });

  it('drops the Ask rules earlier imports wrote, and keeps every rule a person wrote', async () => {
    const h = await setup();
    const id = await h.create();
    await h.mode(id, { operation: 'create_item', mode: 'ask' });
    await h.db
      .prepare(
        `INSERT INTO policies (id, owner, level, target, action, effect, created_at, origin)
         VALUES ('old-import', 'user-1', 'tool', ?, 'invoke', 'approve', 1, 'import')`,
      )
      .bind(`${id}/get_user`)
      .run();
    expect(payload(await h.call('get_user', { id: '1' }))).toMatchObject({ status: 'approval_required' });
    const migration = MIGRATIONS.find((entry) => entry.id === '0063_api_vault_import_policies');
    for (const statement of migration?.statements ?? []) await h.db.prepare(statement).run();
    expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
    expect(payload(await h.call('create_item', { body: { label: 'x' } }))).toMatchObject({
      status: 'approval_required',
      reason: 'policy_approve',
    });
  });

  it('stores the environment call policy binding as an environment policy row', async () => {
    const h = await setup();
    const id = await h.create();
    const dev = await h.addDev(id, { invoke: 'approve' });
    expect(dev.invoke).toBe('approve');
    const rows = (
      await h.db.prepare("SELECT level, target, effect, origin FROM policies WHERE level = 'environment'").all()
    ).results;
    expect(rows).toEqual([
      { level: 'environment', target: `${id}/${dev.id}`, effect: 'approve', origin: 'environment_binding' },
    ]);
    const column = await h.db.prepare('SELECT invoke_policy FROM api_environments WHERE id = ?').bind(dev.id).first();
    expect(column?.invoke_policy).toBe('inherit');
    const patched = await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, { invoke: 'deny' });
    expect(patched.json.environment.invoke).toBe('deny');
    expect(payload(await h.call('get_user', { id: '1' }, { environment: 'dev' })).error.code).toBe('policy_denied');
    await h.api('PATCH', `/connections/${id}/environments/${dev.id}`, h.manager, { invoke: 'inherit' });
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM policies WHERE level = 'environment'").first())?.n).toBe(0);
    // Deleting an environment removes its rules.
    await h.addDev(id, { name: 'stage', invoke: 'deny' });
    const stage = ((await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[]).find(
      (env) => env.name === 'stage',
    );
    expect((await h.api('DELETE', `/connections/${id}/environments/${stage?.id}`, h.manager)).status).toBe(204);
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM policies WHERE level = 'environment'").first())?.n).toBe(0);
  });

  it('migrates stored environment bindings into policy rows, failing closed on unknown values', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const insert = (id: string, invoke: string) =>
      db
        .prepare(
          `INSERT INTO api_environments (id, owner, connection_id, name, base_url, variables, secret_ref, created_at, updated_at, invoke_policy)
           VALUES (?, 'u1', 'c1', ?, 'https://x.test', '{}', 'connection:c1', 1, 7, ?)`,
        )
        .bind(id, id, invoke)
        .run();
    await insert('e-inherit', 'inherit');
    await insert('e-approve', 'approve');
    await insert('e-deny', 'deny');
    await insert('e-bogus', 'sometimes');
    const migration = MIGRATIONS.find((m) => m.id === '0046_api_vault_history');
    const after = migration?.after ?? [];
    // Run twice: the statements are idempotent.
    for (let round = 0; round < 2; round += 1) for (const sql of after) await db.prepare(sql).run();
    const rows = (await db.prepare('SELECT id, level, target, action, effect, origin FROM policies ORDER BY id').all())
      .results;
    expect(rows).toEqual([
      {
        id: 'apienv-e-approve',
        level: 'environment',
        target: 'c1/e-approve',
        action: 'invoke',
        effect: 'approve',
        origin: 'environment_binding',
      },
      {
        id: 'apienv-e-bogus',
        level: 'environment',
        target: 'c1/e-bogus',
        action: 'invoke',
        effect: 'deny',
        origin: 'environment_binding',
      },
      {
        id: 'apienv-e-deny',
        level: 'environment',
        target: 'c1/e-deny',
        action: 'invoke',
        effect: 'deny',
        origin: 'environment_binding',
      },
    ]);
    const columns = (await db.prepare('SELECT DISTINCT invoke_policy FROM api_environments').all()).results;
    expect(columns).toEqual([{ invoke_policy: 'inherit' }]);
    db.close();
  });
});

describe('API Vault history: metadata of every REST call', () => {
  it('records status, timing, environment, operation, fingerprint, digest, bytes, pages and the tracing fields', async () => {
    const h = await setup();
    const id = await h.create();
    await h.addDev(id);
    expect((await h.call('get_user', { id: '7' })).structuredContent?.status).toBe(200);
    expect((await h.call('get_user', { id: '7' }, { environment: 'dev' })).structuredContent?.status).toBe(200);
    const { items } = await h.history();
    expect(items).toHaveLength(2);
    const [inDev, inProd] = items as [Payload, Payload];
    expect(inProd).toMatchObject({
      connectionId: id,
      operation: 'get_user',
      environment: 'prod',
      outcome: 'success',
      status: 200,
      pages: 1,
      agentId: 'agent-7',
      caller: 'user',
      principalKind: 'user',
      actors: null,
      outcomeUnknown: false,
      hasPayload: false,
      replayOf: null,
    });
    expect(inProd.bytes).toBeGreaterThan(0);
    expect(inProd.durationMs).toBeGreaterThanOrEqual(0);
    expect(inProd.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(inProd.fingerprint).toMatch(/\S/);
    expect(inProd.argsDigest).toMatch(/\S/);
    expect(inProd.invocationId).toMatch(/\S/);
    expect(inDev).toMatchObject({ environment: 'dev', status: 200 });
    expect(inDev.environmentId).not.toBe(inProd.environmentId);
    // The history row and the audit row of a call share the invocation and trace ids.
    const audit = await h.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.tool.invoke' AND invocation_id = ?")
      .bind(inProd.invocationId)
      .first<{ detail: string }>();
    expect(JSON.parse(audit?.detail ?? '{}')).toMatchObject({ traceId: inProd.traceId, agentId: 'agent-7' });
    // One entry.
    const entry = await h.api('GET', `/api-history/${inProd.id}`, h.manager);
    expect(entry.json).toMatchObject({ entry: { id: inProd.id }, payload: null, payloadReadable: true });
  });

  it('distinguishes an agent acting for a person from the person, and records refusals, holds and an explicit denial', async () => {
    const h = await setup();
    const id = await h.create();
    const delegated = await h.mcp(
      await h.issuer.sign({ sub: 'user-1', client_id: 'agent-9', scope: AGENT, act: { sub: 'bot-1' } }),
    );
    expect((await h.call('get_user', { id: '1' }, {}, delegated)).structuredContent?.status).toBe(200);
    const [byAgent] = (await h.history('?caller=agent')).items;
    expect(byAgent).toMatchObject({
      caller: 'agent',
      principalKind: 'delegated',
      actors: ['bot-1'],
      agentId: 'agent-9',
    });

    await h.mode(id, { operation: 'get_user', mode: 'deny' });
    await h.call('get_user', { id: '1' });
    const [denied] = (await h.history('?outcome=denied')).items;
    expect(denied).toMatchObject({ outcome: 'denied', reason: 'policy_deny', status: null, operation: 'get_user' });

    const held = payload(await h.call('create_item', { body: { label: 'x' } }));
    const [hold] = (await h.history('?outcome=approval_required')).items;
    expect(hold).toMatchObject({ approvalId: held.approvalId, reason: 'risk_write' });
    // A person denies it; the agent's retry with the approval is refused and recorded as denied.
    expect((await h.decide(held.approvalId, 'denied')).status).toBe(200);
    const retried = payload(await h.call('create_item', { body: { label: 'x' } }, { approvalId: held.approvalId }));
    expect(retried.error.code).toBe('approval_invalid');
    const refusals = (await h.history('?outcome=denied&operation=create_item')).items;
    expect(refusals[0]).toMatchObject({ approvalId: held.approvalId, outcome: 'denied' });
    expect(h.rest.count()).toBe(1);
  });

  it('searches with filters and pages, and keeps owners apart', async () => {
    const h = await setup();
    const id = await h.create();
    const before = Date.now();
    for (const user of ['1', '2', '3']) await h.call('get_user', { id: user });
    await h.call('inspect');
    expect((await h.history('?operation=get_user')).items).toHaveLength(3);
    expect((await h.history('?operation=inspect&status=200')).items).toHaveLength(1);
    expect((await h.history(`?connection=${id}&outcome=success&agent=agent-7&caller=user`)).items).toHaveLength(4);
    expect((await h.history('?caller=service')).items).toHaveLength(0);
    expect((await h.history(`?from=${before}&to=${Date.now() + 1}`)).items).toHaveLength(4);
    expect((await h.history(`?to=${before}`)).items).toHaveLength(0);
    const first = await h.history('?limit=3');
    expect(first.items).toHaveLength(3);
    expect(first.nextOffset).toBe(3);
    const rest = await h.history('?limit=3&offset=3');
    expect(rest.items).toHaveLength(1);
    expect(rest.nextOffset).toBeNull();
    const traceId = first.items[0]?.traceId as string;
    expect((await h.history(`?traceId=${traceId}`)).items).toHaveLength(1);
    expect((await h.api('GET', '/api-history?status=abc', h.manager)).status).toBe(400);
    expect((await h.api('GET', '/api-history?nope=1', h.manager)).status).toBe(400);

    // Another owner sees none of it, by search, id or comparison.
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/api-history', other)).json.items).toEqual([]);
    const entryId = first.items[0]?.id as string;
    expect((await h.api('GET', `/api-history/${entryId}`, other)).status).toBe(404);
    expect((await h.api('GET', `/api-history/compare?a=${entryId}&b=${entryId}`, other)).status).toBe(404);

    // The MCP search tool: the person's own diagnostics scope, the same rows.
    const person = await h.mcp(await h.token('observability:read', 'user-1', 'console'));
    const found = payload(await person.callTool({ name: 'api_history_search', arguments: { operation: 'inspect' } }));
    expect(found.items).toHaveLength(1);
    const otherPerson = await h.mcp(await h.token('observability:read', 'user-2', 'console'));
    expect(payload(await otherPerson.callTool({ name: 'api_history_search', arguments: {} })).items).toEqual([]);
    // An invoker never gets the search tool; it gets replay only.
    const described = async (tool: string) =>
      payload(await h.agent.callTool({ name: 'mcp_get_tool', arguments: { tool } }));
    expect(await described('api_history_replay')).toMatchObject({ tool: 'api_history_replay' });
    expect((await described('api_history_search')).error.code).toBe('tool_not_found');
  });

  it('purges rows past the retention in the scheduled maintenance, only with the flag on', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const now = Date.UTC(2026, 11, 17, 12);
    const principal = { kind: 'user' as const, clientId: 'c' };
    const row = (at: number) =>
      historyInsert(db, {
        owner: 'u1',
        at,
        connectionId: 'c1',
        operation: 'op',
        outcome: 'success',
        principal,
      }).run();
    await row(now - 31 * DAY);
    await row(now - 29 * DAY);
    const servicesFor = (env: Record<string, string>): ModuleServices => ({
      config: parseConfig(
        {
          MCP_RESOURCE_URL: 'https://gw.test/mcp',
          OAUTH_ISSUER: 'https://as.test',
          AUTH_MODE: 'required',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          ...env,
        },
        { version: '0.0.0-test' },
      ),
      db,
      audit: sqlAuditSink(db),
      authenticate: async () => new Response(null, { status: 401 }),
    });
    const off = await createGatewayModule({}).runScheduled(servicesFor({}), { now });
    expect(off.apiHistoryPurged).toBeUndefined();
    const on = await createGatewayModule({}).runScheduled(servicesFor(ON), { now });
    expect(on.apiHistoryPurged).toBe(1);
    expect(on.failed).toEqual([]);
    const left = (await db.prepare('SELECT at FROM api_call_history').all<{ at: number }>()).results;
    expect(left.map((r) => r.at)).toEqual([now - 29 * DAY]);
    // A shorter configured retention purges more.
    const short = await createGatewayModule({}).runScheduled(
      servicesFor({ ...ON, API_VAULT_HISTORY_RETENTION_DAYS: '7' }),
      { now },
    );
    expect(short.apiHistoryPurged).toBe(1);
    // Bounded per statement.
    for (let index = 0; index < 501; index += 1) await row(now - 40 * DAY);
    expect(await purgeHistoryBefore(db, now)).toBe(500);
    expect(await purgeHistoryBefore(db, now)).toBe(1);
    db.close();
  });
});

describe('API Vault history: opt-in sealed payloads', () => {
  it('keeps no payload by default, and a redacted, sealed one once a manager opts in', async () => {
    const h = await setup();
    const id = await h.create();
    const settings = await h.api('GET', `/connections/${id}/history-settings`, h.manager);
    expect(settings.json).toEqual({ connectionId: id, payloads: false, retentionDays: 30 });
    await h.call('echo_secret');
    expect((await h.history()).items[0]?.hasPayload).toBe(false);

    const on = await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    expect(on.json.payloads).toBe(true);
    // The echo answer is scrubbed already; the payload is scrubbed and redacted again, then sealed.
    await h.call('echo_secret');
    await h.call('get_user', { id: 'u-42' });
    const [userCall, echoCall] = (await h.history()).items as [Payload, Payload];
    expect(echoCall.hasPayload).toBe(true);
    const stored = await h.db
      .prepare('SELECT payload FROM api_call_history WHERE id = ?')
      .bind(userCall.id)
      .first<{ payload: string }>();
    // Sealed at rest: neither the argument nor the answer is in the row.
    expect(stored?.payload).not.toContain('u-42');
    expect(stored?.payload).not.toContain('Ada');
    const read = await h.api('GET', `/api-history/${userCall.id}`, h.manager);
    expect(read.json.payload.request).toEqual({ arguments: { id: 'u-42' } });
    expect(read.json.payload.response).toMatchObject({ status: 200, body: { id: 'u-42', name: 'Ada' } });
    // Headers are masked in recorded payloads.
    expect(read.json.payload.response.headers).toBe('[redacted]');
    const echo = await h.api('GET', `/api-history/${echoCall.id}`, h.manager);
    expect(JSON.stringify(echo.json.payload)).not.toContain('canary');
    // Each payload read is audited, by id only.
    const reads = await h.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.api_vault.history.read_payload'")
      .first();
    expect(reads?.n).toBe(2);
    const changed = await h.db
      .prepare("SELECT outcome, detail FROM audit_events WHERE action = 'gateway.api_vault.history.settings'")
      .first<{ outcome: string; detail: string }>();
    expect(changed?.outcome).toBe('success');
    expect(JSON.parse(changed?.detail ?? '{}')).toEqual({ payloads: true });

    // A delegated actor never reads payloads.
    const delegatedManager = await h.issuer.sign({
      sub: 'user-1',
      client_id: 'console',
      scope: MANAGE,
      act: { sub: 'bot' },
    });
    const hidden = await h.api('GET', `/api-history/${userCall.id}`, delegatedManager);
    expect(hidden.json).toMatchObject({ payload: null, payloadReadable: false });
    // A row copied under another entry id does not open.
    await h.db
      .prepare('UPDATE api_call_history SET payload = ? WHERE id = ?')
      .bind(stored?.payload ?? '', echoCall.id)
      .run();
    expect((await h.api('GET', `/api-history/${echoCall.id}`, h.manager)).json.payload).toBeNull();
    await h.expectNoCanary();
  });

  it('never caches: with payload history on, repeated reads all reach the upstream, cache on or off', async () => {
    for (const env of [ON, { ...ON, GATEWAY_RESPONSE_CACHE_ENABLED: 'true' }]) {
      const h = await setup(env);
      const id = await h.create();
      await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
      for (let index = 0; index < 3; index += 1) {
        expect((await h.call('get_user', { id: '1' })).structuredContent?.status).toBe(200);
      }
      expect(h.rest.count()).toBe(3);
      expect(
        (
          await h.db
            .prepare(
              'SELECT (SELECT COUNT(*) FROM gateway_cache_rules) + (SELECT COUNT(*) FROM gateway_response_cache) AS n',
            )
            .first()
        )?.n ?? 0,
      ).toBe(0);
      const hits = await h.db
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.tool.cache_hit'")
        .first();
      expect(hits?.n).toBe(0);
    }
  });

  it('compares two entries: metadata fields and payload differences', async () => {
    const h = await setup();
    const id = await h.create();
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    await h.call('get_user', { id: 'a' });
    await h.call('get_user', { id: 'b' });
    const [b, a] = (await h.history()).items as [Payload, Payload];
    const compared = await h.api('GET', `/api-history/compare?a=${a.id}&b=${b.id}`, h.manager);
    expect(compared.status).toBe(200);
    const fields = (compared.json.metadata as Payload[]).map((entry) => entry.field);
    expect(fields).toContain('argsDigest');
    expect(fields).not.toContain('operation');
    expect(compared.json.payload.differences).toEqual(
      expect.arrayContaining([
        { path: '$.request.arguments.id', kind: 'changed', a: 'a', b: 'b' },
        { path: '$.response.body.id', kind: 'changed', a: 'a', b: 'b' },
      ]),
    );
    expect((await h.api('GET', `/api-history/compare?a=${a.id}`, h.manager)).status).toBe(400);
    expect((await h.api('GET', `/api-history/compare?a=${a.id}&b=missing`, h.manager)).status).toBe(404);
  });
});

describe('API Vault history: replay under the current grants', () => {
  it('replays a read, records it with replayOf, and refuses once the grant is revoked', async () => {
    const h = await setup();
    const id = await h.create();
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    await h.call('get_user', { id: '5' });
    const [original] = (await h.history()).items as [Payload];
    const replayed = await h.replay({ id: original.id });
    expect(replayed.structuredContent).toMatchObject({ status: 200, body: { id: '5' } });
    expect(h.rest.count()).toBe(2);
    const replays = (await h.history(`?replayOf=${original.id}`)).items;
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({ replayOf: original.id, outcome: 'success', status: 200 });
    const audit = await h.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.tool.invoke' AND invocation_id = ?")
      .bind(replays[0]?.invocationId)
      .first<{ detail: string }>();
    expect(JSON.parse(audit?.detail ?? '{}').replayOf).toBe(original.id);

    // The grant is revoked: the replay is decided by today's policy and sends nothing.
    await h.mode(id, { mode: 'deny' });
    expect(payload(await h.replay({ id: original.id })).error.code).toBe('policy_denied');
    expect(h.rest.count()).toBe(2);
    // Unknown entries and another owner's entries are not found.
    expect(payload(await h.replay({ id: 'missing' })).error.code).toBe('not_found');
  });

  it('replays a write that was named with an idempotency key, under a key of its own', async () => {
    const h = await setup();
    const id = await h.create();
    const pay = {
      name: 'pay',
      method: 'POST',
      path: '/items',
      risk: 'write',
      parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
    };
    expect((await h.api('POST', `/connections/${id}/operations`, h.manager, pay)).status).toBe(201);
    await h.approveAll(id);
    await h.mode(id, { mode: 'auto' });
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    const keys = () => h.rest.requests.map((request) => request.headers['idempotency-key']);

    await h.call('create_item', { body: { label: 'x' } }, { idempotencyKey: 'item-1' });
    await h.call('pay', {}, { idempotencyKey: 'invoice-1' });
    const [paid, item] = (await h.history()).items as [Payload, Payload];
    // A write to an API that takes no key: each replay is a call of its own.
    for (let i = 0; i < 2; i += 1) expect(payload(await h.replay({ id: item.id })).status).toBeLessThan(300);
    expect(h.rest.count()).toBe(4);
    // The API was given a key, so the replay brings another one: the API would ignore the first.
    for (let i = 0; i < 2; i += 1) expect(payload(await h.replay({ id: paid.id })).status).toBeLessThan(300);
    expect(h.rest.count()).toBe(5);
    await h.replay({ id: paid.id, idempotencyKey: 'again' });
    expect(h.rest.count()).toBe(6);
    const sent = keys().filter(Boolean);
    expect(new Set(sent).size).toBe(3);
    expect(sent).toHaveLength(3);

    // One a person approved, sent by the gateway, replays the same way.
    await h.mode(id, { mode: 'inherit' });
    const held = payload(await h.call('pay', {}, { idempotencyKey: 'invoice-2' }));
    const approved = { decision: 'approved' };
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, approved);
    expect(decided.json.approval?.continuation ?? decided.json.continuation).toMatchObject({ status: 'success' });
    expect(h.rest.count()).toBe(7);
    await h.mode(id, { mode: 'auto' });
    const [run] = (await h.history('?operation=pay&outcome=success')).items as [Payload];
    expect(payload(await h.replay({ id: run.id })).status).toBeLessThan(300);
    expect(h.rest.count()).toBe(8);
  });

  it('refuses a replay of a changed operation unless the current definition is accepted', async () => {
    const h = await setup();
    const id = await h.create();
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    await h.call('get_user', { id: '5' });
    const [original] = (await h.history()).items as [Payload];
    const changed = await h.api('PUT', `/connections/${id}/operations/get_user`, h.manager, {
      ...OPERATIONS[0],
      description: 'Read one user (v2)',
    });
    expect(changed.status).toBe(200);
    await h.approveAll(id);
    expect(payload(await h.replay({ id: original.id })).error.code).toBe('definition_changed');
    expect(h.rest.count()).toBe(1);
    const accepted = await h.replay({ id: original.id, acceptCurrentDefinition: true });
    expect(accepted.structuredContent?.status).toBe(200);
    expect(h.rest.count()).toBe(2);
  });

  it('replays a write without a prompt where the call itself needs none', async () => {
    const h = await setup({ ...ON, PERMISSION_PRESET: 'automatic' });
    const id = await h.create();
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    expect((await h.call('create_item', { body: { label: 'once' } })).structuredContent?.status).toBe(201);
    const [original] = (await h.history()).items as [Payload];
    expect((await h.replay({ id: original.id })).structuredContent?.status).toBe(201);
    expect(h.rest.count()).toBe(2);
    // Turning review on, or an Ask on the operation, holds the next one.
    await h.mode(id, { operation: 'create_item', mode: 'ask' });
    expect(payload(await h.replay({ id: original.id }))).toMatchObject({ reason: 'policy_approve' });
    await h.mode(id, { operation: 'create_item', mode: 'inherit' });
    await h.api('PUT', '/permissions', h.manager, { mode: 'default' });
    expect(payload(await h.replay({ id: original.id }))).toMatchObject({ reason: 'risk_write' });
    expect(h.rest.count()).toBe(2);
  });

  it('holds the replay of a write in review mode, and sends it only with its own approval', async () => {
    const h = await setup();
    const id = await h.create();
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    await h.mode(id, { operation: 'create_item', mode: 'auto' });
    expect((await h.call('create_item', { body: { label: 'once' } })).structuredContent?.status).toBe(201);
    await h.mode(id, { operation: 'create_item', mode: 'inherit' });
    const [original] = (await h.history()).items as [Payload];
    const held = payload(await h.replay({ id: original.id }));
    expect(held).toMatchObject({ status: 'approval_required', reason: 'risk_write' });
    expect(h.rest.count()).toBe(1);
    expect((await h.decide(held.approvalId, 'approved')).status).toBe(200);
    const sent = await h.replay({ id: original.id, approvalId: held.approvalId });
    expect(sent.structuredContent).toMatchObject({ status: 201, body: { created: { label: 'once' } } });
    expect(h.rest.count()).toBe(2);
    // The approval was single use.
    expect(payload(await h.replay({ id: original.id, approvalId: held.approvalId })).error.code).toBe(
      'approval_invalid',
    );
    expect(h.rest.count()).toBe(2);
  });

  it('refuses a replay without recorded arguments or with redacted ones', async () => {
    const h = await setup();
    const id = await h.create();
    await h.call('get_user', { id: '5' });
    const [withoutPayload] = (await h.history()).items as [Payload];
    expect(payload(await h.replay({ id: withoutPayload.id })).error.code).toBe('replay_unavailable');
    await h.api('PUT', `/connections/${id}/history-settings`, h.manager, { payloads: true });
    // An argument that looks like a credential is redacted in the payload, so it is not replayable.
    await h.call('get_user', { id: 'Bearer abcdefghijklmnop' });
    const [redacted] = (await h.history()).items as [Payload];
    expect(redacted.hasPayload).toBe(true);
    expect(payload(await h.replay({ id: redacted.id })).error.code).toBe('replay_unavailable');
    expect(h.rest.count()).toBe(2);
  });
});

describe('API Vault history: flag off', () => {
  it('mounts no history or policy route, lists no history tool and records nothing', async () => {
    const h = await setup({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.api('GET', '/api-history', manager)).status).toBe(404);
    expect((await h.api('GET', '/connections/x/policy', manager)).status).toBe(404);
    expect((await h.api('GET', '/connections/x/history-settings', manager)).status).toBe(404);
    const person = await h.mcp(await h.token(`observability:read ${AGENT}`, 'user-1', 'console'));
    const names = (await person.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('api_history_search');
    expect(names).not.toContain('api_history_replay');
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM api_call_history').first())?.n).toBe(0);
  });
});
