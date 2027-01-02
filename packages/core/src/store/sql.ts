import { sshMigration, sshPreapprovalMigration } from '../modules/ssh/schema.js';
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

/**
 * Statements another module adds to a batch (for example the MCP Events outbox), and work to start
 * once that batch committed. `afterCommit` receives the batch results of these statements, in their
 * order, so it can tell what they wrote ({@link batchChanges}); it must not throw: it only schedules
 * background work.
 */
export interface BatchExtension {
  statements: SqlStatement[];
  afterCommit?: (results: readonly unknown[]) => void;
}

/**
 * What a store says about one change it commits, so the caller can commit audit evidence with it:
 * a `guard` true exactly when the change applied (evaluated in the same transaction, after the
 * change unless `before`), `applied` for the same test on the batch results, and the facts the
 * store knows that the audit detail records (ids, counts, fingerprints; never secrets).
 */
export interface ChangeFacts {
  guard?: { sql: string; params: SqlValue[] };
  before?: boolean;
  applied?: (results: readonly unknown[]) => boolean;
  detail?: Record<string, string | number | boolean | null>;
}

/**
 * Commits one change's statements as one batch. A store takes one so a route can commit durable
 * audit evidence in the same batch (`durableCommit` in the audit module); the default is
 * {@link plainCommit}.
 */
export type ChangeCommit = (statements: SqlStatement[], facts?: ChangeFacts) => Promise<unknown[]>;

/** Commits a change's statements as one batch, with nothing else. */
export function plainCommit(db: SqlDatabase): ChangeCommit {
  return (statements) => db.batch(statements);
}

/** Rows a batched `RETURNING` statement returned: D1 and the `node:sqlite` adapter both report `results`. */
export function batchRows<T>(result: unknown): T[] {
  if (result === null || typeof result !== 'object') return [];
  const { results } = result as { results?: unknown };
  return Array.isArray(results) ? (results as T[]) : [];
}

/** Rows changed by one batched statement: D1 reports `meta.changes`, `node:sqlite` `changes`. */
export function batchChanges(result: unknown): number {
  if (result === null || typeof result !== 'object') return 0;
  const { meta, changes } = result as { meta?: { changes?: unknown }; changes?: unknown };
  const value = meta?.changes ?? changes;
  return typeof value === 'number' || typeof value === 'bigint' ? Number(value) : 0;
}

/** A column a migration adds only when the table exists without it. */
export interface ColumnAddition {
  table: string;
  column: string;
  /** Type and constraints, as in `ALTER TABLE ... ADD COLUMN <column> <definition>`. */
  definition: string;
}

export interface Migration {
  id: string;
  /**
   * Ids an earlier shape of this migration was recorded under before it was renumbered. Such a
   * database already has part of its schema, so a migration listing them must apply over every one
   * of those shapes: its statements are idempotent and its new columns go in `columns`.
   */
  formerIds?: string[];
  /** Applied first, in order. */
  statements: string[];
  /**
   * Added after `statements`, each only when its table exists and lacks it. A table the statements
   * create already has these columns, so a fresh database and an earlier shape end up the same.
   *
   * The runner reads the live columns once, before the first pending migration, and predicts the
   * rest from `statements` (see `columnPlan`). That prediction holds only while every table named
   * here follows these rules, which a test over `MIGRATIONS` enforces:
   * - it is created by an unquoted, non-TEMP `CREATE TABLE [IF NOT EXISTS] name` at the start of a
   *   `statements` entry of this migration or an earlier one (or it already exists), never in `after`;
   * - no `CREATE` of it in an earlier migration already has a column listed here, or a new database
   *   would add that column twice and fail;
   * - it is never dropped, renamed or rebuilt, which would leave the prediction stale.
   * A table created any other way is predicted absent, and its additions are skipped without error.
   */
  columns?: ColumnAddition[];
  /**
   * Applied last, after the column additions (for example indexes on added columns). Idempotent.
   * Never creates, drops or renames a table that any migration's `columns` names.
   */
  after?: string[];
}

/**
 * True for a catalog row whose annotations do not declare `readOnlyHint: true`, the only way a
 * stored `read` risk can rest on the upstream's own claim (see `toolRisk`). Malformed annotations
 * count as no claim, as `parseAnnotations` reads them. The predicate of the
 * `catalog_tools_used_*` indexes, which no query reads since ADR 0091.
 */
