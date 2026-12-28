import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSchema } from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInFlightTracker,
  createNodeGateway,
  DEFAULT_DATABASE_PATH,
  DEFAULT_HOSTNAME,
  DEFAULT_PORT,
  isLoopbackBind,
  type NodeGatewayOptions,
  parseNodeOptions,
  probeHealth,
  type RunningServer,
  startNodeServer,
  VERSION,
  withKeyringFile,
  withoutEmptyValues,
} from '../src/index.js';

const BASE_ENV = {
  MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp',
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'node-test',
  AGENTKIT_MCP_HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_PATH: ':memory:',
};

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

const running: RunningServer[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

  it('reads PORT, AGENTKIT_MCP_HOST and DATABASE_PATH and ignores empty values', () => {
    expect(parseNodeOptions({ PORT: '9000', AGENTKIT_MCP_HOST: '0.0.0.0', DATABASE_PATH: '/data/x.db' })).toEqual({
      port: 9000,
      hostname: '0.0.0.0',
      databasePath: '/data/x.db',
    });
    expect(parseNodeOptions({ PORT: '', AGENTKIT_MCP_HOST: ' ', DATABASE_PATH: '' })).toEqual(parseNodeOptions({}));
  });

  it('ignores the generic HOST variable that shells export as the machine name', () => {
    expect(parseNodeOptions({ HOST: 'build-box.example' }).hostname).toBe(DEFAULT_HOSTNAME);
  });

  it.each([
    ['127.0.0.1', true],
    ['127.10.0.3', true],
    ['localhost', true],
    ['::1', true],
    ['[::1]', true],
    ['0.0.0.0', false],
    ['::', false],
    ['192.168.1.20', false],
    ['build-box.example', false],
  ])('classifies bind address %s as loopback=%s', (host, loopback) => {
    expect(isLoopbackBind(host)).toBe(loopback);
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

  it('refuses an owner pin that is not a single subject id', async () => {
    const error = await startNodeServer({ ...BASE_ENV, GATEWAY_OWNER_SUBJECT: 'user-1 user-2' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/GATEWAY_OWNER_SUBJECT must be a single subject id/);
    expect((error as Error).message).not.toContain('user-2');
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

  it.skipIf(process.platform === 'win32')(
    'creates the data directory and database files readable by the owner only',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
      tempDirs.push(dir);
      const dataDir = join(dir, 'data');
      const path = join(dataDir, 'gateway.db');
      const gateway = await createNodeGateway({
        ...BASE_ENV,
        DATABASE_PATH: path,
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
      });
      // A module route applies the schema, and that write makes SQLite create the WAL sidecar files.
      await gateway.app.fetch(new Request('http://127.0.0.1:8787/api/v1/policies'));
      const mode = (file: string) => statSync(file).mode & 0o777;
      expect(mode(dataDir)).toBe(0o700);
      expect(mode(path)).toBe(0o600);
      for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
        expect(existsSync(sidecar), sidecar).toBe(true);
        expect(mode(sidecar), sidecar).toBe(0o600);
      }
      gateway.close();
    },
  );

  it.skipIf(process.platform === 'win32')('refuses a database path or sidecar that is a symlink', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
    tempDirs.push(dir);
    const target = join(dir, 'elsewhere');
    writeFileSync(target, '');
    // Creation honors the caller's umask. Establish the mode that the gateway must preserve.
    chmodSync(target, 0o644);
    const linked = join(dir, 'linked.db');
    symlinkSync(target, linked);
    await expect(createNodeGateway({ ...BASE_ENV, DATABASE_PATH: linked })).rejects.toThrow(/must not be symlinks/);
    const path = join(dir, 'gateway.db');
    writeFileSync(path, '', { mode: 0o600 });
    symlinkSync(target, `${path}-wal`);
    await expect(createNodeGateway({ ...BASE_ENV, DATABASE_PATH: path })).rejects.toThrow(/must not be symlinks/);
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  it.skipIf(process.platform === 'win32')('tightens an existing world-readable database file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
    tempDirs.push(dir);
    const path = join(dir, 'gateway.db');
    writeFileSync(path, '');
    chmodSync(path, 0o644);
    const gateway = await createNodeGateway({ ...BASE_ENV, DATABASE_PATH: path });
    gateway.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')(
    'stores artifacts under ARTIFACTS_DIR, created owner-only, and reports the filesystem adapter',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
      tempDirs.push(dir);
      const artifactsDir = join(dir, 'artifacts');
      expect(parseNodeOptions({ ARTIFACTS_DIR: ` ${artifactsDir} ` }).artifactsDir).toBe(artifactsDir);
      expect(parseNodeOptions({}).artifactsDir).toBeUndefined();
      const gateway = await createNodeGateway({
        ...BASE_ENV,
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ARTIFACTS_ENABLED: 'true',
        ARTIFACTS_DIR: artifactsDir,
      });
      expect(statSync(artifactsDir).mode & 0o777).toBe(0o700);
      const registry = await (await gateway.app.fetch(new Request('http://127.0.0.1:8787/api/v1/capabilities'))).json();
      expect(registry.artifacts).toMatchObject({ enabled: true, storage: 'filesystem' });
      gateway.close();
      // Without a directory the feature reports as unavailable whatever ARTIFACTS_ENABLED says.
      const unbound = await createNodeGateway({
        ...BASE_ENV,
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ARTIFACTS_ENABLED: 'true',
      });
      const off = await (await unbound.app.fetch(new Request('http://127.0.0.1:8787/api/v1/capabilities'))).json();
      expect(off.artifacts).toMatchObject({ enabled: false });
      unbound.close();
    },
  );

  it('limits the OAuth callback per socket address and ignores a client-sent CF-Connecting-IP', async () => {
    // The limit counts per epoch-aligned minute: stop the date so all requests fall into one.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-node-'));
    tempDirs.push(dir);
    const path = join(dir, 'gateway.db');
    const server = await start({ MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, DATABASE_PATH: path });
    // Wait for the schema, then add flows waiting for their browser's confirmation: the limit is
    // charged only for a request that matches one.
    const warm = await fetch(`${server.url}/api/v1/oauth/callback?state=${'a'.repeat(43)}`, {
      headers: { host: '127.0.0.1:8787' },
    });
    await warm.body?.cancel();
    expect(warm.status).toBe(400);
    const db = openNodeSqlite(path);
    const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
    const statuses: number[] = [];
    try {
      for (let i = 0; i < 21; i += 1) {
        const state = `s${String(i).padStart(42, '0')}`;
        const nonce = `n${String(i).padStart(42, '0')}`;
        await db
          .prepare(
            `INSERT INTO oauth_flows (state_hash, owner, connection_id, key_id, iv, ciphertext, stage, browser_hash, created_at, expires_at)
             VALUES (?, ?, 'conn', 'k1', 'iv', 'sealed', 'callback', ?, ?, ?)`,
          )
          .bind(hash(state), `owner-${i}`, hash(nonce), Date.now(), Date.now() + 600_000)
          .run();
        const res = await fetch(`${server.url}/api/v1/oauth/callback`, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:8787',
            'content-type': 'application/x-www-form-urlencoded',
            'cf-connecting-ip': `203.0.113.${i}`,
          },
          body: new URLSearchParams({ state, nonce }).toString(),
        });
        await res.body?.cancel();
        statuses.push(res.status);
      }
    } finally {
      db.close();
    }
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('refuses AUTH_MODE=disabled on a non-loopback bind address', async () => {
    const error = await startNodeServer({ ...BASE_ENV, AUTH_MODE: 'disabled', AGENTKIT_MCP_HOST: '0.0.0.0' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/AUTH_MODE=disabled requires a loopback bind address/);
  });

  it('warns on stderr when it binds to a non-loopback address', async () => {
    const warnings: string[] = [];
    const server = await startNodeServer(
      { ...BASE_ENV, AGENTKIT_MCP_HOST: '0.0.0.0' },
      { warn: (message) => warnings.push(message) },
    );
    running.push(server);
    expect(warnings).toEqual([expect.stringContaining('non-loopback address 0.0.0.0')]);
  });

  it('warns at startup about an owner pin that does not look like a user id, without echoing it', async () => {
    const warnings: string[] = [];
    running.push(
      await startNodeServer(
        { ...BASE_ENV, GATEWAY_OWNER_SUBJECT: 'user-1' },
        { warn: (message) => warnings.push(message) },
      ),
    );
    expect(warnings).toEqual([expect.stringContaining('GATEWAY_OWNER_SUBJECT does not look like an AgentKit user id')]);
    expect(warnings.join(' ')).not.toContain('user-1');
  });

  it('does not warn on a loopback bind address', async () => {
    const warnings: string[] = [];
    running.push(await startNodeServer(BASE_ENV, { warn: (message) => warnings.push(message) }));
    expect(warnings).toEqual([]);
  });
});

describe('DATA_ENCRYPTION_KEYS_FILE', () => {
  const keyring = KEYRING;

  function keyFile(contents: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-keys-'));
    tempDirs.push(dir);
    const path = join(dir, 'keys.json');
    writeFileSync(path, contents, { mode: 0o600 });
    return path;
  }

  it('reads the keyring from the file and drops the file variable', () => {
    const vars = withKeyringFile({ DATA_ENCRYPTION_KEYS_FILE: keyFile(`${keyring}\n`) });
    expect(vars).toEqual({ DATA_ENCRYPTION_KEYS: keyring });
  });

  it('starts the gateway module with a keyring from a file', async () => {
    const gateway = await createNodeGateway({
      ...BASE_ENV,
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS_FILE: keyFile(keyring),
    });
    expect(gateway.config.dataEncryptionKeys).toBe(keyring);
    gateway.close();
  });

  it('refuses both variables at once', () => {
    expect(() => withKeyringFile({ DATA_ENCRYPTION_KEYS: keyring, DATA_ENCRYPTION_KEYS_FILE: '/x' })).toThrow(
      /either DATA_ENCRYPTION_KEYS or DATA_ENCRYPTION_KEYS_FILE/,
    );
  });

  it('names the variable but never the contents when the file is missing, empty or invalid', async () => {
    expect(() => withKeyringFile({ DATA_ENCRYPTION_KEYS_FILE: '/nonexistent/agentkit-keys' })).toThrow(
      'DATA_ENCRYPTION_KEYS_FILE could not be read (ENOENT)',
    );
    expect(() => withKeyringFile({ DATA_ENCRYPTION_KEYS_FILE: keyFile('  \n') })).toThrow(
      'DATA_ENCRYPTION_KEYS_FILE is empty',
    );
    const secret = 'not-json-secret-material-from-file';
    const error = await startNodeServer({ ...BASE_ENV, DATA_ENCRYPTION_KEYS_FILE: keyFile(secret) }).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toMatch(/DATA_ENCRYPTION_KEYS/);
    expect((error as Error).message).not.toContain(secret);
  });
});

describe('in-flight request tracking', () => {
  it('keeps a held tool call counted after its streamed response is cancelled', async () => {
    const tracker = createInFlightTracker();
    let finishWork: () => void = () => {};
    const work = new Promise<void>((resolve) => {
      finishWork = resolve;
    });
    const streaming = tracker.track(() => {
      tracker.hold(work);
      return new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), { status: 200 });
    });
    const response = await streaming(new Request('http://127.0.0.1/'));
    await response.body?.cancel();
    expect(tracker.count).toBe(1);
    expect(await tracker.idle(20)).toBe(false);
    const idle = tracker.idle(1_000);
    finishWork();
    expect(await idle).toBe(true);
    expect(tracker.count).toBe(0);
  });

  it('releases held work that rejects', async () => {
    const tracker = createInFlightTracker();
    tracker.hold(Promise.reject(new Error('upstream failed')));
    expect(tracker.count).toBe(1);
    expect(await tracker.idle(1_000)).toBe(true);
  });

  it('counts a request until its handler settles and its body is consumed', async () => {
    const tracker = createInFlightTracker();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = tracker.track(async () => {
      await gate;
      return new Response('done');
    });
    const pending = handler(new Request('http://127.0.0.1/'));
    expect(tracker.count).toBe(1);
    expect(await tracker.idle(20)).toBe(false);
    release();
    const response = await pending;
    expect(tracker.count).toBe(1);
    const idle = tracker.idle(1_000);
    expect(await response.text()).toBe('done');
    expect(await idle).toBe(true);
    expect(tracker.count).toBe(0);
  });

  it('releases a request whose handler throws or whose body is cancelled', async () => {
    const tracker = createInFlightTracker();
    const failing = tracker.track(() => Promise.reject(new Error('boom')));
    await expect(failing(new Request('http://127.0.0.1/'))).rejects.toThrow('boom');
    expect(tracker.count).toBe(0);

    const streaming = tracker.track(
      () => new Response(new ReadableStream({ pull: () => new Promise<void>(() => {}) }), { status: 200 }),
    );
    const response = await streaming(new Request('http://127.0.0.1/'));
    expect(tracker.count).toBe(1);
    await response.body?.cancel();
    expect(tracker.count).toBe(0);
    expect(await tracker.idle(0)).toBe(true);
  });

  it('keeps status and headers and does not count a bodiless response', async () => {
    const tracker = createInFlightTracker();
    const handler = tracker.track(() => new Response(null, { status: 204, headers: { 'x-test': '1' } }));
    const response = await handler(new Request('http://127.0.0.1/'));
    expect(response.status).toBe(204);
    expect(response.headers.get('x-test')).toBe('1');
    expect(tracker.count).toBe(0);
  });
});

describe('SkillX packages on Node', () => {
  it('pins SkillX registry connections to public addresses and serves the built-ins when refused', async () => {
    // Registry requests must not use the global fetch, whose connections are not address-checked.
    const globalFetch = vi.fn(async () => {
      throw new TypeError('global fetch must not be used for SkillX');
    });
    vi.stubGlobal('fetch', globalFetch);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const looked: string[] = [];
    // The registry name resolves to the cloud metadata address, as a rebinding attack would.
    const lookup: NonNullable<NodeGatewayOptions['lookup']> = (hostname, _options, callback) => {
      looked.push(hostname);
      callback(null, [{ address: '169.254.169.254', family: 4 }]);
    };
    const gateway = await createNodeGateway(
      { ...BASE_ENV, SKILLX_PACKAGES: `@publisher/review-guardrails@1.2.0@sha256:${'a'.repeat(64)}` },
      { lookup },
    );
    const res = await gateway.app.fetch(
      new Request('http://127.0.0.1:8787/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'skills/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'skills/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
            },
          },
        }),
      }),
    );
    const text = await res.text();
    const data = text.split('\n').find((line) => line.startsWith('data: '));
    const message = JSON.parse(data ? data.slice(6) : text) as { result?: { skills: { uri: string }[] } };
    const uris = message.result?.skills.map((skill) => skill.uri) ?? [];
    expect(uris).toContain('skill://conventional-commits/SKILL.md');
    expect(looked).toContain('skillx.sh');
    expect(globalFetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'SkillX package @publisher/review-guardrails is unavailable',
      expect.stringContaining('source.offline'),
    );
    gateway.close();
  });
});

