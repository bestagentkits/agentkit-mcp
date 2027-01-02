import type { DatabaseRuntime } from '@agentkit-mcp/core';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { auditRows, createGatewayHarness, payload } from '../../../../packages/core/test/gateway/gateway-harness.js';
import { parseConfig } from '../../src/database-runner/config.js';
import { serveRunner } from '../../src/database-runner/index.js';

// A real PostgreSQL behind the gateway: run by `fixtures.sh` with a login that may write.
const pgUrl = process.env.AK_TEST_POSTGRES_WRITE_URL;
const source = { engine: 'postgres', url: 'postgres://writer@db.example.com/app' } as const;
const columns = { title: 'string', qty: 'number' } as const;

/** The gateway only accepts public hosts, so the test runtime swaps in the local server. */
const runtime: DatabaseRuntime = {
  engines: ['postgres'],
  inspect: async () => [{ name: 'gateway_items', fields: { ...columns } }],
  create(input) {
    const config = parseConfig(input, true);
    config.source = { engine: 'postgres', url: pgUrl as string };
    return serveRunner(config);
  },
};

it.skipIf(!pgUrl)(
  'writes through the gateway with approval, a log, saved queries and access levels',
  { timeout: 60_000 },
  async ({ onTestFinished }) => {
    const admin = new Client({ connectionString: pgUrl });
    await admin.connect();
    await admin.query('DROP TABLE IF EXISTS gateway_items');
    await admin.query('CREATE TABLE gateway_items (title TEXT, qty INTEGER)');
    await admin.end();
    const h = await createGatewayHarness(
      { PERMISSION_PRESET: 'automatic' },
      { databaseRuntime: runtime, recordAuditPayloads: true },
    );
    const manager = await h.token('mcp:manage', 'user-1', 'console');
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
    onTestFinished(() => agent.close());
    const created = await h.api('POST', '/databases', manager, {
      name: 'shop',
      source,
      roleOnly: true,
      objects: [{ name: 'gateway_items', fields: columns, filters: columns }],
      tools: ['db_select', 'db_describe', 'db_list_objects'],
    });
    expect(created.status, created.json.message).toBe(201);
    const id = created.json.connection.id as string;
    const path = `/databases/${id}`;
    const approveAll = async () => {
      const listed = await h.api('GET', `/connections/${id}/tools`, manager);
      for (const { name, fingerprint, state } of listed.json.items)
        if (state === 'quarantined')
          await h.api('PATCH', `/connections/${id}/tools/${name}`, manager, { approve: true, fingerprint });
    };
    const access = async (level: string) => {
      const { revision } = (await h.api('GET', path, manager)).json;
      const res = await h.api('POST', `${path}/access`, manager, { revision, access: level });
      expect(res.status, res.json.message).toBe(200);
      await approveAll();
    };
    const invoke = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'shop', tool, arguments: args, ...extra } });
    await approveAll();
    const insert = { object: 'gateway_items', values: { title: 'private-title', qty: 1 } };
    // A connection that was read-only has no write tool.
    expect((await invoke('db_insert', insert)).isError).toBe(true);

    await access('write');
    expect((await invoke('db_insert', insert)).structuredContent).toMatchObject({ affected: 1 });
    expect((await invoke('db_query', { sql: 'SELECT 1' })).isError).toBe(true);

    // Asked first, a write shows its values to the approver and runs when the agent repeats it.
    const policy = await h.api('POST', '/permissions/tighten', manager, {
      connectionId: id,
      tool: 'db_insert',
      mode: 'ask',
    });
    expect(policy.status, policy.json.message).toBeLessThan(300);
    const held = payload(await invoke('db_insert', insert));
    expect(held.status).toBe('approval_required');
    const row = await h.db
      .prepare('SELECT args_sealed, call_sealed FROM approvals WHERE id = ?')
      .bind(held.approvalId)
      .first<{ args_sealed: string | null; call_sealed: string | null }>();
    expect(row?.args_sealed).toBeTruthy();
    expect(row?.call_sealed).toBeNull();
    await h.api('POST', `/approvals/${held.approvalId}/decision`, manager, { decision: 'approved' });
    expect((await invoke('db_insert', insert, { approvalId: held.approvalId })).structuredContent).toMatchObject({
      affected: 1,
    });

    await access('full');
    const total = { sql: 'SELECT SUM(qty)::int AS total FROM gateway_items WHERE qty >= $1', params: [1] };
    expect((await invoke('db_query', { ...total, save_as: 'total' })).structuredContent).toMatchObject({
      rows: [{ total: 2 }],
    });
    expect((await invoke('db_query', { saved: 'total' })).structuredContent).toMatchObject({ rows: [{ total: 2 }] });
    expect((await invoke('db_query', { saved: 'total', params: [5] })).structuredContent).toMatchObject({
      rows: [{ total: null }],
    });
    expect((await invoke('db_query', { saved: 'total', sql: 'SELECT 2' })).isError).toBe(true);
    expect((await invoke('db_execute', { saved: 'total' })).isError).toBe(true);
    expect((await invoke('db_query', { list_saved: true })).structuredContent).toMatchObject({
      saved: [{ name: 'total', tool: 'db_query' }],
    });
    // A read tool never runs a statement that writes.
    const read = await agent.callTool({
      name: 'mcp_read_tool',
      arguments: { server: 'shop', tool: 'db_execute', arguments: { sql: 'DELETE FROM gateway_items' } },
    });
    expect(read.isError).toBe(true);
    const dropped = await invoke('db_execute', { sql: 'DELETE FROM gateway_items', maxRows: 1 });
    expect(JSON.stringify(dropped.structuredContent)).toContain('too_many_rows');

    const log = (await h.api('GET', `${path}/queries?limit=50`, manager)).json.items;
    expect(log.map((entry: { outcome: string }) => entry.outcome)).toContain('too_many_rows');
    expect(JSON.stringify(log)).toContain('private-title');
    const saved = (await h.api('GET', `${path}/saved`, manager)).json.items;
    expect(saved[0].statement.sql).toBe(total.sql);
    const other = await h.token('mcp:manage', 'other-owner');
    expect((await h.api('GET', `${path}/queries`, other)).status).toBe(404);
    // At rest the statement and its values are sealed; the audit trail never holds them.
    const stored = JSON.stringify([
      await h.db.prepare('SELECT * FROM database_call_log').all(),
      await h.db.prepare('SELECT * FROM database_saved_queries').all(),
      await auditRows(h, 'gateway.tool.invoke'),
    ]);
    expect(stored).not.toContain('private-title');
    expect(stored).not.toContain('SELECT SUM');
    expect((await h.api('DELETE', `${path}/saved/total`, manager)).status).toBe(204);

    await access('read');
    expect((await invoke('db_insert', insert)).isError).toBe(true);
    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBeLessThan(300);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM database_call_log').first<{ n: number }>())?.n).toBe(0);
  },
);
