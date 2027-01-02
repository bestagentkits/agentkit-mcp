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
import { ensureSchema, MIGRATIONS, type SqlDatabase, type SqlStatement } from '../src/store/sql.js';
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

  it('leaves every change-counter trigger in place after all migrations', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const { results } = await db
      .prepare(
        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%revision%' ORDER BY name",
      )
      .all<{ name: string; tbl_name: string }>();
    const expected: [string, string][] = [
      ['catalog_items_kind_revision_update', 'catalog_items'],
      ['catalog_items_prompt_revision_delete', 'catalog_items'],
      ['catalog_items_prompt_revision_insert', 'catalog_items'],
      ['catalog_items_prompt_revision_update', 'catalog_items'],
      ['catalog_items_resource_revision_delete', 'catalog_items'],
      ['catalog_items_resource_revision_insert', 'catalog_items'],
      ['catalog_items_resource_revision_update', 'catalog_items'],
      ['catalog_tools_revision_delete', 'catalog_tools'],
      ['catalog_tools_revision_insert', 'catalog_tools'],
      ['catalog_tools_revision_update', 'catalog_tools'],
      ['exposure_profiles_revision_delete', 'exposure_profiles'],
      ['exposure_profiles_revision_insert', 'exposure_profiles'],
      ['exposure_profiles_revision_update', 'exposure_profiles'],
      ['policies_revision_delete', 'policies'],
      ['policies_revision_insert', 'policies'],
      ['policies_revision_update', 'policies'],
      ['upstream_connections_revision_delete', 'upstream_connections'],
      ['upstream_connections_revision_insert', 'upstream_connections'],
      ['upstream_connections_revision_update', 'upstream_connections'],
    ];
    expect(results.map((row) => [row.name, row.tbl_name])).toEqual(expected);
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
      // The second runtime has planned the columns its migrations add; the first one then applies
      // everything before the second runs its first batch with an ALTER TABLE, so that (grouped) batch
      // fails on a duplicate column, and so does that migration alone, which the first one applied.
      const sqlOf = new WeakMap<SqlStatement, string>();
      const tagged = (sql: string, statement: SqlStatement): SqlStatement => {
        sqlOf.set(statement, sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values) => tagged(sql, bind(...values));
        return statement;
      };
      let raced = false;
      let failedBatches = 0;
      const racing: SqlDatabase = {
        prepare: (sql) => tagged(sql, second.prepare(sql)),
        batch: async (statements) => {
          if (!raced && statements.some((statement) => sqlOf.get(statement)?.startsWith('ALTER TABLE'))) {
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
      expect(raced).toBe(true);
      expect(failedBatches).toBeGreaterThan(0);
      const { results } = await second.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
      expect(results.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the durable jobs migration to a database that recorded catalog revisions first', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const jobsAt = MIGRATIONS.findIndex((m) => m.id === '0010_durable_jobs');
    expect(MIGRATIONS[jobsAt + 1]?.id).toBe('0011_catalog_revisions');
    // A database whose 0011 landed before 0010 existed: revisions in place, no jobs table yet.
    for (const index of ['jobs_idempotency', 'jobs_owner_status', 'jobs_active', 'jobs_expires_at']) {
      await db.prepare(`DROP INDEX ${index}`).run();
    }
    await db.prepare('DROP TABLE jobs').run();
    await db.prepare("DELETE FROM schema_migrations WHERE id = '0010_durable_jobs'").run();

    // Another runtime starting on it (a distinct handle, so nothing is cached as migrated).
    const restarted: SqlDatabase = { prepare: (sql) => db.prepare(sql), batch: (statements) => db.batch(statements) };
    await ensureSchema(restarted);
    const { results } = await db.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
    expect(results.map((r) => r.id).sort()).toEqual(MIGRATIONS.map((m) => m.id).sort());
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").first()).toEqual({
      name: 'jobs',
    });
    const indexes = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs' AND name LIKE 'jobs_%'")
      .all<{ name: string }>();
    expect(indexes.results).toHaveLength(4);
    // The revision triggers still bump the owner's counter.
    await db
      .prepare(
        "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES ('p1', 'owner-1', 'user', '*', 'invoke', 'deny', 1)",
      )
      .run();
    expect(await db.prepare("SELECT 1 AS bumped FROM catalog_revisions WHERE owner = 'owner-1'").first()).toEqual({
      bumped: 1,
    });
    db.close();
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

  /** The OAuth migration as it was first recorded: flows without the confirmation columns, no client table. */
  const firstOAuthShape = [
    'ALTER TABLE upstream_connections ADD COLUMN last_success_at INTEGER',
    'ALTER TABLE upstream_connections ADD COLUMN last_error_code TEXT',
    'ALTER TABLE upstream_connections ADD COLUMN last_error_at INTEGER',
    `CREATE TABLE IF NOT EXISTS oauth_flows (
      state_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, connection_id TEXT NOT NULL, key_id TEXT NOT NULL,
      iv TEXT NOT NULL, ciphertext TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS oauth_flows_owner ON oauth_flows (owner)',
    'CREATE INDEX IF NOT EXISTS oauth_flows_expires ON oauth_flows (expires_at)',
  ];

  /** The OAuth migration's statements plus every column it adds, as one earlier full shape. */
  const fullOAuthShape = () => {
    const oauth = migration('0004_upstream_oauth_and_health');
    return [
      ...oauth.statements,
      ...(oauth.columns ?? [])
        .filter((c) => c.table !== 'oauth_flows')
        .map((c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.definition}`),
    ];
  };

  async function columnsOf(db: SqlDatabase, table: string) {
    const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    return results.map((row) => row.name).sort();
  }

  it.each([
    ['0002_upstream_oauth_and_health', 'its first shape', () => firstOAuthShape, 1],
    ['0003_upstream_oauth_and_health', 'its full shape', fullOAuthShape, 2],
  ] as const)(
    'upgrades a database that recorded the OAuth migration as %s (%s)',
    async (formerId, _shape, statements, before) => {
      expect(migration('0004_upstream_oauth_and_health').formerIds).toContain(formerId);
      const fresh = openNodeSqlite();
      await ensureSchema(fresh);
      const db = openNodeSqlite();
      await applyByHand(db, [...MIGRATIONS.slice(0, before), { id: formerId, statements: statements() }]);
      await expect(ensureSchema(db)).resolves.toBeUndefined();
      const { results } = await db.prepare('SELECT id FROM schema_migrations ORDER BY id').all<{ id: string }>();
      expect(results.map((r) => r.id)).toEqual([...MIGRATIONS.map((m) => m.id), formerId].sort());
      for (const table of ['upstream_connections', 'upstream_credentials', 'oauth_flows', 'oauth_clients']) {
        expect(await columnsOf(db, table)).toEqual(await columnsOf(fresh, table));
      }
      const index = await db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'oauth_flows_owner'")
        .first<{ sql: string }>();
      expect(index?.sql).toContain('(owner, connection_id)');
      fresh.close();
      db.close();
    },
  );

  /** Every migration before the exposure profiles one, recorded in its full shape. */
  const beforeProfiles = () => [
    ...MIGRATIONS.slice(0, 3),
    { id: '0004_upstream_oauth_and_health', statements: fullOAuthShape() },
  ];

  async function expectProfileSchema(db: SqlDatabase, fresh: SqlDatabase) {
    for (const table of ['exposure_profiles', 'catalog_tools']) {
      expect(await columnsOf(db, table)).toEqual(await columnsOf(fresh, table));
    }
    expect(await columnsOf(db, 'catalog_tools')).toEqual(
      expect.arrayContaining(['use_count', 'last_used_at', 'name_hash']),
    );
    // The partial indexes that keep a listing and a direct call bounded, as a fresh database has them.
    const catalogIndexes = (target: SqlDatabase) =>
      target
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'catalog_tools' ORDER BY name",
        )
        .all<{ name: string; sql: string | null }>()
        .then(({ results }) => results);
    const indexes = await catalogIndexes(db);
    expect(indexes).toEqual(await catalogIndexes(fresh));
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        'catalog_tools_exposable',
        'catalog_tools_used_read',
        'catalog_tools_used_verified',
        'catalog_tools_name_hash',
      ]),
    );
    expect(await columnsOf(db, 'upstream_connections')).toEqual(await columnsOf(fresh, 'upstream_connections'));
    expect(await columnsOf(db, 'upstream_connections')).toContain('trust_annotations');
    const index = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'exposure_profiles_default'")
      .first<{ sql: string }>();
    expect(index?.sql).toContain('WHERE is_default = 1');
    const { results } = await db.prepare('SELECT id FROM schema_migrations ORDER BY id').all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id));
  }

  it('upgrades a database with the OAuth migration to exposure profiles, as a fresh one has them', async () => {
    expect(MIGRATIONS[4]?.id).toBe('0005_exposure_profiles');
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const db = openNodeSqlite();
    await applyByHand(db, beforeProfiles());
    await db
      .prepare(
        "INSERT INTO catalog_tools (connection_id, owner, name, revision, input_schema, fingerprint, risk, state, discovered_at) VALUES ('c', 'u', 't', 1, '{}', 'f', 'read', 'active', 1)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at) VALUES ('c', 'u', 'srv', 'https://up.test/mcp', 'none', 'connected', 1, 1, 1)",
      )
      .run();
    await ensureSchema(db);
    await expectProfileSchema(db, fresh);
    // An existing connection's annotations start untrusted.
    expect(await db.prepare('SELECT trust_annotations FROM upstream_connections').first()).toEqual({
      trust_annotations: 0,
    });
    // An existing catalog has no name hashes yet, so it is marked stale for the next scheduled refresh.
    const stale = await db
      .prepare('SELECT connection_id, owner, stale_since FROM catalog_refresh_state')
      .all<{ connection_id: string; owner: string; stale_since: number }>();
    expect(stale.results).toEqual([{ connection_id: 'c', owner: 'u', stale_since: expect.any(Number) }]);
    expect(stale.results[0]?.stale_since).toBeGreaterThan(Date.now() - 60_000);
    // An existing catalog row starts unused.
    expect(await db.prepare('SELECT use_count, last_used_at FROM catalog_tools').first()).toEqual({
      use_count: 0,
      last_used_at: null,
    });
    fresh.close();
    db.close();
  });

  it('records the exposure profiles migration when its table and columns already exist', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const db = openNodeSqlite();
    await applyByHand(db, beforeProfiles());
    const profiles = migration('0005_exposure_profiles');
    // Another runtime applied the statements and columns but had not recorded the migration yet.
    for (const sql of profiles.statements) await db.prepare(sql).run();
    for (const c of profiles.columns ?? []) {
      await db.prepare(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.definition}`).run();
    }
    for (const sql of profiles.after ?? []) await db.prepare(sql).run();
    await expect(ensureSchema(db)).resolves.toBeUndefined();
    await expectProfileSchema(db, fresh);
    fresh.close();
    db.close();
  });

  it('upgrades a database with the catalog items migration to bounded listing and content approval', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const db = openNodeSqlite();
    const before = MIGRATIONS.findIndex((m) => m.id === '0007_content_listing_and_approval');
    expect(MIGRATIONS[before - 1]?.id).toBe('0006_catalog_items');
    // Every earlier migration in full, as a database deployed before this one has it.
    await db
      .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
      .run();
    for (const m of MIGRATIONS.slice(0, before)) {
      for (const sql of m.statements) await db.prepare(sql).run();
      for (const c of m.columns ?? []) {
        if (!(await columnsOf(db, c.table)).includes(c.column)) {
          await db.prepare(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.definition}`).run();
        }
      }
      for (const sql of m.after ?? []) await db.prepare(sql).run();
      await db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, 1)').bind(m.id).run();
    }
    await db
      .prepare(
        "INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at) VALUES ('c', 'u', 'srv', 'https://up.test/mcp', 'none', 'connected', 1, 1, 1)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint, approved_fingerprint, state, discovered_at) VALUES ('c', 'u', 'prompt', 'p', '{}', 'f', 'f', 'active', 1)",
      )
      .run();
    await ensureSchema(db);
    for (const table of ['catalog_items', 'upstream_connections']) {
      expect(await columnsOf(db, table)).toEqual(await columnsOf(fresh, table));
    }
    // An existing connection keeps new content waiting for approval.
    expect(await db.prepare('SELECT auto_approve_content FROM upstream_connections').first()).toEqual({
      auto_approve_content: 0,
    });
    const index = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'catalog_items_listing'")
      .first<{ sql: string }>();
    expect(index?.sql).toContain("WHERE state = 'active'");
    // A stored prompt has no name hash yet, so its catalog is marked stale for the next refresh.
    const stale = await db
      .prepare('SELECT connection_id, owner FROM catalog_refresh_state WHERE stale_since IS NOT NULL')
      .all<{ connection_id: string; owner: string }>();
    expect(stale.results).toEqual([{ connection_id: 'c', owner: 'u' }]);
    fresh.close();
    db.close();
  });

  it('upgrades a database with audit events through the actor identity migration and reads both', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const db = openNodeSqlite();
    const before = MIGRATIONS.findIndex((m) => m.id === '0008_audit_actor_identity');
    expect(before).toBeGreaterThan(0);
    await db
      .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
      .run();
    for (const m of MIGRATIONS.slice(0, before)) {
      for (const sql of m.statements) await db.prepare(sql).run();
      for (const c of m.columns ?? []) {
        if (!(await columnsOf(db, c.table)).includes(c.column)) {
          await db.prepare(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.definition}`).run();
        }
      }
      for (const sql of m.after ?? []) await db.prepare(sql).run();
      await db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, 1)').bind(m.id).run();
    }
    expect(await columnsOf(db, 'audit_events')).not.toContain('principal_kind');
    // An event written by the previous release, with only the columns it knew.
    await db
      .prepare(
        "INSERT INTO audit_events (id, at, subject, client_id, action, target, outcome, detail) VALUES ('old', 1000, 'user-1', 'console', 'gateway.connection.add', 'c1', 'success', NULL)",
      )
      .run();

    await ensureSchema(db);
    expect(await columnsOf(db, 'audit_events')).toEqual(await columnsOf(fresh, 'audit_events'));
    await sqlAuditSink(db).record(
      {
        subject: 'aksvc_x',
        clientId: 'aksvc_x',
        scopes: [],
        expiresAt: 0,
        kind: 'service',
        serviceOwner: { type: 'team', id: 't1' },
      },
      { action: 'gateway.connection.add', outcome: 'success', target: 'c2' },
    );
    const { results } = await db
      .prepare(
        `SELECT id, subject, principal_kind, actor_chain, service_owner, target FROM audit_events
         WHERE action = 'gateway.connection.add' ORDER BY at`,
      )
      .all<Record<string, string | null>>();
    expect(results).toEqual([
      { id: 'old', subject: 'user-1', principal_kind: null, actor_chain: null, service_owner: null, target: 'c1' },
      {
        id: expect.any(String),
        subject: 'aksvc_x',
        principal_kind: 'service',
        actor_chain: null,
        service_owner: 'team:t1',
        target: 'c2',
      },
    ]);
    fresh.close();
    db.close();
  });

  it('allows one default exposure profile per owner', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const insert = (id: string, owner: string, isDefault: number) =>
      db
        .prepare(
          "INSERT INTO exposure_profiles (id, owner, name, is_default, mode, hybrid_limit, created_at, updated_at) VALUES (?, ?, ?, ?, 'hybrid', 20, 1, 1)",
        )
        .bind(id, owner, id, isDefault)
        .run();
    await insert('a', 'u1', 1);
    await insert('b', 'u1', 0);
    await insert('c', 'u1', 0);
    await insert('d', 'u2', 1);
    await expect(insert('e', 'u1', 1)).rejects.toThrow(/UNIQUE/);
    db.close();
  });

  it('reads the columns of every pending column addition in one query, whatever its migration', async () => {
    // A database migrated up to the migration before them: the tables the migrations since 0030 add
    // columns to (catalog_tools, upstream_connections, subscription_grants) exist without them.
    const db = openNodeSqlite();
    await ensureSchema(db);
    const later = MIGRATIONS.slice(MIGRATIONS.findIndex((m) => m.id === '0030_upstream_app_views'));
    expect(later.map((m) => m.id)).toEqual([
      '0030_upstream_app_views',
      '0031_subscription_intents',
      '0032_subscription_devices',
      '0033_subscription_identity_salts',
      '0034_subscription_history',
      '0035_subscription_gateway_credentials',
      '0036_subscription_scheduling',
      '0038_gateway_workflows',
      '0039_gateway_response_cache',
      '0040_gateway_cache_write_marks',
      '0041_api_vault_rest',
      '0042_api_vault_environments',
      '0043_api_vault_edit_attribution',
      '0044_api_vault_environment_auth',
      '0045_api_vault_versions',
      '0045_kit_skill_syncs',
      '0046_api_vault_history',
      '0047_api_vault_drafts',
      '0049_api_vault_sharing',
      '0050_api_workspace_retired_slugs',
      '0051_api_vault_device_route',
      '0052_api_functions',
      '0053_api_vault_device_poll',
      '0054_api_vault_protocols',
      '0055_api_vault_sync',
      '0056_api_vault_observability',
      '0057_api_vault_sync_review',
      '0058_api_credential_requests',
      '0059_swarm_runs',
      '0060_swarm_files',
      '0061_swarm_github',
      '0062_permission_choices',
      '0063_api_vault_import_policies',
      '0064_service_tenant_hosts',
      '0065_approval_continuation',
      '0066_approval_continuation_indexes',
      '0067_compatible_tool_changes',
      '0068_swarm_limits',
      '0069_credential_hosts',
      '0070_api_edit_log',
      '0071_call_keys',
      '0072_swarm_start_consent',
      '0073_owner_stops',
      '0074_background_calls',
      '0075_swarm_stuck_told',
      '0076_background_runs',
      '0077_service_client_runs',
      '0078_swarm_triggers',
      '0079_swarm_trigger_comments',
      '0080_swarm_spend_limits',
      '0081_swarm_trigger_updates',
      '0082_swarm_github_updates',
      '0083_swarm_connected_tools',
      '0084_swarm_repository_limits',
      '0085_swarm_trigger_month',
      '0086_swarm_project_limits',
      '0087_swarm_operator_stops',
      '0088_swarm_model_credentials',
      '0089_kit_skill_selection',
      '0090_swarm_chatgpt',
      '0091_swarm_cloudflare',
      '0092_swarm_channels',
      '0093_swarm_client_pause',
      '0094_ssh',
      '0095_community_signin',
      '0096_ssh_preapproval',
      '0097_memory',
      '0098_tool_listing',
      '0099_gateway_workflow_review',
      '0100_swarm_github_installations',
      '0101_skill_uploads',
      '0103_database_records',
    ]);
    await db.prepare('DROP INDEX subscription_grants_session_active').run();
    // Indexes on columns this test drops would block the drop; the migration recreates them.
    for (const index of [
      'api_call_history_caller_at',
      'api_call_history_caller_trace',
      'api_call_history_chain',
      'swarm_runs_content',
      'approvals_result_expiry',
      'approvals_held_call_expiry',
      'api_device_jobs_stoppable',
    ]) {
      await db.prepare(`DROP INDEX ${index}`).run();
    }
    // A trigger reading a column this test drops would block the drop; the migration recreates it.
    await db.prepare('DROP TRIGGER api_vault_forget_import_policy').run();
    // Rewind 0092 before dropping the content_state column that the cleanup trigger reads.
    await db.prepare('DROP TRIGGER swarm_channel_cleanup_0').run();
    await db.prepare('DROP TRIGGER swarm_channel_cleanup_1').run();
    await db.prepare('DROP TABLE swarm_channel_messages').run();
    await db.prepare('DROP TABLE swarm_channels').run();
    for (const { table, column } of later.flatMap((m) => m.columns ?? [])) {
      await db.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run();
    }
    for (const { id } of later) await db.prepare('DELETE FROM schema_migrations WHERE id = ?').bind(id).run();
    const reads: string[] = [];
    const counting: SqlDatabase = {
      prepare: (sql) => {
        if (/table_info/i.test(sql)) reads.push(sql);
        return db.prepare(sql);
      },
      batch: (statements) => db.batch(statements),
    };
    await ensureSchema(counting);
    expect(reads).toHaveLength(1);
    const fresh = openNodeSqlite();
    const freshReads: string[] = [];
    await ensureSchema({
      prepare: (sql) => {
        if (/table_info/i.test(sql)) freshReads.push(sql);
        return fresh.prepare(sql);
      },
      batch: (statements) => fresh.batch(statements),
    });
    // A new database adds columns to tables earlier migrations of the same run created, still with one read.
    expect(freshReads).toHaveLength(1);
    for (const table of ['swarm_channels', 'swarm_channel_messages']) {
      expect(await columnsOf(db, table)).toEqual(await columnsOf(fresh, table));
    }
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name GLOB 'swarm_channel_cleanup_*'")
        .first(),
    ).toEqual({ n: 2 });
    for (const table of ['catalog_tools', 'upstream_connections', 'subscription_grants', 'audit_events']) {
      expect(await columnsOf(db, table)).toEqual(await columnsOf(fresh, table));
    }
    for (const database of [db, fresh]) expect(await columnsOf(database, 'swarm_runs')).toContain('client_pause_id');
    expect(await columnsOf(fresh, 'subscription_grants')).toContain('session_id');
    expect(await columnsOf(fresh, 'catalog_tools')).toEqual(expect.arrayContaining(['ui_view', 'ui_base_fingerprint']));
    fresh.close();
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
    expect(
      hasScope({ subject: 's', clientId: 'c', scopes: ['mcp:invoke'], expiresAt: 0, kind: 'user' }, SCOPES.mcpInvoke),
    ).toBe(true);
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
      { subject: 'u1', clientId: 'c1', scopes: [], expiresAt: 0, kind: 'user' },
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