describe('Node enterprise-managed authorization', () => {
  it('serves the token endpoint with the organization registry as the entitlement, with nothing else configured', async () => {
    const server = await start({
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      EMA_ENABLED: 'true',
      EMA_ADMIN_SUBJECTS: 'admin-a',
    });
    const capabilities = await (await fetch(`${server.url}/api/v1/capabilities`)).json();
    expect(capabilities.modules.find((module: { id: string }) => module.id === 'gateway').enabled).toBe(true);
    expect(capabilities.auth.enterpriseManaged).toMatchObject({
      entitlement: 'organization-registry',
      verified: false,
    });
    const token = await fetch(`${server.url}/api/v1/ema/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    expect(token.status).toBe(400);
    expect((await token.json()).error).toBe('unsupported_grant_type');
  });
});

describe('scheduled gateway maintenance', () => {
  it('offers the purge and the scheduled run only when the gateway module is enabled and available', async () => {
    const plain = await createNodeGateway(BASE_ENV);
    expect(plain.purgeExpired).toBeUndefined();
    expect(plain.runScheduled).toBeUndefined();
    plain.close();

    const gateway = await createNodeGateway({ ...BASE_ENV, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING });
    expect(await gateway.purgeExpired?.()).toMatchObject({ complete: true, rateLimitCountersDeleted: 0 });
    expect(await gateway.runScheduled?.()).toMatchObject({
      failed: [],
      purge: { complete: true },
      refresh: { selected: 0, refreshed: 0 },
    });
    gateway.close();
  });

  it('runs the MCP Events delivery step only with MCP_EVENTS_ENABLED', async () => {
    const off = await createNodeGateway({ ...BASE_ENV, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING });
    expect(await off.runScheduled?.()).toMatchObject({ events: null, failed: [] });
    off.close();
    const on = await createNodeGateway({
      ...BASE_ENV,
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      MCP_EVENTS_ENABLED: 'true',
    });
    expect(await on.runScheduled?.()).toMatchObject({ events: { claimed: 0, delivered: 0 }, failed: [] });
    on.close();
  });

  it('purges at the full Node size, more than 1,000 expired events in one run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-node-purge-'));
    tempDirs.push(dir);
    const databasePath = join(dir, 'gateway.db');
    const seed = openNodeSqlite(databasePath);
    await ensureSchema(seed);
    const insert = seed.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, 0, 'test', 'success')");
    await seed.batch(Array.from({ length: 3_000 }, (_, i) => insert.bind(`old-${i}`)));
    seed.close();

    const gateway = await createNodeGateway({
      ...BASE_ENV,
      DATABASE_PATH: databasePath,
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    });
    try {
      expect(await gateway.runScheduled?.()).toMatchObject({
        failed: [],
        purge: { deleted: 3_000, complete: true },
      });
    } finally {
      gateway.close();
    }
  });

  it('runs the catalog refresh step of the scheduled maintenance from the server timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-node-maintenance-'));
    tempDirs.push(dir);
    const databasePath = join(dir, 'gateway.db');
    // Seed refresh bookkeeping left behind by a removed connection; only the refresh step deletes it.
    const seed = openNodeSqlite(databasePath);
    await ensureSchema(seed);
    await seed
      .prepare("INSERT INTO catalog_refresh_state (connection_id, owner, stale_since) VALUES ('gone', 'user-1', 1)")
      .run();
    seed.close();

    const warnings: string[] = [];
    const server = await startNodeServer(
      { ...BASE_ENV, DATABASE_PATH: databasePath, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { warn: (message) => warnings.push(message) },
    );
    running.push(server);
    const check = openNodeSqlite(databasePath);
    try {
      const summary = async () =>
        check
          .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.catalog.scheduled_refresh'")
          .first<{ detail: string }>();
      for (let attempt = 0; attempt < 100 && !(await summary()); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(JSON.parse((await summary())?.detail ?? '{}')).toMatchObject({ orphansDeleted: 1 });
      expect(await check.prepare('SELECT COUNT(*) AS n FROM catalog_refresh_state').first()).toEqual({ n: 0 });
    } finally {
      check.close();
    }
    expect(warnings).toEqual([]);
  });

  it('settles a call a crash interrupted soon after the start, once its lease ran out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-calls-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'gateway.db');
    const seeded = openNodeSqlite(path);
    await ensureSchema(seeded);
    const at = Date.now();
    await seeded
      .prepare(
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, target, params, request_digest, origin, status,
           attempts, lease_id, lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         VALUES ('call', 'user-1', 'agent', 'mcp:invoke', 'tool_call', 'conn', '{"tool":"send","read":false}', 'd', 'mcp',
           'working', 1, 'crashed', ?, 5000, ?, ?, ?)`,
      )
      .bind(at + 400, at, at, at + 60_000)
      .run();
    seeded.close();
    const server = await startNodeServer(
      { ...BASE_ENV, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, DATABASE_PATH: path },
      { warn: () => undefined, recoveryDelayMs: 600 },
    );
    const check = openNodeSqlite(path);
    try {
      await vi.waitFor(
        async () =>
          expect(await check.prepare("SELECT status FROM jobs WHERE id = 'call'").first()).toEqual({
            status: 'failed',
          }),
        { timeout: 4_000, interval: 50 },
      );
      expect(
        await check.prepare("SELECT outcome FROM audit_events WHERE action = 'gateway.tool.invoke'").first(),
      ).toEqual({ outcome: 'error' });
    } finally {
      check.close();
      await server.close();
    }
  });

  it('runs the maintenance on a timer without warnings and stops it on close', async () => {
    const warnings: string[] = [];
    const server = await startNodeServer(
      { ...BASE_ENV, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
      { warn: (message) => warnings.push(message), purgeIntervalMs: 10 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await server.close();
    // Any run still scheduled after close would hit a closed database and warn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings).toEqual([]);
  });
});
