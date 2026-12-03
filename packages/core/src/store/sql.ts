/**
 * Minimal SQL surface shared by every runtime. It is the subset of Cloudflare D1's API the gateway
 * uses, so a Worker passes its D1 binding directly and the Node adapter wraps `node:sqlite`.
 */
export type SqlValue = string | number | null;

export interface SqlRunResult {
  meta: { changes: number };
}

export interface SqlStatement {
  bind(...values: SqlValue[]): SqlStatement;
  first<T = Record<string, SqlValue>>(): Promise<T | null>;
  all<T = Record<string, SqlValue>>(): Promise<{ results: T[] }>;
  run(): Promise<SqlRunResult>;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  /** Executes statements atomically, in order. */
  batch(statements: SqlStatement[]): Promise<unknown[]>;
}

export interface Migration {
  id: string;
  statements: string[];
}

/**
 * Schema migrations, applied in order and recorded in `schema_migrations`. Never edit an applied
 * migration; append a new one. Every row that belongs to a person carries `owner` (the token
 * subject) and every query filters on it, so two users connecting the same URL never share rows.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_gateway_foundation',
    statements: [
      `CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        subject TEXT,
        client_id TEXT,
        action TEXT NOT NULL,
        target TEXT,
        outcome TEXT NOT NULL,
        detail TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS audit_events_subject_at ON audit_events (subject, at)',
      `CREATE TABLE IF NOT EXISTS upstream_connections (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        status TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        negotiated_version TEXT,
        server_info TEXT,
        last_error TEXT,
        last_refreshed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner, name)
      )`,
      `CREATE TABLE IF NOT EXISTS upstream_credentials (
        connection_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS catalog_tools (
        connection_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        revision INTEGER NOT NULL,
        title TEXT,
        description TEXT,
        input_schema TEXT NOT NULL,
        output_schema TEXT,
        annotations TEXT,
        fingerprint TEXT NOT NULL,
        approved_fingerprint TEXT,
        risk TEXT NOT NULL,
        state TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        discovered_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, name)
      )`,
      'CREATE INDEX IF NOT EXISTS catalog_tools_owner ON catalog_tools (owner)',
      `CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        requester_client_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by_client_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        consumed_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS approvals_owner_status ON approvals (owner, status)',
      `CREATE TABLE IF NOT EXISTS policies (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        level TEXT NOT NULL,
        target TEXT NOT NULL,
        action TEXT NOT NULL,
        effect TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS policies_owner ON policies (owner)',
    ],
  },
  {
    // Fixed-window counters for per-owner rate limits and budgets, the audit retention purge index,
    // and opt-in redacted call payloads kept apart from the metadata-only audit rows. Every
    // statement is idempotent, so two isolates migrating at once cannot fail each other.
    id: '0002_rate_limits_audit_retention',
    statements: [
      `CREATE TABLE IF NOT EXISTS rate_limit_counters (
        owner TEXT NOT NULL,
        bucket TEXT NOT NULL,
        window_ms INTEGER NOT NULL,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        refused INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, bucket, window_ms, window_start)
      )`,
      'CREATE INDEX IF NOT EXISTS rate_limit_counters_expires_at ON rate_limit_counters (expires_at)',
      'CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events (at)',
      `CREATE TABLE IF NOT EXISTS audit_payloads (
        event_id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS audit_payloads_at ON audit_payloads (at)',
    ],
  },
  {
    // Scheduled catalog refresh bookkeeping: a stored stale mark, a claim lease so overlapping runs
    // never refresh one connection twice, the last attempt for fair ordering and the consecutive
    // failure count for backoff. A separate table (not new connection columns) keeps every
    // statement idempotent for concurrent migrations. No index on `upstream_connections`: the due
    // selection orders by an expression over both tables, so SQLite scans the (per-owner capped)
    // connections either way, and an index would only add write cost.
    id: '0003_catalog_refresh_schedule',
    statements: [
      `CREATE TABLE IF NOT EXISTS catalog_refresh_state (
        connection_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        stale_since INTEGER,
        lease_until INTEGER,
        attempted_at INTEGER,
        failures INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
];

const applied = new WeakMap<SqlDatabase, Promise<void>>();

/** Apply pending migrations once per database handle. Safe to call on every request. */
export function ensureSchema(db: SqlDatabase): Promise<void> {
  let pending = applied.get(db);
  if (!pending) {
    pending = migrate(db).catch((error: unknown) => {
      applied.delete(db);
      throw error;
    });
    applied.set(db, pending);
  }
  return pending;
}

async function migrate(db: SqlDatabase): Promise<void> {
  await db
    .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
    .run();
  const { results } = await db.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
  const done = new Set(results.map((row) => row.id));
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    await db.batch([
      ...migration.statements.map((sql) => db.prepare(sql)),
      db
        .prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .bind(migration.id, Date.now()),
    ]);
  }
}
