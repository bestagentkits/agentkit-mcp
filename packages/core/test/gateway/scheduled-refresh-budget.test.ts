import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { markCatalogStale } from '../../src/catalog/index.js';
import { parseConfig } from '../../src/config.js';
import { DEFAULT_DELIVERIES_PER_RUN } from '../../src/events/index.js';
import { eventStatements } from '../../src/events/outbox.js';
import { diagnosticHint } from '../../src/modules/gateway/connection-health.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import {
  SCHEDULED_REFRESH_DEFAULTS,
  SCHEDULED_REFRESH_RUN_COST,
  scheduledConnectionCost,
} from '../../src/modules/gateway/scheduled-refresh.js';
import {
  SERVICE_TENANT_PURGE_IDLE_MS,
  SERVICE_TENANT_REVOKE_LIMIT,
  SERVICE_TENANT_SELECTION_COST,
  serviceTenantUnitCost,
  touchServiceTenant,
} from '../../src/modules/gateway/service-tenants.js';
import { BUDGET_EXCEEDED } from '../../src/modules/gateway/upstream-ops.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlStatement } from '../../src/store/sql.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { OAUTH_LEASE_WAITS } from '../../src/upstream/connection-store.js';
import { parseCredential } from '../../src/upstream/credential.js';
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
/** Worst case of the work on one idle service tenant: revocations, the deletion batch, check, audit. */
const TENANT_QUERIES = SERVICE_TENANT_REVOKE_LIMIT + 11 + 1 + 1;
/** Each revocation sends at most 2 requests, each with its two DNS lookups. */
const TENANT_FETCHES = SERVICE_TENANT_REVOKE_LIMIT * 2 * 3;
/** Owners with an active webhook subscription and more due deliveries than one run claims for them. */
const LISTENERS = 3;
/** The webhook receiver of every listener; it accepts each delivery. */
const WEBHOOK_URL = 'https://hooks.example.com/agentkit';
/**
 * The events step at an allowance of `deliveries`, all due: the purge of one table, then the claim,
 * the load and one outcome batch of n + 1 statements. An allowance of 0 claims nothing.
 */
const eventQueries = (deliveries: number) => 1 + (deliveries > 0 ? 3 + deliveries : 0);
/** Each delivery is one POST with its two DNS lookups. */
const eventFetches = (deliveries: number) => deliveries * 3;
/** Worst-case fetches of one connection: 7 upstream requests and a token request, each with two lookups. */
const CONNECTION_FETCHES = 3 * (SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3 + 1);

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
  } = {},
) {
  const limit = contention.limit === undefined ? 2 : contention.limit;
  const raw = openNodeSqlite();
  await ensureSchema(raw);
  const fetches = { upstream: 0, doh: 0 };
  const webhooks: string[] = [];
  const upstreams = new Map<string, ReturnType<typeof createFakeUpstream>>();
  const redirecting = new Set<string>();
  const resolver = createDohResolver({
    fetch: async (input) => {
      fetches.doh += 1;
      return dohAnswer(new URL(String(input)));
    },
  });
  const oauth = createFakeOAuth({ now: NOW }, contention.content ? { content: {} } : {});
  const oauthHosts = new Set([new URL(OAUTH_UPSTREAM_URL).hostname, new URL(AS_ISSUER).hostname]);
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    fetches.upstream += 1;
    const request = new Request(input, init);
    const url = new URL(request.url);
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
    // Only the connection this run has claimed, so the next one still finds its lease held.
    await raw
      .prepare(
        `UPDATE upstream_credentials SET refresh_lease_until = NULL WHERE connection_id IN (
           SELECT connection_id FROM catalog_refresh_state WHERE lease_until IS NOT NULL)`,
      )
      .run();
  };
  const options: GatewayModuleOptions = { fetch, resolver, now: () => NOW, sleep };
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
          expiresAt: NOW - 1,
          obtainedAt: NOW - DAY,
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
    await touchServiceTenant(raw, principal, NOW - SERVICE_TENANT_PURGE_IDLE_MS - DAY);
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
          obtainedAt: NOW - 40 * DAY,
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
          ['whoami', ...defaultTools().map((tool) => tool.name)].map((name) => stored.bind(id, owner, name, NOW - DAY)),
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
            occurredAt: NOW,
            expiresAt: NOW + DAY,
          }),
        );
      }
    }
    await raw.batch(statements);
  }
  if (owner0 === 'oauth_revoked') oauth.revokeAllRefreshTokens();
  if (contention.leaseHeld) {
    await raw
      .prepare('UPDATE upstream_credentials SET refresh_lease_until = ?')
      .bind(NOW + 30_000)
      .run();
  }
  await markCatalogStale(raw, 'owner-gone', 'removed-connection', NOW - DAY);
  const insert = raw.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')");
  const payload = raw.prepare("INSERT INTO audit_payloads (event_id, at, payload) VALUES (?, ?, '{}')");
  await raw.batch(
    Array.from({ length: 1_500 }, (_, i) => [
      insert.bind(`old-${i}`, NOW - 400 * DAY),
      payload.bind(`old-${i}`, NOW - 400 * DAY),
    ]).flat(),
  );
  // Expired rate limit counters past one delete batch.
  const expiredCounter = raw.prepare(
    "INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at) VALUES ('o', 'tool_call', 60000, ?, 1, ?)",
  );
  await raw.batch(Array.from({ length: 600 }, (_, i) => expiredCounter.bind(i, NOW - DAY)));

  // A fresh services object, as each cron invocation builds, so schema checks are counted too.
  const run = async () => {
    const { db, counter } = countingDatabase(raw);
    const services: ModuleServices = { config, db, audit: sqlAuditSink(db), authenticate };
    const result = await createGatewayModule(options).runScheduled(services, {
      now: NOW,
      ...(limit === null ? {} : { limit }),
    });
    return { result, counter };
  };
  const { result, counter } = await run();
  return { raw, setup, ids, result, counter, fetches, webhooks, oauth, pauses: () => pauses, run };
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

