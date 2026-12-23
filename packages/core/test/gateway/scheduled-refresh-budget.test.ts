import { afterEach, describe, expect, it, vi } from 'vitest';
import { createR2ArtifactStorage, newStorageKey } from '../../src/artifacts/storage.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { markCatalogStale } from '../../src/catalog/index.js';
import { parseConfig } from '../../src/config.js';
import {
  DEFAULT_DELIVERIES_PER_RUN,
  EVENT_DELIVERY_COST,
  EVENT_DELIVERY_STEP_COST,
  eventRetentionCost,
} from '../../src/events/index.js';
import { eventStatements } from '../../src/events/outbox.js';
import {
  JOB_MAINTENANCE_COST,
  JOB_RECOVERY_COST,
  jobRecoveryCost,
} from '../../src/modules/gateway/catalog-refresh-jobs.js';
import { diagnosticHint } from '../../src/modules/gateway/connection-health.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import {
  ARTIFACT_GC_COST,
  ARTIFACT_GC_LIMIT,
  ARTIFACT_GC_PAID_LIMIT,
  createGatewayModule,
  type GatewayMaintenanceResult,
  type GatewayModuleOptions,
  RESPONSE_CACHE_CLEAR_COST,
} from '../../src/modules/gateway/index.js';
import {
  affordableUnits,
  createRunBudget,
  type RunCost,
  WORKERS_FREE_RUN_BUDGET,
  WORKERS_PAID_RUN_BUDGET,
} from '../../src/modules/gateway/run-budget.js';
import {
  SCHEDULED_CONNECTION_QUERIES,
  SCHEDULED_EVENT_QUERIES,
  SCHEDULED_REFRESH_DEFAULTS,
  SCHEDULER_CLIENT_ID,
  scheduledConnectionCost,
} from '../../src/modules/gateway/scheduled-refresh.js';
import {
  SERVICE_TENANT_PURGE_IDLE_MS,
  SERVICE_TENANT_REVOKE_LIMIT,
  SERVICE_TENANT_WORK_COST,
  touchServiceTenant,
} from '../../src/modules/gateway/service-tenants.js';
import { BUDGET_EXCEEDED } from '../../src/modules/gateway/upstream-ops.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import {
  ensureSchema,
  ensureSchemaCounted,
  MIGRATIONS,
  type SqlDatabase,
  type SqlStatement,
} from '../../src/store/sql.js';
import { JOB_LEASE_MS } from '../../src/tasks/job-runner.js';
import { claimJob, createJob } from '../../src/tasks/job-store.js';
import { OAUTH_LEASE_WAITS } from '../../src/upstream/connection-store.js';
import { parseCredential } from '../../src/upstream/credential.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { AS_ISSUER, createFakeOAuth, OAUTH_UPSTREAM_URL } from '../upstream/fake-oauth.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import {
  CREDENTIAL,
  countingDatabase,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
  KEYRING,
} from './gateway-harness.js';

const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 24 * 60 * 60_000;
/** The idle service tenant a run may revoke the grants of and delete. */
const IDLE_CLIENT = 'aksvc_IIIIIIIIIIIIIIIIIIIIII';
/** A revocation endpoint whose host refuses every connection. */
const DOWN_REVOCATION = 'https://revoke-down.example/revoke';
/** Statements the run itself makes on a migrated database, each a single statement. */
const RUN_QUERIES = 11;
/** Worst case of one connection, OAuth renewal under a held lease and a lost race included. */
const CONNECTION_QUERIES = 17;
/**
 * With the response cache off, the run's last step deletes a bounded batch of cache entries a
 * rollback left (one statement), only when the budget still fits it after every other step: a run
 * that exhausted its budget never makes it.
 */
const CACHE_CLEAR_QUERIES = RESPONSE_CACHE_CLEAR_COST.queries;
/** Worst case of the work on one idle service tenant: revocations, the deletion batch, check, audit. */
const TENANT_QUERIES = SERVICE_TENANT_REVOKE_LIMIT + 13 + 1 + 1;
/** Each revocation sends at most 2 requests, each with its two DNS lookups. */
const TENANT_FETCHES = SERVICE_TENANT_REVOKE_LIMIT * 2 * 3;
/** Owners with an active webhook subscription and more due deliveries than one run claims for them. */
const LISTENERS = 3;
/** The webhook receiver of every listener; it accepts each delivery. */
const WEBHOOK_URL = 'https://hooks.example.com/agentkit';
/**
 * The events steps at an allowance of `deliveries`, all due: the purge of one table, then the claim,
 * the load and one outcome batch of n + 1 statements. An allowance of 0 claims nothing.
 */
const eventQueries = (deliveries: number) => 1 + (deliveries > 0 ? 3 + deliveries : 0);
/** Each delivery is one POST with its two DNS lookups. */
const eventFetches = (deliveries: number) => deliveries * 3;

/** The newest schema migration; its 4 idempotent statements apply again with their record in one batch. */
const NEWEST_MIGRATION = '0013_artifacts';
const NEWEST_MIGRATION_STATEMENTS = 4 + 1;

afterEach(() => vi.restoreAllMocks());

/** A DNS-over-HTTPS answer with one public address per record type. */
function dohAnswer(url: URL): Response {
  const type = url.searchParams.get('type');
  const data = type === 'AAAA' ? '2606:2800:220:1:248:1893:25c8:1946' : '93.184.216.34';
  return Response.json({ Status: 0, Answer: [{ type: type === 'AAAA' ? 28 : 1, data }] });
}

/** `oauth` holds an expired access token to renew; `oauth_revoked` one whose renewal is refused. */
type Upstream = 'healthy' | 'paginating' | 'redirecting' | 'oauth' | 'oauth_revoked';

/**
 * One cron run in the worst queue state: more due connections than the limit, alternating between
 * owner-0 (served by `owner0`) and owner-1 (healthy), audit, payload and counter backlogs larger
 * than one run purges, and an orphaned bookkeeping row. Counts every D1 call, upstream fetch and
 * DNS-over-HTTPS lookup.
 */
