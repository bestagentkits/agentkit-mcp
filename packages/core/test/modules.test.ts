import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { type AuditSink, redactDetail, sqlAuditSink } from '../src/audit/audit.js';
import { hasScope, SCOPES } from '../src/auth/scopes.js';
import { parseConfig } from '../src/config.js';
import { createGatewayApp, resolveRuntime } from '../src/http-app.js';
import type { GatewayModule } from '../src/modules/module.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase } from '../src/store/sql.js';
import { jsonResult } from '../src/tools/tool-results.js';
import { connectClient, createTestIssuer, ISSUER, RESOURCE } from './helpers.js';

const probeModule: GatewayModule = {
  id: 'probe',
  description: 'test module',
  scopes: [SCOPES.mcpDiscover],
  available: (services) => (services.db ? { ok: true } : { ok: false, reason: 'needs a database' }),
  registerTools(server, _services, principal) {
    server.registerTool(
      'probe_whoami',
      {
        description: 'test',
        inputSchema: z.object({}),
        outputSchema: z.object({ subject: z.string().nullable() }),
      },
      async () => jsonResult({ subject: principal?.subject ?? null }),
    );
  },
  registerRoutes(app) {
    app.get('/api/v1/probe', (c) => c.json({ ok: true }));
  },
};

function config(extra: Record<string, string> = {}) {
  return parseConfig(
    { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'optional', ...extra },
    { version: '0.0.0-test' },
  );
}

describe('schema migrations', () => {
  it('applies every migration once and is idempotent', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    await ensureSchema(db);
    const { results } = await db.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    expect(tables.results.map((t) => t.name)).toEqual(
      expect.arrayContaining(['audit_events', 'upstream_connections', 'catalog_tools', 'approvals', 'policies']),
    );
    db.close();
  });

  it('tolerates a migration another runtime applied after this one read the migration table', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    // A second runtime cold-starts with a stale read: it still sees only the first migration as
    // applied, so it re-runs the later ones, whose ALTER TABLE statements now fail.
    const stale: SqlDatabase = {
      prepare: (sql) => {
        const statement = db.prepare(sql);
        if (sql !== 'SELECT id FROM schema_migrations') return statement;
        return {
          ...statement,
          bind: statement.bind.bind(statement),
          first: statement.first.bind(statement),
          run: statement.run.bind(statement),
          all: async <T>() => ({ results: [{ id: MIGRATIONS[0]?.id }] as T[] }),
        };
      },
      batch: (statements) => db.batch(statements),
    };
    await expect(ensureSchema(stale)).resolves.toBeUndefined();
    db.close();
  });

  it('lets two runtimes migrate the same database file at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'akmcp-migrate-'));
    const file = join(dir, 'gateway.sqlite');
    const first = openNodeSqlite(file);
    const second = openNodeSqlite(file);
    try {
      // The second runtime has read every migration as pending; the first one then applies them all
      // before the second runs its first batch, so its duplicate ALTER TABLE statements fail.
      let raced = false;
      let failedBatches = 0;
      const racing: SqlDatabase = {
        prepare: (sql) => second.prepare(sql),
        batch: async (statements) => {
          if (!raced) {
            raced = true;
            await ensureSchema(first);
          }
          try {
            return await second.batch(statements);
          } catch (error) {
            failedBatches += 1;
            throw error;
          }
        },
      };
      await expect(ensureSchema(racing)).resolves.toBeUndefined();
      expect(failedBatches).toBeGreaterThan(0);
      const { results } = await second.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
      expect(results.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Apply the given migrations by hand and record them under the given ids. */
  async function applyByHand(db: SqlDatabase, migrations: { id: string; statements: string[] }[]) {
    await db
      .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
      .run();
    for (const migration of migrations) {
      for (const sql of migration.statements) await db.prepare(sql).run();
      await db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, 1)').bind(migration.id).run();
    }
  }

  const migration = (id: string) => {
    const found = MIGRATIONS.find((m) => m.id === id);
    if (!found) throw new Error(`missing migration ${id}`);
    return found;
  };

  it('upgrades a database that already has the catalog refresh table with the OAuth migration', async () => {
    const db = openNodeSqlite();
    await applyByHand(db, MIGRATIONS.slice(0, 3));
    expect(MIGRATIONS[2]?.id).toBe('0003_catalog_refresh_schedule');
    await ensureSchema(db);
    const { results } = await db.prepare('SELECT id FROM schema_migrations ORDER BY id').all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
    await db.prepare('SELECT last_success_at, last_error_code, last_error_at FROM upstream_connections').all();
    await db.prepare('SELECT state_hash FROM oauth_flows').all();
    db.close();
  });

  it('records the OAuth migration without re-running it on a database that applied it under its earlier id', async () => {
    const db = openNodeSqlite();
    const oauth = migration('0004_upstream_oauth_and_health');
    await applyByHand(db, [
      ...MIGRATIONS.slice(0, 2),
      { id: '0003_upstream_oauth_and_health', statements: oauth.statements },
    ]);
    // Re-running its ALTER TABLE statements would fail on the existing columns.
    await expect(ensureSchema(db)).resolves.toBeUndefined();
    const { results } = await db.prepare('SELECT id FROM schema_migrations ORDER BY id').all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual([
      '0001_gateway_foundation',
      '0002_rate_limits_audit_retention',
      '0003_catalog_refresh_schedule',
      '0003_upstream_oauth_and_health',
      '0004_upstream_oauth_and_health',
    ]);
    await db.prepare('SELECT failures FROM catalog_refresh_state').all();
    db.close();
  });

  it('still fails a migration that is not applied anywhere', async () => {
    const db = openNodeSqlite();
    const broken: SqlDatabase = {
      prepare: (sql) => db.prepare(sql),
      batch: async () => {
        throw new Error('disk I/O error');
      },
    };
    await expect(ensureSchema(broken)).rejects.toThrow('disk I/O error');
    db.close();
  });

  it('rolls a failed batch back completely', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    await expect(
      db.batch([
        db.prepare("INSERT INTO policies VALUES ('p1', 'u', 'user', '*', 'invoke', 'deny', 1)"),
        db.prepare('INSERT INTO no_such_table VALUES (1)'),
      ]),
    ).rejects.toThrow();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM policies').first<{ n: number }>()).toEqual({ n: 0 });
    db.close();
  });
});