function expectWithinFreeLimits(counter: Counter, fetches: { upstream: number; doh: number }) {
  expect(counter.calls).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(queries(counter)).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(fetches.upstream + fetches.doh).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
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

    expectWithinFreeLimits(counter, fetches);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    // The renewal costs the lease, the write storing the renewed grant (which releases the lease)
    // and one token request with its two DNS lookups.
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 7 * 2 + 2,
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
  });

  it('waits for a refresh lease another runtime holds, then renews, within the budget', async () => {
    const { result, counter, fetches, oauth, pauses } = await worstCaseRun('oauth', {
      owner1: 'oauth',
      leaseHeld: true,
    });

    expectWithinFreeLimits(counter, fetches);
    expect(result.refresh).toMatchObject({ selected: 2, refreshed: 2, failed: 0 });
    expect(pauses()).toBe(2 * OAUTH_LEASE_WAITS);
    // Per connection: each wait is a refused lease and a re-read, then the lease and the write.
    const renewal = 2 * OAUTH_LEASE_WAITS + 2;
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 11 + 2 * (7 + renewal),
      upstream: 2 * (4 + 1),
      doh: 2 * 2 * (4 + 1),
    });
    expect(oauth.tokenRequests.map((form) => form.get('grant_type'))).toEqual(['refresh_token', 'refresh_token']);
    // The documented worst case adds the store's lost compare-and-swap rounds (two writes, two
    // reads and a final read, instead of one write): 7 + 4 + 1 + 5 = 17 queries per connection.
    expect(counter.calls + 2 * 4).toBe(RUN_QUERIES + 2 * CONNECTION_QUERIES);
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

    expectWithinFreeLimits(counter, fetches);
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

    expectWithinFreeLimits(counter, fetches);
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
      d1: 11 + 7 * SCHEDULED_REFRESH_DEFAULTS.limit,
      upstream: SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
      doh: 2 * SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
    });
    expectWithinFreeLimits(counter, fetches);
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
    expectWithinFreeLimits(counter, fetches);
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
    expectWithinFreeLimits(counter, fetches);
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
    // The tenant work costs exactly its documented share, each batched statement counted.
    expect(queries(counter) - queries(baseline.counter)).toBe(TENANT_QUERIES);
    const total = (f: typeof fetches) => f.upstream + f.doh;
    expect(total(fetches) - total(baseline.fetches)).toBe(TENANT_FETCHES);
    expectWithinFreeLimits(counter, fetches);
    // With the connection's lost compare-and-swap rounds as well: 11 + 15 + 17 = 43 of 50 queries,
    // and 12 + 24 = 36 of 50 fetches.
    expect(RUN_QUERIES + TENANT_QUERIES + CONNECTION_QUERIES).toBe(43);
    expect(TENANT_FETCHES + 3 * (SCHEDULED_REFRESH_DEFAULTS.maxRequests + 3 + 1)).toBe(36);
  });

  it('gives up one connection of a limit of 2 to idle tenant work, staying within the budget', async () => {
    const worst = { owner1: 'oauth', leaseHeld: true, content: true, limit: 2 } as const;
    const plain = await worstCaseRun('oauth', worst);
    expect(plain.result.refresh).toMatchObject({ selected: 2, refreshed: 2 });
    expectWithinFreeLimits(plain.counter, plain.fetches);

    const { result, counter, fetches } = await worstCaseRun('oauth', {
      ...worst,
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT,
    });
    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expectWithinFreeLimits(counter, fetches);
    // At worst: 11 + 2 × 17 = 45 queries without tenant work, 11 + 15 + 17 = 43 with it.
    expect(RUN_QUERIES + 2 * CONNECTION_QUERIES).toBe(45);
  });

  it('revokes a tenant holding more grants than one run may revoke over several runs, then deletes it', async () => {
    const { raw, result, counter, fetches, oauth, run } = await worstCaseRun('healthy', {
      idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT + 1,
    });

    // The first run revokes as many as it may, drops those credentials and keeps the tenant.
    expect(result).toMatchObject({ serviceTenantsPurged: 0, failed: [] });
    expect(result.refresh).toMatchObject({ selected: 1 });
    expectWithinFreeLimits(counter, fetches);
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
    expectWithinFreeLimits(counter, fetches);
    expect(await idleRows(raw, 'upstream_credentials')).toBe(0);
    expect(await auditDetails(raw, 'gateway.service_tenant.purge')).toEqual([
      expect.objectContaining({ grantsAttempted: 2, grantsConfirmed: 0, grantsUnreadable: 0 }),
    ]);
    expect(warn).toHaveBeenCalledWith('service tenant grant revocation not confirmed');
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
    expect(warn).toHaveBeenCalledWith('service tenant grant unreadable; deleted without revocation');
  });

  for (const kind of ['paginating', 'redirecting'] as const) {
    it(`stays within the budget with a ${kind} upstream and charges it to its own owner`, async () => {
      const { raw, setup, ids, result, counter, fetches } = await worstCaseRun(kind);

      expectWithinFreeLimits(counter, fetches);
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

describe('scheduled maintenance run budget', () => {
  // The worst connection: OAuth, waits for a held lease, renews and lists every optional catalog.
  const worst = { owner1: 'oauth', leaseHeld: true, content: true } as const;
  // Every refreshed connection redefines its tools, so the catalog batch also records an event.
  const events = { connected: true, drift: true } as const;
  const total = (f: { upstream: number; doh: number }) => f.upstream + f.doh;
  const ceiling = WORKERS_FREE_RUN_BUDGET;
  /** A schema-changed event adds its two statements to the catalog batch of a connection. */
  const EVENT_CONNECTION_QUERIES = CONNECTION_QUERIES + 2;
  /** The purge and the tenant selection, charged before anything else in a default run. */
  const PURGE_QUERIES = 2 + 2 * 2 + 1;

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

  it('declares the worst cases of every step within 45 queries and 50 fetches', () => {
    expect(ceiling).toEqual({ queries: 45, fetches: 50 });
    expect(serviceTenantUnitCost()).toEqual({ queries: TENANT_QUERIES, fetches: TENANT_FETCHES });
    const connection = scheduledConnectionCost(SCHEDULED_REFRESH_DEFAULTS.maxRequests, false);
    expect(connection).toEqual({ queries: CONNECTION_QUERIES, fetches: CONNECTION_FETCHES });
    expect(scheduledConnectionCost(SCHEDULED_REFRESH_DEFAULTS.maxRequests, true).queries).toBe(
      EVENT_CONNECTION_QUERIES,
    );
    expect(PURGE_QUERIES + SERVICE_TENANT_SELECTION_COST.queries + SCHEDULED_REFRESH_RUN_COST.queries).toBe(
      RUN_QUERIES,
    );
    // Without events: 2 connections (11 + 2 × 17 = 45, 48 fetches), 1 after tenant work (11 + 15 + 17 = 43).
    expect(RUN_QUERIES + 2 * CONNECTION_QUERIES).toBe(45);
    expect(RUN_QUERIES + TENANT_QUERIES + 2 * CONNECTION_QUERIES).toBeGreaterThan(45);
    // With events: 1 connection and 5 deliveries (11 + 19 + 4 + 5 = 39, 24 + 15 = 39 fetches); after
    // tenant work the connection takes the rest (11 + 15 + 19 = 45) and delivery waits.
    expect(RUN_QUERIES + EVENT_CONNECTION_QUERIES + eventQueries(DEFAULT_DELIVERIES_PER_RUN)).toBe(39);
    expect(CONNECTION_FETCHES + eventFetches(DEFAULT_DELIVERIES_PER_RUN)).toBe(39);
    expect(RUN_QUERIES + 2 * EVENT_CONNECTION_QUERIES).toBeGreaterThan(45);
    expect(RUN_QUERIES + TENANT_QUERIES + EVENT_CONNECTION_QUERIES).toBe(45);
  });

  const matrix = [
    ['default limit', { ...worst, limit: null }],
    ['limit 2', { ...worst, limit: 2 }],
    ['default limit with tenant work', { ...worst, limit: null, idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT }],
    ['limit 2 with tenant work', { ...worst, limit: 2, idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT }],
  ] as const;
  for (const [name, contention] of matrix) {
    for (const withEvents of [false, true]) {
      it(`spends no more than it declares at ${name}${withEvents ? ' with events' : ''}`, async () => {
        const run = await worstCaseRun('oauth', { ...contention, ...(withEvents ? { events } : {}) });
        expect(run.result.failed).toEqual([]);
        expectWithinDeclared(run);
      });
    }
  }

  it('delivers due webhooks after the refresh at the default limit', async () => {
    const baseline = await worstCaseRun('oauth', { ...worst, limit: null });
    const run = await worstCaseRun('oauth', { ...worst, limit: null, events });
    const { result, counter, fetches, webhooks } = run;

    expect(result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expect(result.events).toMatchObject({ claimed: DEFAULT_DELIVERIES_PER_RUN, delivered: DEFAULT_DELIVERIES_PER_RUN });
    expect(webhooks).toHaveLength(DEFAULT_DELIVERIES_PER_RUN);
    // The event the refresh recorded, then the events step: purge, claim, load, outcome batch.
    expect(queries(counter) - queries(baseline.counter)).toBe(2 + eventQueries(DEFAULT_DELIVERIES_PER_RUN));
    expect(total(fetches) - total(baseline.fetches)).toBe(eventFetches(DEFAULT_DELIVERIES_PER_RUN));
    expect(expectWithinDeclared(run)).toEqual({ queries: 39, fetches: 39 });
    // The claim follows the refresh, so an event it records can go out in the same run.
    const refreshAt = counter.statements.findIndex((sql) => sql.startsWith('INSERT INTO catalog_refresh_state'));
    const claimAt = counter.statements.findIndex((sql) => sql.startsWith('UPDATE event_deliveries SET lease_until'));
    expect(refreshAt).toBeGreaterThanOrEqual(0);
    expect(claimAt).toBeGreaterThan(refreshAt);
  });

  it('refreshes one connection of a limit of 2 with events on and leaves the other due', async () => {
    const run = await worstCaseRun('oauth', { ...worst, limit: 2, events });

    expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
    expect(run.result.events).toMatchObject({ claimed: DEFAULT_DELIVERIES_PER_RUN });
    expect(expectWithinDeclared(run)).toEqual({ queries: 39, fetches: 39 });
    // Nothing is left claimed: the connection the budget did not cover is refreshed by the next run.
    const leased = await run.raw
      .prepare('SELECT COUNT(*) AS n FROM catalog_refresh_state WHERE lease_until IS NOT NULL')
      .first<{ n: number }>();
    expect(leased?.n).toBe(0);
    const next = await run.run();
    expect(next.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
  });

  for (const limit of [null, 2] as const) {
    it(`leaves due webhooks pending after idle tenant work at refresh limit ${limit ?? 'default'}`, async () => {
      const contention = { ...worst, limit, idleTenantGrants: SERVICE_TENANT_REVOKE_LIMIT };
      const baseline = await worstCaseRun('oauth', contention);
      const run = await worstCaseRun('oauth', { ...contention, events });

      expect(run.result).toMatchObject({ serviceTenantsPurged: 1, failed: [], events: null });
      expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 1 });
      expect(run.webhooks).toHaveLength(0);
      // Only the refresh's event; the events step, purge included, waits for the next run.
      expect(queries(run.counter) - queries(baseline.counter)).toBe(2);
      expect(expectWithinDeclared(run)).toEqual({ queries: 45, fetches: TENANT_FETCHES + CONNECTION_FETCHES });
      expect(await pendingDeliveries(run.raw)).toBe(LISTENERS * 3);
      // The next run, with no tenant left, delivers them.
      const next = await run.run();
      expect(next.result.events).toMatchObject({ delivered: DEFAULT_DELIVERIES_PER_RUN });
    });
  }

  it('records mcp.server.disconnected for a failed refresh within what it declares', async () => {
    const run = await worstCaseRun('oauth', { ...worst, limit: null, upstreamDown: true, events: { connected: true } });

    expect(run.result.refresh).toMatchObject({ selected: 1, refreshed: 0, failed: 1 });
    const { results } = await run.raw
      .prepare("SELECT type, owner FROM event_outbox WHERE owner NOT LIKE 'listener-%'")
      .all<{ type: string; owner: string }>();
    expect(results).toEqual([{ type: 'mcp.server.disconnected', owner: expect.stringMatching(/^owner-[01]$/) }]);
    expectWithinDeclared(run);
  });
});