async function worstCaseRun(
  owner0: Upstream,
  contention: {
    owner1?: Upstream;
    leaseHeld?: boolean;
    leaseKept?: boolean;
    content?: boolean;
    /** Connections the run refreshes: 2 (one per owner) unless given; null runs the default. */
    limit?: number | null;
    /** OAuth grants held by a service tenant idle past the purge age; no such tenant when absent. */
    idleTenantGrants?: number;
    /** The idle tenant's grants name a revocation endpoint that refuses every connection. */
    revocationDown?: boolean;
    /** Idle tenant credentials sealed under a key the keyring no longer holds. */
    unreadableGrants?: number;
    /** A catalog refresh job on another owner-0 connection, abandoned by a stopped runtime. */
    abandonedJob?: boolean;
    /** Every connection was refreshed just now, so none is due. */
    fresh?: boolean;
    /** The OAuth upstream answers its first request with 401, then accepts the token again. */
    rejectOnce?: boolean;
    /**
     * `MCP_EVENTS_ENABLED`, with {@link LISTENERS} owners each holding an active subscription and
     * three due deliveries; `connected` also marks every refreshed connection connected, so a failed
     * refresh records `mcp.server.disconnected` in its failure batch; `drift` gives every refreshed
     * connection a stored catalog whose tools the refresh redefines, so a successful refresh records
     * `mcp.tool.schema_changed` in its catalog batch.
     */
    events?: { connected?: boolean; drift?: boolean };
    /** The OAuth upstream refuses every connection, so a refresh fails after renewing its grant. */
    upstreamDown?: boolean;
    /** The run budget passed to the run; the configured `free` one when absent. */
    runBudget?: RunCost;
    /**
     * Binds artifact storage holding this many expired artifacts, more than one run collects, so the
     * run includes the artifact GC step; no storage is bound when absent.
     */
    expiredArtifacts?: number;
    /**
     * When the run happens: {@link NOW}, the first minute of a UTC hour, unless given. The artifact GC
     * runs first in an hour's first 15 minutes and last otherwise.
     */
    at?: number;
    /** The newest migration is recorded as not applied, so the run applies it again first. */
    pendingMigration?: boolean;
  } = {},
) {
  const at = contention.at ?? NOW;
  const limit = contention.limit === undefined ? 2 : contention.limit;
  const raw = openNodeSqlite();
  await ensureSchema(raw);
  /** Upstream and DNS-over-HTTPS fetches, and the artifact storage calls charged as fetches. */
  const fetches = { upstream: 0, doh: 0, storage: 0 };
  const webhooks: string[] = [];
  const upstreams = new Map<string, ReturnType<typeof createFakeUpstream>>();
  const redirecting = new Set<string>();
  const resolver = createDohResolver({
    fetch: async (input) => {
      fetches.doh += 1;
      return dohAnswer(new URL(String(input)));
    },
  });
  const oauth = createFakeOAuth({ now: at }, contention.content ? { content: {} } : {});
  const oauthHosts = new Set([new URL(OAUTH_UPSTREAM_URL).hostname, new URL(AS_ISSUER).hostname]);
  let rejected = false;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    fetches.upstream += 1;
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (contention.rejectOnce && !rejected && request.url.startsWith(OAUTH_UPSTREAM_URL)) {
      rejected = true;
      return new Response('expired', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="upstream"' } });
    }
    if (contention.upstreamDown && url.hostname === new URL(OAUTH_UPSTREAM_URL).hostname) {
      throw new TypeError('connection refused');
    }
    if (oauthHosts.has(url.hostname)) return oauth.fetch(request);
    if (url.hostname === new URL(WEBHOOK_URL).hostname) {
      webhooks.push(request.headers.get('webhook-id') ?? '');
      return new Response(null, { status: 204 });
    }
    // An ordinary same-origin trailing-slash redirect.
    if (redirecting.has(url.hostname) && url.pathname === '/mcp') {
      return new Response(null, { status: 307, headers: { location: `${url.origin}/mcp/` } });
    }
    const upstream = upstreams.get(url.hostname);
    if (!upstream) throw new TypeError('unknown host');
    return upstream.fetch(request);
  };
  // Another runtime holds every refresh lease and gives it up, without storing a grant, during the
  // last pause the waiting run makes, so the run renews after the longest wait.
  let pauses = 0;
  const sleep = async () => {
    pauses += 1;
    if (contention.leaseKept || pauses % OAUTH_LEASE_WAITS !== 0) return;
    // Only the connection this run has claimed (or a job it resumed), so the next one still finds
    // its lease held.
    await raw
      .prepare(
        `UPDATE upstream_credentials SET refresh_lease_until = NULL WHERE connection_id IN (
           SELECT connection_id FROM catalog_refresh_state WHERE lease_until IS NOT NULL
           UNION SELECT target FROM jobs WHERE lease_id IS NOT NULL AND lease_id <> 'stopped-runtime')`,
      )
      .run();
  };
  const options: GatewayModuleOptions = { fetch, resolver, now: () => at, sleep };
  const config = parseConfig(
    {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://as.test',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ...(contention.events ? { MCP_EVENTS_ENABLED: 'true' } : {}),
    },
    { version: '0.0.0-test' },
  );
  const authenticate = async () => new Response(null, { status: 401 });

  const setup = await contextLoader(options)({ config, db: raw, audit: sqlAuditSink(raw), authenticate });
  const ids = new Map<string, string>();
  for (let i = 0; i < 9; i++) {
    const owner = `owner-${i % 2}`;
    const kind = owner === 'owner-0' ? owner0 : (contention.owner1 ?? 'healthy');
    const host = `u${i}.example`;
    upstreams.set(
      host,
      kind === 'paginating'
        ? createFakeUpstream({ requiredKey: API_KEY, toolCount: 9, pageSize: 2 })
        : createFakeUpstream({
            requiredKey: API_KEY,
            tools: () => defaultTools(),
            ...(contention.content ? { content: {} } : {}),
          }),
    );
    if (kind === 'redirecting') redirecting.add(host);
    const oauthKind = kind === 'oauth' || kind === 'oauth_revoked';
    const added = await setup.connections.add(owner, {
      name: `u${i}`,
      url: oauthKind ? OAUTH_UPSTREAM_URL : `https://${host}/mcp`,
      credential: parseCredential(CREDENTIAL),
    });
    if (oauthKind) {
      // A grant whose access token has expired, so the scheduled refresh must renew it first.
      const tokens = oauth.issueTokens('budget-client');
      await setup.connections.setCredential(owner, added.id, {
        type: 'oauth',
        oauth: {
          issuer: AS_ISSUER,
          tokenEndpoint: `${AS_ISSUER}/token`,
          resource: OAUTH_UPSTREAM_URL,
          client: { id: 'budget-client', authMethod: 'none', registration: 'dynamic' },
          accessToken: tokens.access,
          refreshToken: tokens.refresh,
          expiresAt: at - 1,
          obtainedAt: at - DAY,
        },
      });
    }
    ids.set(added.id, owner);
  }
  if (contention.idleTenantGrants !== undefined) {
    const principal = {
      subject: IDLE_CLIENT,
      clientId: IDLE_CLIENT,
      scopes: [],
      expiresAt: 0,
      kind: 'service' as const,
      serviceOwner: { type: 'user' as const, id: 'owner-9' },
    };
    await touchServiceTenant(raw, principal, at - SERVICE_TENANT_PURGE_IDLE_MS - DAY);
    for (let i = 0; i < contention.idleTenantGrants; i++) {
      const added = await setup.connections.add(IDLE_CLIENT, {
        name: `idle${i}`,
        url: OAUTH_UPSTREAM_URL,
        credential: parseCredential(CREDENTIAL),
      });
      const tokens = oauth.issueTokens('idle-client');
      await setup.connections.setCredential(IDLE_CLIENT, added.id, {
        type: 'oauth',
        oauth: {
          issuer: AS_ISSUER,
          tokenEndpoint: `${AS_ISSUER}/token`,
          revocationEndpoint: contention.revocationDown ? DOWN_REVOCATION : `${AS_ISSUER}/revoke`,
          resource: OAUTH_UPSTREAM_URL,
          client: { id: 'idle-client', authMethod: 'none', registration: 'dynamic' },
          accessToken: tokens.access,
          refreshToken: tokens.refresh,
          obtainedAt: at - 40 * DAY,
        },
      });
    }
  }
  if (contention.unreadableGrants) {
    await raw
      .prepare(
        `UPDATE upstream_credentials SET key_id = 'retired' WHERE connection_id IN (
           SELECT connection_id FROM upstream_credentials WHERE owner = ? ORDER BY connection_id LIMIT ?)`,
      )
      .bind(IDLE_CLIENT, contention.unreadableGrants)
      .run();
  }
  if (owner0 === 'oauth_revoked') oauth.revokeAllRefreshTokens();
  if (contention.leaseHeld) {
    await raw
      .prepare('UPDATE upstream_credentials SET refresh_lease_until = ?')
      .bind(at + 30_000)
      .run();
  }
  await markCatalogStale(raw, 'owner-gone', 'removed-connection', at - DAY);
  const insert = raw.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')");
  const payload = raw.prepare("INSERT INTO audit_payloads (event_id, at, payload) VALUES (?, ?, '{}')");
  await raw.batch(
    Array.from({ length: 1_500 }, (_, i) => [
      insert.bind(`old-${i}`, at - 400 * DAY),
      payload.bind(`old-${i}`, at - 400 * DAY),
    ]).flat(),
  );
  // Expired rate limit counters past one delete batch.
  const expiredCounter = raw.prepare(
    "INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at) VALUES ('o', 'tool_call', 60000, ?, 1, ?)",
  );
  await raw.batch(Array.from({ length: 600 }, (_, i) => expiredCounter.bind(i, at - DAY)));

  if (contention.events) {
    const events = setup.events;
    if (!events) throw new Error('events service missing with MCP_EVENTS_ENABLED');
    if (contention.events.connected) await raw.prepare("UPDATE upstream_connections SET status = 'connected'").run();
    if (contention.events.drift) {
      const stored = raw.prepare(
        `INSERT INTO catalog_tools (connection_id, owner, name, revision, input_schema, fingerprint, approved_fingerprint,
           risk, state, enabled, discovered_at)
         VALUES (?, ?, ?, 1, '{}', 'previous', 'previous', 'unknown', 'active', 1, ?)`,
      );
      await raw.batch(
        [...ids].flatMap(([id, owner]) =>
          ['whoami', ...defaultTools().map((tool) => tool.name)].map((name) => stored.bind(id, owner, name, at - DAY)),
        ),
      );
    }
    const statements: SqlStatement[] = [];
    for (let l = 0; l < LISTENERS; l++) {
      const owner = `listener-${l}`;
      // A disabled connection the events are about: their subject stays visible, and it is never refreshed.
      const watched = await setup.connections.add(owner, {
        name: 'watched',
        url: `https://w${l}.example/mcp`,
        credential: parseCredential(CREDENTIAL),
      });
      await raw.prepare('UPDATE upstream_connections SET enabled = 0 WHERE id = ?').bind(watched.id).run();
      const created = await events.subscriptions.create(owner, 'console', WEBHOOK_URL, ['mcp.server.disconnected']);
      if (!created || !(await events.subscriptions.activate(owner, created.row.id))) {
        throw new Error('subscription not stored');
      }
      for (let e = 0; e < 3; e++) {
        statements.push(
          ...eventStatements(raw, {
            id: `evt_${l}_${e}`,
            owner,
            type: 'mcp.server.disconnected',
            subject: `connections/${watched.id}`,
            data: { connectionId: watched.id, status: 'error', errorCode: 'transport_error' },
            occurredAt: at,
            expiresAt: at + DAY,
          }),
        );
      }
    }
    await raw.batch(statements);
  }
  if (contention.abandonedJob) {
    // u2 is owner-0's second connection, so the job needs its own renewal on an OAuth upstream.
    const target = [...ids.entries()].filter(([, owner]) => owner === 'owner-0')[1]?.[0];
    if (!target) throw new Error('no second owner-0 connection');
    const created = await createJob(
      raw,
      {
        principal: { owner: 'owner-0', clientId: 'agent', grantId: null },
        requiredScope: 'mcp:discover',
        kind: 'catalog_refresh',
        target,
        params: {},
        origin: 'mcp',
        ttlMs: 60 * 60_000,
        pollIntervalMs: 2_000,
        maxActivePerOwner: 5,
      },
      at - JOB_LEASE_MS,
    );
    if (!created.ok) throw new Error(created.reason);
    await claimJob(raw, created.job.id, { id: 'stopped-runtime', until: at - 1 }, at - JOB_LEASE_MS);
  }
  if (contention.fresh) {
    await raw.prepare('UPDATE upstream_connections SET last_refreshed_at = ?').bind(at).run();
  }
  const bucket = memoryR2Bucket();
  if (contention.expiredArtifacts) {
    const artifact = raw.prepare(
      `INSERT INTO artifacts (id, owner, client_id, storage_key, mime_type, size, origin, status, sealed_meta,
         ttl_ms, created_at, updated_at, expires_at)
       VALUES (?, 'owner-0', 'agent', ?, 'text/plain', 1, 'upload', 'ready', '{}', 60000, ?, ?, ?)`,
    );
    const seeded = Array.from({ length: contention.expiredArtifacts }, (_, i) => ({
      id: `art_${i}`,
      key: newStorageKey(),
    }));
    await raw.batch(seeded.map(({ id, key }) => artifact.bind(id, key, at - DAY, at - DAY, at - 1)));
    for (const { key } of seeded) bucket.objects.set(key, new Uint8Array([1]));
  }
  const artifactStorage = contention.expiredArtifacts ? createR2ArtifactStorage(bucket.bucket) : undefined;
  // A fresh services object, as each cron invocation builds, so schema checks are counted too.
  const run = async () => {
    const { db, counter } = countingDatabase(raw);
    const deletes = bucket.calls.delete;
    const services: ModuleServices = {
      config,
      db,
      audit: sqlAuditSink(db),
      authenticate,
      ...(artifactStorage ? { artifactStorage } : {}),
    };
    const result = await createGatewayModule(options).runScheduled(services, {
      now: at,
      ...(limit === null ? {} : { limit }),
      ...(contention.runBudget ? { runBudget: contention.runBudget } : {}),
    });
    fetches.storage += bucket.calls.delete - deletes;
    return { result, counter };
  };
  if (contention.pendingMigration) {
    await raw.prepare('DELETE FROM schema_migrations WHERE id = ?').bind(NEWEST_MIGRATION).run();
  }
  const { result, counter } = await run();
  return {
    raw,
    setup,
    ids,
    result,
    counter,
    fetches,
    webhooks,
    oauth,
    pauses: () => pauses,
    run,
    objects: bucket.objects,
  };
}

