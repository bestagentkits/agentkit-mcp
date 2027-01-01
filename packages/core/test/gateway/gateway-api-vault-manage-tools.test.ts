import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REST_BASE_URL } from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * The API Vault management tools (ADR 0038): the management routes in process for a token holding
 * mcp:manage, with dry runs, field selection and paging, and no way for a credential or an approval
 * to pass through an agent. The interface parity contract (test/contract) compares them with the
 * management API case by case; these cover what only MCP has.
 */

const MANAGE = 'mcp:manage';
const ON = { API_VAULT_ENABLED: 'true' };
const TOOLS = [
  'api_collections',
  'api_environments',
  'api_history',
  'api_import',
  'api_operations',
  'api_policy',
  'api_versions',
];

async function setup(env: Record<string, string> = ON) {
  const h = await createGatewayHarness(env, { resolver: async () => ['93.184.216.34'] });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const client = await h.mcp(manager);
  const call = async (name: string, args: Record<string, unknown>, as: Client = client) => {
    const result = await as.callTool({ name, arguments: args });
    return { isError: result.isError === true, body: payload(result) };
  };
  return { h, manager, client, call };
}

async function names(client: Client) {
  return (await client.listTools()).tools.map((tool) => tool.name);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault management tools', () => {
  it('are offered to a management token only, and only with API_VAULT_ENABLED', async () => {
    const { h, client } = await setup();
    expect((await names(client)).filter((name) => TOOLS.includes(name)).sort()).toEqual(TOOLS);
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
    expect((await names(agent)).filter((name) => TOOLS.includes(name))).toEqual([]);
    const off = await createGatewayHarness({});
    const offNames = await names(await off.mcp(await off.token(MANAGE)));
    expect(offNames.filter((name) => TOOLS.includes(name))).toEqual([]);
  });

  it('creates, previews, rolls back and audits through the same routes, by collection name', async () => {
    const { h, call } = await setup();
    const created = await call('api_collections', {
      action: 'create',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      operations: [{ name: 'list_items', method: 'GET', path: '/items', risk: 'read' }],
    });
    expect(created.isError).toBe(false);
    expect(created.body.connection).toMatchObject({ name: 'billing', kind: 'rest' });
    expect((await auditRows(h, 'gateway.connection.add')).at(-1)?.outcome).toBe('success');

    const added = await call('api_operations', {
      action: 'create',
      collection: 'billing',
      definition: { name: 'get_item', method: 'GET', path: '/items/{id}', risk: 'read' },
    });
    expect(added.isError).toBe(false);
    const versions = await call('api_versions', {
      action: 'list',
      collection: 'billing',
      fields: ['version', 'reason'],
    });
    expect(versions.body.items).toEqual([
      { version: 2, reason: 'gateway.api_vault.operation.add' },
      { version: 1, reason: 'gateway.connection.add' },
    ]);

    const preview = await call('api_versions', {
      action: 'rollback',
      collection: 'billing',
      version: 1,
      expectedVersion: 2,
      dryRun: true,
    });
    expect(preview.body).toMatchObject({ dryRun: true, action: 'gateway.api_vault.version.rollback' });
    expect(preview.body.diff.operations.removed).toEqual(['get_item']);
    const unchanged = await call('api_operations', { action: 'list', collection: 'billing', fields: ['name'] });
    expect(unchanged.body.items).toEqual([{ name: 'get_item' }, { name: 'list_items' }]);

    const rolled = await call('api_versions', {
      action: 'rollback',
      collection: 'billing',
      version: 1,
      expectedVersion: 2,
    });
    expect(rolled.body).toMatchObject({ changed: true, version: 3 });
    const after = await call('api_operations', { action: 'list', collection: 'billing', fields: ['name'] });
    expect(after.body.items).toEqual([{ name: 'list_items' }]);
  });

  it('previews and applies an import, writing nothing on a dry run', async () => {
    const { call } = await setup();
    await call('api_collections', {
      action: 'create',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
    });
    const document = `curl -X POST ${REST_BASE_URL}/orders`;
    const preview = await call('api_import', { action: 'preview', collection: 'billing', format: 'curl', document });
    expect(preview.isError).toBe(false);
    const digest = preview.body.digest as string;
    const dry = await call('api_import', {
      action: 'apply',
      collection: 'billing',
      format: 'curl',
      document,
      digest,
      dryRun: true,
    });
    expect(dry.body).toMatchObject({ dryRun: true, effects: expect.arrayContaining(['operations_quarantined']) });
    const empty = await call('api_operations', { action: 'list', collection: 'billing' });
    expect(empty.body.total).toBe(0);
    const applied = await call('api_import', {
      action: 'apply',
      collection: 'billing',
      format: 'curl',
      document,
      digest,
    });
    expect(applied.isError).toBe(false);
    expect((await call('api_operations', { action: 'list', collection: 'billing' })).body.total).toBe(1);
  });

  it('refuses every credential before reading it, and never stores or answers it', async () => {
    const { h, manager, call } = await setup();
    const secret = `bt-${crypto.randomUUID().replaceAll('-', '')}`;
    const attempts = [
      call('api_collections', {
        action: 'create',
        name: 'billing',
        environment: { name: 'prod', baseUrl: REST_BASE_URL },
        credential: { type: 'bearer', token: secret },
      }),
      call('api_environments', {
        action: 'update',
        collection: 'billing',
        environment: 'prod',
        credential: { type: 'bearer', token: secret },
      }),
      call('api_import', {
        action: 'apply',
        format: 'curl',
        document: `curl ${REST_BASE_URL}/orders`,
        credentials: { prod: { type: 'bearer', token: secret } },
      }),
    ];
    for (const attempt of await Promise.all(attempts)) {
      expect(attempt.isError).toBe(true);
      expect(attempt.body.error).toMatchObject({ code: 'credential_not_accepted', retryable: false });
      expect(JSON.stringify(attempt.body)).not.toContain(secret);
    }
    const listed = await h.api('GET', '/connections', manager);
    expect(listed.json.total).toBe(0);
    const stored = JSON.stringify((await h.db.prepare('SELECT * FROM audit_events').all()).results);
    expect(stored).not.toContain(secret);
  });

  it('answers not_rest_connection for an MCP server, and the envelope with its status', async () => {
    const { h, manager, call } = await setup();
    const added = await h.addConnection(manager);
    expect(added.status).toBe(201);
    const refused = await call('api_collections', { action: 'delete', collection: 'upstream' });
    expect(refused.body.error).toMatchObject({ code: 'not_rest_connection', retryable: false, status: 409 });
    const operations = await call('api_operations', { action: 'list', collection: 'upstream' });
    expect(operations.body.error).toMatchObject({ code: 'not_rest_connection', status: 409 });
    const missing = await call('api_operations', { action: 'get', collection: 'nope', operation: 'x' });
    expect(missing.body.error).toMatchObject({
      code: 'not_found',
      remediation: expect.any(String),
      retryable: false,
      status: 404,
    });
  });

  it('refuses every change to a token that can also invoke, and lets it read', async () => {
    const { h, call } = await setup();
    const both = await h.mcp(await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent-7'));
    const read = await call('api_collections', { action: 'list' }, both);
    expect(read.isError).toBe(false);
    const write = await call(
      'api_collections',
      { action: 'create', name: 'billing', environment: { name: 'prod', baseUrl: REST_BASE_URL }, dryRun: true },
      both,
    );
    expect(write.body.error).toMatchObject({ code: 'separation_of_duties', retryable: false, status: 403 });
  });

  it('audits no successful dry run, and marks a refused one as a dry run', async () => {
    const { h, call } = await setup();
    const create = (dryRun: boolean) =>
      call('api_collections', {
        action: 'create',
        name: 'billing',
        environment: { name: 'prod', baseUrl: REST_BASE_URL },
        operations: [{ name: 'list_items', method: 'GET', path: '/items', risk: 'read' }],
        ...(dryRun ? { dryRun } : {}),
      });
    expect((await create(true)).body.dryRun).toBe(true);
    expect(await auditRows(h, 'gateway.connection.add')).toEqual([]);
    expect((await create(false)).isError).toBe(false);
    const taken = { name: 'list_items', method: 'GET', path: '/x', risk: 'read' };
    const refusedDry = await call('api_operations', {
      action: 'create',
      collection: 'billing',
      definition: taken,
      dryRun: true,
    });
    expect(refusedDry.body.error).toMatchObject({ code: 'name_taken' });
    const refused = await call('api_operations', { action: 'create', collection: 'billing', definition: taken });
    expect(refused.body.error).toMatchObject({ code: 'name_taken' });
    expect((await auditRows(h, 'gateway.api_vault.operation.add')).map((row) => [row.outcome, row.detail])).toEqual([
      ['denied', { reason: 'name_taken', dryRun: true }],
      ['denied', { reason: 'name_taken' }],
    ]);
    // A token that can also invoke is refused before the route runs; its refusal is marked too.
    const both = await h.mcp(await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent-7'));
    await call('api_operations', { action: 'create', collection: 'billing', definition: taken, dryRun: true }, both);
    const separation = await h.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.api.post' ORDER BY at DESC, rowid DESC")
      .first<{ detail: string }>();
    expect(JSON.parse(separation?.detail ?? '{}')).toEqual({ reason: 'separation_of_duties', dryRun: true });
  });

  it('pages and narrows lists with limit, offset and fields', async () => {
    const { call } = await setup();
    await call('api_collections', {
      action: 'create',
      name: 'billing',
      environment: { name: 'prod', baseUrl: REST_BASE_URL },
      operations: ['a', 'b', 'c'].map((name) => ({
        name: `op_${name}`,
        method: 'GET',
        path: `/${name}`,
        risk: 'read',
      })),
    });
    const first = await call('api_operations', { action: 'list', collection: 'billing', limit: 2, fields: ['name'] });
    expect(first.body).toEqual({ items: [{ name: 'op_a' }, { name: 'op_b' }], total: 3, nextOffset: 2 });
    const second = await call('api_operations', {
      action: 'list',
      collection: 'billing',
      limit: 2,
      offset: 2,
      fields: ['name'],
    });
    expect(second.body).toEqual({ items: [{ name: 'op_c' }], total: 3, nextOffset: null });
    const bad = await call('api_operations', { action: 'list', collection: 'billing', fields: ['secret'] });
    expect(bad.body.error).toMatchObject({ code: 'invalid_request', status: 400 });
    // `items` of the answer never carry a field outside the selection.
    const environments = await call('api_environments', { action: 'list', collection: 'billing', fields: ['name'] });
    expect((environments.body.items as Payload[]).every((item) => Object.keys(item).join() === 'name')).toBe(true);
  });
});
