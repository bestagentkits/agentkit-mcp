#!/usr/bin/env node
// Run after pnpm --filter @agentkit-mcp/node build. Test the shipped bundles
// over loopback with synthetic data, no external services or credentials.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const dist = new URL('../apps/node/dist/', import.meta.url);
const secret = () => randomBytes(32).toString('base64url');
const dir = mkdtempSync(join(tmpdir(), 'agentkit-runner-'));
const snapshot = join(dir, 'orders.sqlite');
const write = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
const portable = (...args) =>
  execFileSync(process.execPath, [fileURLToPath(new URL('database-portable.js', dist)), ...args], {
    env: {},
    stdio: 'ignore',
    timeout: 10000,
  });
let stage = 'build fixtures';
let runner;

function prepare() {
  const db = new DatabaseSync(snapshot);
  try {
    db.exec(`CREATE TABLE orders(tenant_id TEXT, order_ref TEXT, status TEXT, internal TEXT);
      INSERT INTO orders VALUES ('a','A123','delivered','private'),('b','A123','pending','private');`);
  } finally {
    db.close();
  }
  const config = join(dir, 'original.json');
  const definitions = join(dir, 'definitions.json');
  const bindings = join(dir, 'bindings.json');
  const candidate = join(dir, 'candidate.json');
  const source = { engine: 'sqlite', url: snapshot };
  const tenantField = 'tenant_id';
  const grant = (tenant) => ({ tenant, bearer: secret(), tools: ['order_status'] });
  write(config, {
    revisionKey: secret(),
    source,
    tenantField,
    grants: [grant('previous')],
    objects: [{ name: 'orders', fields: { status: 'string' }, filters: { order_ref: 'string' } }],
    operations: [
      { name: 'order_status', version: 1, object: 'orders', fields: ['status'], parameters: ['order_ref'], limit: 1 },
    ],
  });
  stage = 'export and rebind';
  portable('export', config, definitions);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(definitions, 'utf8'))).sort(), [
    'format',
    'objects',
    'operations',
  ]);
  const grants = [grant('a'), grant('b')];
  write(bindings, { source, tenantField, grants });
  portable('bind', definitions, bindings, candidate);
  console.log('PASS portable definitions with fresh local bindings');
  return { candidate, grants };
}

async function exercise(url, grant, version, expected) {
  stage = `MCP ${version} connect`;
  const client = new Client(
    { name: 'database-smoke', version: '1.0.0' },
    {
      versionNegotiation: { mode: version === '2025-11-25' ? 'legacy' : { pin: version } },
    },
  );
  let revision;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${grant.bearer}`, 'x-agentkit-database': '1' } },
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (revision) headers.set('x-agentkit-database-revision', revision);
      return fetch(input, { ...init, headers, redirect: 'error' });
    },
  });
  try {
    await client.connect(transport);
    assert.equal(client.getNegotiatedProtocolVersion(), version);
    stage = `MCP ${version} tools/list`;
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['order_status'],
    );
    assert.deepEqual(tools[0].outputSchema?.properties?.rows?.items?.required, ['status']);
    revision = createHash('sha256').update(tools[0].description).digest('hex');
    stage = `MCP ${version} tools/call`;
    const call = (args) => client.callTool({ name: 'order_status', arguments: args });
    const result = await call({ order_ref: 'A123' });
    assert.deepEqual(result.structuredContent?.rows, [{ status: expected }]);
    assert.equal((await call({ order_ref: 'A123', tenant_id: 'other' })).isError, true);
    console.log(`PASS MCP ${version} discovery, scoped SQLite read and tenant override rejection`);
  } finally {
    await client.close();
  }
}

try {
  const { candidate, grants } = prepare();
  stage = 'listen on loopback';
  runner = fork(new URL('database-runner.js', dist), [], {
    env: { DATABASE_RUNNER_CONFIG: candidate, DATABASE_RUNNER_HOST: '127.0.0.1', PORT: '0' },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const signal = AbortSignal.timeout(15000);
  const [{ port }] = await Promise.race([
    once(runner, 'message', { signal }),
    once(runner, 'exit', { signal }).then(() => {
      throw new Error('Runner stopped');
    }),
  ]);
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  stage = 'authentication';
  assert.equal((await fetch(url, { method: 'POST', headers: { 'x-agentkit-database': '1' } })).status, 401);
  await exercise(url, grants[0], '2026-07-28', 'delivered');
  await exercise(url, grants[1], '2025-11-25', 'pending');
  console.log('DATABASE SMOKE OK');
} catch {
  console.error(`Database smoke failed during ${stage}. Rebuild apps/node and retry.`);
  process.exitCode = 1;
} finally {
  if (runner && runner.exitCode === null && runner.signalCode === null) {
    const stopped = once(runner, 'exit', { signal: AbortSignal.timeout(3000) });
    runner.kill();
    await stopped.catch(() => runner.kill('SIGKILL'));
  }
  rmSync(dir, { recursive: true, force: true });
}
