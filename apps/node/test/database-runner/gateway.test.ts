import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, it } from 'vitest';
import { auditRows, createGatewayHarness, payload } from '../../../../packages/core/test/gateway/gateway-harness.js';
import { RESOURCE } from '../../../../packages/core/test/helpers.js';
import { createDatabaseRunner } from '../../src/database-runner/index.js';
import { fixture } from './fixture.js';

// One local issuer and two independent owners. Route every outbound request to the
// real runner so the complete exchange works with no external services.
it('delivers approved tenant-scoped orders and redacted diagnostics through the gateway', { timeout: 30000 }, async ({
  onTestFinished,
}) => {
  const { config, north, south, cleanup } = fixture();
  onTestFinished(cleanup);
  const runner = createDatabaseRunner(config);
  const h = await createGatewayHarness(
    { OBSERVABILITY_ENABLED: 'true', PERMISSION_PRESET: 'automatic' },
    {
      recordAuditPayloads: true,
      fetch: (input, init) => runner(new Request(input, init)),
    },
  );
  const setup = async (owner: string, bearer: string, modern: boolean) => {
    const manager = await h.token('mcp:manage', owner, 'console');
    const reviewer = await h.token('mcp:manage', owner, 'reviewer');
    const add = await h.api('POST', '/connections', manager, {
      name: 'shop',
      kind: 'database',
      url: 'https://runner.test/mcp',
      credential: { type: 'api_key', headers: { Authorization: `Bearer ${bearer}` } },
    });
    expect(add.status).toBe(201);
    expect(add.json.error).toBeUndefined();
    expect(add.json.connection).toMatchObject({ kind: 'database', status: 'connected' });
    const id = add.json.connection.id;
    const auth = await h.token('mcp:discover mcp:invoke', owner, 'agent');
    const client = new Client(
      { name: modern ? 'modern' : 'legacy', version: '1.0.0' },
      { versionNegotiation: { mode: modern ? { pin: '2026-07-28' } : 'legacy' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        fetch: h.fetchApp as typeof fetch,
        requestInit: { headers: { Authorization: `Bearer ${auth}` } },
      }),
    );
    onTestFinished(() => client.close());
    const call = (order_ref: string) =>
      client.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'shop', tool: 'order_status', arguments: { order_ref } },
      });
    expect((await call('A123')).isError).toBe(true);
    const listing = await h.api('GET', `/connections/${id}/tools`, manager);
    const tool = listing.json.items.find((item: { name: string }) => item.name === 'order_status');
    expect(tool?.state).toBe('quarantined');
    const approve = await h.api('PATCH', `/connections/${id}/tools/order_status`, reviewer, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approve.status).toBe(200);
    return { call, id, manager };
  };
  const a = await setup('owner-a', north, true);
  const b = await setup('owner-b', south, false);
  const answered = await a.call('A123');
  expect(payload(answered)).toMatchObject({ rows: [{ status: 'delivered', updated_at: '2025-07-01' }] });
  expect(payload(await b.call('A123'))).toMatchObject({ rows: [{ status: 'pending' }] });
  expect(payload(await a.call('B234'))).toMatchObject({ rows: [] });
  const dispatches = await auditRows(h, 'gateway.database.dispatch');
  expect(dispatches).toHaveLength(3);
  const invocation = answered._meta?.invocationId;
  expect(typeof invocation).toBe('string');
  const observer = await h.token('observability:read', 'owner-a');
  const diagnostic = await h.api('GET', `/observability/invocations/${invocation}`, observer);
  expect(diagnostic.status).toBe(200);
  const denied = await h.api(
    'GET',
    `/observability/invocations/${invocation}`,
    await h.token('observability:read', 'owner-b'),
  );
  expect(denied.status).toBe(404);
  const audit = JSON.stringify([
    dispatches,
    await auditRows(h, 'gateway.tool.invoke'),
    diagnostic.json,
    await h.db.prepare('SELECT * FROM audit_payloads').all(),
  ]);
  for (const value of ['A123', 'B234', 'delivered', 'never-export', north, south, config.source.url]) {
    expect(audit.includes(value)).toBe(false);
  }
  expect((await h.api('PATCH', `/connections/${a.id}`, a.manager, { enabled: false })).status).toBe(200);
  expect((await a.call('A123')).isError).toBe(true);
  expect(await auditRows(h, 'gateway.database.dispatch')).toHaveLength(3);
  const db = new DatabaseSync(config.source.url);
  db.exec('ALTER TABLE orders DROP COLUMN updated_at');
  db.close();
  const drift = await b.call('A123');
  expect(drift.isError).toBe(true);
  expect(payload(drift)).toMatchObject({ error: { code: 'schema_changed' } });
});