export const NOT_READ_ONLY_HINTED =
  "(CASE WHEN json_valid(annotations) THEN json_type(annotations, '$.readOnlyHint') END) IS NOT 'true'";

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
  {
    // Upstream connection health columns, the OAuth refresh bookkeeping, pending OAuth flows and
    // per-owner OAuth clients. Ordered after the catalog refresh table, which deployed databases
    // already have. Earlier development shapes of this migration were recorded as
    // `0002_upstream_oauth_and_health` (some without the flow confirmation columns or the client
    // table) and `0003_upstream_oauth_and_health`, so every statement is idempotent and every new
    // column is added only when missing: any of those databases, and a fresh one, end up the same.
    id: '0004_upstream_oauth_and_health',
    formerIds: ['0002_upstream_oauth_and_health', '0003_upstream_oauth_and_health'],
    statements: [
      // Pending upstream OAuth authorizations: only hashes of the state, the browser nonce and the
      // owner's confirmation code are stored; the payload (verifier, client, parked code) is sealed.
      `CREATE TABLE IF NOT EXISTS oauth_flows (
        state_hash TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'authorizing',
        browser_hash TEXT,
        confirm_hash TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      // An earlier shape indexed the owner alone under the same name.
      'DROP INDEX IF EXISTS oauth_flows_owner',
      'CREATE INDEX IF NOT EXISTS oauth_flows_owner ON oauth_flows (owner, connection_id)',
      'CREATE INDEX IF NOT EXISTS oauth_flows_expires ON oauth_flows (expires_at)',
      // OAuth clients per owner and authorization server (sealed), reused across authorizations.
      `CREATE TABLE IF NOT EXISTS oauth_clients (
        owner TEXT NOT NULL,
        issuer TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, issuer)
      )`,
    ],
    columns: [
      { table: 'upstream_connections', column: 'last_success_at', definition: 'INTEGER' },
      { table: 'upstream_connections', column: 'last_error_code', definition: 'TEXT' },
      { table: 'upstream_connections', column: 'last_error_at', definition: 'INTEGER' },
      // `obtainedAt` of the OAuth grant whose access token the upstream last rejected.
      { table: 'upstream_connections', column: 'rejected_grant_at', definition: 'INTEGER' },
      // End of the lease held by the one runtime renewing the connection's OAuth grant.
      { table: 'upstream_credentials', column: 'refresh_lease_until', definition: 'INTEGER' },
      { table: 'oauth_flows', column: 'stage', definition: "TEXT NOT NULL DEFAULT 'authorizing'" },
      { table: 'oauth_flows', column: 'browser_hash', definition: 'TEXT' },
      { table: 'oauth_flows', column: 'confirm_hash', definition: 'TEXT' },
      { table: 'oauth_flows', column: 'attempts', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    // Exposure profiles (which connections and tools a host sees, and how) and per-tool usage. The partial unique index keeps at most one
    // default profile per owner even when two changes race. The catalog indexes keep a direct
    // listing and a direct call bounded whatever the catalog size: `catalog_tools_exposable` serves
    // a direct listing in (connection, name) order, the `catalog_tools_used_*` ones a hybrid listing
    // by use that is gone since ADR 0091 (no query reads them),
    // and `catalog_tools_name_hash` resolves a hashed alias. Every statement is idempotent and the
    // columns are added only when missing, so concurrent migrations cannot fail each other.
    id: '0005_exposure_profiles',
    statements: [
      `CREATE TABLE IF NOT EXISTS exposure_profiles (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL,
        hybrid_limit INTEGER NOT NULL,
        connections TEXT,
        tools TEXT,
        pinned TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner, name)
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS exposure_profiles_default ON exposure_profiles (owner) WHERE is_default = 1',
    ],
    columns: [
      // Calls that reached the upstream through the gateway, and when the last one did.
      { table: 'catalog_tools', column: 'use_count', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'catalog_tools', column: 'last_used_at', definition: 'INTEGER' },
      // The hash that ends the tool's hashed direct alias; written by every catalog refresh.
      { table: 'catalog_tools', column: 'name_hash', definition: 'TEXT' },
      // The owner vouches for the upstream's annotations, so its hinted reads may fill hybrid.
      { table: 'upstream_connections', column: 'trust_annotations', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
    after: [
      `CREATE INDEX IF NOT EXISTS catalog_tools_exposable ON catalog_tools (owner, connection_id, name)
       WHERE enabled = 1 AND state = 'active'`,
      `CREATE INDEX IF NOT EXISTS catalog_tools_used_read
       ON catalog_tools (owner, use_count DESC, last_used_at DESC, name, connection_id)
       WHERE enabled = 1 AND state = 'active' AND use_count > 0 AND risk = 'read'`,
      `CREATE INDEX IF NOT EXISTS catalog_tools_used_verified
       ON catalog_tools (owner, use_count DESC, last_used_at DESC, name, connection_id)
       WHERE enabled = 1 AND state = 'active' AND use_count > 0 AND risk = 'read' AND ${NOT_READ_ONLY_HINTED}`,
      // The same, per connection, for a hybrid profile that covers only some connections.
      `CREATE INDEX IF NOT EXISTS catalog_tools_used_read_by_connection
       ON catalog_tools (connection_id, use_count DESC, last_used_at DESC, name)
       WHERE enabled = 1 AND state = 'active' AND use_count > 0 AND risk = 'read'`,
      `CREATE INDEX IF NOT EXISTS catalog_tools_used_verified_by_connection
       ON catalog_tools (connection_id, use_count DESC, last_used_at DESC, name)
       WHERE enabled = 1 AND state = 'active' AND use_count > 0 AND risk = 'read' AND ${NOT_READ_ONLY_HINTED}`,
      'CREATE INDEX IF NOT EXISTS catalog_tools_name_hash ON catalog_tools (connection_id, name_hash)',
      // Rows written before this migration have no name hash: mark their catalogs stale so the next
      // scheduled refresh writes it (direct calls fall back to the tool name until then).
      `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since)
       SELECT DISTINCT connection_id, owner, CAST(strftime('%s', 'now') AS INTEGER) * 1000
       FROM catalog_tools WHERE name_hash IS NULL
       ON CONFLICT (connection_id) DO UPDATE
         SET stale_since = COALESCE(catalog_refresh_state.stale_since, excluded.stale_since)
       WHERE catalog_refresh_state.owner = excluded.owner`,
    ],
  },
  {
    // Upstream resources, resource templates and prompts, cached by the catalog refresh next to the
    // tools so listing them costs reads only. `item_key` is the resource URI, the URI template or the
    // prompt name; `definition` is the capped, scrubbed JSON the gateway lists. Like tools, each row
    // keeps its fingerprint, the approved one and its state (active, quarantined or stale). Every
    // statement is idempotent, so concurrent migrations cannot fail each other.
    id: '0006_catalog_items',
    statements: [
      `CREATE TABLE IF NOT EXISTS catalog_items (
        connection_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        kind TEXT NOT NULL,
        item_key TEXT NOT NULL,
        definition TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        approved_fingerprint TEXT,
        state TEXT NOT NULL DEFAULT 'active',
        discovered_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, kind, item_key)
      )`,
      'CREATE INDEX IF NOT EXISTS catalog_items_owner ON catalog_items (owner, kind)',
    ],
  },
  {
    // Bounded content listing and per-connection approval of new content. `catalog_items_listing`
    // serves one keyset page of active items in (connection, key) order without reading the rest of
    // the owner's catalog; `name_hash` (prompts) lets a page check that a hashed prompt alias is
    // unique by index instead of reading every prompt; `auto_approve_content` is the owner's opt-in to
    // serve new resources, templates and prompts of a connection without approving each one (off: a
    // new item waits for approval). Prompt rows written before this migration have no name hash, so
    // their catalogs are marked stale for the next scheduled refresh to write it (until then such
    // rows are matched by connection, a bounded read). Every statement is idempotent.
    id: '0007_content_listing_and_approval',
    statements: [],
    columns: [
      { table: 'catalog_items', column: 'name_hash', definition: 'TEXT' },
      { table: 'upstream_connections', column: 'auto_approve_content', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
    after: [
      `CREATE INDEX IF NOT EXISTS catalog_items_listing ON catalog_items (owner, kind, connection_id, item_key)
       WHERE state = 'active'`,
      `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since)
       SELECT DISTINCT connection_id, owner, CAST(strftime('%s', 'now') AS INTEGER) * 1000
       FROM catalog_items WHERE kind = 'prompt' AND name_hash IS NULL
       ON CONFLICT (connection_id) DO UPDATE
         SET stale_since = COALESCE(catalog_refresh_state.stale_since, excluded.stale_since)
       WHERE catalog_refresh_state.owner = excluded.owner`,
    ],
  },
  {
    // Explicit actor identity on every audit event: the principal kind (user, delegated, service or
    // system), the RFC 8693 delegation chain of a delegated principal (JSON array, nearest actor
    // first) and the owner a service principal's token names (`user:<id>` or `team:<id>`). Rows
    // written before this migration keep NULL. Column additions are skipped when present, so
    // concurrent migrations cannot fail each other.
    id: '0008_audit_actor_identity',
    statements: [],
    columns: [
      { table: 'audit_events', column: 'principal_kind', definition: 'TEXT' },
      { table: 'audit_events', column: 'actor_chain', definition: 'TEXT' },
      { table: 'audit_events', column: 'service_owner', definition: 'TEXT' },
    ],
  },
  {
    // Service principal tenants: the owner a client's token names (`user:<id>` or `team:<id>`, NULL
    // when it names none) and when the client was last seen. The owner groups its clients under one
    // shared budget; the last-seen time lets the scheduler skip, then delete, the tenants of clients
    // that stopped calling (a revoked client never calls again). User tenants never get a row.
    id: '0009_service_tenants',
    statements: [
      `CREATE TABLE IF NOT EXISTS service_tenants (
        subject TEXT PRIMARY KEY,
        service_owner TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS service_tenants_owner ON service_tenants (service_owner)',
      'CREATE INDEX IF NOT EXISTS service_tenants_last_seen ON service_tenants (last_seen_at)',
    ],
  },
  {
    // Durable jobs (MCP Tasks and the management API's long operations). Each row is bound to the
    // principal that created it (owner, client and grant) and carries the scope its reads need.
    // `idempotency_key` is unique per principal, so a retried or duplicated creation finds the
    // first job; `lease_id`/`lease_until` fence the one runner executing it, so a restarted runtime
    // resumes or settles an abandoned job instead of running it twice. Every statement is
    // idempotent, so concurrent migrations cannot fail each other.
    id: '0010_durable_jobs',
    statements: [
      `CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        grant_id TEXT,
        required_scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT,
        params TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        idempotency_key TEXT,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        status_message TEXT,
        result TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_id TEXT,
        lease_until INTEGER,
        cancel_requested_at INTEGER,
        poll_interval_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS jobs_idempotency
       ON jobs (owner, client_id, COALESCE(grant_id, ''), idempotency_key) WHERE idempotency_key IS NOT NULL`,
      'CREATE INDEX IF NOT EXISTS jobs_owner_status ON jobs (owner, status, created_at)',
      "CREATE INDEX IF NOT EXISTS jobs_active ON jobs (status, lease_until) WHERE status IN ('working', 'input_required')",
      'CREATE INDEX IF NOT EXISTS jobs_expires_at ON jobs (expires_at)',
    ],
  },
  // Migrations apply in array order, and a database that already recorded 0011 applies 0010 after
  // it, so 0010 (durable jobs) and 0011 (catalog revisions) must not depend on each other's order:
  // the jobs table carries no revision trigger, and no revision trigger reads or writes jobs.
  {
    // Per-owner change counters for `subscriptions/listen`: triggers bump `tools`, `prompts` or
    // `resources` whenever a write can change what that owner's lists return, so a listen stream
    // learns of a change with one indexed read instead of re-listing. The counters carry no data;
    // they only say that a list may differ. Every statement is idempotent.
    //
    // A trigger dies with its table: a later migration that rebuilds `catalog_tools`,
    // `catalog_items`, `policies`, `exposure_profiles` or `upstream_connections` (create, copy,
    // drop, rename) must recreate that table's `*_revision_*` triggers, or listen streams go quiet.
    // The schema tests check every trigger exists after all migrations.
    id: '0011_catalog_revisions',
    statements: [
      `CREATE TABLE IF NOT EXISTS catalog_revisions (
        owner TEXT PRIMARY KEY,
        tools INTEGER NOT NULL DEFAULT 0,
        prompts INTEGER NOT NULL DEFAULT 0,
        resources INTEGER NOT NULL DEFAULT 0
      )`,
      ...revisionTriggers(),
    ],
  },
  {
    // MCP Events webhook delivery (off unless MCP_EVENTS_ENABLED). `event_outbox` holds facts
    // written in the same batch as the transition they describe; `event_deliveries` is one row per
    // (event, subscription), so a re-emitted event id never delivers twice, and drives retries,
    // dead letters and the redacted diagnostics. A subscription's signing secret is sealed like an
    // upstream credential. Every row carries `owner`. Every statement is idempotent.
    id: '0012_events_outbox',
    statements: [
      `CREATE TABLE IF NOT EXISTS event_outbox (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        type TEXT NOT NULL,
        version INTEGER NOT NULL,
        subject TEXT NOT NULL,
        data TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS event_outbox_occurred_at ON event_outbox (occurred_at)',
      `CREATE TABLE IF NOT EXISTS event_subscriptions (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        created_by_client_id TEXT NOT NULL,
        url TEXT NOT NULL,
        types TEXT NOT NULL,
        status TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        verified_at INTEGER,
        last_delivery_at INTEGER,
        last_error_code TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS event_subscriptions_owner ON event_subscriptions (owner, status)',
      `CREATE TABLE IF NOT EXISTS event_deliveries (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        lease_until INTEGER,
        last_status INTEGER,
        last_error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER,
        expires_at INTEGER NOT NULL,
        UNIQUE (event_id, subscription_id)
      )`,
      'CREATE INDEX IF NOT EXISTS event_deliveries_due ON event_deliveries (status, next_attempt_at)',
      'CREATE INDEX IF NOT EXISTS event_deliveries_subscription ON event_deliveries (subscription_id, status)',
      'CREATE INDEX IF NOT EXISTS event_deliveries_updated_at ON event_deliveries (updated_at)',
    ],
  },
  // 0013 (artifacts) does not depend on 0012 (events outbox): it reads only `service_tenants` (0009)
  // and touches no table that 0010, 0011 or 0012 owns, so a database that recorded 0013 first can
  // apply 0012 after it.
  {
    // Artifacts: files the gateway stores for a principal (uploaded, or pulled from an allowlisted
    // transfer host). The bytes live in object storage under `storage_key`, a random key the gateway
    // generated, never the id or the digest; this row is their only index. An upload claims a fresh
    // key before writing, so concurrent uploads under one intent never write the same object. `owner`, `client_id` and
    // `grant_id` bind the artifact to the principal that created it. The filename and a pulled
    // artifact's source URL are sealed with the keyring (`sealed_meta`), so a database read alone
    // does not reveal them. A deleted row stays until the scheduled GC has removed its bytes.
    // Every statement is idempotent.
    id: '0013_artifacts',
    statements: [
      `CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        grant_id TEXT,
        connection_id TEXT,
        storage_key TEXT UNIQUE,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT,
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        quarantine_reason TEXT,
        sealed_meta TEXT NOT NULL,
        ttl_ms INTEGER NOT NULL,
        uploaded_at INTEGER,
        finalized_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS artifacts_owner_created ON artifacts (owner, created_at)',
      'CREATE INDEX IF NOT EXISTS artifacts_expires_at ON artifacts (expires_at)',
      // Purging an idle service tenant deletes its row last in one batch. Its artifact rows point
      // at stored bytes, so they are marked deleted and expired instead of removed: the scheduled
      // artifact GC deletes the bytes, then the rows. As a trigger it costs the purge no query.
      `CREATE TRIGGER IF NOT EXISTS artifacts_service_tenant_purge AFTER DELETE ON service_tenants
        BEGIN
          UPDATE artifacts SET status = 'deleted', expires_at = 0
            WHERE owner = OLD.subject AND status <> 'deleted';
        END`,
    ],
  },
  // Migrations apply in array order, and a database that recorded a later id applies an earlier
  // missing one after it, so 0012 (events outbox), 0013 (artifacts) and 0014 (enterprise
  // authorization) must not depend on each other's order: the EMA tables reference no events or
  // artifacts table, neither references an EMA table, and the only column 0014 adds is on
  // `audit_events`, which every one of them predates.
  {
    // Enterprise-Managed Authorization (off unless EMA_ENABLED): organizations an EMA admin owns,
    // the IdP issuers each trusts (one issuer and tenant belong to exactly one organization, so an
    // ID-JAG can never be read against another organization's trust), confidential clients, role
    // policies, explicit links of an enterprise subject to an AgentKit user (with what the person
    // consented to when confirming), and the grants issued for accepted ID-JAGs. Access tokens and
    // secrets are stored only as SHA-256 hashes; an ID-JAG's (issuer, tenant, jti) is recorded in
    // `ema_jti_replay`, so it is accepted once. Created even with the mode off, like
    // every gateway table, so turning it on later needs no migration. Idempotent statements.
    id: '0014_enterprise_authorization',
    statements: [
      `CREATE TABLE IF NOT EXISTS ema_orgs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        audience TEXT NOT NULL,
        disabled_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner, name)
      )`,
      `CREATE TABLE IF NOT EXISTS ema_issuers (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        tenant TEXT NOT NULL DEFAULT '',
        jwks_url TEXT NOT NULL,
        algorithms TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (issuer, tenant)
      )`,
      'CREATE INDEX IF NOT EXISTS ema_issuers_org ON ema_issuers (org_id)',
      `CREATE TABLE IF NOT EXISTS ema_clients (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (org_id, client_id)
      )`,
      'CREATE INDEX IF NOT EXISTS ema_clients_client ON ema_clients (client_id)',
      `CREATE TABLE IF NOT EXISTS ema_policies (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        role TEXT NOT NULL,
        scopes TEXT NOT NULL,
        servers TEXT NOT NULL,
        profile TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (org_id, role)
      )`,
      `CREATE TABLE IF NOT EXISTS ema_links (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        issuer_id TEXT NOT NULL,
        enterprise_subject TEXT NOT NULL,
        role TEXT NOT NULL,
        agentkit_subject TEXT,
        status TEXT NOT NULL,
        code_hash TEXT,
        code_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        confirmed_at INTEGER,
        consented_scopes TEXT,
        consented_servers TEXT,
        consented_profile TEXT,
        UNIQUE (issuer_id, enterprise_subject)
      )`,
      'CREATE INDEX IF NOT EXISTS ema_links_org ON ema_links (org_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ema_links_agentkit ON ema_links (agentkit_subject)',
      'CREATE UNIQUE INDEX IF NOT EXISTS ema_links_code ON ema_links (code_hash) WHERE code_hash IS NOT NULL',
      `CREATE TABLE IF NOT EXISTS ema_grants (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        link_id TEXT NOT NULL,
        issuer_id TEXT NOT NULL,
        agentkit_subject TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        jti TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_reason TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS ema_grants_org ON ema_grants (org_id, issued_at)',
      'CREATE INDEX IF NOT EXISTS ema_grants_link ON ema_grants (link_id)',
      'CREATE INDEX IF NOT EXISTS ema_grants_expires ON ema_grants (expires_at)',
      // Accepted ID-JAG identifiers, keyed on the issuer identifier string and tenant rather than on
      // an issuer or organization row, and never deleted with one: removing and re-adding an issuer
      // (or its organization) within an assertion's lifetime does not make a used assertion new.
      // Rows outlive the assertion they record and are pruned as later ones are accepted.
      `CREATE TABLE IF NOT EXISTS ema_jti_replay (
        issuer TEXT NOT NULL,
        tenant TEXT NOT NULL,
        jti TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (issuer, tenant, jti)
      )`,
      'CREATE INDEX IF NOT EXISTS ema_jti_replay_expires ON ema_jti_replay (expires_at)',
    ],
    // Which enterprise grant an audited request used: `org:<id>/link:<id>/grant:<id>`.
    columns: [{ table: 'audit_events', column: 'enterprise', definition: 'TEXT' }],
  },
  {
    id: '0015_approval_arguments',
    statements: [],
    // The held call's arguments, sealed with the data key, so the approval page can show the person
    // what they decide. Cleared once the approval is denied or consumed.
    columns: [{ table: 'approvals', column: 'args_sealed', definition: 'TEXT' }],
  },
  {
    id: '0016_approval_sealed_expiry',
    // Each approval request clears the arguments of approvals that expired undecided; this partial
    // index keeps that lookup to the few rows that still hold arguments instead of the whole table.
    statements: [
      'CREATE INDEX IF NOT EXISTS approvals_sealed_expiry ON approvals (expires_at) WHERE args_sealed IS NOT NULL',
    ],
  },
  {
    id: '0017_observability',
    // The server-issued id shared by every audit row of one tool invocation, in a column of its own
    // (written by the audit sink from the event's `invocationId`), so the observability lookup is a
    // plain indexed read and no insert depends on parsing `detail`. The partial index holds only the
    // rows that carry one. Idempotent.
    statements: [],
    columns: [{ table: 'audit_events', column: 'invocation_id', definition: 'TEXT' }],
    after: [
      `CREATE INDEX IF NOT EXISTS audit_events_invocation
       ON audit_events (subject, invocation_id) WHERE invocation_id IS NOT NULL`,
    ],
  },
  {
    id: '0018_skill_library',
    // Each owner's skill library: one pinned SkillX release per package, with up to three earlier
    // pins for rollback. Verified manifests are shared, immutable and keyed by release digest, so
    // the library keeps serving installed skills while the registry is unreachable.
    statements: [
      `CREATE TABLE IF NOT EXISTS skill_installations (
        owner TEXT NOT NULL,
        identity TEXT NOT NULL,
        version TEXT NOT NULL,
        release_digest TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        previous TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, identity)
      )`,
      `CREATE TABLE IF NOT EXISTS skill_manifests (
        identity TEXT NOT NULL,
        version TEXT NOT NULL,
        release_digest TEXT NOT NULL,
        document TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        PRIMARY KEY (identity, version, release_digest)
      )`,
    ],
  },
  {
    id: '0019_audit_retention_class',
    // Diagnostic audit rows (operational checks that decide nothing) are purged on a shorter
    // retention than security rows. The sink marks them `diagnostic`; security rows, and every row
    // written before this column existed, leave it null and keep the audit retention. The partial
    // index holds only diagnostic rows, so their purge never reads the security rows older than the
    // diagnostics cutoff. Idempotent.
    statements: [],
    columns: [{ table: 'audit_events', column: 'retention_class', definition: 'TEXT' }],
    after: [
      `CREATE INDEX IF NOT EXISTS audit_events_diagnostic_at
       ON audit_events (at) WHERE retention_class = 'diagnostic'`,
    ],
  },
  {
    id: '0020_trace_store',
    // Local trace investigation: one row per stored request trace (its root span id), owner-bound,
    // with the scrubbed, capped span list as JSON in the last column. Rows are sampled and capped per
    // owner and pruned on write, never on the scheduled path. `(owner, started_at)` serves windows and
    // the per-owner cap, `(owner, trace_id)` a trace lookup, and `(started_at)` the bounded sweep of
    // expired rows any write makes. Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS trace_summaries (
        owner TEXT NOT NULL,
        span_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT,
        error INTEGER NOT NULL,
        kept TEXT NOT NULL,
        priority INTEGER NOT NULL,
        invocation_id TEXT,
        connection_ids TEXT NOT NULL,
        span_count INTEGER NOT NULL,
        dropped_spans INTEGER NOT NULL,
        partial INTEGER NOT NULL,
        upstream_ms INTEGER NOT NULL,
        wait_ms INTEGER NOT NULL,
        overhead_ms INTEGER NOT NULL,
        stored_at INTEGER NOT NULL,
        spans TEXT NOT NULL,
        PRIMARY KEY (owner, span_id)
      )`,
      'CREATE INDEX IF NOT EXISTS trace_summaries_owner_at ON trace_summaries (owner, started_at)',
      'CREATE INDEX IF NOT EXISTS trace_summaries_owner_trace ON trace_summaries (owner, trace_id)',
      'CREATE INDEX IF NOT EXISTS trace_summaries_at ON trace_summaries (started_at)',
    ],
  },
  {
    id: '0021_attention_incidents',
    // The Attention Inbox: one row per condition the owner should look at, keyed by its fingerprint
    // (rule and resource), so a condition that persists or recurs updates its one row instead of
    // adding another. Rows are written only when an owner reads the inbox or the health snapshot
    // (never on the scheduled path), bounded per owner, and resolved rows are pruned on that write.
    // `detail` holds gateway-written evidence and the next step as JSON, never upstream text or a
    // credential. `(owner, last_seen_at)` serves the inbox pages. Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS attention_incidents (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        rule TEXT NOT NULL,
        severity TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        acknowledged_at INTEGER,
        resolved_at INTEGER,
        resolution TEXT,
        reopen_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner, fingerprint)
      )`,
      'CREATE INDEX IF NOT EXISTS attention_incidents_owner_seen ON attention_incidents (owner, last_seen_at)',
    ],
  },
  {
    id: '0023_attention_rule_settings',
    // Per-owner Attention Inbox rule settings (thresholds, sustained windows, minimum samples,
    // severity overrides, cooldown, snooze, notification), at most one row per owner and rule and
    // changed only through an audited management request. `attention_pending` remembers since when
    // a condition of a rule with a sustained window has held, at most one row per owner and
    // fingerprint, deleted when the condition clears or its incident opens. Both are read and
    // written only when an owner reads the inbox or the health snapshot, never on the scheduled
    // path. Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS attention_rule_settings (
        owner TEXT NOT NULL,
        rule TEXT NOT NULL,
        threshold REAL,
        sustain_ms INTEGER,
        min_samples INTEGER,
        severity TEXT,
        cooldown_ms INTEGER,
        snoozed_until INTEGER,
        notify INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, rule)
      )`,
      `CREATE TABLE IF NOT EXISTS attention_pending (
        owner TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        since INTEGER NOT NULL,
        PRIMARY KEY (owner, fingerprint)
      )`,
    ],
  },
  {
    id: '0024_observability_indexes',
    // Owner-first indexes for observability reads over a time range. The hourly cap on
    // `attention.incident.opened` notices counts one owner's events of one type since a time:
    // `(owner, type, occurred_at)` serves it from the owner's own rows instead of the last hour of
    // every owner's events. The usage report counts one owner's jobs by `created_at` and deliveries
    // by `updated_at` over up to 31 days: `(owner, created_at)` and `(owner, updated_at)` range-scan
    // them, where the existing `(owner, status, created_at)` and `(subscription_id, status)` indexes
    // would walk every job or delivery the owner keeps. The jobs index also carries `status`, which
    // the count groups by, so it covers that read and the planner prefers it. Idempotent.
    statements: [
      'CREATE INDEX IF NOT EXISTS event_outbox_owner_type_at ON event_outbox (owner, type, occurred_at)',
      'CREATE INDEX IF NOT EXISTS jobs_owner_created_at ON jobs (owner, created_at, status)',
      'CREATE INDEX IF NOT EXISTS event_deliveries_owner_updated_at ON event_deliveries (owner, updated_at)',
    ],
  },
  {
    id: '0025_diagnostic_shares',
    // Read-only diagnostics shares: one row per share, owned by the person who created it, pointing
    // at the frozen, sanitized snapshot it grants (an artifact of that owner), with the window,
    // filters and record count it holds, an expiry and a revocation time. One row per named
    // recipient carries how often that recipient read it. Rows are written only by the owner's
    // create and revoke requests and a recipient's read (never on the scheduled path); ended shares
    // are pruned by the owner's next creation. `(owner, created_at)` serves the owner's list and the
    // active-share cap; `(recipient, created_at)` serves the list of shares named for a recipient.
    // Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS diagnostic_shares (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        source TEXT NOT NULL,
        window_since INTEGER NOT NULL,
        window_until INTEGER NOT NULL,
        filters TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        partial_reasons TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS diagnostic_shares_owner_created ON diagnostic_shares (owner, created_at)',
      `CREATE TABLE IF NOT EXISTS diagnostic_share_recipients (
        share_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        owner TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        PRIMARY KEY (share_id, recipient)
      )`,
      'CREATE INDEX IF NOT EXISTS diagnostic_share_recipients_recipient ON diagnostic_share_recipients (recipient, created_at)',
    ],
  },
  {
    id: '0026_decision_configs',
    // Per-owner Decision Layer preferences: one row per owner, absent while the defaults apply. The
    // config is validated JSON (preferences only, never security policy); `revision` serves the
    // optimistic concurrency check of a write and `change_id` names the write that produced the
    // row, so its durable audit record commits only when that write applied. Written only by the
    // owner's management change, read by routing, never on the scheduled path. Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS decision_configs (
        owner TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0027_operator_view_indexes',
    // The operator overview counts pending approvals and failed jobs across every owner; without
    // these each read would scan both tables. Read only by named operators, never on the scheduled
    // path. Idempotent.
    statements: [
      'CREATE INDEX IF NOT EXISTS approvals_status_expires_at ON approvals (status, expires_at)',
      'CREATE INDEX IF NOT EXISTS jobs_status_updated_at ON jobs (status, updated_at)',
    ],
  },
  {
    id: '0028_decision_providers',
    // Per-owner bring-your-own-key rerank providers for the Decision Layer: one row per owner,
    // absent until the owner configures one. `config` holds the non-secret targets and limits;
    // the provider keys are sealed with the data keyring (`key_id`, `iv`, `ciphertext`) and bound
    // to the owner. `revision` and `change_id` serve the optimistic concurrency check and the
    // durable audit guard, as for `decision_configs`. `last_failure` and `last_failure_at` keep the
    // coarse reason code and minute of the last failed rerank for the status view (never provider
    // error text), cleared by each management change. Written by the owner's management change
    // and, for the key re-seal after a keyring rotation and the failure status, by routing; never
    // on the scheduled path. Idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS decision_providers (
        owner TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        last_failure TEXT,
        last_failure_at INTEGER
      )`,
    ],
  },
  {
    id: '0029_subscriptions',
    // Subscription quota storage (ADR 0027): provider accounts, the device or gateway bindings that
    // report them, their pools (account, workspace and group), the latest window sample each binding
    // reported per pool, and the client grants a later slice enforces. Every row is keyed by owner
    // and every id is random and gateway-assigned; `identity_key` is a reporter-derived keyed digest,
    // never a provider account id, email or path. A binding's `generation` grows on every link,
    // relink and unlink, so a late write from before the change is refused; `last_write` names the
    // snapshot write that last applied, which guards the rest of that write's batch. Written only by
    // owner-initiated changes and snapshot submissions behind `SUBSCRIPTIONS_ENABLED`, never on the
    // scheduled path. Additive and idempotent: an older build ignores these tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_accounts (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        provider TEXT NOT NULL,
        identity_key TEXT,
        alias TEXT,
        plan TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS subscription_accounts_identity
        ON subscription_accounts (owner, provider, identity_key) WHERE identity_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS subscription_bindings (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        integration TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        identity_key TEXT,
        account_id TEXT,
        status TEXT NOT NULL,
        generation INTEGER NOT NULL,
        last_status TEXT,
        last_observed_at INTEGER,
        last_received_at INTEGER,
        plan_observed_at INTEGER,
        last_write TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, device_id, provider)
      )`,
      'CREATE INDEX IF NOT EXISTS subscription_bindings_account ON subscription_bindings (owner, account_id)',
      `CREATE TABLE IF NOT EXISTS subscription_pools (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        quota_group TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, account_id, workspace, quota_group)
      )`,
      `CREATE TABLE IF NOT EXISTS subscription_window_samples (
        owner TEXT NOT NULL,
        pool_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        duration_seconds INTEGER NOT NULL,
        used_percent REAL,
        remaining_percent REAL,
        reset_at INTEGER,
        status TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        integration TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (owner, pool_id, binding_id, kind, duration_seconds)
      )`,
      `CREATE INDEX IF NOT EXISTS subscription_window_samples_binding
        ON subscription_window_samples (owner, binding_id)`,
      `CREATE TABLE IF NOT EXISTS subscription_grants (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        access TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS subscription_grants_active
        ON subscription_grants (owner, account_id, client_id, access) WHERE revoked_at IS NULL`,
      'CREATE INDEX IF NOT EXISTS subscription_grants_client ON subscription_grants (owner, client_id)',
    ],
  },
  {
    id: '0030_upstream_app_views',
    // The allowlisted MCP Apps view link of an upstream tool (`{resourceUri?, visibility?}` JSON),
    // written by the catalog refresh only while MCP_APPS_FEDERATION_ENABLED is on and the owner
    // opted the connection in (`apps_federation`, default off) (ADR 0026), and NULL otherwise, with
    // the fingerprint the tool has without it (`ui_base_fingerprint`, so the console can say a hold
    // comes only from the link). The link joins the tool's fingerprint, whose trigger already bumps
    // the tools revision, so no trigger changes. Read with the tool's or connection's row; never on
    // the scheduled path. Idempotent: each column is added only when missing.
    statements: [],
    columns: [
      { table: 'catalog_tools', column: 'ui_view', definition: 'TEXT' },
      { table: 'catalog_tools', column: 'ui_base_fingerprint', definition: 'TEXT' },
      { table: 'upstream_connections', column: 'apps_federation', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    id: '0031_subscription_intents',
    // Single-use, expiring consent intents for subscription grants (ADR 0027 addendum). A client
    // asks for access; the owner approves or denies it once, from a trusted surface, before
    // `expires_at`. The intent is bound to the owner, the requesting client and session, and
    // optionally a device and a redirect target; `decision_token` names the decision that consumed
    // it and guards the grants that decision writes in the same batch. Keyed by owner, written only
    // behind `SUBSCRIPTIONS_ENABLED` and never on the scheduled path (expired intents of an owner
    // are deleted when that owner asks for a new one). Grants gain the session they were approved
    // for (`session_id`, the token's grant id, `''` for a token naming none), and their uniqueness
    // index moves to include it, so a session revoked at the authorization server never regains
    // access by signing in again. Rows written before keep `''`, so an older build that inserts
    // without the column is deduplicated exactly as before. Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_intents (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        session_id TEXT,
        provider TEXT NOT NULL,
        account_id TEXT,
        access TEXT NOT NULL,
        device_id TEXT,
        redirect_uri TEXT,
        status TEXT NOT NULL,
        decision_token TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      'CREATE INDEX IF NOT EXISTS subscription_intents_expiry ON subscription_intents (owner, expires_at)',
    ],
    columns: [{ table: 'subscription_grants', column: 'session_id', definition: "TEXT NOT NULL DEFAULT ''" }],
    after: [
      'DROP INDEX IF EXISTS subscription_grants_active',
      `CREATE UNIQUE INDEX IF NOT EXISTS subscription_grants_session_active
        ON subscription_grants (owner, account_id, client_id, session_id, access) WHERE revoked_at IS NULL`,
    ],
  },
  {
    id: '0032_subscription_devices',
    // Device pairing and bounded refresh for subscription quota (ADR 0027, #76). A device grant is a
    // person-approved, write-only permission for one signed-in device session (owner, client and
    // session, the token's grant id or `''`) to submit snapshots for one binding: `pending` until the
    // owner decides it from a trusted surface before `expires_at`, then `active`, `denied` or
    // `revoked`; `decision_token` names the decision that activated it and guards its audit record,
    // `last_submit_at` paces submissions and `last_seen_at` tells refresh whether the device polls.
    // A refresh request is one row per account: the open request devices pull (outbound only, the
    // gateway never connects to a device), with its expiry, the consecutive requests no device
    // answered (`misses`) and when the next may be made. Keyed by owner, written only behind
    // `SUBSCRIPTIONS_ENABLED` and never on the scheduled path. Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_device_grants (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        device_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        integration TEXT NOT NULL,
        identity_key TEXT,
        binding_id TEXT,
        status TEXT NOT NULL,
        decision_token TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        revoked_at INTEGER,
        last_seen_at INTEGER,
        last_submit_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE INDEX IF NOT EXISTS subscription_device_grants_binding
        ON subscription_device_grants (owner, binding_id) WHERE binding_id IS NOT NULL`,
      'CREATE INDEX IF NOT EXISTS subscription_device_grants_status ON subscription_device_grants (owner, status, expires_at)',
      `CREATE TABLE IF NOT EXISTS subscription_refresh_requests (
        owner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        id TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        misses INTEGER NOT NULL DEFAULT 0,
        next_allowed_at INTEGER NOT NULL,
        PRIMARY KEY (owner, account_id)
      )`,
    ],
  },
  {
    id: '0033_subscription_identity_salts',
    // One identity salt per owner (ADR 0027, #124): 256 random bits, base64url, that the owner's
    // device collectors key their `accountKey` digest with, so every device of one owner derives the
    // same key for one provider account. Written once, on the owner's first request, by an
    // insert-if-absent, so concurrent first calls agree; `id` names the row in its audit record,
    // which never carries the salt. Keyed by owner, written only behind `SUBSCRIPTIONS_ENABLED` and
    // never on the scheduled path. Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_identity_salts (
        owner TEXT NOT NULL PRIMARY KEY,
        id TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0034_subscription_history',
    // Opt-in quota history, quota alerts and owner-entered subscription cost (ADR 0027, #80). One
    // settings row per owner (absent means history and alerts off); history samples keep only the
    // allowlisted window fields of a stored snapshot, per pool window, in 15-minute buckets and per
    // reset period, never a binding, device, integration, identity digest or exact observation time;
    // alerts are one row per condition fingerprint (open or resolved, with recovery); costs are what
    // the owner says they pay, kept apart from provider-reported figures. Keyed by owner, written only
    // behind `SUBSCRIPTIONS_ENABLED`, on snapshot submission and owner calls, never on the scheduled
    // path; retention is pruned on those writes, and alert reads evaluate at most once a minute per
    // owner (`alerts_evaluated_at`). Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_history_settings (
        owner TEXT NOT NULL PRIMARY KEY,
        id TEXT NOT NULL,
        history_enabled INTEGER NOT NULL DEFAULT 0,
        alerts_enabled INTEGER NOT NULL DEFAULT 0,
        retention_days INTEGER NOT NULL,
        low_quota_percent INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        alerts_evaluated_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS subscription_history_samples (
        owner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        quota_group TEXT NOT NULL,
        kind TEXT NOT NULL,
        duration_seconds INTEGER NOT NULL,
        period_reset_at INTEGER NOT NULL,
        bucket_at INTEGER NOT NULL,
        used_percent REAL,
        remaining_percent REAL,
        status TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        PRIMARY KEY (owner, account_id, workspace, quota_group, kind, duration_seconds, bucket_at, period_reset_at)
      )`,
      `CREATE INDEX IF NOT EXISTS subscription_history_samples_bucket
        ON subscription_history_samples (owner, bucket_at)`,
      `CREATE INDEX IF NOT EXISTS subscription_history_samples_account
        ON subscription_history_samples (owner, account_id, bucket_at)`,
      `CREATE TABLE IF NOT EXISTS subscription_alerts (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        rule TEXT NOT NULL,
        severity TEXT NOT NULL,
        account_id TEXT,
        binding_id TEXT,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolution TEXT,
        reopen_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, fingerprint)
      )`,
      'CREATE INDEX IF NOT EXISTS subscription_alerts_status ON subscription_alerts (owner, status, last_seen_at)',
      `CREATE TABLE IF NOT EXISTS subscription_costs (
        owner TEXT NOT NULL,
        account_id TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL,
        period TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, account_id)
      )`,
    ],
  },
  {
    id: '0035_subscription_gateway_credentials',
    // Gateway-managed provider credentials for subscription quota (ADR 0029, #79): the owner's
    // OpenCode Go API key, sealed with the data keyring (`key_id`, `iv`, `ciphertext`, AES-256-GCM
    // bound to the owner and the row id) and never stored in the clear. `account_id` is the account
    // the key was stored for, unique per owner, so the source stays listed (and counted) for that
    // account even after its binding is unlinked. Each row owns one binding
    // (`binding_id`, source kind `gateway`) that its readings are recorded under. `state` is
    // `active`, or `deleting` once the owner deleted it: the sealed key is wiped in the same
    // statement, and a retry finishes the binding cleanup and removes the row. `last_refresh_at`
    // paces owner-triggered reads. Keyed by owner, written only behind `SUBSCRIPTIONS_ENABLED` (and
    // created only with `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`) and never on the scheduled path.
    // Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_gateway_credentials (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        provider TEXT NOT NULL,
        account_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        state TEXT NOT NULL,
        key_id TEXT,
        iv TEXT,
        ciphertext TEXT,
        last_refresh_at INTEGER,
        last_result TEXT,
        created_at INTEGER NOT NULL,
        rotated_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS subscription_gateway_credentials_binding
        ON subscription_gateway_credentials (owner, binding_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS subscription_gateway_credentials_account
        ON subscription_gateway_credentials (owner, account_id)`,
    ],
  },
  {
    id: '0036_subscription_scheduling',
    // Advisory scheduling over subscription quota (ADR 0028). A scheduling policy is one row per
    // owner: whether the owner opted in to scheduling recommendations at all and the accounts they
    // keep out of them (a JSON array of opaque account ids, at most 100), written only from the
    // trusted decision surface. A device execution grant is the owner's separate permission for one
    // client and session (the token's grant id, `''` for none) to dispatch work to one binding of
    // one account, valid only while that binding stays linked to the account at the generation it
    // had when granted, until `expires_at`, and never inferred from a read, refresh or diagnose
    // grant. Execution itself is not enabled: these rows feed the dry-run answer and the dispatch
    // recheck. Keyed by owner, written only behind `SUBSCRIPTION_SCHEDULING_ENABLED` and never on the
    // scheduled path. Additive and idempotent: an older build ignores both tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_scheduling_policies (
        owner TEXT NOT NULL PRIMARY KEY,
        opted_in INTEGER NOT NULL,
        excluded_accounts TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS subscription_execution_grants (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        binding_generation INTEGER NOT NULL,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE INDEX IF NOT EXISTS subscription_execution_grants_client
        ON subscription_execution_grants (owner, client_id, session_id) WHERE revoked_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS subscription_execution_grants_account
        ON subscription_execution_grants (owner, account_id) WHERE revoked_at IS NULL`,
    ],
  },
  {
    id: '0038_gateway_workflows',
    // Saved gateway workflows (ADR 0030), written only behind `GATEWAY_WORKFLOWS_ENABLED`. A workflow
    // is the owner's definition (inputs schema and steps naming connections and catalogued tools, as
    // JSON that was refused at save time when a literal looked like a credential), unique by name per
    // owner, with a revision every replacement raises. A run records the definition revision it
    // used, its status, when a runtime last started or resumed executing it (`claimed_at`, which the
    // scheduled purge reads to find runs a stopped runtime abandoned) and, while it waits on an
    // approval, its sealed resume state (the inputs and the step outputs later steps reference,
    // sealed with the data keyring under the owner and the run id) with its expiry; it is cleared
    // when the run leaves `blocked`. A run step records only
    // redacted facts: status, error code, duration, attempts, the tool fingerprint, the argument
    // digest, the invocation id that correlates the audit rows and an approval id; never argument or
    // result values. Runs and steps are purged after their retention and with their workflow.
    // Additive and idempotent: an older build ignores the tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS gateway_workflows (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        definition TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS gateway_workflows_name ON gateway_workflows (owner, name)`,
      `CREATE TABLE IF NOT EXISTS gateway_workflow_runs (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        workflow_revision INTEGER NOT NULL,
        client_id TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        failed_step TEXT,
        outcome_unknown INTEGER NOT NULL DEFAULT 0,
        blocked_entry INTEGER,
        resume_state TEXT,
        resume_expires_at INTEGER,
        started_at INTEGER NOT NULL,
        claimed_at INTEGER NOT NULL,
        finished_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE INDEX IF NOT EXISTS gateway_workflow_runs_workflow
        ON gateway_workflow_runs (owner, workflow_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_workflow_runs_started ON gateway_workflow_runs (started_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_workflow_runs_claimed
        ON gateway_workflow_runs (claimed_at) WHERE status = 'running'`,
      `CREATE INDEX IF NOT EXISTS gateway_workflow_runs_resume
        ON gateway_workflow_runs (resume_expires_at) WHERE status = 'blocked'`,
      `CREATE TABLE IF NOT EXISTS gateway_workflow_run_steps (
        owner TEXT NOT NULL,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        outcome_unknown INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        fingerprint TEXT,
        args_digest TEXT,
        invocation_id TEXT,
        approval_id TEXT,
        finished_at INTEGER NOT NULL,
        PRIMARY KEY (owner, run_id, step_id)
      )`,
    ],
  },
  {
    id: '0039_gateway_response_cache',
    // Opt-in response caching of reviewed read-only tools (ADR 0032), written only behind
    // `GATEWAY_RESPONSE_CACHE_ENABLED`.
    // A rule is the owner's review of one catalogued tool: the fingerprint it was reviewed at (a
    // changed definition disables it) and a TTL of at most an hour. An entry holds one successful
    // result sealed with the data keyring under the owner and the connection, keyed by the SHA-256
    // of the partition tuple (never a secret or argument value), with the connection, tool and
    // fingerprint it belongs to for scoped purges, its size and the upstream latency it stood for.
    // A mark is a purge generation per owner and connection (`*` for the whole owner): an entry is
    // stored only while the generation its read started under is unchanged, so a write or purge
    // racing a read can never leave a result from before it. Stats are per-owner counters, never
    // payloads. Additive and idempotent: an older build ignores the tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS gateway_cache_rules (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        ttl_seconds INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, tool_name)
      )`,
      `CREATE TABLE IF NOT EXISTS gateway_response_cache (
        owner TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        sealed TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        upstream_ms INTEGER NOT NULL,
        stored_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, cache_key)
      )`,
      `CREATE INDEX IF NOT EXISTS gateway_response_cache_connection
        ON gateway_response_cache (owner, connection_id, tool_name)`,
      `CREATE INDEX IF NOT EXISTS gateway_response_cache_stored ON gateway_response_cache (owner, stored_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_response_cache_expires ON gateway_response_cache (expires_at)`,
      `CREATE TABLE IF NOT EXISTS gateway_cache_marks (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id)
      )`,
      `CREATE TABLE IF NOT EXISTS gateway_cache_stats (
        owner TEXT PRIMARY KEY,
        hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        stores INTEGER NOT NULL DEFAULT 0,
        bypasses INTEGER NOT NULL DEFAULT 0,
        hit_ms INTEGER NOT NULL DEFAULT 0,
        upstream_ms INTEGER NOT NULL DEFAULT 0,
        upstream_ms_saved INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0040_gateway_cache_write_marks',
    // Writes in flight per owner and connection for the response cache (ADR 0032): a call of a tool
    // that is not `read` raises `writes` and pushes `writes_until` past its own deadline before it
    // goes upstream, and lowers `writes` once it ended. A read planned while a write is in flight
    // never stores its result, so a failed purge after the write cannot leave a pre-write result
    // behind; a write that never lowered the count stops holding reads back at `writes_until`.
    statements: [],
    columns: [
      { table: 'gateway_cache_marks', column: 'writes', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'gateway_cache_marks', column: 'writes_until', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    id: '0041_api_vault_rest',
    // REST APIs as gateway connections (ADR 0033), written only behind `API_VAULT_ENABLED`. A
    // connection's `kind` says how its catalog is built and its calls are sent: `mcp` (every existing
    // row) lists tools upstream, `rest` builds them from its stored operations and sends one HTTP
    // request per call. An operation is one endpoint (method, path template, parameter schemas,
    // declared risk); an environment is a base URL with non-secret variables bound to a secret
    // reference (today the connection's own sealed credential; the column leaves room for one per
    // environment). At most one environment per connection is active, kept by the partial unique
    // index even when two changes race. Every row carries its owner, and every query filters on it.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_operations (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        definition TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, name)
      )`,
      `CREATE TABLE IF NOT EXISTS api_environments (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        variables TEXT NOT NULL,
        credential_query TEXT,
        secret_ref TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner, connection_id, name)
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS api_environments_active
        ON api_environments (owner, connection_id) WHERE active = 1`,
    ],
    columns: [{ table: 'upstream_connections', column: 'kind', definition: "TEXT NOT NULL DEFAULT 'mcp'" }],
  },
  {
    id: '0042_api_vault_environments',
    // Personal REST collections (ADR 0034). An environment may hold its own sealed credential (the
    // three `credential_*` columns, sealed under the owner, connection and environment), which its
    // `secret_ref` then names (`environment:<id>`); an emptied slot keeps that reference, so the
    // environment sends nothing until a new credential is set. `invoke_policy` binds a call policy
    // to the environment (`inherit`, `approve` or `deny`). An operation's tags are copied into
    // `tags` as `,a,b,` so a tag filter finds whole tags without parsing every definition; rows
    // written before this migration are filled from their definitions.
    statements: [],
    columns: [
      { table: 'api_environments', column: 'credential_key_id', definition: 'TEXT' },
      { table: 'api_environments', column: 'credential_iv', definition: 'TEXT' },
      { table: 'api_environments', column: 'credential_ciphertext', definition: 'TEXT' },
      { table: 'api_environments', column: 'invoke_policy', definition: "TEXT NOT NULL DEFAULT 'inherit'" },
      { table: 'api_operations', column: 'tags', definition: "TEXT NOT NULL DEFAULT ''" },
    ],
    after: [
      `UPDATE api_operations SET tags = COALESCE(
         (SELECT ',' || group_concat(value, ',') || ',' FROM json_each(api_operations.definition, '$.tags')), '')
       WHERE tags = '' AND json_valid(definition)`,
    ],
  },
  {
    id: '0043_api_vault_edit_attribution',
    // Who last changed what a REST operation sends (ADR 0033, "Rights"): the subject and OAuth
    // client of the edit of the operation itself, or of its connection's environments or credential.
    // An approval of the operation's fingerprint from that same client is refused, so one token
    // cannot both define and approve a request. Rows written before it carry no editor.
    //
    // Deleting a connection row also deletes its operations and environments, whoever deletes it:
    // the connection route deletes them explicitly too, but the purge of an idle service tenant
    // deletes `upstream_connections` by owner, and listing two more tables there would push its
    // fixed statement count past the Workers Free run budget. As a trigger it costs no query.
    statements: [
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_connection AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_operations WHERE owner = OLD.owner AND connection_id = OLD.id;
          DELETE FROM api_environments WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
    ],
    columns: [
      { table: 'api_operations', column: 'edited_by_subject', definition: 'TEXT' },
      { table: 'api_operations', column: 'edited_by_client', definition: 'TEXT' },
    ],
  },
  {
    id: '0044_api_vault_environment_auth',
    // Upstream refusal of a non-active environment's credential (ADR 0034): `auth_required` after a
    // 401 on a call selected into that environment, cleared by a later answer at the same revision
    // or by setting its credential. The connection's own status keeps speaking for the active
    // environment only, so a call in another environment never changes it.
    statements: [],
    columns: [{ table: 'api_environments', column: 'auth_status', definition: 'TEXT' }],
  },
  {
    id: '0045_api_vault_versions',
    // Immutable versions of a REST collection (ADR 0035): a JSON snapshot of its operation
    // definitions and the non-secret fields of its environments, written by every change in the
    // change's own batch, numbered per connection and pruned to the newest fifty. Never a
    // credential. A trigger deletes a connection's versions with it, like its definitions (0043).
    statements: [
      `CREATE TABLE IF NOT EXISTS api_collection_versions (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_by_subject TEXT,
        created_by_client TEXT,
        reason TEXT NOT NULL,
        PRIMARY KEY (owner, connection_id, version)
      )`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_versions AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_collection_versions WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
    ],
  },
  {
    id: '0045_kit_skill_syncs',
    // Paid AgentKit kit skills synced per owner (`KIT_SKILLS_ENABLED`). A sync row records the kit
    // release an owner's entitlement lease named and when it was last confirmed; entry rows hold
    // the verified manifest and the derived skill entry of each bound release, per owner, never
    // shared between owners and never file bytes (those are read under a lease on every read).
    // Issued lease ids map a revocation-list entry back to the owner whose sync it must drop; revoked
    // lease ids, kept until they expire, stop every isolate from presenting a lease it still holds.
    // The revocation cursor is one row. Additive and idempotent: an older build ignores these tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS kit_skill_syncs (
        owner TEXT NOT NULL,
        kit_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        version TEXT NOT NULL,
        kit_digest TEXT NOT NULL,
        synced_at INTEGER NOT NULL,
        PRIMARY KEY (owner, kit_id)
      )`,
      `CREATE TABLE IF NOT EXISTS kit_skill_entries (
        owner TEXT NOT NULL,
        identity TEXT NOT NULL,
        kit_id TEXT NOT NULL,
        version TEXT NOT NULL,
        release_digest TEXT NOT NULL,
        manifest TEXT NOT NULL,
        entry TEXT NOT NULL,
        PRIMARY KEY (owner, identity)
      )`,
      `CREATE INDEX IF NOT EXISTS kit_skill_entries_kit ON kit_skill_entries (owner, kit_id)`,
      `CREATE TABLE IF NOT EXISTS kit_skill_leases (
        lease_id TEXT NOT NULL PRIMARY KEY,
        owner TEXT NOT NULL,
        kit_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS kit_skill_leases_expiry ON kit_skill_leases (expires_at)`,
      `CREATE TABLE IF NOT EXISTS kit_revoked_leases (
        lease_id TEXT NOT NULL PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS kit_lease_revocation_cursor (
        id INTEGER NOT NULL PRIMARY KEY,
        cursor TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0046_api_vault_history',
    // Policy and history of REST collections (ADR 0036).
    //
    // Policy: an `environment` level joins the policy lattice (`target` is `<connectionId>/<envId>`),
    // and `origin` marks rows the gateway wrote rather than a person: `import` (the Ask default of an
    // imported operation, outside the per-owner policy cap and removed with its operation) and
    // `environment_binding` (the call policy binding of an environment, moved here from
    // `api_environments.invoke_policy`, which is reset to `inherit` and no longer read). Policy rows
    // of an environment go with it, whoever deletes it.
    //
    // History: one metadata row per REST call (`api_call_history`), kept for the configured history
    // retention and purged by the scheduled maintenance through `api_call_history_at`. `payload` is
    // the sealed, redacted request and response of a call in a collection whose owner opted in
    // (`api_history_settings`); a deleted collection's settings go, and its rows lose their payloads.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_call_history (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        at INTEGER NOT NULL,
        connection_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        environment_id TEXT,
        environment TEXT,
        fingerprint TEXT,
        args_digest TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        error_code TEXT,
        status INTEGER,
        duration_ms INTEGER,
        bytes INTEGER,
        pages INTEGER,
        outcome_unknown INTEGER NOT NULL DEFAULT 0,
        invocation_id TEXT,
        trace_id TEXT,
        agent_id TEXT,
        session_id TEXT,
        principal_kind TEXT,
        actor_chain TEXT,
        caller TEXT NOT NULL,
        approval_id TEXT,
        replay_of TEXT,
        payload TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS api_call_history_owner_at ON api_call_history (owner, at DESC, id DESC)',
      'CREATE INDEX IF NOT EXISTS api_call_history_at ON api_call_history (at)',
      'CREATE INDEX IF NOT EXISTS api_call_history_trace ON api_call_history (owner, trace_id)',
      `CREATE TABLE IF NOT EXISTS api_history_settings (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        payloads INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id)
      )`,
      'CREATE INDEX IF NOT EXISTS policies_owner_target ON policies (owner, level, target)',
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_environment_policies AFTER DELETE ON api_environments
        BEGIN
          DELETE FROM policies WHERE owner = OLD.owner AND level = 'environment'
            AND target = OLD.connection_id || '/' || OLD.id;
        END`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_history_settings AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_history_settings WHERE owner = OLD.owner AND connection_id = OLD.id;
          UPDATE api_call_history SET payload = NULL
            WHERE owner = OLD.owner AND connection_id = OLD.id AND payload IS NOT NULL;
        END`,
    ],
    columns: [{ table: 'policies', column: 'origin', definition: 'TEXT' }],
    after: [
      // An imported operation's Ask default goes with the operation; a person's rule on it stays.
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_import_policy AFTER DELETE ON api_operations
        BEGIN
          DELETE FROM policies WHERE owner = OLD.owner AND level = 'tool'
            AND target = OLD.connection_id || '/' || OLD.name AND origin = 'import';
        END`,
      // The environment call policy binding becomes an environment policy row. Any stored value but
      // `inherit` and `approve` already read as `deny` (fail closed), and still does.
      `INSERT INTO policies (id, owner, level, target, action, effect, created_at, origin)
         SELECT 'apienv-' || e.id, e.owner, 'environment', e.connection_id || '/' || e.id, 'invoke',
           CASE e.invoke_policy WHEN 'approve' THEN 'approve' ELSE 'deny' END, e.updated_at, 'environment_binding'
         FROM api_environments e
         WHERE e.invoke_policy IS NOT NULL AND e.invoke_policy <> 'inherit'
           AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.id = 'apienv-' || e.id)`,
      `UPDATE api_environments SET invoke_policy = 'inherit' WHERE invoke_policy IS NULL OR invoke_policy <> 'inherit'`,
    ],
  },
  {
    id: '0047_api_vault_drafts',
    // Agent-authored drafts of REST collections (ADR 0037): a reviewable, secret-free draft an agent
    // built from documentation it read, kept for a day so a person can review it, the agent can test
    // one operation under a human approval and propose saving it. `client_id` is the OAuth client
    // that drafted it: a different client must save it, and the saved operations are recorded as
    // edited by it, so it can never approve them. Expired rows are swept by later inserts.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_vault_drafts (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS api_vault_drafts_owner ON api_vault_drafts (owner, expires_at)',
      'CREATE INDEX IF NOT EXISTS api_vault_drafts_expiry ON api_vault_drafts (expires_at)',
    ],
  },
  {
    id: '0049_api_vault_sharing',
    // Workspace sharing of REST collections (ADR 0039). A workspace is owner-created; its members
    // are token subjects, each with a set of rights (`roles`, stored as `,caller,approver,`). A share
    // puts one connection's definitions into one workspace, never its credential: a member binds
    // their own credential per environment (`api_share_credentials`, sealed under the member), and
    // only the connection's owner can delegate their own credential, with an expiry
    // (`api_share_delegations`). A connection deleted takes its shares, member credentials and
    // delegations with it. Calls of a share record the workspace and the calling subject in the
    // owner's history, and a workspace approval records the subject that decided it, so removing an
    // approver voids what they approved and nobody has consumed yet.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_workspaces (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        max_approval_ttl_ms INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS api_workspaces_owner ON api_workspaces (owner)',
      `CREATE TABLE IF NOT EXISTS api_workspace_members (
        workspace_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        roles TEXT NOT NULL,
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, subject)
      )`,
      'CREATE INDEX IF NOT EXISTS api_workspace_members_subject ON api_workspace_members (subject)',
      `CREATE TABLE IF NOT EXISTS api_workspace_shares (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        operations TEXT,
        pinned TEXT,
        limits TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (workspace_id, name),
        UNIQUE (workspace_id, connection_id)
      )`,
      'CREATE INDEX IF NOT EXISTS api_workspace_shares_connection ON api_workspace_shares (connection_id)',
      `CREATE TABLE IF NOT EXISTS api_share_credentials (
        share_id TEXT NOT NULL,
        member TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (share_id, member, environment_id)
      )`,
      `CREATE TABLE IF NOT EXISTS api_share_delegations (
        id TEXT PRIMARY KEY,
        share_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        member TEXT,
        operations TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        created_by_client TEXT NOT NULL,
        revoked_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS api_share_delegations_share ON api_share_delegations (share_id, environment_id)',
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_shares AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_share_credentials WHERE share_id IN
            (SELECT id FROM api_workspace_shares WHERE owner = OLD.owner AND connection_id = OLD.id);
          DELETE FROM api_share_delegations WHERE share_id IN
            (SELECT id FROM api_workspace_shares WHERE owner = OLD.owner AND connection_id = OLD.id);
          DELETE FROM api_workspace_shares WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
    ],
    columns: [
      { table: 'api_call_history', column: 'workspace_id', definition: 'TEXT' },
      { table: 'api_call_history', column: 'caller_subject', definition: 'TEXT' },
      { table: 'approvals', column: 'decided_by_subject', definition: 'TEXT' },
    ],
  },
  {
    id: '0050_api_workspace_retired_slugs',
    // A deleted workspace's slug stays reserved to the owner who deleted it (ADR 0039): agents hold
    // shared server names `S_<slug>_<share>`, so a slug must never come back under another owner and
    // silently point a cached name at someone else's API. The owner may create it again.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_workspace_retired_slugs (
        slug TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        retired_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0051_api_vault_device_route',
    // The device route of REST connections (ADR 0041). A device is one machine of its owner with one
    // Ed25519 key at a time (`key_id` is the SHA-256 of `public_key`): `pending` until the owner
    // approves it from another client before `expires_at`, then `active` until `revoked`; a rotation
    // replaces the key in place. A route row sends a connection through one device (no row: the
    // cloud), with the secret scope, the shared vault and workspace of an organization route, and per
    // environment the AK Vault reference and its placement (`environments`, JSON), never a value. A
    // job is one signed grant the device pulls: `pending` until claimed by `claim_by`, then
    // `claimed`, `started` once the device confirms it is sending, `done` with the device's result,
    // or ended (`expired`, `refused`, `lost`) with `reason`. A nonce row remembers one device proof
    // until it could no longer verify. Keyed by owner; additive and idempotent. Deleting a connection
    // removes its route and ends its queued jobs (as a trigger, it costs no query).
    statements: [
      `CREATE TABLE IF NOT EXISTS api_devices (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        key_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        enroll_client TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        revoked_at INTEGER,
        rotated_at INTEGER,
        last_seen_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE TABLE IF NOT EXISTS api_connection_routes (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        device_id TEXT NOT NULL,
        secret_scope TEXT NOT NULL,
        workspace_id TEXT,
        vault_id TEXT,
        environments TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id)
      )`,
      'CREATE INDEX IF NOT EXISTS api_connection_routes_device ON api_connection_routes (owner, device_id)',
      `CREATE TABLE IF NOT EXISTS api_device_jobs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        device_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        key_id TEXT NOT NULL,
        grant_token TEXT NOT NULL,
        body TEXT,
        status TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        claim_by INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        claimed_at INTEGER,
        started_at INTEGER,
        finished_at INTEGER,
        result TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS api_device_jobs_queue ON api_device_jobs (owner, device_id, status, created_at)',
      `CREATE TABLE IF NOT EXISTS api_device_nonces (
        owner TEXT NOT NULL,
        device_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, device_id, nonce)
      )`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_device_route AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_connection_routes WHERE owner = OLD.owner AND connection_id = OLD.id;
          UPDATE api_device_jobs SET status = 'expired', reason = 'connection_deleted'
            WHERE owner = OLD.owner AND connection_id = OLD.id AND status IN ('pending', 'claimed');
        END`,
    ],
  },
  {
    id: '0052_api_functions',
    // Reusable functions (ADR 0043). A function is an owner's name over immutable versions; a
    // version holds the source, the input and output schemas, the declared tools and run limits,
    // its `digest` over all of them, and `major` (versions of one major stay compatible). A version
    // is `proposed` until a person approves it from a client other than its author's, then
    // `approved`, or `rejected`, or `withdrawn` by a rollback. `origin` is `agent` for a version
    // proposed over MCP by an invoking token. `next_version` numbers versions, never reused. Keyed
    // by owner; additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS gateway_functions (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        next_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS gateway_functions_name ON gateway_functions (owner, name)',
      `CREATE TABLE IF NOT EXISTS gateway_function_versions (
        owner TEXT NOT NULL,
        function_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        major INTEGER NOT NULL,
        status TEXT NOT NULL,
        origin TEXT NOT NULL,
        language TEXT NOT NULL,
        source TEXT NOT NULL,
        digest TEXT NOT NULL,
        description TEXT NOT NULL,
        input_schema TEXT NOT NULL,
        output_schema TEXT NOT NULL,
        tools TEXT NOT NULL,
        timeout_ms INTEGER NOT NULL,
        max_tool_calls INTEGER NOT NULL,
        restored_from INTEGER,
        author_subject TEXT NOT NULL,
        author_client TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_subject TEXT,
        decided_client TEXT,
        PRIMARY KEY (owner, function_id, version)
      )`,
      'CREATE INDEX IF NOT EXISTS gateway_function_versions_status ON gateway_function_versions (owner, function_id, status, major, version)',
      'CREATE INDEX IF NOT EXISTS gateway_function_versions_pending ON gateway_function_versions (owner, status, origin)',
    ],
  },
  {
    id: '0053_api_vault_device_poll',
    // The device route's poll lease (ADR 0041 §6): one in-flight poll per device. A poll is accepted
    // by one compare-and-set on its device row that moves `poll_until` (the lease) and `poll_ts` (the
    // newest poll proof's time, so a poll proof never replays) and refreshes `last_seen_at`; an idle
    // poll writes that one row and nothing else. Additive and idempotent.
    statements: [],
    columns: [
      { table: 'api_devices', column: 'poll_until', definition: 'INTEGER' },
      { table: 'api_devices', column: 'poll_ts', definition: 'INTEGER' },
    ],
  },
  {
    id: '0054_api_vault_protocols',
    // API Vault protocol adapters (ADR 0044). `api_protocol_sessions` holds what a protocol
    // credential obtained at send time (an OAuth access token, a login session, a cookie jar), sealed
    // under the owner and connection, one row per environment, holder (`owner` or `member:<subject>`)
    // and kind, keyed to the credential's session id (`sid`) so a replaced credential never reuses
    // it; `failures` and `retry_after` bound repeated logins. `api_webhook_receivers` are inbound
    // webhook receivers of a collection: an unguessable public id, a non-secret verification config
    // and the sealed signing secret. `api_webhook_deliveries` keeps each verified delivery once (its
    // delivery id is the key, so a duplicate is suppressed by the insert), its payload sealed until
    // `expires_at`. Additive and idempotent.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_protocol_sessions (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        holder TEXT NOT NULL,
        kind TEXT NOT NULL,
        sid TEXT NOT NULL,
        key_id TEXT,
        iv TEXT,
        ciphertext TEXT,
        expires_at INTEGER,
        failures INTEGER NOT NULL DEFAULT 0,
        retry_after INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, environment_id, holder, kind)
      )`,
      `CREATE TABLE IF NOT EXISTS api_webhook_receivers (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        scheme TEXT NOT NULL,
        config TEXT NOT NULL,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS api_webhook_receivers_name ON api_webhook_receivers (owner, connection_id, name)',
      `CREATE TABLE IF NOT EXISTS api_webhook_deliveries (
        receiver_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        content_type TEXT,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        PRIMARY KEY (receiver_id, delivery_id)
      )`,
      'CREATE INDEX IF NOT EXISTS api_webhook_deliveries_recent ON api_webhook_deliveries (receiver_id, received_at)',
      'CREATE INDEX IF NOT EXISTS api_webhook_deliveries_expiry ON api_webhook_deliveries (expires_at)',
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_protocols AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_protocol_sessions WHERE owner = OLD.owner AND connection_id = OLD.id;
          DELETE FROM api_webhook_deliveries WHERE owner = OLD.owner AND connection_id = OLD.id;
          DELETE FROM api_webhook_receivers WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_environment_sessions AFTER DELETE ON api_environments
        BEGIN
          DELETE FROM api_protocol_sessions
            WHERE owner = OLD.owner AND connection_id = OLD.connection_id AND environment_id = OLD.id;
        END`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_receiver_deliveries AFTER DELETE ON api_webhook_receivers
        BEGIN
          DELETE FROM api_webhook_deliveries WHERE receiver_id = OLD.id;
        END`,
    ],
  },
  {
    id: '0055_api_vault_sync',
    // Sync sources and reviewable proposals of REST collections (ADR 0045). A source is one public
    // document a collection follows (an OpenAPI URL, or a raw file of a GitHub or GitLab repository at
    // a ref), with its conditional-request validators (`etag`, `last_modified`), the digest of the
    // last document read and its check schedule; never the document. A proposal is a computed, secret-free change
    // (from a source, a sanitized HAR or network log, or call history) bound to the collection
    // version and import digest it was computed against; it is applied only through the import apply
    // path, and expires. Keyed by owner; additive and idempotent. Deleting a connection removes its
    // sources and proposals (a trigger, so it costs no query).
    statements: [
      `CREATE TABLE IF NOT EXISTS api_sync_sources (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        config TEXT NOT NULL,
        url TEXT NOT NULL,
        format TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        etag TEXT,
        last_modified TEXT,
        content_digest TEXT,
        status TEXT NOT NULL DEFAULT 'unchecked',
        error_code TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER,
        changed_at INTEGER,
        next_check_at INTEGER NOT NULL,
        created_by_client TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS api_sync_sources_connection ON api_sync_sources (owner, connection_id)',
      'CREATE INDEX IF NOT EXISTS api_sync_sources_due ON api_sync_sources (enabled, next_check_at)',
      `CREATE TABLE IF NOT EXISTS api_sync_proposals (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        source_id TEXT,
        status TEXT NOT NULL,
        proposed_by_subject TEXT NOT NULL,
        proposed_by_client TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        digest TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by_client TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS api_sync_proposals_connection ON api_sync_proposals (owner, connection_id, status, created_at)',
      'CREATE INDEX IF NOT EXISTS api_sync_proposals_expiry ON api_sync_proposals (expires_at)',
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_sync AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_sync_sources WHERE owner = OLD.owner AND connection_id = OLD.id;
          DELETE FROM api_sync_proposals WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
    ],
  },
  {
    id: '0056_api_vault_observability',
    // Call-chain correlation and latency views of REST calls (ADR 0046). Each history row gains the
    // span the call ran as and its parent (the batch, Code Mode run, function call, workflow run or
    // replay it was made in, named by `chain_kind` and `chain_id`), and the route it took (`cloud` or
    // `device`). Ids and fixed labels only. `(caller_subject, at)` and `(caller_subject, trace_id)`
    // serve a workspace member's view of their own calls of shared collections (rows kept under the
    // owner), and `(owner, chain_id)` one chain's calls. Additive and idempotent.
    statements: [],
    columns: [
      { table: 'api_call_history', column: 'span_id', definition: 'TEXT' },
      { table: 'api_call_history', column: 'parent_span_id', definition: 'TEXT' },
      { table: 'api_call_history', column: 'chain_kind', definition: 'TEXT' },
      { table: 'api_call_history', column: 'chain_id', definition: 'TEXT' },
      { table: 'api_call_history', column: 'route', definition: 'TEXT' },
    ],
    after: [
      'CREATE INDEX IF NOT EXISTS api_call_history_caller_at ON api_call_history (caller_subject, at)',
      'CREATE INDEX IF NOT EXISTS api_call_history_caller_trace ON api_call_history (caller_subject, trace_id)',
      'CREATE INDEX IF NOT EXISTS api_call_history_chain ON api_call_history (owner, chain_id)',
    ],
  },
  {
    id: '0057_api_vault_sync_review',
    // Who stands behind a sync proposal (ADR 0045 §8): the client that added its source
    // (`source_client`) and the client that asked for it, by an on-demand check, an upload or a
    // history read (`requested_by_client`; null for a scheduled check). Neither may apply it. A
    // proposal computed from opted-in payload history is readable by a person only (`person_only`,
    // ADR 0036). Additive and idempotent; existing rows read as no requester and not person-only.
    statements: [],
    columns: [
      { table: 'api_sync_proposals', column: 'source_client', definition: 'TEXT' },
      { table: 'api_sync_proposals', column: 'requested_by_client', definition: 'TEXT' },
      { table: 'api_sync_proposals', column: 'person_only', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    id: '0058_api_credential_requests',
    // Credential requests (ADR 0048): an agent asks the owner for a collection environment's
    // credential, and the owner fulfills or declines it on the console. No secret is ever stored
    // here; the row holds the collection, environment, requesting client, the expected type and
    // header, the agent's (cleaned) reason, and the decision. Single-use and expiring; the owner's
    // rows expired more than a day ago are purged when they create the next one. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_credential_requests (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        credential_type TEXT,
        header TEXT,
        reason TEXT,
        status TEXT NOT NULL,
        fulfillment TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        PRIMARY KEY (owner, id)
      )`,
      'CREATE INDEX IF NOT EXISTS api_credential_requests_open ON api_credential_requests (owner, status, expires_at)',
    ],
  },
  {
    id: '0059_swarm_runs',
    // Swarm runs (ADR 0049), written only with SWARM_ENABLED. `swarm_runs` holds the exact request
    // sent to the runtime, the job and lease that stand for the run, and the last snapshot read.
    // `swarm_approvals` holds what a person was asked to allow and their decision. `swarm_ledger`
    // is append-only: integer micro-dollars, simulated, no payment behind it. `swarm_controls`
    // holds the owner's emergency stop. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_runs (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        request TEXT NOT NULL,
        origin TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        job_id TEXT,
        lease_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        submitted_at INTEGER,
        state TEXT NOT NULL,
        reason TEXT,
        snapshot TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        cap_micros INTEGER NOT NULL,
        price_version TEXT NOT NULL,
        notice_percent INTEGER NOT NULL DEFAULT 0,
        ending TEXT,
        owner_paused INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS swarm_runs_key ON swarm_runs (owner, client_id, grant_id, idempotency_key)',
      'CREATE INDEX IF NOT EXISTS swarm_runs_newest ON swarm_runs (owner, created_at, id)',
      'CREATE INDEX IF NOT EXISTS swarm_runs_due ON swarm_runs (phase, checked_at)',
      `CREATE TABLE IF NOT EXISTS swarm_approvals (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        terms_digest TEXT NOT NULL,
        terms TEXT NOT NULL,
        state TEXT NOT NULL,
        run_id TEXT,
        decided_by TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS swarm_approvals_key ON swarm_approvals (owner, client_id, grant_id, idempotency_key)',
      'CREATE INDEX IF NOT EXISTS swarm_approvals_expiry ON swarm_approvals (expires_at)',
      `CREATE TABLE IF NOT EXISTS swarm_ledger (
        owner TEXT NOT NULL,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        amount_micros INTEGER NOT NULL,
        price_version TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS swarm_controls (
        owner TEXT NOT NULL PRIMARY KEY,
        stopped_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: '0060_swarm_files',
    // What a Swarm run took in and gave back, and how long its content stays. `swarm_files` is the
    // provenance of each file: the bytes are an artifact, this row says which run and assignment they
    // belong to and how far their delivery or deletion got. The run's own columns drive collecting,
    // keeping and deleting its content; `content_next_at` is the queue the scheduled pass reads.
    // `swarm_file_writes` names every storage key before bytes are written under it, so a write that
    // outlives its caller, its artifact row or its run is still found and deleted.
    // Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_files (
        owner TEXT NOT NULL,
        run_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        direction TEXT NOT NULL,
        assignment_id TEXT,
        runtime_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        version INTEGER NOT NULL,
        artifact_id TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        tries INTEGER NOT NULL DEFAULT 0,
        until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, ref)
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_files_artifact ON swarm_files (artifact_id)',
      `CREATE TABLE IF NOT EXISTS swarm_file_writes (
        storage_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        check_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_file_writes_check ON swarm_file_writes (check_at)',
    ],
    columns: [
      { table: 'swarm_runs', column: 'content_state', definition: "TEXT NOT NULL DEFAULT 'open'" },
      { table: 'swarm_runs', column: 'content_until', definition: 'INTEGER' },
      { table: 'swarm_runs', column: 'content_next_at', definition: 'INTEGER' },
      { table: 'swarm_runs', column: 'content_tries', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'swarm_runs', column: 'retention', definition: 'TEXT' },
      { table: 'swarm_runs', column: 'runtime_purge', definition: 'TEXT' },
      { table: 'swarm_runs', column: 'withheld', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
    after: [
      'CREATE INDEX IF NOT EXISTS swarm_runs_content ON swarm_runs (content_next_at)',
      // Runs that ended before their content was tracked are due at once.
      `UPDATE swarm_runs SET content_next_at = updated_at
       WHERE phase = 'ended' AND content_state = 'open' AND content_next_at IS NULL`,
    ],
  },
  {
    id: '0061_swarm_github',
    // The GitHub account a person connected, and sign-ins that wait for them to come back. No GitHub
    // token is stored, and of a sign-in's state only its hash. A sign-in is used up at `used_at` and
    // stays until GitHub has answered, so that a disconnect in between still ends it. `installation_id` says through which
    // App installation the repository of a request or run is reached.
    // Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_github_accounts (
        owner TEXT NOT NULL PRIMARY KEY,
        github_user_id INTEGER NOT NULL,
        login TEXT NOT NULL,
        connected_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS swarm_github_states (
        state_hash TEXT NOT NULL PRIMARY KEY,
        owner TEXT NOT NULL,
        verifier TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_github_states_owner ON swarm_github_states (owner)',
      'CREATE INDEX IF NOT EXISTS swarm_github_states_expiry ON swarm_github_states (expires_at)',
    ],
    columns: [
      { table: 'swarm_approvals', column: 'installation_id', definition: 'INTEGER' },
      { table: 'swarm_runs', column: 'installation_id', definition: 'INTEGER' },
    ],
  },
  {
    id: '0062_permission_choices',
    // Whether an owner chose a permission mode (ADR 0050). Until here "ask" was stored as no rule, so
    // it looked like never having chosen. An account-wide `allow` or `approve` rule, or any
    // recorded mode change, is a choice and stays: without a rule left, the choice is to be asked. Any
    // other owner with a connection keeps asking until told (`notice`). An owner without a row never chose and gets
    // the instance preset. A service tenant has no person to choose.
    // Additive; `OR IGNORE` keeps the first match and makes a second run change nothing.
    statements: [
      `CREATE TABLE IF NOT EXISTS permission_choices (
        owner TEXT NOT NULL PRIMARY KEY,
        mode TEXT NOT NULL,
        automatic_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO permission_choices (owner, mode, updated_at)
       SELECT owner, 'chosen', MAX(created_at)
       FROM policies WHERE level = 'user' AND target = '*' AND action = 'invoke' AND effect IN ('allow', 'approve')
       GROUP BY owner`,
      `INSERT OR IGNORE INTO permission_choices (owner, mode, updated_at)
       SELECT subject, 'chosen', MAX(at) FROM audit_events
       WHERE action = 'gateway.permission_mode.set' AND outcome = 'success' AND subject IS NOT NULL
       GROUP BY subject`,
      `INSERT OR IGNORE INTO permission_choices (owner, mode, updated_at)
       SELECT owner, 'notice', MAX(created_at) FROM upstream_connections
       WHERE substr(owner, 1, 6) <> 'aksvc_' GROUP BY owner`,
    ],
  },
  {
    id: '0063_api_vault_import_policies',
    // Imported operations follow the account's permission mode like any other (ADR 0050): the Ask rule
    // each import wrote goes. A rule a person wrote has no origin and stays. In a shared collection
    // with an Auto on the collection, an environment or the operation, the rows stay too: that Auto
    // never let members write while the Ask outranked it, and starting to is the owner's to decide.
    statements: [
      `DELETE FROM policies WHERE origin = 'import' AND NOT EXISTS (
         SELECT 1 FROM api_workspace_shares s JOIN policies a ON a.owner = s.owner
         WHERE s.owner = policies.owner AND s.connection_id = substr(policies.target, 1, instr(policies.target, '/') - 1)
           AND a.action = 'invoke' AND a.effect = 'allow' AND (
             (a.level = 'connection' AND a.target = s.connection_id)
             OR (a.level = 'environment' AND substr(a.target, 1, length(s.connection_id) + 1) = s.connection_id || '/')
             OR (a.level = 'tool' AND a.target = policies.target)
           )
       )`,
    ],
  },
  {
    id: '0064_service_tenant_hosts',
    // The hosts the owner of a service client limits it to (ADR 0052), from its newest token, for the
    // scheduled work that runs without one; NULL is any host. `agent_hosts_exp` is that token's expiry,
    // so an older token still in use never puts an older limit back.
    statements: [],
    columns: [
      { table: 'service_tenants', column: 'agent_hosts', definition: 'TEXT' },
      { table: 'service_tenants', column: 'agent_hosts_exp', definition: 'INTEGER' },
    ],
  },
  {
    id: '0065_approval_continuation',
    // The gateway sends a held call itself once a person approves it (ADR 0053). `call_sealed` is the
    // exact call and who asked for it, `continued_at` when the gateway used the approval to send it,
    // and `result_sealed` the answer kept for the agent, both sealed with the data key;
    // `result_outcome` is its fixed label and `result_read_at` when the agent first got it. `call_scope`
    // names the workflow step a call belongs to; null for a call a client may repeat by itself.
    statements: [],
    columns: [
      { table: 'approvals', column: 'call_sealed', definition: 'TEXT' },
      { table: 'approvals', column: 'continued_at', definition: 'INTEGER' },
      { table: 'approvals', column: 'result_sealed', definition: 'TEXT' },
      { table: 'approvals', column: 'result_outcome', definition: 'TEXT' },
      { table: 'approvals', column: 'result_read_at', definition: 'INTEGER' },
      { table: 'approvals', column: 'call_scope', definition: 'TEXT' },
    ],
  },
  {
    id: '0066_approval_continuation_indexes',
    // Every tool call looks up what its client already asked for with the same tool, and each approval
    // request clears kept answers past their time. Statements run before columns, so not in 0065.
    statements: [
      `CREATE INDEX IF NOT EXISTS approvals_call
         ON approvals (owner, connection_id, tool_name, requester_client_id, created_at)`,
      'CREATE INDEX IF NOT EXISTS approvals_result_expiry ON approvals (continued_at) WHERE result_sealed IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS approvals_held_call_expiry ON approvals (expires_at) WHERE call_sealed IS NOT NULL',
    ],
  },
  {
    id: '0067_compatible_tool_changes',
    // What happened to a tool its upstream redefined (ADR 0054). `pending_definition` is the newer,
    // compatible definition a tool that keeps running as approved waits with; `change_reasons` lists
    // the fixed codes of why a quarantined one is not compatible, `[]` when it is and NULL when unknown.
    // `agent_mode` is the permission mode in the newest token of a service tenant (ADR 0052), for the
    // scheduled work that runs without one.
    statements: [],
    columns: [
      { table: 'catalog_tools', column: 'pending_definition', definition: 'TEXT' },
      { table: 'catalog_tools', column: 'change_reasons', definition: 'TEXT' },
      { table: 'service_tenants', column: 'agent_mode', definition: 'TEXT' },
    ],
  },
  {
    id: '0068_swarm_limits',
    // What an owner lets runs cost, in micro-dollars: each run, and all runs started on one UTC day.
    // NULL is no limit. `limits_version` grows with every change; an approval keeps the version it
    // was asked under and no longer counts once that is not the current one. The index is for the
    // operator's limit over the runs of all owners of a day. Additive.
    statements: ['CREATE INDEX IF NOT EXISTS swarm_runs_started ON swarm_runs (created_at)'],
    columns: [
      { table: 'swarm_controls', column: 'run_limit', definition: 'INTEGER' },
      { table: 'swarm_controls', column: 'day_limit', definition: 'INTEGER' },
      { table: 'swarm_controls', column: 'limits_version', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'swarm_approvals', column: 'limits_version', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    id: '0069_credential_hosts',
    // The host a sealed REST credential was entered for, the only one it is sent to (ADR 0034). NULL
    // is no host: that credential is not sent until a person enters it again.
    statements: [],
    columns: [
      { table: 'upstream_credentials', column: 'origins', definition: 'TEXT' },
      { table: 'api_environments', column: 'credential_origin', definition: 'TEXT' },
      { table: 'api_share_credentials', column: 'origin', definition: 'TEXT' },
    ],
    // A credential stored earlier keeps going where it already went: an environment's own and a
    // member's to that environment's host, a connection's to the host of each environment that sends it.
    after: [
      `UPDATE api_environments SET credential_origin = ${originSql('base_url')}
         WHERE credential_origin IS NULL AND credential_key_id IS NOT NULL`,
      `UPDATE api_share_credentials SET origin =
         (SELECT ${originSql('e.base_url')} FROM api_environments e WHERE e.id = api_share_credentials.environment_id)
         WHERE origin IS NULL`,
      `UPDATE upstream_credentials SET origins =
         (SELECT group_concat(host, ' ') FROM
           (SELECT DISTINCT ${originSql('e.base_url')} AS host FROM api_environments e
             WHERE e.owner = upstream_credentials.owner AND e.connection_id = upstream_credentials.connection_id
               AND e.secret_ref = 'connection:' || e.connection_id))
         WHERE origins IS NULL
           AND connection_id IN (SELECT id FROM upstream_connections WHERE kind = 'rest')`,
    ],
  },
  {
    id: '0070_api_edit_log',
    // Who changed which part of a REST collection, and how far each operation's approval covers it
    // (ADR 0033, "Rights"; `edit-log.ts`). `seq` counts the changes of a collection. An operation
    // starts with the last editor its row names, covered when its current definition is approved. A
    // trigger deletes a connection's rows with it.
    statements: [
      `CREATE TABLE IF NOT EXISTS api_edits (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        subject TEXT NOT NULL,
        client TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, scope, subject, client)
      )`,
      `CREATE TABLE IF NOT EXISTS api_edit_reviews (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        scope TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, name, scope)
      )`,
      `CREATE TRIGGER IF NOT EXISTS api_vault_forget_edits AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM api_edits WHERE owner = OLD.owner AND connection_id = OLD.id;
          DELETE FROM api_edit_reviews WHERE owner = OLD.owner AND connection_id = OLD.id;
        END`,
      `INSERT OR IGNORE INTO api_edits (owner, connection_id, scope, subject, client, seq)
         SELECT owner, connection_id, 'operation:' || name, COALESCE(edited_by_subject, owner), edited_by_client, 1
         FROM api_operations WHERE edited_by_client IS NOT NULL`,
      `INSERT OR IGNORE INTO api_edit_reviews (owner, connection_id, name, scope, seq)
         SELECT o.owner, o.connection_id, o.name, 'operation:' || o.name, 1
         FROM api_operations o JOIN catalog_tools t
           ON t.connection_id = o.connection_id AND t.owner = o.owner AND t.name = o.name
         WHERE t.approved_fingerprint = t.fingerprint`,
      `INSERT OR IGNORE INTO api_edit_reviews (owner, connection_id, name, scope, seq)
         SELECT owner, connection_id, name, 'last', seq FROM api_edit_reviews WHERE scope LIKE 'operation:%'`,
    ],
  },
  {
    id: '0071_call_keys',
    // What became of a call its caller named with an idempotency key (ADR 0057): `held` while it waits
    // for a person, `sent` while it runs, `done` with the answer sealed with the data key, `unknown`
    // when none arrived. Only a digest of the key is stored. A trigger deletes a connection's rows, a
    // workspace member's included, with it. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS call_keys (
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        key_digest TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        destination TEXT NOT NULL,
        state TEXT NOT NULL,
        result_sealed TEXT,
        sent_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner, client_id, key_digest)
      )`,
      'CREATE INDEX IF NOT EXISTS call_keys_expiry ON call_keys (expires_at)',
      'CREATE INDEX IF NOT EXISTS call_keys_connection ON call_keys (connection_id)',
      'CREATE INDEX IF NOT EXISTS call_keys_answers ON call_keys (owner, sent_at) WHERE result_sealed IS NOT NULL',
      `CREATE TRIGGER IF NOT EXISTS call_keys_forget_connection AFTER DELETE ON upstream_connections
        BEGIN
          DELETE FROM call_keys WHERE connection_id = OLD.id;
        END`,
    ],
  },
  {
    id: '0072_swarm_start_consent',
    // The apps an owner stopped: their tokens may still be valid, but they start nothing. Connecting
    // GitHub is now the consent for draft pull requests. Accounts connected before were promised a
    // question before every run, so their owners connect again and read the new text.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_stopped_clients (
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        stopped_at INTEGER NOT NULL,
        PRIMARY KEY (owner, client_id)
      )`,
      'DELETE FROM swarm_github_accounts',
      'DELETE FROM swarm_github_states',
    ],
  },
  {
    id: '0073_owner_stops',
    // A person's stop of every agent of theirs (ADR 0061): the row exists while it holds. A device's
    // job names whose stop covers its caller, who is not always the owner of the device. Additive.
    statements: ['CREATE TABLE IF NOT EXISTS owner_stops (owner TEXT PRIMARY KEY, stopped_at INTEGER NOT NULL)'],
    columns: [{ table: 'api_device_jobs', column: 'stop_owner', definition: 'TEXT' }],
    after: [
      `CREATE INDEX IF NOT EXISTS api_device_jobs_stoppable ON api_device_jobs (stop_owner)
       WHERE status IN ('pending', 'claimed')`,
    ],
  },
  {
    id: '0074_background_calls',
    // Calls that go on in the background (ADR 0064): when a tool last took so long that its next call runs
    // there, and which call a key was sent for, so an interrupted one settles no other. Additive.
    statements: [],
    columns: [
      { table: 'catalog_tools', column: 'slow_at', definition: 'INTEGER' },
      { table: 'call_keys', column: 'invocation_id', definition: 'TEXT' },
    ],
  },
  {
    id: '0075_swarm_stuck_told',
    // Which pieces of a Swarm run the owner was told wait for them, as a JSON list, for as long as
    // each of them waits (ADR 0062). Null until the run is next looked at. Additive.
    statements: [],
    columns: [{ table: 'swarm_runs', column: 'stuck_told', definition: 'TEXT' }],
  },
  {
    id: '0076_background_runs',
    // Workflow runs that go on without their request (ADR 0066): the entry a run goes on from (its sealed
    // state is `resume_state`), its latest job, that job's last attempt to take it, whether that one still
    // holds it, and when it ends at the latest. Additive.
    statements: [],
    columns: [
      { table: 'gateway_workflow_runs', column: 'next_entry', definition: 'INTEGER' },
      { table: 'gateway_workflow_runs', column: 'job_id', definition: 'TEXT' },
      { table: 'gateway_workflow_runs', column: 'attempt', definition: 'INTEGER' },
      { table: 'gateway_workflow_runs', column: 'attempt_live', definition: 'INTEGER' },
      { table: 'gateway_workflow_runs', column: 'deadline_at', definition: 'INTEGER' },
    ],
  },
  {
    id: '0077_service_client_runs',
    // Since when the tokens of a service client name `owned_by`, who sees its runs from then on
    // (ADR 0068), and the name in its newest token. Null until its next request. An older build changes
    // `service_owner` alone; the two then differ and nobody sees the runs. Additive.
    statements: [],
    columns: [
      { table: 'service_tenants', column: 'owned_by', definition: 'TEXT' },
      { table: 'service_tenants', column: 'owned_since', definition: 'INTEGER' },
      { table: 'service_tenants', column: 'client_name', definition: 'TEXT' },
    ],
  },
  {
    id: '0078_swarm_triggers',
    // Which GitHub events may start work (ADR 0070): one live rule per repository, the runs asked for
    // each issue, and the digests of recent deliveries. No content of an issue is stored. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_triggers (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        installation_id INTEGER NOT NULL,
        github_user_id INTEGER NOT NULL,
        triggers TEXT NOT NULL,
        actors TEXT NOT NULL,
        assignee TEXT NOT NULL,
        per_run_micros INTEGER NOT NULL,
        per_day_micros INTEGER NOT NULL,
        model TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        owner_seen_at INTEGER NOT NULL,
        quiet_audit_at INTEGER,
        outcomes TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS swarm_triggers_repository ON swarm_triggers (repository_id)
       WHERE state <> 'revoked'`,
      'CREATE INDEX IF NOT EXISTS swarm_triggers_owner ON swarm_triggers (owner, client_id)',
      `CREATE TABLE IF NOT EXISTS swarm_trigger_intents (
        owner TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        issue INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        run_id TEXT,
        cap_micros INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repository_id, issue, generation)
      )`,
      `CREATE TABLE IF NOT EXISTS swarm_trigger_deliveries (
        body_digest TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL,
        outcome TEXT
      )`,
    ],
  },
  {
    id: '0079_swarm_trigger_comments',
    // The one status comment of a triggered intent on its issue (ADR 0070): ids, a state and a fixed
    // reason, no text. `comment_block` says why a rule gets none. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_trigger_comments (
        owner TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        issue INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        run_id TEXT,
        refusal TEXT,
        posted TEXT,
        comment_id INTEGER,
        tries INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        lease_until INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repository_id, issue, generation)
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_trigger_comments_due ON swarm_trigger_comments (next_at)',
    ],
    columns: [{ table: 'swarm_triggers', column: 'comment_block', definition: 'TEXT' }],
  },
  {
    id: '0080_swarm_spend_limits',
    // What an owner lets the runs of one UTC month cost, and the limits for the runs of one app; NULL
    // is no limit. The first ledger entry of a run names its app, so that a month is counted right
    // after records were deleted. Additive.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_client_limits (
        owner TEXT NOT NULL,
        client_id TEXT NOT NULL,
        run_limit INTEGER,
        day_limit INTEGER,
        month_limit INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, client_id)
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_ledger_starts ON swarm_ledger (owner, created_at) WHERE seq = 0',
    ],
    columns: [
      { table: 'swarm_controls', column: 'month_limit', definition: 'INTEGER' },
      { table: 'swarm_ledger', column: 'client_id', definition: 'TEXT' },
    ],
  },
  {
    id: '0081_swarm_trigger_updates',
    // Whether the person saved a trigger rule while its text said that runs push fixes for failing
    // checks to their draft. 0 means declined; NULL, as in a rule saved before, means accepted. Additive.
    statements: [],
    columns: [{ table: 'swarm_triggers', column: 'updates_draft', definition: 'INTEGER' }],
  },
  {
    id: '0082_swarm_github_updates',
    // Whether the page that connected GitHub said that runs push fixes for failing checks to their draft:
    // kept with the sign-in that began there, then with the account. 0 means declined; NULL, as for a
    // connection made before, means accepted. Additive.
    statements: [],
    columns: [
      { table: 'swarm_github_states', column: 'updates_draft', definition: 'INTEGER' },
      { table: 'swarm_github_accounts', column: 'updates_draft', definition: 'INTEGER' },
    ],
  },
  {
    id: '0083_swarm_connected_tools',
    // The connected tools of a run (ADR 0074): the pinned tools with the sealed caller, and how many
    // calls the run made. Null for every other run. Additive.
    statements: [],
    columns: [
      { table: 'swarm_runs', column: 'connected_tools', definition: 'TEXT' },
      { table: 'swarm_runs', column: 'tool_calls', definition: 'INTEGER NOT NULL DEFAULT 0' },
    ],
  },
  {
    id: '0084_swarm_repository_limits',
    // The first hold keeps the GitHub id across renames and record deletion. Existing holds keep
    // their amounts. Only runs still on file can be attributed when this migration runs.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_repository_limits (
        owner TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        run_limit INTEGER,
        day_limit INTEGER,
        month_limit INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repository_id)
      )`,
    ],
    columns: [{ table: 'swarm_ledger', column: 'repository_id', definition: 'INTEGER' }],
    after: [
      `UPDATE swarm_ledger SET repository_id = (
         SELECT json_extract(r.request, '$.assignments[0].target.repositoryId') FROM swarm_runs r
         WHERE r.owner = swarm_ledger.owner AND r.id = swarm_ledger.run_id
       ) WHERE seq = 0 AND repository_id IS NULL AND run_id IN (SELECT id FROM swarm_runs)`,
    ],
  },
  {
    id: '0085_swarm_trigger_month',
    // Existing GitHub trigger rules keep their run and day limits, with no monthly limit.
    statements: [
      'CREATE INDEX IF NOT EXISTS swarm_trigger_intents_period ON swarm_trigger_intents (owner, repository_id, created_at)',
    ],
    columns: [{ table: 'swarm_triggers', column: 'per_month_micros', definition: 'INTEGER' }],
  },
  {
    id: '0086_swarm_project_limits',
    // The sorted set is the key. A run never supplies or chooses a project.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_project_limits (
        owner TEXT NOT NULL,
        repository_ids TEXT NOT NULL,
        run_limit INTEGER,
        day_limit INTEGER,
        month_limit INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repository_ids)
      )`,
    ],
  },
  {
    id: '0087_swarm_operator_stops',
    // Each accepted command leaves a receipt independent of audit retention. The latest version
    // is also the operator's stop, separate from either of the owner's emergency stops.
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_operator_stops (
        owner TEXT NOT NULL,
        version INTEGER NOT NULL,
        operator_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        stopped_at INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, version),
        UNIQUE (owner, request_id)
      )`,
    ],
  },
  {
    id: '0088_swarm_model_credentials',
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_model_credentials (
        owner TEXT NOT NULL,
        provider TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        selected INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner, provider)
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS swarm_selected_model ON swarm_model_credentials (owner) WHERE selected = 1',
    ],
  },
  {
    id: '0089_kit_skill_selection',
    statements: [
      `CREATE TABLE IF NOT EXISTS kit_skill_selection (
        owner TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        selected TEXT NOT NULL
      )`,
    ],
  },
  {
    id: '0090_swarm_chatgpt',
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_chatgpt_logins (
        owner TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        interval_ms INTEGER NOT NULL,
        poll_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS swarm_chatgpt_expiry ON swarm_chatgpt_logins (expires_at)',
    ],
    columns: [{ table: 'swarm_model_credentials', column: 'refresh_lease_until', definition: 'INTEGER' }],
  },
  {
    id: '0091_swarm_cloudflare',
    columns: [{ table: 'swarm_runs', column: 'cloud_id', definition: 'TEXT' }],
    statements: [
      `CREATE TABLE IF NOT EXISTS swarm_cloudflare (
      owner TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      key_id TEXT NOT NULL, iv TEXT NOT NULL, ciphertext TEXT NOT NULL,
      active INTEGER NOT NULL, checked_at INTEGER NOT NULL
    )`,
    ],
  },
  {
    id: '0092_swarm_channels',
    statements: [
      // Each membership is a fresh random value. A revoked entry stays null to retain the purge link.
      `CREATE TABLE IF NOT EXISTS swarm_channels (
        owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, members TEXT NOT NULL,
        creator TEXT, initial TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id)
      )`,
      `CREATE TABLE IF NOT EXISTS swarm_channel_messages (
        owner TEXT NOT NULL, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, body TEXT NOT NULL,
        reply_to TEXT, sent_at INTEGER NOT NULL, audience TEXT NOT NULL,
        PRIMARY KEY (owner, channel_id, seq), UNIQUE (owner, channel_id, id),
        FOREIGN KEY (owner, channel_id) REFERENCES swarm_channels(owner, id) ON DELETE CASCADE
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS swarm_channel_replies ON swarm_channel_messages (owner, channel_id, reply_to, sender) WHERE reply_to IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS swarm_channel_sends ON swarm_channel_messages (owner, sender, kind)',
      // The shortest retention wins, including for a participant that has since left.
      ...['UPDATE OF content_state', 'DELETE'].map(
        (event, i) =>
          `CREATE TRIGGER IF NOT EXISTS swarm_channel_cleanup_${i} AFTER ${event} ON swarm_runs
          ${i === 0 ? "WHEN NEW.content_state IN ('purging', 'purged')" : ''}
          BEGIN
            DELETE FROM swarm_channels WHERE owner = OLD.owner
              AND EXISTS (SELECT 1 FROM json_each(members) WHERE key = OLD.id);
          END`,
      ),
    ],
  },
  {
    id: '0093_swarm_client_pause',
    columns: [{ table: 'swarm_runs', column: 'client_pause_id', definition: 'TEXT' }],
    statements: [],
  },
  sshMigration,
  {
    id: '0095_community_signin',
    statements: [
      `CREATE TABLE IF NOT EXISTS signin_clients (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS signin_grants (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        email TEXT,
        label TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS signin_secrets (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        grant_id TEXT,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS signin_secrets_grant ON signin_secrets (grant_id)',
      'CREATE INDEX IF NOT EXISTS signin_secrets_expiry ON signin_secrets (expires_at)',
    ],
  },
  sshPreapprovalMigration,
  {
    id: '0097_memory',
    statements: [
      `CREATE TABLE IF NOT EXISTS memory_facts (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        text TEXT NOT NULL,
        client_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, text)
      )`,
      // The served version is in the first columns; a version waiting for the owner in the pending ones.
      `CREATE TABLE IF NOT EXISTS memory_skills (
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        instructions TEXT,
        client_id TEXT,
        saved_at INTEGER,
        pending_description TEXT,
        pending_instructions TEXT,
        pending_client_id TEXT,
        pending_at INTEGER,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, name)
      )`,
    ],
  },
  {
    id: '0098_tool_listing',
    // What a person's `tools/list` holds (ADR 0086): their "show all tools" choice, and what tells
    // the listing that they set a feature up. The triggers bump the change counter of `tools`, so a
    // `subscriptions/listen` stream learns that the list may differ now.
    statements: [
      `CREATE TABLE IF NOT EXISTS tool_listing_preferences (
        owner TEXT PRIMARY KEY,
        show_all INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      ...listingTriggers(),
    ],
  },
  {
    id: '0099_gateway_workflow_review',
    // Workflows agents save from chat (ADR 0088). `gateway_workflows.agent_client` names the client
    // whose agent wrote the current definition; NULL, as on every earlier row, means a person owns it
    // and an agent's change waits for them. `gateway_workflow_revisions` keeps the definition
    // every replacement removed (a bounded number per workflow, deleted with it).
    // `gateway_workflow_proposals` holds at most one change per workflow name that waits for the
    // owner, bound to the approval that decides it and to the revision it was written against.
    // Definitions are stored as the workflows themselves are: refused at save time when a literal
    // looked like a credential. Additive and idempotent: an older build ignores the tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS gateway_workflow_revisions (
        owner TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        definition TEXT NOT NULL,
        saved_at INTEGER NOT NULL,
        replaced_at INTEGER NOT NULL,
        replaced_by_client TEXT NOT NULL,
        PRIMARY KEY (owner, workflow_id, revision)
      )`,
      `CREATE TABLE IF NOT EXISTS gateway_workflow_proposals (
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        definition TEXT NOT NULL,
        base_id TEXT,
        base_revision INTEGER NOT NULL,
        client_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, name)
      )`,
    ],
    columns: [{ table: 'gateway_workflows', column: 'agent_client', definition: 'TEXT' }],
  },
  {
    id: '0100_swarm_github_installations',
    // The installations of the gateway's GitHub App the person had a part in when they connected, as a
    // JSON list of ids. NULL for a connection made before, and when GitHub did not say. Additive.
    statements: [],
    columns: [{ table: 'swarm_github_accounts', column: 'installations', definition: 'TEXT' }],
  },
  {
    id: '0101_skill_uploads',
    // Skills a person uploaded (ADR 0092), one row per skill with the entry hosts are served, and one
    // row per file holding its bytes as base64. Additive: an older build ignores the tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS skill_uploads (
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        version TEXT,
        frontmatter TEXT NOT NULL,
        entry TEXT NOT NULL,
        digest TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        size INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        uploaded_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, name)
      )`,
      `CREATE TABLE IF NOT EXISTS skill_upload_files (
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (owner, name, path)
      )`,
    ],
  },
  {
    id: '0103_database_records',
    // What agents ran on a database and the statements they saved (ADR 0094), both sealed under the
    // owner. Additive: an older build ignores the tables.
    statements: [
      `CREATE TABLE IF NOT EXISTS database_call_log (
        id TEXT NOT NULL PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        client_id TEXT NOT NULL,
        statement TEXT,
        outcome TEXT NOT NULL,
        row_count INTEGER,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS database_call_log_page ON database_call_log (owner, connection_id, created_at)',
      'CREATE INDEX IF NOT EXISTS database_call_log_age ON database_call_log (created_at)',
      `CREATE TABLE IF NOT EXISTS database_saved_queries (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tool TEXT NOT NULL,
        statement TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, connection_id, name)
      )`,
    ],
  },
];

/**
 * Triggers that move an owner's `tools` change counter when what their listing follows changes: every
 * table the setup facts read (connections already move it in {@link revisionTriggers}). Only the
 * first row of a kind, and the last one removed, change a list, so only those move the counter.
 */
function listingTriggers(): string[] {
  const tables: ReadonlyArray<[table: string, owner: string]> = [
    ['gateway_functions', 'owner'],
    ['approvals', 'owner'],
    ['attention_incidents', 'owner'],
    ['diagnostic_shares', 'owner'],
    ['diagnostic_share_recipients', 'recipient'],
    ['decision_configs', 'owner'],
    ['decision_providers', 'owner'],
  ];
  const first = (table: string, owner: string) =>
    `(SELECT COUNT(*) FROM (SELECT 1 FROM ${table} WHERE ${owner} = NEW.${owner} LIMIT 2)) = 1`;
  const last = (table: string, owner: string) => `NOT EXISTS (SELECT 1 FROM ${table} WHERE ${owner} = OLD.${owner})`;
  const trigger = (table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', body: string, when?: string) =>
    `CREATE TRIGGER IF NOT EXISTS ${table}_listing_${event.toLowerCase()} AFTER ${event} ON ${table}
      ${when ? `WHEN ${when} ` : ''}BEGIN ${body} END`;
  // A shared collection lists tools for every member of the workspace it is shared with, so both a
  // new member and a new share move their counters.
  const members = (row: string) => {
    const who = `SELECT subject FROM api_workspace_members WHERE workspace_id = ${row}.workspace_id`;
    return `INSERT INTO catalog_revisions (owner)
          SELECT subject FROM (${who}) WHERE subject NOT IN (SELECT owner FROM catalog_revisions);
        UPDATE catalog_revisions SET tools = tools + 1 WHERE owner IN (${who});`;
  };
  return [
    ...tables.flatMap(([table, owner]) => [
      trigger(table, 'INSERT', bump(`NEW.${owner}`, ['tools']), first(table, owner)),
      trigger(table, 'DELETE', bump(`OLD.${owner}`, ['tools']), last(table, owner)),
    ]),
    trigger('tool_listing_preferences', 'INSERT', bump('NEW.owner', ['tools'])),
    trigger('tool_listing_preferences', 'UPDATE', bump('NEW.owner', ['tools'])),
    trigger('api_workspace_members', 'INSERT', bump('NEW.subject', ['tools'])),
    trigger('api_workspace_members', 'DELETE', bump('OLD.subject', ['tools'])),
    trigger('api_workspace_shares', 'INSERT', members('NEW')),
    trigger('api_workspace_shares', 'DELETE', members('OLD')),
  ];
}

/** The origin of the normalized base URL in `column`, as `new URL(...).origin` reads it. */
function originSql(column: string): string {
  return `substr(${column}, 1, instr(${column}, '//') + instr(substr(${column}, instr(${column}, '//') + 2) || '/', '/'))`;
}

/** The statements of a trigger body that bump `columns` of the owner's revision row. */
function bump(owner: string, columns: readonly string[]): string {
  const set = columns.map((column) => `${column} = ${column} + 1`).join(', ');
  // Not `INSERT OR IGNORE`: inside a trigger the outer statement's conflict policy overrides the
  // trigger's own, so an outer upsert would turn an ignored duplicate into a constraint failure.
  return `INSERT INTO catalog_revisions (owner)
          SELECT ${owner} WHERE NOT EXISTS (SELECT 1 FROM catalog_revisions WHERE owner = ${owner});
        UPDATE catalog_revisions SET ${set} WHERE owner = ${owner};`;
}

/** `OLD.c IS NOT NEW.c OR ...` for the columns whose change can change a list. */
function changed(columns: readonly string[]): string {
  return columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ');
}

/**
 * Triggers behind `catalog_revisions`. A tool row changes `tools/list` (direct and hybrid exposure)
 * when it appears, disappears or changes a listed or gating column; `use_count` matters only when it
 * first becomes positive (a hybrid profile fills with used tools; re-ranking by later use is not
 * signalled). Content rows bump `prompts` or `resources` by kind, and both when a row changes kind.
 * Policies, exposure profiles and a
 * connection's name, enablement or approval settings can change every list, so they bump all three.
 */
function revisionTriggers(): string[] {
  const all = ['tools', 'prompts', 'resources'];
  const toolColumns = [
    'state',
    'enabled',
    'pinned',
    'fingerprint',
    'approved_fingerprint',
    'risk',
    'title',
    'description',
    'input_schema',
    'output_schema',
    'annotations',
    'name_hash',
  ];
  const itemColumns = ['definition', 'fingerprint', 'approved_fingerprint', 'state', 'name_hash'];
  const connectionColumns = ['name', 'enabled', 'trust_annotations', 'auto_approve_content'];
  const itemKind = (row: 'NEW' | 'OLD') => [
    { suffix: 'prompt', when: `${row}.kind = 'prompt'`, columns: ['prompts'] },
    { suffix: 'resource', when: `${row}.kind <> 'prompt'`, columns: ['resources'] },
  ];
  const trigger = (name: string, event: string, table: string, when: string | undefined, body: string) =>
    `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table}${when ? ` WHEN ${when}` : ''}
      BEGIN
        ${body}
      END`;
  return [
    trigger('catalog_tools_revision_insert', 'INSERT', 'catalog_tools', undefined, bump('NEW.owner', ['tools'])),
    trigger('catalog_tools_revision_delete', 'DELETE', 'catalog_tools', undefined, bump('OLD.owner', ['tools'])),
    trigger(
      'catalog_tools_revision_update',
      'UPDATE',
      'catalog_tools',
      `${changed(toolColumns)} OR (OLD.use_count = 0 AND NEW.use_count > 0)`,
      bump('NEW.owner', ['tools']),
    ),
    ...itemKind('NEW').map(({ suffix, when, columns }) =>
      trigger(`catalog_items_${suffix}_revision_insert`, 'INSERT', 'catalog_items', when, bump('NEW.owner', columns)),
    ),
    ...itemKind('OLD').map(({ suffix, when, columns }) =>
      trigger(`catalog_items_${suffix}_revision_delete`, 'DELETE', 'catalog_items', when, bump('OLD.owner', columns)),
    ),
    ...itemKind('NEW').map(({ suffix, when, columns }) =>
      trigger(
        `catalog_items_${suffix}_revision_update`,
        'UPDATE',
        'catalog_items',
        `${when} AND (${changed(itemColumns)})`,
        bump('NEW.owner', columns),
      ),
    ),
    // A row moving between prompts and resources leaves one list and joins the other.
    trigger(
      'catalog_items_kind_revision_update',
      'UPDATE',
      'catalog_items',
      'OLD.kind IS NOT NEW.kind',
      bump('NEW.owner', ['prompts', 'resources']),
    ),
    ...(['policies', 'exposure_profiles'] as const).flatMap((table) => [
      trigger(`${table}_revision_insert`, 'INSERT', table, undefined, bump('NEW.owner', all)),
      trigger(`${table}_revision_update`, 'UPDATE', table, undefined, bump('NEW.owner', all)),
      trigger(`${table}_revision_delete`, 'DELETE', table, undefined, bump('OLD.owner', all)),
    ]),
    trigger(
      'upstream_connections_revision_insert',
      'INSERT',
      'upstream_connections',
      undefined,
      bump('NEW.owner', all),
    ),
    trigger(
      'upstream_connections_revision_delete',
      'DELETE',
      'upstream_connections',
      undefined,
      bump('OLD.owner', all),
    ),
    trigger(
      'upstream_connections_revision_update',
      'UPDATE',
      'upstream_connections',
      changed(connectionColumns),
      bump('NEW.owner', all),
    ),
  ];
}

const applied = new WeakMap<SqlDatabase, Promise<void>>();

/** Apply pending migrations once per database handle. Safe to call on every request. */
export async function ensureSchema(db: SqlDatabase): Promise<void> {
  await ensureSchemaCounted(db);
}

/**
 * {@link ensureSchema}, reporting the storage queries this call made itself, each statement of a
 * batch counted as one: 0 when the schema was already ready or another call is applying it, 2 on
 * a migrated database, and more when this call applies migrations. A caller with a per-invocation
 * query budget (a listen stream) subtracts it.
 */
export async function ensureSchemaCounted(db: SqlDatabase): Promise<number> {
  const existing = applied.get(db);
  if (existing) {
    await existing;
    return 0;
  }
  const counter = { queries: 0 };
  const pending = migrate(db, counter).catch((error: unknown) => {
    applied.delete(db);
    throw error;
  });
  applied.set(db, pending);
  await pending;
  return counter.queries;
}

/**
 * Most statements one migration batch groups from consecutive pending migrations. A migration with
 * more statements still goes alone in its own batch. Grouping keeps migrating a new database to a
 * few D1 calls (one per batch), well inside the Workers Free per-invocation limit, however many
 * migrations exist; the statements are the same as one batch per migration, so the query count is.
 */
export const MIGRATION_GROUP_STATEMENTS = 50;

/**
 * Applies pending migrations, counting each statement it runs (a batch's statements one by one).
 *
 * Consecutive pending migrations go together in one atomic batch of at most
 * {@link MIGRATION_GROUP_STATEMENTS} statements, each followed by its own `schema_migrations` row,
 * in the order one batch per migration would run them; the column plan is read once before the
 * first. When a grouped batch fails it rolled back whole, so its migrations are applied again one
 * batch each, as the runner always did: a migration another runtime applied meanwhile is skipped,
 * and the first that fails stops the run, leaving every earlier batch applied and the rest pending
 * for the next call.
 */
async function migrate(db: SqlDatabase, counter: { queries: number }): Promise<void> {
  await db
    .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
    .run();
  const { results } = await db.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
  counter.queries += 2;
  const done = new Set(results.map((row) => row.id));
  const pendingMigrations = MIGRATIONS.filter((migration) => !done.has(migration.id));
  const schema = await columnPlan(db, pendingMigrations, counter);
  // The plan predicts columns in migration order, so every migration's statements are built once,
  // in order, before any batch runs; a fallback reuses them.
  const planned = pendingMigrations.map((migration) => ({
    id: migration.id,
    statements: migrationStatements(db, migration, schema.missing(migration)),
  }));
  for (const group of migrationGroups(planned, MIGRATION_GROUP_STATEMENTS)) {
    if (group.length === 1) {
      await applyOne(db, group[0] as PlannedMigration, counter);
      continue;
    }
    const statements = group.flatMap((migration) => migration.statements);
    counter.queries += statements.length;
    try {
      await db.batch(statements);
    } catch {
      // Nothing of the group stayed. Apply it one migration at a time, which tells a migration another
      // runtime applied first apart from one that really fails, and keeps the ones before it.
      for (const migration of group) await applyOne(db, migration, counter);
    }
  }
}

interface PlannedMigration {
  id: string;
  statements: SqlStatement[];
}

/** One migration's batch: its statements, its column additions, `after`, then its record. */
function migrationStatements(db: SqlDatabase, migration: Migration, additions: ColumnAddition[]): SqlStatement[] {
  return [
    ...migration.statements.map((sql) => db.prepare(sql)),
    ...additions.map(({ table, column, definition }) =>
      db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`),
    ),
    ...(migration.after ?? []).map((sql) => db.prepare(sql)),
    db.prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)').bind(migration.id, Date.now()),
  ];
}

