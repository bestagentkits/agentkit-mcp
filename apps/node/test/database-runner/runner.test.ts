import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { catalogFor } from '../../src/database-runner/catalog.js';
import { parseConfig } from '../../src/database-runner/config.js';
import { createDatabaseRunner } from '../../src/database-runner/index.js';
import { connect, fixture, revisionOf } from './fixture.js';

describe('private database runner', () => {
  it('authenticates before parsing and refuses browser access, batches and oversized input', async ({
    onTestFinished,
  }) => {
    const { config, north, cleanup } = fixture();
    onTestFinished(cleanup);
    const runner = createDatabaseRunner(config);
    const post = (headers: Record<string, string>, body = 'bad JSON') =>
      runner(new Request('https://runner.test/mcp', { method: 'POST', headers, body }));
    const marker = { 'x-agentkit-database': '1' };
    const valid = { ...marker, authorization: `Bearer ${north}` };
    expect((await post({})).status).toBe(403);
    expect((await post(marker)).status).toBe(401);
    expect((await post({ ...valid, origin: 'https://client.test' })).status).toBe(403);
    expect((await post({ ...marker, authorization: `Bearer ${config.revisionKey}` })).status).toBe(401);
    expect((await post(valid, '[]')).status).toBe(400);
    expect((await post(valid, ' '.repeat(65 * 1024))).status).toBe(413);
  });

  for (const era of ['modern', 'legacy'] as const) {
    it(`${era} clients can only see their own tools, tenant rows and fields`, { timeout: 20000 }, async ({
      onTestFinished,
    }) => {
      const { config, north, south, cleanup } = fixture();
      onTestFinished(cleanup);
      const runner = createDatabaseRunner(config);
      const a = await connect(runner, north, era);
      const b = await connect(runner, south, era);
      onTestFinished(async () => {
        await a.client.close();
        await b.client.close();
      });
      expect(a.client.getNegotiatedProtocolVersion()).toBe(era === 'modern' ? '2026-07-28' : '2025-11-25');
      expect(a.tools.map((t) => t.name)).toEqual(['order_status']);
      expect(a.tools[0]?.outputSchema).toMatchObject({
        properties: {
          rows: { maxItems: 1, items: { additionalProperties: false, required: ['status', 'updated_at'] } },
          meta: { properties: { version: { const: 1 } } },
        },
      });
      const exposed = JSON.stringify([a.tools, b.tools]);
      for (const value of [
        north,
        south,
        config.revisionKey,
        'north',
        'south',
        config.source.url,
        'tenant_id',
        'never-export',
      ])
        expect(exposed.includes(value)).toBe(false);
      expect((await a.call('order_status', { order_ref: 'A123' })).structuredContent).toEqual({
        rows: [{ status: 'delivered', updated_at: '2025-07-01' }],
        meta: {
          returned: 1,
          version: 1,
          truncated: false,
          nextCursor: null,
          queueMs: 0,
          prepareMs: expect.any(Number),
          executionMs: expect.any(Number),
          filteringMs: expect.any(Number),
        },
      });
      expect((await a.call('order_status', { order_ref: 'B234' })).structuredContent).toMatchObject({ rows: [] });
      expect((await b.call('order_status', { order_ref: 'A123' })).structuredContent).toMatchObject({
        rows: [{ status: 'pending' }],
      });
      expect((await a.call('db_list_objects', {})).isError).toBe(true);
      expect((await b.call('db_list_objects', {})).structuredContent).toEqual({ objects: ['orders'] });
      expect((await b.call('db_describe', { object: 'orders' })).structuredContent).toEqual({
        object: 'orders',
        fields: { status: 'string', updated_at: 'string' },
        filters: { order_ref: 'string' },
      });
      expect(
        (await b.call('db_select', { object: 'orders', fields: ['status'], limit: 1 })).structuredContent,
      ).toMatchObject({ meta: { returned: 1, truncated: true, nextCursor: null, queueMs: 0 } });
      expect(
        (await b.call('db_select', { object: 'orders', fields: ['status'], filters: { order_ref: 'B234' } }))
          .structuredContent,
      ).toMatchObject({ rows: [{ status: 'declined' }] });
      for (const args of [{}, { order_ref: 'A123', tenant_id: 'south' }, { order_ref: { value: 'A123' } }]) {
        expect((await a.call('order_status', args)).structuredContent).toMatchObject({
          error: { code: 'invalid_query' },
        });
      }
      for (const patch of [
        { fields: ['internal'] },
        { object: 'unknown' },
        { filters: { tenant_id: 'north' } },
        { filters: { internal: 'never-export' } },
        { limit: 201 },
        { sql: 'invalid' },
      ]) {
        expect((await b.call('db_select', { object: 'orders', fields: ['status'], ...patch })).isError).toBe(true);
      }
      const otherRevision = revisionOf(a.tools[0]?.description ?? '');
      expect((await b.call('order_status', { order_ref: 'A123' }, otherRevision)).structuredContent).toMatchObject({
        error: { code: 'schema_changed' },
      });
    });
  }
  it('keeps complete rows inside the combined structured and legacy text byte budget', { timeout: 20000 }, async ({
    onTestFinished,
  }) => {
    const { config, south, cleanup } = fixture();
    onTestFinished(cleanup);
    const db = new DatabaseSync(config.source.url);
    db.exec('UPDATE orders SET status=hex(zeroblob(20*1024))');
    db.close();
    const client = await connect(createDatabaseRunner(config), south, 'modern');
    onTestFinished(() => client.client.close());
    const result = await client.call('db_select', { object: 'orders', fields: ['status'] });
    expect(result.structuredContent).toMatchObject({
      rows: [{ status: '0'.repeat(40 * 1024) }],
      meta: { returned: 1, truncated: true, nextCursor: null, queueMs: 0 },
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(128 * 1024);
    const { meta } = result.structuredContent as { meta: Record<string, number> };
    for (const key of ['prepareMs', 'executionMs', 'filteringMs']) {
      expect(Number.isInteger(meta[key])).toBe(true);
      expect(meta[key]).toBeGreaterThanOrEqual(0);
      expect(meta[key]).toBeLessThanOrEqual(60_000);
    }
  });
  it('refuses stale definitions before dispatch and changed source schemas without leaking driver diagnostics', {
    timeout: 20000,
  }, async ({ onTestFinished }) => {
    const { config, north, cleanup } = fixture();
    onTestFinished(cleanup);
    let runner = createDatabaseRunner(config);
    const a = await connect((req) => runner(req), north, 'modern');
    onTestFinished(() => a.client.close());
    const changed = structuredClone(config);
    const [operation] = changed.operations;
    if (!operation) throw new Error('fixture missing');
    operation.version++;
    runner = createDatabaseRunner(changed);
    expect((await a.call('order_status', { order_ref: 'A123' })).structuredContent).toMatchObject({
      error: { code: 'schema_changed' },
    });
    runner = createDatabaseRunner(config);
    const db = new DatabaseSync(config.source.url);
    db.exec('UPDATE orders SET status=hex(zeroblob(40*1024))');
    expect((await a.call('order_status', { order_ref: 'A123' })).structuredContent).toMatchObject({
      error: { code: 'result_too_large' },
    });
    db.exec('ALTER TABLE orders DROP COLUMN status');
    db.close();
    const result = await a.call('order_status', { order_ref: 'A123' });
    expect(result.structuredContent).toMatchObject({ error: { code: 'schema_changed' } });
    expect(JSON.stringify(result)).not.toContain('A123');
    expect(JSON.stringify(result).includes(config.source.url)).toBe(false);
  });
  it('rejects ambiguous grants, unknown operators, tenant columns and incompatible capabilities', ({
    onTestFinished,
  }) => {
    const { config, cleanup } = fixture();
    onTestFinished(cleanup);
    const [grant] = config.grants;
    if (!grant) throw new Error('fixture missing');
    for (const patch of [
      { grants: [grant, grant] },
      { grants: [{ ...grant, tools: ['missing'] }] },
      { grants: [{ ...grant, tools: ['db_select'] }] },
      { grants: [{ ...grant, tools: ['db_find'], objects: ['orders'] }] },
      { revisionKey: grant.bearer },
      { tenantField: 'STATUS' },
      { objects: [{ name: 'orders', fields: { tenant_id: 'string' } }] },
      { operations: [{ ...config.operations[0], fields: ['internal'] }] },
      { operations: [{ ...config.operations[0], parameters: ['tenant_id'] }] },
    ])
      expect(() => createDatabaseRunner({ ...config, ...patch })).toThrow('Invalid database runner configuration');
  });
  it('builds only bounded MongoDB field projections, scalar filters and grouping plans', ({ onTestFinished }) => {
    const { config, cleanup } = fixture();
    onTestFinished(cleanup);
    const mongo = parseConfig({
      ...config,
      source: { engine: 'mongodb', url: 'mongodb://example.test/orders' },
      grants: [{ ...config.grants[1], tools: ['db_find', 'db_aggregate'] }],
    });
    const [grant] = mongo.grants;
    if (!grant) throw new Error('fixture missing');
    const catalog = catalogFor(mongo, grant);
    const find = catalog.get('db_find');
    const aggregate = catalog.get('db_aggregate');
    expect(aggregate?.prepare({ object: 'orders', groupBy: 'status' })).toMatchObject({
      plan: { tenant: 'south', groupBy: 'status', fields: { status: 'string' }, limit: 50 },
    });
    expect(() => aggregate?.prepare({ object: 'orders', groupBy: 'status', pipeline: [] })).toThrow();
    expect(() =>
      find?.prepare({ object: 'orders', fields: ['status'], filters: { order_ref: { $ne: null } } }),
    ).toThrow();
  });
});