describe('module resolution', () => {
  it('rejects unknown module ids', () => {
    expect(() => resolveRuntime({ config: config({ MODULES: 'nope' }), skills: undefined as never })).toThrow(
      /unknown modules: nope/,
    );
  });

  it('keeps an enabled module off when it is unavailable, and says why', () => {
    const runtime = resolveRuntime({
      config: config({ MODULES: 'probe' }),
      skills: undefined as never,
      modules: [probeModule],
    });
    expect(runtime.modules[0]).toMatchObject({ enabled: false, status: 'unavailable: needs a database' });
  });

  it('registers tools, routes and scopes of an enabled module, and none while disabled', async () => {
    const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const issuer = await createTestIssuer();
    const build = (modules: string) =>
      createGatewayApp({
        config: config(modules ? { MODULES: modules } : {}),
        skills,
        db: openNodeSqlite(),
        modules: [probeModule],
        verifyAccessToken: async () => ({
          token: 't',
          clientId: 'c',
          scopes: [],
          resource: new URL(RESOURCE),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          extra: { subject: 'user-7' },
        }),
      });
    void issuer;

    const on = build('probe');
    const fetchOn = async (i: string | URL | Request, init?: RequestInit) => on.fetch(new Request(i, init));
    expect((await fetchOn('https://gw.test/api/v1/probe')).status).toBe(200);
    const prm = await (await fetchOn('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(prm.scopes_supported).toEqual(['skills:read', 'mcp:discover']);
    const client = await connectClient(fetchOn, 'any');
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('probe_whoami');
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect((info.structuredContent as { modules: { id: string; enabled: boolean }[] }).modules).toContainEqual(
      expect.objectContaining({ id: 'probe', enabled: true }),
    );
    await client.close();

    const off = build('');
    const fetchOff = async (i: string | URL | Request, init?: RequestInit) => off.fetch(new Request(i, init));
    expect((await fetchOff('https://gw.test/api/v1/probe')).status).toBe(404);
    const offClient = await connectClient(fetchOff);
    expect((await offClient.listTools()).tools.map((t) => t.name)).not.toContain('probe_whoami');
    await offClient.close();
  });
});

describe('module failure isolation and route auth', () => {
  const brokenDb = {
    prepare: () => {
      throw new Error('database unreachable');
    },
    batch: async () => {
      throw new Error('database unreachable');
    },
  } as never;
  const authModule: GatewayModule = {
    ...probeModule,
    id: 'authprobe',
    registerRoutes(app, services) {
      app.get('/api/v1/whoami', async (c) => {
        const principal = await services.authenticate(c.req.raw);
        return principal instanceof Response ? principal : c.json({ subject: principal.subject });
      });
    },
  };
  const tokenInfo = async () => ({
    token: 't',
    clientId: 'c',
    scopes: [],
    resource: new URL(RESOURCE),
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    extra: { subject: 'user-9' },
  });

  it('keeps skills working and answers 503 on module routes when storage fails', async () => {
    const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const app = createGatewayApp({
      config: config({ MODULES: 'probe' }),
      skills,
      db: brokenDb,
      modules: [probeModule],
    });
    const fetchApp = async (i: string | URL | Request, init?: RequestInit) => app.fetch(new Request(i, init));
    const route = await fetchApp('https://gw.test/api/v1/probe');
    expect(route.status).toBe(503);
    expect(route.headers.get('retry-after')).toBe('5');
    expect((await fetchApp('https://gw.test/')).status).toBe(200);
    expect((await fetchApp('https://gw.test/no-such-path')).status).toBe(404);
    const client = await connectClient(fetchApp);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('skills_search');
    expect(tools).not.toContain('probe_whoami');
    await client.close();
  });

  it('gives module routes an authenticate service that checks Origin and the bearer token', async () => {
    const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const app = createGatewayApp({
      config: config({ MODULES: 'authprobe' }),
      skills,
      db: openNodeSqlite(),
      modules: [authModule],
      verifyAccessToken: tokenInfo,
    });
    const call = (headers: Record<string, string>) =>
      app.fetch(new Request('https://gw.test/api/v1/whoami', { headers }));
    expect((await call({})).status).toBe(401);
    expect((await call({ authorization: 'Bearer t', origin: 'https://evil.example' })).status).toBe(403);
    const ok = await call({ authorization: 'Bearer t' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ subject: 'user-9' });
  });
});

describe('scopes and audit', () => {
  it('treats anonymous callers as holding no scope', () => {
    expect(hasScope(undefined, SCOPES.skillsRead)).toBe(false);
    expect(hasScope({ subject: 's', clientId: 'c', scopes: ['mcp:invoke'], expiresAt: 0 }, SCOPES.mcpInvoke)).toBe(
      true,
    );
  });

  it('redacts sensitive detail keys and persists audit rows', async () => {
    expect(redactDetail({ apiKey: 'x', authorization: 'y', tool: 'search' })).toEqual({
      apiKey: '[redacted]',
      authorization: '[redacted]',
      tool: 'search',
    });
    const db = openNodeSqlite();
    await ensureSchema(db);
    const sink: AuditSink = sqlAuditSink(db);
    await sink.record(
      { subject: 'u1', clientId: 'c1', scopes: [], expiresAt: 0 },
      { action: 'tool.call', outcome: 'denied', target: 'conn/tool', detail: { token: 'secret-value' } },
    );
    const row = await db.prepare('SELECT subject, action, outcome, detail FROM audit_events').first();
    expect(row).toEqual({
      subject: 'u1',
      action: 'tool.call',
      outcome: 'denied',
      detail: JSON.stringify({ token: '[redacted]' }),
    });
    db.close();
  });
});