/**
 * Consecutive migrations grouped in order, each group at most `cap` statements; a migration over
 * the cap is a group of its own.
 */
export function migrationGroups<T extends { statements: readonly unknown[] }>(
  migrations: readonly T[],
  cap: number,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const migration of migrations) {
    if (current.length > 0 && size + migration.statements.length > cap) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(migration);
    size += migration.statements.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** One migration in its own batch; one another runtime already applied counts as applied. */
async function applyOne(db: SqlDatabase, migration: PlannedMigration, counter: { queries: number }): Promise<void> {
  counter.queries += migration.statements.length;
  try {
    await db.batch(migration.statements);
  } catch (error) {
    // Another runtime that cold-started at the same time applied it first; its batch committed and
    // ours (for example a duplicate ALTER TABLE ... ADD COLUMN) rolled back. Anything else is real.
    counter.queries += 1;
    if (!(await isApplied(db, migration.id))) throw error;
  }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const CREATE_TABLE = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/i;

/**
 * Which `columns` of each pending migration to add, from one read of the columns every table they
 * name has before this run, so migrating costs one query here however many column additions are
 * pending. A table that exists lacks a column it does not list. A table that does not exist yet is
 * created by a pending migration: by the one adding the column, whose `CREATE` already has it, or
 * by an earlier one in this run, whose `CREATE` lacks it (that is why the later addition exists).
 * Names are code constants, checked anyway.
 */
async function columnPlan(
  db: SqlDatabase,
  pending: readonly Migration[],
  counter: { queries: number },
): Promise<{ missing(migration: Migration): ColumnAddition[] }> {
  const tables = new Set<string>();
  for (const { table, column } of pending.flatMap((migration) => migration.columns ?? [])) {
    if (!IDENTIFIER.test(table) || !IDENTIFIER.test(column)) {
      throw new Error(`invalid migration column ${table}.${column}`);
    }
    tables.add(table);
  }
  // Each table's current columns; an absent table has none. Set as migrations run: a table created
  // in this run starts empty and holds the columns this run adds to it.
  const columns = new Map<string, Set<string>>();
  if (tables.size > 0) {
    const { results } = await db
      .prepare('SELECT t.value AS tbl, p.name AS name FROM json_each(?) AS t, pragma_table_info(t.value) AS p')
      .bind(JSON.stringify([...tables]))
      .all<{ tbl: string; name: string }>();
    counter.queries += 1;
    for (const { tbl, name } of results) {
      const known = columns.get(tbl) ?? new Set<string>();
      known.add(name);
      columns.set(tbl, known);
    }
  }
  return {
    missing(migration) {
      const created = migration.statements
        .map((sql) => CREATE_TABLE.exec(sql)?.[1]?.toLowerCase())
        .filter((table): table is string => table !== undefined && !columns.has(table));
      const missing: ColumnAddition[] = [];
      for (const addition of migration.columns ?? []) {
        const known = columns.get(addition.table);
        // Absent before this run and created by this migration, whose CREATE already has the column.
        // A table no tracked CREATE makes is skipped too; the `Migration.columns` rules rule that out.
        if (!known || known.has(addition.column)) continue;
        missing.push(addition);
        known.add(addition.column);
      }
      for (const table of created) columns.set(table, new Set());
      return missing;
    },
  };
}

async function isApplied(db: SqlDatabase, id: string): Promise<boolean> {
  return (await db.prepare('SELECT 1 AS applied FROM schema_migrations WHERE id = ?').bind(id).first()) !== null;
}
