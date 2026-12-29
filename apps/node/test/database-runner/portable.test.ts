import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createDatabaseRunner } from '../../src/database-runner/index.js';
import { bindDefinitions, exportDefinitions, writePortable } from '../../src/database-runner/portable.js';
import { connect, fixture, revisionOf } from './fixture.js';

it('exports only definitions and verifies a new local tenant mapping before deployment', { timeout: 20000 }, async ({
  onTestFinished,
}) => {
  const { config, north, south, cleanup } = fixture();
  onTestFinished(cleanup);
  const dir = dirname(config.source.url);
  const original = join(dir, 'source.json');
  const portable = join(dir, 'definitions.json');
  const bindings = join(dir, 'bindings.json');
  const candidate = join(dir, 'candidate.json');
  writeFileSync(original, JSON.stringify(config), { mode: 0o600 });
  writePortable(['export', original, portable]);
  const text = readFileSync(portable, 'utf8');
  expect(JSON.parse(text)).toEqual({
    format: 'agentkit.database-definitions/v1',
    objects: config.objects,
    operations: config.operations,
  });
  for (const value of [config.source.url, north, south, 'north', 'south', config.tenantField, config.revisionKey])
    expect(text.includes(value)).toBe(false);
  const bearer = randomBytes(32).toString('base64url');
  const target = {
    source: config.source,
    tenantField: config.tenantField,
    grants: [{ bearer, tenant: 'south', tools: ['order_status'] }],
  };
  writeFileSync(bindings, JSON.stringify(target), { mode: 0o600 });
  writePortable(['bind', portable, bindings, candidate]);
  expect(() => writePortable(['bind', portable, bindings, candidate])).toThrow();
  if (process.platform !== 'win32') expect(statSync(candidate).mode & 0o077).toBe(0);
  const bound = JSON.parse(readFileSync(candidate, 'utf8'));
  expect(bound.revisionKey === config.revisionKey).toBe(false);
  const runner = createDatabaseRunner(bound);
  const old = await connect(createDatabaseRunner(config), north, 'modern');
  onTestFinished(() => old.client.close());
  const client = await connect(runner, bearer, 'modern');
  onTestFinished(() => client.client.close());
  const previous = revisionOf(old.tools[0]?.description ?? '');
  expect((await client.call('order_status', { order_ref: 'A123' }, previous)).isError).toBe(true);
  expect((await client.call('order_status', { order_ref: 'A123' })).structuredContent).toMatchObject({
    rows: [{ status: 'pending' }],
  });
  expect(
    (
      await runner(
        new Request('https://runner.test/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${north}`, 'x-agentkit-database': '1' },
        }),
      )
    ).status,
  ).toBe(401);
});

it('refuses unknown formats, embedded bindings and invalid target grants without creating a candidate', ({
  onTestFinished,
}) => {
  const { config, cleanup } = fixture();
  onTestFinished(cleanup);
  const definitions = exportDefinitions(config);
  const local = { source: config.source, tenantField: config.tenantField, grants: config.grants };
  for (const patch of [
    { format: 'unknown' },
    { grants: [] },
    { source: {} },
    { operations: [{ ...config.operations[0], sql: 'invalid' }] },
  ]) {
    expect(() => bindDefinitions({ ...definitions, ...patch }, local)).toThrow();
  }
  for (const patch of [
    { grants: [] },
    { tenantField: 'status' },
    { grants: [{ ...config.grants[0], tools: ['unknown'] }] },
  ]) {
    expect(() => bindDefinitions(definitions, { ...local, ...patch })).toThrow();
  }
  const dir = dirname(config.source.url);
  const portable = join(dir, 'definitions.json');
  const candidate = join(dir, 'candidate.json');
  writeFileSync(portable, JSON.stringify(definitions));
  expect(() => writePortable(['bind', portable, portable, candidate])).toThrow();
  expect(existsSync(candidate)).toBe(false);
});