type Counter = ReturnType<typeof countingDatabase>['counter'];

/**
 * D1 queries with every statement of a batch counted as one query, except the catalog batch, whose
 * statement count follows the upstream's catalog and which counts as one call (the documented D1
 * rule for `db.batch()`). Event statements a producer adds to the catalog batch still count each.
 */
function queries(counter: Counter): number {
  const isEvent = (sql: string) => /^INSERT OR IGNORE INTO event_(outbox|deliveries)\b/.test(sql);
  const catalogExtra = counter.batches
    .filter((batch) => batch.some((sql) => /^(INSERT INTO|UPDATE) catalog_(tools|items)\b/.test(sql)))
    .reduce((sum, batch) => sum + batch.length - 1 - batch.filter(isEvent).length, 0);
  return counter.executed - catalogExtra;
}

/**
 * Within the Workers Free limits, and within the run budget: what the run actually made never
 * exceeds the worst cases it charged, so the budget's accounting covers every query and fetch.
 */
function expectWithinFreeLimits(
  counter: Counter,
  fetches: { upstream: number; doh: number; storage: number },
  result: GatewayMaintenanceResult,
) {
  const fetched = fetches.upstream + fetches.doh + fetches.storage;
  expect(counter.calls).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(queries(counter)).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(fetched).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
  expect(queries(counter)).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries - result.budgetRemaining.queries);
  expect(fetched).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.fetches - result.budgetRemaining.fetches);
}

/** The audit details of one action, oldest first. */
async function auditDetails(raw: SqlDatabase, action: string) {
  const { results } = await raw
    .prepare('SELECT detail FROM audit_events WHERE action = ? ORDER BY at, rowid')
    .bind(action)
    .all<{ detail: string }>();
  return results.map((row) => JSON.parse(row.detail) as Record<string, unknown>);
}

