import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createNodeGateway,
  DEFAULT_DATABASE_PATH,
  DEFAULT_HOSTNAME,
  DEFAULT_PORT,
  parseNodeOptions,
  probeHealth,
  type RunningServer,
  startNodeServer,
  VERSION,
  withoutEmptyValues,
} from '../src/index.js';

const BASE_ENV = {
  MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp',
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'node-test',
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_PATH: ':memory:',
};

const running: RunningServer[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(env: Record<string, string> = {}) {
  const server = await startNodeServer({ ...BASE_ENV, ...env });
  running.push(server);
  return server;
}

describe('parseNodeOptions', () => {
  it('defaults to loopback, port 8787 and a local database file', () => {
    expect(parseNodeOptions({})).toEqual({
      port: DEFAULT_PORT,
      hostname: DEFAULT_HOSTNAME,
      databasePath: DEFAULT_DATABASE_PATH,
    });
  });

  it('reads PORT, HOST and DATABASE_PATH and ignores empty values', () => {
    expect(parseNodeOptions({ PORT: '9000', HOST: '0.0.0.0', DATABASE_PATH: '/data/x.db' })).toEqual({
      port: 9000,
      hostname: '0.0.0.0',
      databasePath: '/data/x.db',
    });
    expect(parseNodeOptions({ PORT: '', HOST: ' ', DATABASE_PATH: '' }).port).toBe(DEFAULT_PORT);
  });

  it.each(['-1', '65536', '80.5', 'http'])('rejects PORT=%s', (port) => {
    expect(() => parseNodeOptions({ PORT: port })).toThrow(/PORT must be an integer/);
  });

  it('drops empty and whitespace-only variables', () => {
    expect(withoutEmptyValues({ A: 'x', B: '', C: '  ', D: undefined })).toEqual({ A: 'x' });
  });
});

describe('Node server', () => {
  it('serves the gateway health over real HTTP on an ephemeral port', async () => {
    const server = await start();
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
    const res = await fetch(`${server.url}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({ status: 'ok', version: VERSION, environment: 'node-test' });
  });

  it('answers the container health probe with the public host of MCP_RESOURCE_URL', async () => {
    const server = await start({ MCP_RESOURCE_URL: 'https://mcp.example.test/mcp', AUTH_MODE: 'required' });
    // A probe without the right Host header would be refused by DNS-rebinding protection.
    const refused = await fetch(`${server.url}/healthz`);
    expect(refused.status).toBe(403);
    expect(
      await probeHealth({ ...BASE_ENV, MCP_RESOURCE_URL: 'https://mcp.example.test/mcp', PORT: `${server.port}` }),
    ).toBe(true);
  });

  it('reports an unreachable server as unhealthy', async () => {
    const server = await start();
    const port = `${server.port}`;
    await server.close();
    expect(await probeHealth({ ...BASE_ENV, PORT: port }, 500)).toBe(false);
    expect(await probeHealth({ ...BASE_ENV, PORT: 'nope' })).toBe(false);
  });

  it('closes promptly with idle keep-alive connections, and close is idempotent', async () => {
    const server = await start();
    await (await fetch(`${server.url}/healthz`)).text();
    const startedAt = Date.now();
    await Promise.all([server.close(), server.close()]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    await expect(fetch(`${server.url}/healthz`)).rejects.toThrow();
  });

  it('refuses invalid configuration without echoing secret values', async () => {
    const secret = 'not-json-secret-material';
    const error = await startNodeServer({ ...BASE_ENV, DATA_ENCRYPTION_KEYS: secret }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/DATA_ENCRYPTION_KEYS/);
    expect((error as Error).message).not.toContain(secret);
  });

  it('rejects a port that is already in use and leaves nothing open', async () => {
    const server = await start();
    await expect(startNodeServer({ ...BASE_ENV, PORT: `${server.port}` })).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
  });

  it('creates the database directory for a file-backed store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
    tempDirs.push(dir);
    const path = join(dir, 'nested', 'gateway.db');
    const gateway = await createNodeGateway({ ...BASE_ENV, DATABASE_PATH: path });
    gateway.close();
    expect(existsSync(path)).toBe(true);
  });
});