/** Rows a table still holds for the idle service tenant. */
async function idleRows(raw: SqlDatabase, table: string): Promise<number> {
  const row = await raw
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ?`)
    .bind(IDLE_CLIENT)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The refresh audit events of the run, with the owner of each connection. */
async function refreshEvents(raw: SqlDatabase, ids: Map<string, string>) {
  const { results } = await raw
    .prepare("SELECT target, outcome, detail FROM audit_events WHERE action = 'gateway.connection.refresh'")
    .all<{ target: string; outcome: string; detail: string }>();
  return results.map((row) => ({
    owner: ids.get(row.target),
    outcome: row.outcome,
    code: (JSON.parse(row.detail) as { code?: string }).code,
  }));
}

describe('scheduled maintenance budget', () => {
  it('renews an expired OAuth grant within the budget and refreshes with the new token', async () => {
    const { raw, setup, ids, result, counter, fetches, oauth } = await worstCaseRun('oauth');

    expectWithinFreeLimits(counter, fetches, result);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    // The renewal costs the lease, the write storing the renewed grant (which releases the lease),
    // its audit row and one token request with its two DNS lookups.
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 7 * 2 + 3,
      upstream: 4 * 2 + 1,
      doh: 2 * (4 * 2 + 1),
    });
    expect(oauth.tokenRequests.map((form) => form.get('grant_type'))).toEqual(['refresh_token']);
    expect(await refreshEvents(raw, ids)).toEqual(
      expect.arrayContaining([
        { owner: 'owner-0', outcome: 'success', code: undefined },
        { owner: 'owner-1', outcome: 'success', code: undefined },
      ]),
    );
    // Exactly the refreshed connection now holds a renewed grant; the others were never touched.
    const expiries = await Promise.all(
      [...ids]
        .filter(([, owner]) => owner === 'owner-0')
        .map(async ([id]) => (await setup.connections.peekCredential('owner-0', id))?.oauth?.expiresAt ?? 0),
    );
    expect(expiries.filter((expiry) => expiry > NOW)).toHaveLength(1);
    // The renewal is recorded as the scheduler's, with security retention.
    const { results: renewals } = await raw
      .prepare(
        "SELECT subject, client_id, target, outcome, retention_class FROM audit_events WHERE action = 'gateway.connection.renew'",
      )
      .all<Record<string, string | null>>();
    expect(renewals).toHaveLength(1);
    expect(renewals[0]).toMatchObject({
      subject: 'owner-0',
      client_id: SCHEDULER_CLIENT_ID,
      outcome: 'success',
      retention_class: null,
    });
    expect(ids.get(renewals[0]?.target ?? '')).toBe('owner-0');
  });

  it('waits for a refresh lease another runtime holds, then renews, within the budget', async () => {
    const { result, counter, fetches, oauth, pauses } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
    });

    expectWithinFreeLimits(counter, fetches, result);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    expect(pauses()).toBe(2 * OAUTH_LEASE_WAITS);
    // Per connection: each wait is a refused lease and a re-read, then the lease, the write and the
    // renewal's audit row.
    const renewal = 2 * OAUTH_LEASE_WAITS + 3;
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 2 * (7 + renewal),
      upstream: 2 * (4 + 1),
      doh: 2 * 2 * (4 + 1),
    });
    expect(oauth.tokenRequests.map((form) => form.get('grant_type'))).toEqual(['refresh_token', 'refresh_token']);
    // The documented worst case adds the store's lost compare-and-swap rounds (two writes, two
    // reads and a final read, instead of one write and the audit row a stored renewal writes):
    // 7 + 4 + 1 + 5 = 17 queries per connection.
    expect(counter.calls + 2 * 3).toBe(RUN_QUERIES + 2 * CONNECTION_QUERIES);
    // Two connections at worst fit; a run with idle tenant work refreshes one connection fewer.
    expect(RUN_QUERIES + 2 * CONNECTION_QUERIES).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    expect(RUN_QUERIES + TENANT_QUERIES + CONNECTION_QUERIES).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  });

  it('defers a connection whose grant another runtime keeps renewing, leaving its state alone', async () => {
    const { raw, setup, ids, result, counter, fetches, oauth, pauses } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      leaseKept: true,
    });

    expectWithinFreeLimits(counter, fetches, result);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 0, failed: 0, deferred: 2, renewalBusy: 2 });
    expect(pauses()).toBe(2 * OAUTH_LEASE_WAITS);
    // Nothing was sent: no token request, no upstream request.
    expect(oauth.tokenRequests).toHaveLength(0);
    expect(fetches.upstream).toBe(0);
    // No status, error, refresh audit or backoff change; the claims are undone and both stay due.
    for (const [id, owner] of ids) {
      const connection = await setup.connections.get(owner, id);
      expect(connection).toMatchObject({ status: 'pending', lastError: null, lastErrorCode: null });
    }
    expect(await refreshEvents(raw, ids)).toEqual([]);
    const { results: state } = await raw
      .prepare('SELECT failures, attempted_at, lease_until, stale_since FROM catalog_refresh_state WHERE owner <> ?')
      .bind('owner-gone')
      .all<{ failures: number; attempted_at: number | null; lease_until: number | null }>();
    expect(state).toHaveLength(2);
    for (const row of state)
      expect(row).toEqual({ failures: 0, attempted_at: null, lease_until: null, stale_since: null });
    // Per connection: the claim, the credential read, a refused lease and a re-read before each
    // pause and once more after the last, and the write undoing the claim.
    expect(counter.calls).toBe(11 + 2 * (1 + 1 + 2 * (OAUTH_LEASE_WAITS + 1) + 1));
  });

  it('moves a connection whose renewal is refused with invalid_grant to auth_required', async () => {
    const { raw, setup, ids, result, counter, fetches } = await worstCaseRun('oauth_revoked');

    expectWithinFreeLimits(counter, fetches, result);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 1, failed: 1 });
    expect(await refreshEvents(raw, ids)).toEqual(
      expect.arrayContaining([
        { owner: 'owner-0', outcome: 'error', code: 'auth_required' },
        { owner: 'owner-1', outcome: 'success', code: undefined },
      ]),
    );
    const statuses = await Promise.all(
      [...ids].map(async ([id, owner]) => ({ owner, connection: await setup.connections.get(owner, id) })),
    );
    const failed = statuses.filter(({ connection }) => connection?.status === 'auth_required');
    expect(failed.map(({ owner, connection }) => [owner, connection?.lastErrorCode])).toEqual([
      ['owner-0', 'auth_required'],
    ]);
    // The refused refresh token is dropped, so it is not presented again.
    const credential = await setup.connections.peekCredential('owner-0', failed[0]?.connection?.id ?? '');
    expect(credential?.oauth?.refreshToken).toBeUndefined();
  });

  it('keeps the default run within the Workers Free per-invocation D1 query and subrequest limits', async () => {
    const { result, counter, fetches } = await worstCaseRun('healthy', { limit: null });

    expect(result.failed).toEqual([]);
    // The job upkeep batch fits next to the connection; resuming a job at its worst case does not.
    expect(result.deferred).toEqual(['job_recovery']);
    expect(result.refresh).toMatchObject({
      selected: SCHEDULED_REFRESH_DEFAULTS.limit,
      refreshed: SCHEDULED_REFRESH_DEFAULTS.limit,
      orphansDeleted: 1,
    });
    expect(result.purge).toMatchObject({
      deleted: 1_000,
      payloadsDeleted: 1_000,
      rateLimitCountersDeleted: 500,
      complete: false,
    });
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 7 * SCHEDULED_REFRESH_DEFAULTS.limit + 1 + CACHE_CLEAR_QUERIES,
      upstream: SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
      doh: 2 * SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
    });
    expectWithinFreeLimits(counter, fetches, result);
    // The audit purge runs before any refresh work, so retention never waits on the refresh budget.
    const purgeAt = counter.statements.findIndex((sql) => sql.startsWith('DELETE FROM audit_events'));
    const claimAt = counter.statements.findIndex((sql) => sql.startsWith('INSERT INTO catalog_refresh_state'));
    expect(purgeAt).toBeGreaterThanOrEqual(0);
    expect(purgeAt).toBeLessThan(claimAt);
  });

  it('lists the optional catalogs of upstreams that advertise them within the budget', async () => {
    const { raw, result, counter, fetches } = await worstCaseRun('healthy', { content: true });

    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    // One more request per advertised list (prompts, resources, templates); the items are written
    // in the catalog batch, so the D1 count does not change.
    const requests = SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3;
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 7 * 2,
      upstream: requests * 2,
      doh: 2 * requests * 2,
    });
    expectWithinFreeLimits(counter, fetches, result);
    const stored = await raw.prepare('SELECT kind, COUNT(*) AS n FROM catalog_items GROUP BY kind ORDER BY kind').all();
    expect(stored.results).toEqual([
      { kind: 'prompt', n: 4 },
      { kind: 'resource', n: 6 },
      { kind: 'resource_template', n: 4 },
    ]);
  });

  it('renews OAuth grants under a held lease and lists every optional catalog within the budget', async () => {
    const { result, counter, fetches } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      content: true,
    });

    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    expectWithinFreeLimits(counter, fetches, result);
    // Per connection: 7 upstream requests and one token request, each with two DNS lookups.
    expect(fetches.upstream + fetches.doh).toBe(2 * 3 * (SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3 + 1));
  });

  it('leaves real headroom in the default run even in its worst case', async () => {
    // Whichever connection the rotation picks is OAuth, waits for a held lease, renews and lists
    // every optional catalog.
    const { result, counter, fetches } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      content: true,
      limit: null,
    });
    expect(SCHEDULED_REFRESH_DEFAULTS.limit).toBe(1);
    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1, failed: 0 });
    // 7 upstream requests and one token request, each with two DNS lookups: 24 of 50 subrequests.
    expect(fetches.upstream + fetches.doh).toBe(3 * (SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3 + 1));
    expect(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION - (fetches.upstream + fetches.doh)).toBeGreaterThanOrEqual(25);
    // The run's own 11 queries plus at most 17 for the connection: 28 of 50.
    expect(counter.calls).toBeLessThanOrEqual(11 + 17);
    expect(FREE_D1_QUERIES_PER_INVOCATION - counter.calls).toBeGreaterThanOrEqual(22);
  });

  it("revokes an idle service tenant's grants and deletes it within the budget at the default limit", async () => {
    // The worst connection again, plus a tenant holding as many grants as one run revokes.
    const worst = { owner1: 'oauth', leaseHeld: true, content: true, limit: null } as const;
    const baseline = await worstCaseRun('oauth', worst);
    const { raw, result, counter, fetches, oauth } = await worstCaseRun('oauth', {
      ...worst,
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
    });

    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    // Both tokens of every grant were revoked before the tenant was deleted.
    expect(oauth.revoked).toHaveLength(2 * SERVICE_TENANT_REVOKE_LIMIT);
    for (const table of ['upstream_connections', 'upstream_credentials']) expect(await idleRows(raw, table)).toBe(0);
    expect(await auditDetails(raw, 'gateway.service_tenant.purge')).toEqual([
      expect.objectContaining({
        connections: 2,
        grantsAttempted: 2,
        grantsConfirmed: 2,
        grantsUnreadable: 0,
        serviceOwner: 'user:owner-9',
      }),
    ]);
    // The tenant work costs exactly its documented share, each batched statement counted. Without
    // it the baseline also ran the job upkeep batch and the response cache clear, which the tenant
    // run, its budget spent, leaves for the next run.
    expect(baseline.result.deferred).toEqual(['job_recovery']);
    expect(result.deferred).toEqual(['job_maintenance', 'job_recovery']);
    expect(queries(counter) - queries(baseline.counter)).toBe(
      TENANT_QUERIES - JOB_MAINTENANCE_COST.queries - CACHE_CLEAR_QUERIES,
    );
    const total = (f: typeof fetches) => f.upstream + f.doh;
    expect(total(fetches) - total(baseline.fetches)).toBe(TENANT_FETCHES);
    expectWithinFreeLimits(counter, fetches, result);
    // With the connection's lost compare-and-swap rounds as well: 11 + 17 + 17 = 45 of 45 queries,
    // and 12 + 24 = 36 of 50 fetches.
    expect(RUN_QUERIES + TENANT_QUERIES + CONNECTION_QUERIES).toBe(45);
    expect(TENANT_FETCHES + 3 * (SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3 + 1)).toBe(36);
  });

  it('gives up one connection of a limit of 2 to idle tenant work, staying within the budget', async () => {
    const worst = { owner1: 'oauth', leaseHeld: true, content: true, limit: 2 } as const;
    const plain = await worstCaseRun('oauth', worst);
    expect(plain.result.refresh).toMatchObject({ selected: 2, refreshed: 2 });
    expectWithinFreeLimits(plain.counter, plain.fetches, plain.result);

    const { result, counter, fetches } = await worstCaseRun('oauth', {
      ...worst,
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
    });
    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expectWithinFreeLimits(counter, fetches, result);
    // At worst: 11 + 2 × 17 = 45 queries without tenant work, 11 + 17 + 17 = 45 with it.
    expect(RUN_QUERIES + 2 * CONNECTION_QUERIES).toBe(45);
  });

  it('revokes a tenant holding more grants than one run may revoke over several runs, then deletes it', async () => {
    const { raw, result, counter, fetches, oauth, run } = await worstCaseRun('healthy', {
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT + 1,
    });

    // The first run revokes as many as it may, drops those credentials and keeps the tenant.
    expect(result).toMatchObject({ serviceTenantsPurged: 0, failed: [] });
    expect(result.refresh).toMatchObject({ selected: 1 });
    expectWithinFreeLimits(counter, fetches, result);
    expect(oauth.revoked).toHaveLength(2 * SERVICE_TENANT_REVOKE_LIMIT);
    expect(await idleRows(raw, 'upstream_credentials')).toBe(1);
    expect(await idleRows(raw, 'upstream_connections')).toBe(SERVICE_TENANT_REVOKE_LIMIT + 1);
    expect(await auditDetails(raw, 'gateway.service_tenant.revoke')).toEqual([
      expect.objectContaining({ reason: 'inactive', grantsAttempted: 2, grantsConfirmed: 2, grantsUnreadable: 0 }),
    ]);

    // The next run revokes the last grant and deletes the tenant.
    const next = await run();
    expect(next.result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    expect(oauth.revoked).toHaveLength(2 * (SERVICE_TENANT_REVOKE_LIMIT + 1));
    expect(await idleRows(raw, 'upstream_connections')).toBe(0);
    expect(await auditDetails(raw, 'gateway.service_tenant.purge')).toEqual([
      expect.objectContaining({ connections: 3, grantsAttempted: 1, grantsConfirmed: 1, grantsUnreadable: 0 }),
    ]);
  });

  it('still deletes an idle tenant whose revocations fail, logging no secret', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { raw, result, counter, fetches } = await worstCaseRun('healthy', {
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
      revocationDown: true,
    });

    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    expectWithinFreeLimits(counter, fetches, result);
    expect(await idleRows(raw, 'upstream_credentials')).toBe(0);
    expect(await auditDetails(raw, 'gateway.service_tenant.purge')).toEqual([
      expect.objectContaining({ grantsAttempted: 2, grantsConfirmed: 0, grantsUnreadable: 0 }),
    ]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ schema: 'log/v1', event: 'grant_revocation_unconfirmed' }),
    );
    const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(logged).not.toContain(IDLE_CLIENT);
    expect(logged).not.toMatch(/token|revoke-down/i);
  });

  it('deletes an unreadable credential without contacting the upstream and counts it apart', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { raw, result, oauth } = await worstCaseRun('healthy', {
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
      unreadableGrants: 1,
    });

    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    // Only the readable grant reached the authorization server (its two tokens).
    expect(oauth.revoked).toHaveLength(2);
    expect(await idleRows(raw, 'upstream_credentials')).toBe(0);
    expect(await auditDetails(raw, 'gateway.service_tenant.purge')).toEqual([
      expect.objectContaining({ grantsAttempted: 1, grantsConfirmed: 1, grantsUnreadable: 1 }),
    ]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ schema: 'log/v1', event: 'grant_deleted_unrevoked' }),
    );
  });

  for (const kind of ['paginating', 'redirecting'] as const) {
    it(`stays within the budget with a ${kind} upstream and charges it to its own owner`, async () => {
      const { raw, setup, ids, result, counter, fetches } = await worstCaseRun(kind);

      expectWithinFreeLimits(counter, fetches, result);
      expect(result.refresh).toMatchObject({ selected: 2, refreshed: 1, failed: 1 });
      expect(await refreshEvents(raw, ids)).toEqual(
        expect.arrayContaining([
          { owner: 'owner-0', outcome: 'error', code: 'budget_exceeded' },
          { owner: 'owner-1', outcome: 'success', code: undefined },
        ]),
      );
      // The other owner's healthy connection is refreshed, and nobody's status says "error":
      // the budget, not the upstream, stopped the refresh. The over-budget connection shows why.
      const shown: { owner: string; lastError: string }[] = [];
      for (const [id, owner] of ids) {
        const connection = await setup.connections.get(owner, id);
        expect(connection?.status).not.toBe('error');
        if (connection?.lastError) shown.push({ owner, lastError: connection.lastError });
      }
      expect(shown).toEqual([{ owner: 'owner-0', lastError: BUDGET_EXCEEDED.message }]);
      // Its health names the code and tells the owner to refresh it by hand.
      for (const [id, owner] of ids) {
        const connection = await setup.connections.get(owner, id);
        if (!connection?.lastError) continue;
        expect(connection.lastErrorCode).toBe('budget_exceeded');
        expect(diagnosticHint(connection)).toContain(`/api/v1/connections/${id}/refresh`);
      }
      // The over-budget connection backs off like any failure.
      const { results } = await raw
        .prepare('SELECT owner, failures FROM catalog_refresh_state WHERE failures > 0')
        .all<{ owner: string; failures: number }>();
      expect(results).toEqual([{ owner: 'owner-0', failures: 1 }]);
    });
  }
});

describe('scheduled maintenance budget with an abandoned job', () => {
  const job = (raw: SqlDatabase) =>
    raw.prepare('SELECT status, attempts, lease_until, status_message, result FROM jobs').first<{
      status: string;
      attempts: number;
      lease_until: number | null;
      status_message: string;
      result: string;
    }>();

  it('resumes an abandoned job in its worst case when no catalog is due, within the budget', async () => {
    // The job's connection is OAuth, waits for a held lease, renews and lists every optional catalog.
    const { raw, result, counter, fetches } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      content: true,
      limit: null,
      abandonedJob: true,
      fresh: true,
    });

    expect(result.failed).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(result.refresh).toMatchObject({ selected: 0 });
    expect(result.jobs).toMatchObject({ recovered: 1, deferred: 0 });
    const resumed = await job(raw);
    expect(resumed).toMatchObject({ status: 'completed', attempts: 2 });
    // It renewed after the lease waits and refreshed, rather than answering renewal_busy.
    expect(JSON.parse(resumed?.result ?? '{}').isError).toBeUndefined();
    expectWithinFreeLimits(counter, fetches, result);
    // 7 upstream requests and one token request, each with two DNS lookups, as a scheduled connection.
    expect(fetches.upstream + fetches.doh).toBe(JOB_RECOVERY_COST.fetches);
  });

  it('leaves an abandoned job pending while the refresh takes the budget, then resumes it', async () => {
    const { raw, result, counter, fetches, run } = await worstCaseRun('oauth', { limit: null, abandonedJob: true });

    expect(result.failed).toEqual([]);
    expect(result.refresh).toMatchObject({ selected: SCHEDULED_REFRESH_DEFAULTS.limit });
    expect(result.deferred).toEqual(['job_recovery']);
    expect(result.jobs).toMatchObject({ recovered: 0, deferred: 0 });
    expectWithinFreeLimits(counter, fetches, result);
    // Untouched, so nothing is lost: still working, its attempt not counted.
    expect(await job(raw)).toMatchObject({ status: 'working', attempts: 1 });

    // A later run with no catalog due resumes it.
    await raw.prepare('UPDATE upstream_connections SET last_refreshed_at = ?').bind(NOW).run();
    const next = await run();
    expect(next.result.jobs).toMatchObject({ recovered: 1 });
    expect(await job(raw)).toMatchObject({ status: 'completed', attempts: 2 });
  });

  it('gives back a resumed job whose OAuth upstream answers 401, without a second renewal or retry', async () => {
    const { raw, result, counter, fetches, oauth, run } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      limit: null,
      abandonedJob: true,
      fresh: true,
      rejectOnce: true,
    });

    expect(result.failed).toEqual([]);
    expect(result.jobs).toMatchObject({ recovered: 0, deferred: 1 });
    // Only the renewal before listing: the 401 is neither renewed nor retried within the run.
    expect(oauth.tokenRequests).toHaveLength(1);
    expectWithinFreeLimits(counter, fetches, result);
    expect(await job(raw)).toMatchObject({ status: 'working', attempts: 2, lease_until: NOW });

    // Not lost, and not stopped by the cron either: its next attempt is its last, which the cron
    // leaves to a status poll's unbounded attempt.
    const next = await run();
    expect(next.result.jobs).toMatchObject({ recovered: 0, deferred: 0 });
    expect(await job(raw)).toMatchObject({ status: 'working', attempts: 2 });
  });

  it('gives back a resumed job whose grant another runtime keeps renewing, instead of ending it', async () => {
    const { raw, result, counter, fetches, oauth } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      leaseKept: true,
      limit: null,
      abandonedJob: true,
      fresh: true,
    });

    expect(result.failed).toEqual([]);
    expect(result.jobs).toMatchObject({ recovered: 0, deferred: 1 });
    // Nothing was sent while the other runtime held the renewal.
    expect(oauth.tokenRequests).toHaveLength(0);
    expect(fetches.upstream).toBe(0);
    expectWithinFreeLimits(counter, fetches, result);
    // Nothing was sent and nothing changed, so, as for the scheduled refresh, no refresh audit row.
    expect(await auditDetails(raw, 'gateway.connection.refresh')).toEqual([]);
    // Paused for a poll, not settled with a renewal_busy tool error.
    const paused = await job(raw);
    expect(paused).toMatchObject({ status: 'working', attempts: 2, lease_until: NOW, result: null });
    expect(paused?.status_message).toContain('Paused');
  });

  it('gives back a resumed job whose upstream needs more than the scheduled limits', async () => {
    const { raw, result, counter, fetches } = await worstCaseRun('paginating', {
      limit: null,
      abandonedJob: true,
      fresh: true,
    });

    expect(result.failed).toEqual([]);
    expect(result.jobs).toMatchObject({ recovered: 0, deferred: 1 });
    expectWithinFreeLimits(counter, fetches, result);
    // Released now for the next status poll to resume without the scheduled limits; never settled.
    const paused = await job(raw);
    expect(paused).toMatchObject({ status: 'working', attempts: 2, lease_until: NOW, result: null });
    expect(paused?.status_message).toContain('Paused');
  });
});

describe('scheduled run budget worst cases', () => {
  const purge = 2 + 2 * 2 + 1;
  const refreshStep = 3;
  const tenantStep = 1;
  const connection = scheduledConnectionCost();
  const within = (queries: number, fetches: number) => {
    expect(queries).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
    expect(fetches).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.fetches);
    expect(WORKERS_FREE_RUN_BUDGET).toEqual({ queries: 45, fetches: 50 });
  };

  it('documents the same unit costs the run charges', () => {
    expect(SCHEDULED_CONNECTION_QUERIES).toBe(CONNECTION_QUERIES);
    expect(connection).toEqual({ queries: 17, fetches: 24 });
    expect(SERVICE_TENANT_WORK_COST).toEqual({ queries: TENANT_QUERIES, fetches: TENANT_FETCHES });
    expect(purge + tenantStep + refreshStep).toBe(RUN_QUERIES);
    expect(JOB_RECOVERY_COST).toEqual({ queries: 4 + CONNECTION_QUERIES, fetches: connection.fetches });
  });

  it('keeps every combination the budget lets through within 45 queries and 50 fetches', () => {
    // Tenant work, then one connection; the job steps no longer fit.
    within(RUN_QUERIES + TENANT_QUERIES + connection.queries, TENANT_FETCHES + connection.fetches);
    expect(RUN_QUERIES + TENANT_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries).toBeGreaterThan(45);
    // Two connections (a limit of 2) and nothing else.
    within(RUN_QUERIES + 2 * connection.queries, 2 * connection.fetches);
    // One connection and the job upkeep batch; resuming a job no longer fits.
    within(RUN_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries, connection.fetches);
    expect(RUN_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries + JOB_RECOVERY_COST.queries).toBeGreaterThan(
      45,
    );
    // The job upkeep batch and one resumed job when no catalog is due.
    within(RUN_QUERIES + JOB_MAINTENANCE_COST.queries + JOB_RECOVERY_COST.queries, JOB_RECOVERY_COST.fetches);
    // With tenant work and no catalog due, the batch fits but a resumed job waits for the next run.
    within(RUN_QUERIES + TENANT_QUERIES + JOB_MAINTENANCE_COST.queries, TENANT_FETCHES);
    expect(RUN_QUERIES + TENANT_QUERIES + JOB_MAINTENANCE_COST.queries + JOB_RECOVERY_COST.queries).toBeGreaterThan(45);
  });

  it('leaves the paid budget room for both job steps up to a refresh limit of 36, after tenant work', () => {
    expect(WORKERS_PAID_RUN_BUDGET).toEqual({ queries: 900, fetches: 900 });
    // Charges the steps in the run's order at their worst case and reports what each one got.
    const run = (limit: number) => {
      const budget = createRunBudget(WORKERS_PAID_RUN_BUDGET);
      const charge = (cost: RunCost) => budget.charge(cost);
      charge({ queries: purge, fetches: 0 });
      charge({ queries: tenantStep, fetches: 0 });
      charge(SERVICE_TENANT_WORK_COST);
      const refreshed = affordableUnits(budget, { queries: refreshStep, fetches: 0 }, connection, limit);
      charge({ queries: refreshStep + refreshed * connection.queries, fetches: refreshed * connection.fetches });
      const maintained = budget.canAfford(JOB_MAINTENANCE_COST);
      if (maintained) charge(JOB_MAINTENANCE_COST);
      const recovered = budget.canAfford(JOB_RECOVERY_COST);
      if (recovered) charge(JOB_RECOVERY_COST);
      return { refreshed, maintained, recovered, remaining: budget.remaining() };
    };

    // Fetches bind first: 12 + 36 × 24 + 24 = 900, against 11 + 17 + 36 × 17 + 3 + 21 = 664 queries.
    expect(TENANT_FETCHES + 36 * connection.fetches + JOB_RECOVERY_COST.fetches).toBe(900);
    expect(RUN_QUERIES + TENANT_QUERIES + 36 * connection.queries + JOB_MAINTENANCE_COST.queries).toBe(643);
    expect(run(36)).toEqual({
      refreshed: 36,
      maintained: true,
      recovered: true,
      remaining: { queries: 236, fetches: 0 },
    });
    // A 37th connection takes the resumed job's fetches; a larger limit is capped there too.
    expect(run(37)).toMatchObject({ refreshed: 37, maintained: true, recovered: false });
    expect(run(100)).toMatchObject({ refreshed: 37, maintained: true, recovered: false });
  });
});

describe('scheduled run budget with MCP Events', () => {
  // The worst connection: OAuth, waits for a held lease, renews and lists every optional catalog.
  const worst = { owner1: 'oauth', leaseHeld: true, content: true } as const;
  // Every refreshed connection redefines its tools, so the catalog batch also records an event.
  const events = { connected: true, drift: true } as const;
  const total = (f: { upstream: number; doh: number; storage: number }) => f.upstream + f.doh + f.storage;
  const ceiling = WORKERS_FREE_RUN_BUDGET;
  const connection = scheduledConnectionCost(SCHEDULED_REFRESH_DEFAULTS.maxRequests, true);
  const recovery = jobRecoveryCost(true);
  const retention = eventRetentionCost('rotate').queries;
  /** The events steps at `n` deliveries, as declared: the retention, then the step and n deliveries. */
  const declaredEvents = (n: number) => ({
    queries: retention + EVENT_DELIVERY_STEP_COST.queries + n * EVENT_DELIVERY_COST.queries,
    fetches: n * EVENT_DELIVERY_COST.fetches,
  });

  type Run = Awaited<ReturnType<typeof worstCaseRun>>;
  /** The run charged its budget at least what it measurably spent, and stayed within the ceiling. */
  function expectWithinDeclared({ result, counter, fetches }: Run) {
    const declared = {
      queries: ceiling.queries - result.budgetRemaining.queries,
      fetches: ceiling.fetches - result.budgetRemaining.fetches,
    };
    expect(declared.queries).toBeLessThanOrEqual(ceiling.queries);
    expect(declared.fetches).toBeLessThanOrEqual(ceiling.fetches);
    expect(queries(counter)).toBeLessThanOrEqual(declared.queries);
    expect(counter.calls).toBeLessThanOrEqual(declared.queries);
    expect(total(fetches)).toBeLessThanOrEqual(declared.fetches);
    return declared;
  }

  async function pendingDeliveries(raw: SqlDatabase): Promise<number> {
    const row = await raw
      .prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'pending' AND lease_until IS NULL")
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  it('declares the unit costs the run charges with events on', () => {
    expect(SCHEDULED_EVENT_QUERIES).toBe(2);
    expect(connection).toEqual({ queries: CONNECTION_QUERIES + 2, fetches: 24 });
    expect(recovery).toEqual({ queries: JOB_RECOVERY_COST.queries + 2, fetches: JOB_RECOVERY_COST.fetches });
    expect(jobRecoveryCost(false)).toEqual(JOB_RECOVERY_COST);
    expect(eventRetentionCost('rotate')).toEqual({ queries: 1, fetches: 0 });
    expect(eventRetentionCost('all')).toEqual({ queries: 3, fetches: 0 });
    expect(EVENT_DELIVERY_STEP_COST).toEqual({ queries: 3, fetches: 0 });
    expect(EVENT_DELIVERY_COST).toEqual({ queries: 1, fetches: 3 });
    expect(declaredEvents(DEFAULT_DELIVERIES_PER_RUN)).toEqual({ queries: 9, fetches: 15 });
  });

  it('keeps every combination the budget lets through within 45 queries and 50 fetches', () => {
    const within = (queries: number, fetches: number) => {
      expect(queries).toBeLessThanOrEqual(ceiling.queries);
      expect(fetches).toBeLessThanOrEqual(ceiling.fetches);
    };
    const five = declaredEvents(DEFAULT_DELIVERIES_PER_RUN);
    // One connection, the job upkeep batch and 5 deliveries: 11 + 19 + 3 + 9 = 42, 24 + 15 = 39.
    expect(RUN_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries + five.queries).toBe(42);
    within(42, connection.fetches + five.fetches);
    expect(connection.fetches + five.fetches).toBe(39);
    // A second connection never fits (11 + 2 × 19 = 49), nor a resumed job after one.
    expect(RUN_QUERIES + 2 * connection.queries).toBeGreaterThan(45);
    expect(RUN_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries + recovery.queries).toBeGreaterThan(45);
    // After tenant work no connection fits (11 + 17 + 19 = 47), so the refresh step is deferred
    // without charging its own 3; the batch and 5 deliveries fit (8 + 17 + 3 + 9 = 37), a resumed
    // job does not.
    expect(RUN_QUERIES + TENANT_QUERIES + connection.queries).toBe(47);
    const afterTenant = RUN_QUERIES - 3 + TENANT_QUERIES + JOB_MAINTENANCE_COST.queries;
    expect(afterTenant + five.queries).toBe(37);
    within(37, TENANT_FETCHES + five.fetches);
    expect(afterTenant + recovery.queries).toBeGreaterThan(45);
    // With no catalog due, a resumed job leaves room for 4 deliveries: 11 + 3 + 23 + 1 + 3 + 4 = 45.
    expect(RUN_QUERIES + JOB_MAINTENANCE_COST.queries + recovery.queries + declaredEvents(4).queries).toBe(45);
    within(45, recovery.fetches + declaredEvents(4).fetches);
    expect(RUN_QUERIES + JOB_MAINTENANCE_COST.queries + recovery.queries + declaredEvents(5).queries).toBeGreaterThan(
      45,
    );
  });

  const matrix = [
    ['default limit', { ...worst, limit: null }],
    ['limit 2', { ...worst, limit: 2 }],
    ['default limit with tenant work', { ...worst, limit: null, idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT }],
    ['limit 2 with tenant work', { ...worst, limit: 2, idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT }],
  ] as const;
  for (const [name, contention] of matrix) {
    it(`spends no more than it declares at ${name}`, async () => {
      const run = await worstCaseRun('oauth', { ...contention, events });
      expect(run.result.failed).toEqual([]);
      expectWithinDeclared(run);
    });
  }

  it('delivers due webhooks after the refresh and the job upkeep at the default limit', async () => {
    const baseline = await worstCaseRun('oauth', { ...worst, limit: null });
    const run = await worstCaseRun('oauth', { ...worst, limit: null, events });
    const { result, counter, fetches, webhooks } = run;

    expect(result.failed).toEqual([]);
    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expect(result.deferred).toEqual(['job_recovery']);
    expect(result.events).toMatchObject({ claimed: DEFAULT_DELIVERIES_PER_RUN, delivered: DEFAULT_DELIVERIES_PER_RUN });
    expect(webhooks).toHaveLength(DEFAULT_DELIVERIES_PER_RUN);
    // The event the refresh recorded, then the events steps: purge, claim, load, outcome batch.
    expect(queries(counter) - queries(baseline.counter)).toBe(2 + eventQueries(DEFAULT_DELIVERIES_PER_RUN));
    expect(total(fetches) - total(baseline.fetches)).toBe(eventFetches(DEFAULT_DELIVERIES_PER_RUN));
    expect(expectWithinDeclared(run)).toEqual({ queries: 42 + CACHE_CLEAR_QUERIES, fetches: 39 });
    // The claim follows the refresh and the job upkeep, so an event they record goes out in this run.
    const refreshAt = counter.statements.findIndex((sql) => sql.startsWith('INSERT INTO catalog_refresh_state'));
    const upkeepAt = counter.statements.findIndex((sql) => /^UPDATE jobs\b/.test(sql));
    const claimAt = counter.statements.findIndex((sql) => sql.startsWith('UPDATE event_deliveries SET lease_until'));
    expect(refreshAt).toBeGreaterThanOrEqual(0);
    expect(upkeepAt).toBeGreaterThan(refreshAt);
    expect(claimAt).toBeGreaterThan(upkeepAt);
  });

  it('refreshes one connection of a limit of 2 with events on and leaves the other due', async () => {
    const run = await worstCaseRun('oauth', { ...worst, limit: 2, events });

    expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expect(run.result.events).toMatchObject({ claimed: DEFAULT_DELIVERIES_PER_RUN });
    expect(expectWithinDeclared(run)).toEqual({ queries: 42 + CACHE_CLEAR_QUERIES, fetches: 39 });
    // Nothing is left claimed: the connection the budget did not cover is refreshed by the next run.
    const leased = await run.raw
      .prepare('SELECT COUNT(*) AS n FROM catalog_refresh_state WHERE lease_until IS NOT NULL')
      .first<{ n: number }>();
    expect(leased?.n).toBe(0);
    const next = await run.run();
    expect(next.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
  });

  for (const limit of [null, 2] as const) {
    it(`defers the refresh after idle tenant work and still delivers at refresh limit ${limit ?? 'default'}`, async () => {
      const run = await worstCaseRun('oauth', {
        ...worst,
        limit,
        idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
        events,
      });

      expect(run.result).toMatchObject({ serviceTenantsPurged: 1, failed: [], refresh: null });
      expect(run.result.deferred).toEqual(['refresh', 'job_recovery']);
      expect(run.result.events).toMatchObject({ delivered: DEFAULT_DELIVERIES_PER_RUN });
      expect(run.webhooks).toHaveLength(DEFAULT_DELIVERIES_PER_RUN);
      expect(expectWithinDeclared(run)).toEqual({
        queries: RUN_QUERIES - 3 + TENANT_QUERIES + JOB_MAINTENANCE_COST.queries + 9 + CACHE_CLEAR_QUERIES,
        fetches: TENANT_FETCHES + 15,
      });
      expect(await pendingDeliveries(run.raw)).toBe(LISTENERS * 3 - DEFAULT_DELIVERIES_PER_RUN);
      // Nothing is lost: the next run, with no tenant left, refreshes and delivers the rest.
      const next = await run.run();
      expect(next.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
      expect(next.result.events).toMatchObject({ delivered: LISTENERS * 3 - DEFAULT_DELIVERIES_PER_RUN });
    });
  }

  it('resumes an abandoned job and delivers what is left of the budget when no catalog is due', async () => {
    const run = await worstCaseRun('oauth', {
      ...worst,
      limit: null,
      abandonedJob: true,
      fresh: true,
      events,
    });

    expect(run.result.failed).toEqual([]);
    expect(run.result.deferred).toEqual([]);
    expect(run.result.refresh).toMatchObject({ selected: 0 });
    expect(run.result.jobs).toMatchObject({ recovered: 1 });
    // 11 + 3 + 23 + 1 + 3 = 41 leaves 4 queries: 4 deliveries instead of 5.
    expect(run.result.events).toMatchObject({ claimed: 4, delivered: 4 });
    expect(expectWithinDeclared(run)).toEqual({ queries: 45, fetches: recovery.fetches + 12 });
  });

  it('records mcp.server.disconnected for a failed refresh within what it declares', async () => {
    const run = await worstCaseRun('oauth', { ...worst, limit: null, upstreamDown: true, events: { connected: true } });

    expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 0, failed: 1 });
    const { results } = await run.raw
      .prepare("SELECT type, owner FROM event_outbox WHERE owner NOT LIKE 'listener-%'")
      .all<{ type: string; owner: string }>();
    expect(results).toEqual([{ type: 'mcp.server.disconnected', owner: expect.stringMatching(/^owner-[01]$/) }]);
    expectWithinDeclared(run);
  });

  it('purges one events table per run on the free budget and all three on the paid one', async () => {
    const purges = (run: Run) => run.counter.statements.filter((sql) => /^DELETE FROM event_/.test(sql)).length;
    const free = await worstCaseRun('healthy', { limit: null, events });
    expect(purges(free)).toBe(1);
    const paid = await worstCaseRun('healthy', { limit: null, events, runBudget: WORKERS_PAID_RUN_BUDGET });
    expect(paid.result.failed).toEqual([]);
    expect(purges(paid)).toBe(3);
    expect(paid.result.deferred).toEqual([]);
  });

  it('leaves the paid budget room for both job steps and 5 deliveries up to a refresh limit of 35', () => {
    const run = (limit: number) => {
      const budget = createRunBudget(WORKERS_PAID_RUN_BUDGET);
      budget.charge({ queries: RUN_QUERIES - 3, fetches: 0 });
      budget.charge(SERVICE_TENANT_WORK_COST);
      const refreshed = affordableUnits(budget, { queries: 3, fetches: 0 }, connection, limit);
      budget.charge({ queries: 3 + refreshed * connection.queries, fetches: refreshed * connection.fetches });
      for (const cost of [JOB_MAINTENANCE_COST, recovery, eventRetentionCost('all')]) {
        if (budget.canAfford(cost)) budget.charge(cost);
      }
      const delivered = affordableUnits(
        budget,
        EVENT_DELIVERY_STEP_COST,
        EVENT_DELIVERY_COST,
        DEFAULT_DELIVERIES_PER_RUN,
      );
      return { refreshed, delivered };
    };
    // Fetches bind: 12 + 35 × 24 + 24 + 15 = 891 of 900, against 730 queries.
    expect(TENANT_FETCHES + 35 * connection.fetches + recovery.fetches + 15).toBe(891);
    expect(run(35)).toEqual({ refreshed: 35, delivered: DEFAULT_DELIVERIES_PER_RUN });
    // A 36th connection and the resumed job take every fetch; delivery waits for the next run.
    expect(run(36)).toEqual({ refreshed: 36, delivered: 0 });
  });
});

describe('scheduled run budget with the artifact GC', () => {
  // The worst connection: OAuth, waits for a held lease, renews and lists every optional catalog.
  const worst = { owner1: 'oauth', leaseHeld: true, content: true } as const;
  /** Half past the hour, where the GC runs last. */
  const MID_HOUR = NOW + 30 * 60_000;
  /** More expired artifacts than one free run collects. */
  const BACKLOG = ARTIFACT_GC_LIMIT + 10;
  const total = (f: { upstream: number; doh: number; storage: number }) => f.upstream + f.doh + f.storage;
  const connection = scheduledConnectionCost();
  const eventConnection = scheduledConnectionCost(SCHEDULED_REFRESH_DEFAULTS.maxRequests, true);

  type Run = Awaited<ReturnType<typeof worstCaseRun>>;
  /** The run charged its budget at least what it measurably spent, and stayed within `ceiling`. */
  function expectWithinDeclared({ result, counter, fetches }: Run, ceiling: RunCost = WORKERS_FREE_RUN_BUDGET) {
    const declared = {
      queries: ceiling.queries - result.budgetRemaining.queries,
      fetches: ceiling.fetches - result.budgetRemaining.fetches,
    };
    expect(declared.queries).toBeLessThanOrEqual(ceiling.queries);
    expect(declared.fetches).toBeLessThanOrEqual(ceiling.fetches);
    expect(queries(counter)).toBeLessThanOrEqual(declared.queries);
    expect(counter.calls).toBeLessThanOrEqual(declared.queries);
    expect(total(fetches)).toBeLessThanOrEqual(declared.fetches);
    return declared;
  }
  /** What the GC added to the same run without artifact storage: exactly its declared worst case. */
  function expectGcSpent(run: Run, baseline: Run) {
    expect(queries(run.counter) - queries(baseline.counter)).toBe(ARTIFACT_GC_COST.queries);
    expect(run.counter.calls - baseline.counter.calls).toBe(ARTIFACT_GC_COST.queries);
    expect(total(run.fetches) - total(baseline.fetches)).toBe(ARTIFACT_GC_COST.fetches);
    expect(run.fetches.storage).toBe(ARTIFACT_GC_COST.fetches);
    const gc = run.counter.statements.filter((sql) => /\bFROM artifacts\b/.test(sql));
    expect(gc).toHaveLength(ARTIFACT_GC_COST.queries);
  }
  const gcAt = (run: Run) =>
    run.counter.statements.findIndex((sql) => /^SELECT id, storage_key FROM artifacts\b/.test(sql));

  it('declares the selection, the row delete and one storage call within one R2 delete', () => {
    expect(ARTIFACT_GC_COST).toEqual({ queries: 2, fetches: 1 });
    expect(ARTIFACT_GC_LIMIT).toBe(50);
    expect(ARTIFACT_GC_PAID_LIMIT).toBe(500);
    // R2 deletes up to 1,000 keys per call, so a paid batch is still one storage call.
    expect(ARTIFACT_GC_PAID_LIMIT).toBeLessThanOrEqual(1_000);
  });

  it('keeps every free combination with the GC within 45 queries and 50 fetches', () => {
    const within = (queries: number, fetches: number) => {
      expect(queries).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
      expect(fetches).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.fetches);
    };
    const gc = ARTIFACT_GC_COST;
    // Last at the default limit: 11 + 17 + 3 + 2 = 33 queries, 24 + 1 = 25 fetches.
    expect(RUN_QUERIES + connection.queries + JOB_MAINTENANCE_COST.queries + gc.queries).toBe(33);
    within(33, connection.fetches + gc.fetches);
    // Last after two connections, or after tenant work and one, it no longer fits (45 + 2).
    expect(RUN_QUERIES + 2 * connection.queries + gc.queries).toBeGreaterThan(45);
    expect(RUN_QUERIES + TENANT_QUERIES + connection.queries + gc.queries).toBeGreaterThan(45);
    // First, in an hour's first quarter, it takes 2 queries and leaves one connection to a limit of 2.
    expect(RUN_QUERIES + gc.queries + connection.queries + JOB_MAINTENANCE_COST.queries).toBe(33);
    expect(RUN_QUERIES + gc.queries + 2 * connection.queries).toBeGreaterThan(45);
    // With MCP Events on, last at the default limit: 11 + 19 + 3 + 9 + 2 = 44, 24 + 15 + 1 = 40.
    const five = 1 + EVENT_DELIVERY_STEP_COST.queries + DEFAULT_DELIVERIES_PER_RUN * EVENT_DELIVERY_COST.queries;
    expect(RUN_QUERIES + eventConnection.queries + JOB_MAINTENANCE_COST.queries + five + gc.queries).toBe(44);
    within(44, eventConnection.fetches + DEFAULT_DELIVERIES_PER_RUN * EVENT_DELIVERY_COST.fetches + gc.fetches);
  });

  it('leaves the paid budget room for the GC up to a refresh limit of 35, events on or off', () => {
    /** The paid run in order with the GC last: what the refresh, the resumed job and the GC got. */
    const run = (limit: number, events: boolean) => {
      const budget = createRunBudget(WORKERS_PAID_RUN_BUDGET);
      const perConnection = events ? eventConnection : connection;
      budget.charge({ queries: RUN_QUERIES - 3, fetches: 0 });
      budget.charge(SERVICE_TENANT_WORK_COST);
      const refreshed = affordableUnits(budget, { queries: 3, fetches: 0 }, perConnection, limit);
      budget.charge({ queries: 3 + refreshed * perConnection.queries, fetches: refreshed * perConnection.fetches });
      if (budget.canAfford(JOB_MAINTENANCE_COST)) budget.charge(JOB_MAINTENANCE_COST);
      const recovery = jobRecoveryCost(events);
      const recovered = budget.canAfford(recovery);
      if (recovered) budget.charge(recovery);
      if (events) {
        budget.charge(eventRetentionCost('all'));
        const delivered = affordableUnits(budget, EVENT_DELIVERY_STEP_COST, EVENT_DELIVERY_COST, 5);
        if (delivered > 0) budget.charge(EVENT_DELIVERY_STEP_COST);
        budget.charge({ queries: delivered, fetches: delivered * EVENT_DELIVERY_COST.fetches });
      }
      const collected = budget.canAfford(ARTIFACT_GC_COST);
      return { refreshed, recovered, collected };
    };
    // Fetches bind: 12 + 35 × 24 + 24 + 1 = 877 of 900 without events, 891 + 1 = 892 with them.
    expect(TENANT_FETCHES + 35 * connection.fetches + JOB_RECOVERY_COST.fetches + ARTIFACT_GC_COST.fetches).toBe(877);
    expect(run(35, false)).toEqual({ refreshed: 35, recovered: true, collected: true });
    expect(run(35, true)).toEqual({ refreshed: 35, recovered: true, collected: true });
    // At 36 the resumed job takes the last fetch, so the GC waits for the hour's first quarter.
    expect(run(36, false)).toEqual({ refreshed: 36, recovered: true, collected: false });
  });

  it('runs first in an hour first quarter and spends exactly what it declares', async () => {
    const baseline = await worstCaseRun('oauth', { ...worst, limit: null });
    const run = await worstCaseRun('oauth', { ...worst, limit: null, expiredArtifacts: BACKLOG });

    expect(run.result.failed).toEqual([]);
    expect(run.result.artifactsCollected).toBe(ARTIFACT_GC_LIMIT);
    expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expect(run.result.deferred).toEqual(baseline.result.deferred);
    expectGcSpent(run, baseline);
    expect(expectWithinDeclared(run)).toEqual({ queries: 33 + CACHE_CLEAR_QUERIES, fetches: connection.fetches + 1 });
    expectWithinFreeLimits(run.counter, run.fetches, run.result);
    expect(run.objects.size).toBe(BACKLOG - ARTIFACT_GC_LIMIT);
    // Before the idle tenant check, the first step of the gateway.
    const tenantAt = run.counter.statements.findIndex((sql) => /\bservice_tenants\b/.test(sql));
    expect(gcAt(run)).toBeGreaterThanOrEqual(0);
    expect(gcAt(run)).toBeLessThan(tenantAt);
  });

  it('runs last outside the first quarter and spends exactly what it declares', async () => {
    const baseline = await worstCaseRun('oauth', { ...worst, limit: null, at: MID_HOUR });
    const run = await worstCaseRun('oauth', { ...worst, limit: null, at: MID_HOUR, expiredArtifacts: BACKLOG });

    expect(run.result.failed).toEqual([]);
    expect(run.result.artifactsCollected).toBe(ARTIFACT_GC_LIMIT);
    expect(run.result.deferred).toEqual(['job_recovery']);
    expectGcSpent(run, baseline);
    expect(expectWithinDeclared(run)).toEqual({ queries: 33 + CACHE_CLEAR_QUERIES, fetches: connection.fetches + 1 });
    // After the job upkeep, the last step before it.
    const upkeepAt = run.counter.statements.findIndex((sql) => /^UPDATE jobs\b/.test(sql));
    expect(upkeepAt).toBeGreaterThanOrEqual(0);
    expect(gcAt(run)).toBeGreaterThan(upkeepAt);
  });

  it('defers the GC when the refresh took the budget, and collects in the next first quarter', async () => {
    const run = await worstCaseRun('oauth', { ...worst, limit: 2, at: MID_HOUR, expiredArtifacts: BACKLOG });

    expect(run.result.failed).toEqual([]);
    expect(run.result.refresh).toMatchObject({ selected: 2 });
    expect(run.result.deferred).toContain('artifact_gc');
    expect(run.result.artifactsCollected).toBeNull();
    expect(run.fetches.storage).toBe(0);
    expect(gcAt(run)).toBe(-1);
    expect(run.objects.size).toBe(BACKLOG);
    expectWithinDeclared(run);

    const first = await worstCaseRun('oauth', { ...worst, limit: 2, expiredArtifacts: BACKLOG });
    expect(first.result.artifactsCollected).toBe(ARTIFACT_GC_LIMIT);
    // It gave up the second connection, which stays due for the next run.
    expect(first.result.refresh).toMatchObject({ selected: 1 });
    expectWithinDeclared(first);
  });

  it('fits after the refresh, the job upkeep and 5 deliveries with MCP Events on', async () => {
    const events = { connected: true, drift: true } as const;
    const baseline = await worstCaseRun('oauth', { ...worst, limit: null, at: MID_HOUR, events });
    const run = await worstCaseRun('oauth', {
      ...worst,
      limit: null,
      at: MID_HOUR,
      events,
      expiredArtifacts: BACKLOG,
    });

    expect(run.result.failed).toEqual([]);
    expect(run.result.events).toMatchObject({ delivered: DEFAULT_DELIVERIES_PER_RUN });
    expect(run.result.artifactsCollected).toBe(ARTIFACT_GC_LIMIT);
    expectGcSpent(run, baseline);
    expect(expectWithinDeclared(run)).toEqual({ queries: 44 + CACHE_CLEAR_QUERIES, fetches: 40 });
    const claimAt = run.counter.statements.findIndex((sql) =>
      sql.startsWith('UPDATE event_deliveries SET lease_until'),
    );
    expect(gcAt(run)).toBeGreaterThan(claimAt);
  });

  it('collects a paid batch with one storage call and spends exactly what it declares', async () => {
    const backlog = ARTIFACT_GC_PAID_LIMIT + 1;
    const paid = { ...worst, limit: null, at: MID_HOUR, runBudget: WORKERS_PAID_RUN_BUDGET } as const;
    const baseline = await worstCaseRun('oauth', paid);
    const run = await worstCaseRun('oauth', { ...paid, expiredArtifacts: backlog });

    expect(run.result.failed).toEqual([]);
    expect(run.result.deferred).toEqual([]);
    expect(run.result.artifactsCollected).toBe(ARTIFACT_GC_PAID_LIMIT);
    expectGcSpent(run, baseline);
    expectWithinDeclared(run, WORKERS_PAID_RUN_BUDGET);
    expect(run.objects.size).toBe(1);
    const left = await run.raw.prepare('SELECT COUNT(*) AS n FROM artifacts').first<{ n: number }>();
    expect(left?.n).toBe(1);
  });
});

describe('scheduled run budget with a pending migration', () => {
  /** What the run declared spent: its budget minus what it reports left. */
  const declared = (result: GatewayMaintenanceResult, budget: RunCost) =>
    budget.queries - result.budgetRemaining.queries;

  it('charges the migration statements to the run and spends exactly what it declares', async () => {
    const paid = { limit: null, runBudget: WORKERS_PAID_RUN_BUDGET } as const;
    const baseline = await worstCaseRun('healthy', paid);
    const run = await worstCaseRun('healthy', { ...paid, pendingMigration: true });

    expect(run.result.failed).toEqual([]);
    expect(run.result.deferred).toEqual(baseline.result.deferred);
    const applied = await run.raw
      .prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?')
      .bind(NEWEST_MIGRATION)
      .first<{ n: number }>();
    expect(applied?.n).toBe(1);
    const measured = queries(run.counter) - queries(baseline.counter);
    const charged = declared(run.result, WORKERS_PAID_RUN_BUDGET) - declared(baseline.result, WORKERS_PAID_RUN_BUDGET);
    expect(measured).toBe(NEWEST_MIGRATION_STATEMENTS);
    expect(charged).toBe(NEWEST_MIGRATION_STATEMENTS);
  });

  it('keeps a free run that applies a migration within 45 queries and 50 fetches', async () => {
    const { result, counter, fetches } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
      content: true,
      limit: null,
      pendingMigration: true,
    });

    expect(result.failed).toEqual([]);
    expectWithinFreeLimits(counter, fetches, result);
  });

  it('defers every step, the purge included, when migrating a new database uses up a free run', async () => {
    // Every step is enabled: MCP Events on and artifact storage bound.
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        MCP_EVENTS_ENABLED: 'true',
      },
      { version: '0.0.0-test' },
    );
    const bucket = memoryR2Bucket();
    const fetches = { upstream: 0, doh: 0 };
    const options: GatewayModuleOptions = {
      now: () => NOW,
      fetch: async () => {
        fetches.upstream += 1;
        return new Response(null, { status: 500 });
      },
      resolver: createDohResolver({
        fetch: async (input) => {
          fetches.doh += 1;
          return dohAnswer(new URL(String(input)));
        },
      }),
    };
    const raw = openNodeSqlite();
    const run = async () => {
      const { db, counter } = countingDatabase(raw);
      const result = await createGatewayModule(options).runScheduled(
        {
          config,
          db,
          audit: sqlAuditSink(db),
          authenticate: async () => new Response(null, { status: 401 }),
          artifactStorage: createR2ArtifactStorage(bucket.bucket),
        },
        { now: NOW },
      );
      return { result, counter, fetched: fetches.upstream + fetches.doh + bucket.calls.delete };
    };
    // The statements migrating a new database takes, measured on another one.
    const migration = await ensureSchemaCounted(openNodeSqlite());
    expect(migration).toBeGreaterThan(WORKERS_FREE_RUN_BUDGET.queries);

    const first = await run();
    expect(first.result.failed).toEqual([]);
    expect(first.result.purge).toBeNull();
    // At the top of the hour the artifact GC comes first among the gateway steps.
    expect(first.result.deferred).toEqual([
      'purge',
      'artifact_gc',
      'service_tenants',
      'refresh',
      'job_maintenance',
      'job_recovery',
      'event_retention',
      'event_delivery',
    ]);
    expect(first.result.budgetRemaining).toEqual({ queries: 0, fetches: WORKERS_FREE_RUN_BUDGET.fetches });
    // Nothing beyond the migration itself: no purge or step statement, no fetch.
    expect(queries(first.counter)).toBe(migration);
    const migrating = new Set(
      MIGRATIONS.flatMap((entry) => [...entry.statements, ...(entry.after ?? [])]).map((sql) =>
        sql.replace(/\s+/g, ' ').trim(),
      ),
    );
    expect(first.counter.statements.some((sql) => sql.startsWith('DELETE FROM') && !migrating.has(sql))).toBe(false);
    expect(first.fetched).toBe(0);
    // One D1 call per migration batch, and consecutive migrations share a batch, so migrating a new
    // database stays within the run budget's own query count (and the Workers Free limit) in D1
    // calls however many migrations exist, even though its statements use the budget up.
    expect(first.counter.calls).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
    expect(first.counter.calls).toBeLessThan(MIGRATIONS.length / 4);

    // The next run finds the schema migrated and purges first, within the Free limits it declares.
    const second = await run();
    expect(second.result.failed).toEqual([]);
    expect(second.result.deferred).not.toContain('purge');
    expect(second.result.purge).not.toBeNull();
    expect(queries(second.counter)).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
    expect(queries(second.counter)).toBeLessThanOrEqual(
      WORKERS_FREE_RUN_BUDGET.queries - second.result.budgetRemaining.queries,
    );
    expect(second.fetched).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.fetches - second.result.budgetRemaining.fetches);
  });

  it('runs no step when the schema cannot be migrated', async () => {
    const { run, raw } = await worstCaseRun('healthy');
    await raw.prepare('DELETE FROM schema_migrations WHERE id = ?').bind(NEWEST_MIGRATION).run();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prepare = raw.prepare.bind(raw);
    vi.spyOn(raw, 'prepare').mockImplementation((sql) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS artifacts')) throw new Error('disk I/O error');
      return prepare(sql);
    });

    const { result, counter } = await run();

    expect(result.failed).toEqual(['schema']);
    expect(result.purge).toBeNull();
    expect(result.refresh).toBeNull();
    expect(counter.statements.some((sql) => sql.startsWith('DELETE FROM audit_events'))).toBe(false);
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ schema: 'log/v1', event: 'schema_migration_failed', errorClass: 'Error' }),
    );
  });
});
