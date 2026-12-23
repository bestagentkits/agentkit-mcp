import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateOperation } from '../../src/apivault/model.js';
import { createApiVaultStore, environmentCredentialBinding } from '../../src/apivault/store.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { markCatalogStale } from '../../src/catalog/index.js';
import { claimCatalogRefresh } from '../../src/catalog/refresh-state.js';
import { parseConfig } from '../../src/config.js';
import { createRefreshJob, gatewayJobRunner } from '../../src/modules/gateway/catalog-refresh-jobs.js';
import { contextLoader, type GatewayContext } from '../../src/modules/gateway/context.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { WORKERS_FREE_RUN_BUDGET, WORKERS_PAID_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import {
  refreshStaleCatalogs,
  SCHEDULED_MAX_RESPONSE_BYTES,
  SCHEDULED_REFRESH_DEFAULTS,
  SCHEDULER_CLIENT_ID,
  schedulerPrincipal,
} from '../../src/modules/gateway/scheduled-refresh.js';
import {
  purgeIdleServiceTenants,
  SERVICE_TENANT_PURGE_IDLE_MS,
  SERVICE_TENANT_REFRESH_IDLE_MS,
  touchServiceTenant,
} from '../../src/modules/gateway/service-tenants.js';
import {
  BUDGET_EXCEEDED,
  refreshConnection,
  SCHEDULED_TOO_LARGE,
  testUpstream,
} from '../../src/modules/gateway/upstream-ops.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { parseCredential } from '../../src/upstream/credential.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import { CREDENTIAL, defaultTools, KEYRING, stubResolver, type ToolDef } from './gateway-harness.js';

const NOW = Date.UTC(2026, 11, 3, 12);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const OWNER = 'user-1';

afterEach(() => vi.restoreAllMocks());

/**
 * A gateway context over SQLite with one in-process upstream per host: `<name>.test` routes to its
 * own fake upstream, `down.test` refuses every connection. Counts `tools/list` calls per host.
 */
/**
 * A database whose due-connection selection, once it has read its rows, signals `selected` and
 * then waits for `resumed`, so a test can order an overlapping run's selection before another
 * run's claims without depending on scheduling.
 */
function pauseAfterSelection(db: SqlDatabase, selected: () => void, resumed: Promise<void>): SqlDatabase {
  const hold = (statement: SqlStatement): SqlStatement => ({
    bind: (...values) => hold(statement.bind(...values)),
    first: () => statement.first(),
    run: () => statement.run(),
    all: async <T>() => {
      const rows = await statement.all<T>();
      selected();
      await resumed;
      return rows;
    },
  });
  return {
    prepare: (sql) => (sql.includes('owner_rank') ? hold(db.prepare(sql)) : db.prepare(sql)),
    batch: (statements) => db.batch(statements),
  };
}

async function setup(env: Record<string, string> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { now: NOW };
  const tools = new Map<string, { current: ToolDef[] }>();
  const upstreams = new Map<string, ReturnType<typeof createFakeUpstream>>();
  const listCalls = new Map<string, number>();
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const host = new URL(request.url).hostname;
    if (host === 'down.test') throw new TypeError('connection refused');
    const body = request.method === 'POST' ? await request.clone().text() : '';
    if (body.includes('"tools/list"')) listCalls.set(host, (listCalls.get(host) ?? 0) + 1);
    const upstream = upstreams.get(host);
    if (!upstream) throw new TypeError('unknown host');
    return upstream.fetch(request);
  };
  const options: GatewayModuleOptions = { fetch, resolver: stubResolver, now: () => clock.now };
  const services: ModuleServices = {
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        AUTH_MODE: 'required',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ...env,
      },
      { version: '0.0.0-test' },
    ),
    db,
    audit: sqlAuditSink(db),
    authenticate: async () => new Response(null, { status: 401 }),
  };
  const ctx = await contextLoader(options)(services);

  async function addConnection(name: string, lastRefreshedAt: number | null, owner = OWNER) {
    const host = `${name}.test`;
    if (name !== 'down' && !upstreams.has(host)) {
      const list = { current: defaultTools() };
      tools.set(host, list);
      upstreams.set(host, createFakeUpstream({ requiredKey: API_KEY, tools: () => list.current }));
    }
    const added = await ctx.connections.add(owner, {
      name,
      url: `https://${host}/mcp`,
      credential: parseCredential(CREDENTIAL),
    });
    const updated = await ctx.connections.update(owner, added.id, { status: 'connected', lastRefreshedAt });
    if (!updated) throw new Error('connection vanished');
    return updated;
  }

  return { db, ctx, clock, tools, listCalls, options, services, addConnection };
}

async function audit(db: SqlDatabase, action: string) {
  const { results } = await db
    .prepare('SELECT subject, client_id, target, outcome, detail FROM audit_events WHERE action = ? ORDER BY at, rowid')
    .bind(action)
    .all<{
      subject: string | null;
      client_id: string | null;
      target: string | null;
      outcome: string;
      detail: string;
    }>();
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail ?? '{}') as Record<string, unknown> }));
}

/** Make every bookkeeping write that settles a refresh fail, as a storage outage would. */
async function failRefreshBookkeeping(db: SqlDatabase) {
  await db
    .prepare(
      `CREATE TRIGGER fail_refresh_settle BEFORE UPDATE OF failures ON catalog_refresh_state
       BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
    )
    .run();
}

async function lastRefreshed(ctx: GatewayContext, id: string, owner = OWNER) {
  return (await ctx.connections.get(owner, id))?.lastRefreshedAt ?? null;
}

async function refreshState(db: SqlDatabase, id: string) {
  return db
    .prepare('SELECT failures, lease_until FROM catalog_refresh_state WHERE connection_id = ?')
    .bind(id)
    .first<{ failures: number; lease_until: number | null }>();
}

/** A service principal as the built-in verifier reports it: its subject is its client ID. */
const service = (subject: string, owner = 'user-9'): Principal => ({
  subject,
  clientId: subject,
  scopes: [],
  expiresAt: 0,
  kind: 'service',
  serviceOwner: { type: owner.startsWith('team') ? 'team' : 'user', id: owner },
});

describe('refreshStaleCatalogs', () => {
  it('refreshes only the oldest due connections, up to the limit', async () => {
    const s = await setup();
    const fresh = await s.addConnection('fresh', NOW - 5 * 60_000);
    const old = await s.addConnection('old', NOW - 3 * HOUR);
    const never = await s.addConnection('never', null);
    const older = await s.addConnection('older', NOW - 2 * DAY);

    const result = await refreshStaleCatalogs(s.ctx, { limit: 2, maxAgeMs: HOUR });

    expect(result).toMatchObject({ selected: 2, refreshed: 2, failed: 0, skipped: 0 });
    // Never refreshed and two days old are the oldest; three hours old waits for the next run.
    expect(await lastRefreshed(s.ctx, never.id)).toBe(NOW);
    expect(await lastRefreshed(s.ctx, older.id)).toBe(NOW);
    expect(await lastRefreshed(s.ctx, old.id)).toBe(NOW - 3 * HOUR);
    expect(await lastRefreshed(s.ctx, fresh.id)).toBe(NOW - 5 * 60_000);
    expect(s.listCalls.get('fresh.test')).toBeUndefined();

    // The next run takes the remaining due connection; the fresh one is still not due.
    s.clock.now = NOW + 15 * 60_000;
    expect(await refreshStaleCatalogs(s.ctx, { limit: 2, maxAgeMs: HOUR })).toMatchObject({ selected: 1 });
    expect(await lastRefreshed(s.ctx, old.id)).toBe(NOW + 15 * 60_000);
    expect(s.listCalls.get('fresh.test')).toBeUndefined();
  });

  it('quarantines tools that drifted since the last refresh', async () => {
    const s = await setup();
    const connection = await s.addConnection('drift', null);
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ refreshed: 1, quarantined: 0 });
    expect((await s.ctx.catalog.get(OWNER, connection.id, 'echo'))?.state).toBe('active');

    const list = s.tools.get('drift.test');
    if (!list) throw new Error('missing upstream');
    list.current = list.current.map((tool) =>
      tool.name === 'echo' ? { ...tool, annotations: { destructiveHint: true } } : tool,
    );
    s.clock.now = NOW + 2 * HOUR;
    const result = await refreshStaleCatalogs(s.ctx, { maxAgeMs: HOUR });

    expect(result).toMatchObject({ refreshed: 1, quarantined: 1 });
    expect((await s.ctx.catalog.get(OWNER, connection.id, 'echo'))?.state).toBe('quarantined');
    const [, second] = await audit(s.db, 'gateway.connection.refresh');
    expect(second).toMatchObject({
      subject: OWNER,
      client_id: SCHEDULER_CLIENT_ID,
      target: connection.id,
      outcome: 'success',
      detail: { trigger: 'scheduled', changed: 1, quarantined: 1 },
    });
  });

  it('keeps refreshing the others when one upstream fails, and marks the failed one stale', async () => {
    const s = await setup();
    const down = await s.addConnection('down', null);
    const a = await s.addConnection('alpha', null);
    const b = await s.addConnection('beta', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await refreshStaleCatalogs(s.ctx, { limit: 10 });

    expect(result).toMatchObject({ selected: 3, refreshed: 2, failed: 1, skipped: 0 });
    expect(await lastRefreshed(s.ctx, a.id)).toBe(NOW);
    expect(await lastRefreshed(s.ctx, b.id)).toBe(NOW);
    const failed = await s.ctx.connections.get(OWNER, down.id);
    expect(failed?.status).toBe('error');
    const state = await s.db
      .prepare('SELECT stale_since, lease_until, failures FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(down.id)
      .first<{ stale_since: number | null; lease_until: number | null; failures: number }>();
    expect(state).toEqual({ stale_since: NOW, lease_until: null, failures: 1 });

    const refreshes = await audit(s.db, 'gateway.connection.refresh');
    expect(refreshes.map((row) => row.outcome).sort()).toEqual(['error', 'success', 'success']);
    const [run] = await audit(s.db, 'gateway.catalog.scheduled_refresh');
    expect(run).toMatchObject({ subject: null, outcome: 'error', detail: { refreshed: 2, failed: 1 } });
    // Audit rows carry no credential.
    expect(JSON.stringify(refreshes)).not.toContain(API_KEY);
  });

  it('isolates a storage failure on one connection from the others', async () => {
    const s = await setup();
    const a = await s.addConnection('alpha', null);
    const b = await s.addConnection('beta', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const update = s.ctx.connections.update;
    // Both the success write and the failure record fail, so the refresh itself throws.
    vi.spyOn(s.ctx.connections, 'update').mockImplementation(async (owner, id, patch) => {
      if (id === a.id) throw new Error('D1_ERROR: storage unavailable');
      return update(owner, id, patch);
    });

    expect(await refreshStaleCatalogs(s.ctx, { limit: 2 })).toMatchObject({ refreshed: 1, failed: 1 });
    expect(await s.ctx.connections.get(OWNER, b.id)).toMatchObject({ lastRefreshedAt: NOW });
    // The claim is released even though the refresh threw, so the next run can retry it.
    const lease = await s.db
      .prepare('SELECT lease_until FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(a.id)
      .first<{ lease_until: number | null }>();
    expect(lease?.lease_until).toBeNull();
  });

  it('honors the stored stale mark for a recently refreshed catalog and clears it on success', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', NOW - 60_000);
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0 });

    await markCatalogStale(s.db, OWNER, connection.id, NOW);
    // Another owner cannot mark someone else's connection.
    await markCatalogStale(s.db, 'user-2', connection.id, NOW - DAY);
    s.clock.now = NOW + 1;
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 1, refreshed: 1 });
    const state = await s.db
      .prepare('SELECT owner, stale_since FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(connection.id)
      .first<{ owner: string; stale_since: number | null }>();
    expect(state).toEqual({ owner: OWNER, stale_since: null });
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0 });
  });

  it('keeps a stale mark that arrived while the refresh was running', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    // A change signal timestamped after the refresh started.
    const markedAt = NOW + 10;
    const refresh = refreshConnection(s.ctx, connection);
    await markCatalogStale(s.db, OWNER, connection.id, markedAt);
    expect((await refresh).ok).toBe(true);
    const state = await s.db
      .prepare('SELECT stale_since FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(connection.id)
      .first<{ stale_since: number | null }>();
    expect(state?.stale_since).toBe(markedAt);
  });

  it('skips disabled connections and those waiting for their owner to fix authentication', async () => {
    const s = await setup();
    const disabled = await s.addConnection('disabled', null);
    await s.ctx.connections.update(OWNER, disabled.id, { enabled: false });
    const auth = await s.addConnection('auth', null);
    await s.ctx.connections.update(OWNER, auth.id, { status: 'auth_required' });

    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0, refreshed: 0 });
    expect(s.listCalls.size).toBe(0);
  });

  it('refreshes each connection once when runs overlap, and skips a connection another run holds', async () => {
    const s = await setup();
    const ids = [];
    for (const name of ['alpha', 'beta', 'gamma']) ids.push((await s.addConnection(name, null)).id);

    const [first, second] = await Promise.all([
      refreshStaleCatalogs(s.ctx, { limit: 10 }),
      refreshStaleCatalogs(s.ctx, { limit: 10 }),
    ]);
    expect(first.refreshed + second.refreshed).toBe(3);
    expect(first.failed + second.failed).toBe(0);
    for (const host of ['alpha.test', 'beta.test', 'gamma.test']) expect(s.listCalls.get(host)).toBe(1);

    // A live lease held by another run hides the connection from selection until it expires.
    s.clock.now = NOW + 2 * HOUR;
    await s.db
      .prepare('UPDATE catalog_refresh_state SET lease_until = ? WHERE connection_id = ?')
      .bind(s.clock.now + 60_000, ids[0] as string)
      .run();
    expect(await refreshStaleCatalogs(s.ctx, { maxAgeMs: HOUR, limit: 10 })).toMatchObject({
      selected: 2,
      refreshed: 2,
    });
    s.clock.now += 2 * 60_000;
    expect(await refreshStaleCatalogs(s.ctx, { maxAgeMs: HOUR, limit: 10 })).toMatchObject({
      selected: 1,
      refreshed: 1,
    });
  });

  it('never refreshes a connection again when an overlapping run selected it before another run refreshed it', async () => {
    const s = await setup();
    for (const name of ['alpha', 'beta', 'gamma']) await s.addConnection(name, null);
    // The late run reads all three as due, then waits until the other run has refreshed and released them.
    let selected!: () => void;
    const lateSelected = new Promise<void>((resolve) => {
      selected = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const late = refreshStaleCatalogs({ ...s.ctx, db: pauseAfterSelection(s.db, selected, resumed) }, { limit: 10 });
    await lateSelected;
    expect(await refreshStaleCatalogs(s.ctx, { limit: 10 })).toMatchObject({ selected: 3, refreshed: 3 });
    resume();
    expect(await late).toMatchObject({ selected: 3, refreshed: 0, failed: 0, skipped: 3 });
    for (const host of ['alpha.test', 'beta.test', 'gamma.test']) expect(s.listCalls.get(host)).toBe(1);
  });

  it('bounds each connection by the per-connection time budget', async () => {
    const s = await setup();
    await s.addConnection('alpha', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hang = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => hang };
    const started = Date.now();
    expect(await refreshStaleCatalogs(ctx, { timeoutMs: 1_000 })).toMatchObject({ refreshed: 0, failed: 1 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(hang).toHaveBeenCalled();
  });

  it('deletes bookkeeping rows of removed connections', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    await markCatalogStale(s.db, OWNER, connection.id, NOW);
    await s.ctx.connections.remove(OWNER, connection.id);
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0, orphansDeleted: 1 });
  });

  it('refuses out-of-range options', async () => {
    const s = await setup();
    await expect(refreshStaleCatalogs(s.ctx, { timeoutMs: 20_000, deadlineMs: 10_000 })).rejects.toThrow(
      'deadlineMs must be at least timeoutMs',
    );
    await expect(refreshStaleCatalogs(s.ctx, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(refreshStaleCatalogs(s.ctx, { timeoutMs: 10 })).rejects.toThrow(RangeError);
    await expect(refreshStaleCatalogs(s.ctx, { maxAgeMs: 1.5 })).rejects.toThrow(RangeError);
    await expect(refreshStaleCatalogs(s.ctx, { deadlineMs: 0 })).rejects.toThrow(RangeError);
    await expect(refreshStaleCatalogs(s.ctx, { maxRequests: 3 })).rejects.toThrow(RangeError);
  });

  it('leases from the claim time, so a late run still keeps an overlapping run away', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    // The invocation starts two hours after its scheduled time.
    s.clock.now = NOW + 2 * HOUR;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    const slow: typeof fetch = async (input, init) => {
      entered();
      await gate;
      return upstream(input, init);
    };
    const first = refreshStaleCatalogs({ ...s.ctx, upstreamFetch: () => slow }, { now: NOW });
    await started;

    const lease = await s.db
      .prepare('SELECT lease_until, attempted_at FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(connection.id)
      .first<{ lease_until: number; attempted_at: number }>();
    expect(lease).toEqual({ lease_until: NOW + 2 * HOUR + 10_000 + 60_000, attempted_at: NOW + 2 * HOUR });

    // Another run, also scheduled at NOW, starts while the first refresh is still in flight.
    s.clock.now += 30_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: NOW })).toMatchObject({ selected: 0, refreshed: 0 });
    release();
    expect(await first).toMatchObject({ refreshed: 1 });
    expect(s.listCalls.get('alpha.test')).toBe(1);
  });

  it('refuses a claim for another owner', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    expect(await claimCatalogRefresh(s.db, 'user-2', connection.id, NOW, NOW + HOUR)).toBe(false);
    expect(await s.db.prepare('SELECT COUNT(*) AS n FROM catalog_refresh_state').first<{ n: number }>()).toEqual({
      n: 0,
    });
    // Once the owner's row exists, a foreign claim still changes nothing.
    await markCatalogStale(s.db, OWNER, connection.id, NOW);
    expect(await claimCatalogRefresh(s.db, 'user-2', connection.id, NOW, NOW + HOUR)).toBe(false);
    const row = await s.db
      .prepare('SELECT owner, lease_until FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(connection.id)
      .first<{ owner: string; lease_until: number | null }>();
    expect(row).toEqual({ owner: OWNER, lease_until: null });
    expect(await claimCatalogRefresh(s.db, OWNER, connection.id, NOW, NOW + HOUR)).toBe(true);
  });

  it('keeps a newer stale mark over an older one through a successful refresh', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    await markCatalogStale(s.db, OWNER, connection.id, NOW - DAY);
    const refresh = refreshConnection(s.ctx, connection);
    // A change signal timestamped after the refresh started (at NOW).
    await markCatalogStale(s.db, OWNER, connection.id, NOW + 10);
    expect((await refresh).ok).toBe(true);
    const state = await s.db
      .prepare('SELECT stale_since FROM catalog_refresh_state WHERE connection_id = ?')
      .bind(connection.id)
      .first<{ stale_since: number | null }>();
    expect(state?.stale_since).toBe(NOW + 10);
  });

  it('audits a completed refresh even when the bookkeeping write fails', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await failRefreshBookkeeping(s.db);

    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ refreshed: 1, failed: 0 });
    const [event] = await audit(s.db, 'gateway.connection.refresh');
    expect(event).toMatchObject({ target: connection.id, outcome: 'success', detail: { trigger: 'scheduled' } });
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ schema: 'log/v1', event: 'refresh_bookkeeping_failed', errorClass: 'Error' }),
    );
  });

  it('takes due connections fairly across owners', async () => {
    const s = await setup();
    for (const name of ['a1', 'a2', 'a3', 'a4']) await s.addConnection(name, null, 'owner-a');
    const b = await s.addConnection('b1', NOW - 2 * HOUR, 'owner-b');

    const result = await refreshStaleCatalogs(s.ctx, { limit: 2 });

    expect(result).toMatchObject({ selected: 2, refreshed: 2 });
    // owner-a's never-refreshed connections sort first globally, yet owner-b still gets a slot.
    expect(await lastRefreshed(s.ctx, b.id, 'owner-b')).toBe(NOW);
    expect([...s.listCalls.keys()].filter((host) => host.startsWith('a'))).toHaveLength(1);
  });

  it('backs off exponentially on an upstream that keeps failing, and resets on success', async () => {
    const s = await setup();
    const down = await s.addConnection('down', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runAt = async (offset: number) => {
      s.clock.now = NOW + offset;
      return refreshStaleCatalogs(s.ctx, { now: NOW + offset });
    };
    const failures = async () =>
      (
        await s.db
          .prepare('SELECT failures FROM catalog_refresh_state WHERE connection_id = ?')
          .bind(down.id)
          .first<{ failures: number }>()
      )?.failures;

    expect(await runAt(0)).toMatchObject({ failed: 1 });
    // One failure: retried on the next 15-minute run.
    expect(await runAt(15 * 60_000)).toMatchObject({ selected: 1, failed: 1 });
    expect(await failures()).toBe(2);
    // Two failures: waits 30 minutes from the last attempt.
    expect(await runAt(30 * 60_000)).toMatchObject({ selected: 0 });
    expect(await runAt(45 * 60_000)).toMatchObject({ selected: 1, failed: 1 });
    expect(await failures()).toBe(3);
    // Three failures: 60 minutes.
    expect(await runAt(90 * 60_000)).toMatchObject({ selected: 0 });
    expect(await runAt(105 * 60_000)).toMatchObject({ selected: 1 });

    expect(await failures()).toBe(4);

    // The upstream recovers (served by a healthy fake here): a manual success resets the count.
    await s.addConnection('alpha', NOW);
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    const recovered: typeof fetch = (input, init) =>
      upstream(String(input instanceof Request ? input.url : input).replace('down.test', 'alpha.test'), init);
    const connection = await s.ctx.connections.get(OWNER, down.id);
    if (!connection) throw new Error('connection vanished');
    expect((await refreshConnection({ ...s.ctx, upstreamFetch: () => recovered }, connection)).ok).toBe(true);
    expect(await failures()).toBe(0);
  });

  it('backs off a connection whose run died mid-refresh, as if the attempt had failed', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    // A run claimed the connection and was then killed before it could settle.
    expect(await claimCatalogRefresh(s.db, OWNER, connection.id, NOW, NOW + 70_000)).toBe(true);
    const state = () =>
      s.db
        .prepare('SELECT failures, attempted_at FROM catalog_refresh_state WHERE connection_id = ?')
        .bind(connection.id)
        .first<{ failures: number; attempted_at: number }>();
    expect(await state()).toEqual({ failures: 1, attempted_at: NOW });

    // The lease has expired, but the counted failure keeps it out until the backoff passes.
    s.clock.now = NOW + 2 * 60_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: s.clock.now })).toMatchObject({ selected: 0 });
    s.clock.now = NOW + 15 * 60_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: s.clock.now })).toMatchObject({ selected: 1, refreshed: 1 });
    expect(await state()).toEqual({ failures: 0, attempted_at: NOW + 15 * 60_000 });
  });

  it('stamps the attempt and counts the failure of a manual refresh', async () => {
    const s = await setup();
    const down = await s.addConnection('down', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await refreshConnection(s.ctx, down)).ok).toBe(false);
    const state = await s.db
      .prepare(
        'SELECT failures, attempted_at, stale_since, lease_until FROM catalog_refresh_state WHERE connection_id = ?',
      )
      .bind(down.id)
      .first();
    expect(state).toEqual({ failures: 1, attempted_at: NOW, stale_since: NOW, lease_until: null });
    // The scheduler measures its backoff from that attempt.
    s.clock.now = NOW + 5 * 60_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: s.clock.now })).toMatchObject({ selected: 0 });
  });

  it('starts no connection after the run deadline and leaves the rest for the next run', async () => {
    const s = await setup();
    for (const name of ['alpha', 'beta', 'gamma']) await s.addConnection(name, null);
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    // Each upstream request takes two seconds of (simulated) wall time.
    const slow: typeof fetch = async (input, init) => {
      s.clock.now += 2_000;
      return upstream(input, init);
    };
    const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => slow };

    const result = await refreshStaleCatalogs(ctx, { limit: 3, timeoutMs: 1_000, deadlineMs: 1_000 });

    expect(result).toMatchObject({ selected: 3, refreshed: 1, deferred: 2 });
    expect(await refreshStaleCatalogs(s.ctx, { limit: 3 })).toMatchObject({ selected: 2, refreshed: 2 });
  });

  it('holds at most one claim at a time, so a killed run charges only the connection in flight', async () => {
    const s = await setup();
    const a = await s.addConnection('alpha', null, 'owner-a');
    const b = await s.addConnection('beta', null, 'owner-b');
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    let mostClaims = 0;
    const observing: typeof fetch = async (input, init) => {
      const held = await s.db
        .prepare('SELECT COUNT(*) AS n FROM catalog_refresh_state WHERE lease_until IS NOT NULL')
        .first<{ n: number }>();
      mostClaims = Math.max(mostClaims, held?.n ?? 0);
      return upstream(input, init);
    };

    const result = await refreshStaleCatalogs({ ...s.ctx, upstreamFetch: () => observing }, { limit: 2 });

    expect(result).toMatchObject({ selected: 2, refreshed: 2 });
    expect(mostClaims).toBe(1);
    expect(await lastRefreshed(s.ctx, a.id, 'owner-a')).toBe(NOW);
    expect(await lastRefreshed(s.ctx, b.id, 'owner-b')).toBe(NOW);
  });

  it('fails an oversized tool list fast as too_large, charged to its own connection only', async () => {
    const s = await setup();
    const huge = await s.addConnection('huge', null, 'owner-a');
    const other = await s.addConnection('other', null, 'owner-b');
    const list = s.tools.get('huge.test');
    if (!list) throw new Error('missing upstream');
    list.current = [
      {
        name: 'big',
        description: 'x'.repeat(SCHEDULED_MAX_RESPONSE_BYTES + 1),
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ];

    expect(await refreshStaleCatalogs(s.ctx, { limit: 2 })).toMatchObject({ selected: 2, refreshed: 1, failed: 1 });

    const refreshes = await audit(s.db, 'gateway.connection.refresh');
    expect(refreshes.find((row) => row.target === huge.id)).toMatchObject({
      subject: 'owner-a',
      outcome: 'error',
      detail: { code: 'too_large' },
    });
    // The scheduled cap, not the upstream, failed: the status stays, the reason is shown, it backs off.
    expect(await s.ctx.connections.get('owner-a', huge.id)).toMatchObject({
      status: 'connected',
      lastError: SCHEDULED_TOO_LARGE.message,
    });
    expect(await refreshState(s.db, huge.id)).toEqual({ failures: 1, lease_until: null });
    // A manual refresh has no such cap and reads the catalog.
    const manual = await refreshConnection(s.ctx, huge);
    expect(manual.ok).toBe(true);
    expect(manual.connection).toMatchObject({ status: 'connected', lastError: null });
    // The other owner's connection is refreshed and carries no failure.
    expect(await s.ctx.connections.get('owner-b', other.id)).toMatchObject({
      status: 'connected',
      lastError: null,
      lastRefreshedAt: NOW,
    });
    expect(await refreshState(s.db, other.id)).toEqual({ failures: 0, lease_until: null });
  });

  it('treats a catalog refreshed an hour earlier as due, though its stamp is later than the run time', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    // The run is scheduled at NOW, but its refresh is stamped by the wall clock a few seconds later.
    s.clock.now = NOW + 3_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: NOW })).toMatchObject({ refreshed: 1 });
    expect(await lastRefreshed(s.ctx, connection.id)).toBe(NOW + 3_000);

    s.clock.now = NOW + 45 * 60_000 + 3_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: NOW + 45 * 60_000, maxAgeMs: HOUR })).toMatchObject({
      selected: 0,
    });
    s.clock.now = NOW + HOUR + 3_000;
    expect(await refreshStaleCatalogs(s.ctx, { now: NOW + HOUR, maxAgeMs: HOUR })).toMatchObject({
      selected: 1,
      refreshed: 1,
    });
  });

  it('keeps the real cause when a background stream reconnect trips the request budget', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    let streams = 0;
    // The upstream closes the standalone stream after a priming event, so the SDK reconnects it
    // shortly after, and answers tools/list with 401 only once that reconnect had time to happen.
    const revoked: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET') {
        streams += 1;
        return new Response('id: prime-1\nretry: 10\ndata: \n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if ((await request.clone().text()).includes('"tools/list"')) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return new Response('revoked', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="upstream"' } });
      }
      return upstream(request);
    };
    const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => revoked };

    // With room to spare, the SDK does reconnect the stream while tools/list is pending.
    expect((await refreshConnection(ctx, connection, { maxRequests: 10 })).ok).toBe(false);
    expect(streams).toBeGreaterThan(1);

    // At the scheduled budget that reconnect is the request refused, not tools/list, so the 401
    // is recorded as such and moves the connection to auth_required, off the schedule.
    streams = 0;
    await s.ctx.connections.update(OWNER, connection.id, { status: 'connected', lastError: null });
    s.clock.now = NOW + DAY;
    expect(await refreshStaleCatalogs(ctx, { now: s.clock.now })).toMatchObject({ failed: 1 });
    expect(streams).toBe(1);
    const events = await audit(s.db, 'gateway.connection.refresh');
    expect(events.at(-1)).toMatchObject({ outcome: 'error', detail: { trigger: 'scheduled', code: 'auth_required' } });
    expect(await s.ctx.connections.get(OWNER, connection.id)).toMatchObject({ status: 'auth_required' });
  });

  it('ends a refresh at once with budget_exceeded when the budget refuses the resume of its own stream', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    const stream = { headers: { 'content-type': 'text/event-stream' } };
    let resumes = 0;
    // tools/list is answered with an event stream that breaks before the result, so the SDK
    // resumes it with a GET carrying the stream's last event id: one request past the budget.
    const broken: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET' && request.headers.get('last-event-id') === 'list-1') {
        resumes += 1;
        return new Response('id: list-2\nretry: 10\ndata: \n\n', stream);
      }
      if (request.method === 'POST' && (await request.clone().text()).includes('"tools/list"')) {
        return new Response('id: list-1\nretry: 10\ndata: \n\n', stream);
      }
      return upstream(request);
    };
    const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => broken };

    const startedAt = Date.now();
    expect(await refreshStaleCatalogs(ctx)).toMatchObject({ failed: 1 });
    // Ends after the SDK's reconnect delay, not the scheduled refresh deadline.
    expect(Date.now() - startedAt).toBeLessThan(SCHEDULED_REFRESH_DEFAULTS.timeoutMs / 4);
    // The resume was refused before it was sent.
    expect(resumes).toBe(0);
    const events = await audit(s.db, 'gateway.connection.refresh');
    expect(events.at(-1)).toMatchObject({
      outcome: 'error',
      detail: { trigger: 'scheduled', code: 'budget_exceeded' },
    });
    // The budget, not the upstream, stopped the refresh: the status stays and the reason is shown.
    expect(await s.ctx.connections.get(OWNER, connection.id)).toMatchObject({
      status: 'connected',
      lastError: BUDGET_EXCEEDED.message,
    });
  }, 15_000);

  it.each([['prompts/list'], ['resources/list']] as const)(
    'ends a refresh at once when the budget refuses the resume of its optional %s stream',
    async (method) => {
      const s = await setup();
      const connection = await s.addConnection('alpha', null);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const content = createFakeUpstream({ requiredKey: API_KEY, tools: defaultTools, content: {} });
      const stream = { headers: { 'content-type': 'text/event-stream' } };
      let resumes = 0;
      // The optional list is answered with an event stream that breaks before the result, and so is
      // every resume of it, so the SDK keeps resuming it until the budget refuses one. The optional
      // list swallows its own failure, so only the refused resume itself can end the refresh.
      const broken: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const resumed = request.headers.get('last-event-id');
        if (request.method === 'GET' && resumed?.startsWith('list-')) {
          resumes += 1;
          return new Response(`id: list-${Number(resumed.slice(5)) + 1}\nretry: 10\ndata: \n\n`, stream);
        }
        if (request.method === 'POST' && (await request.clone().text()).includes(`"${method}"`)) {
          return new Response('id: list-1\nretry: 10\ndata: \n\n', stream);
        }
        return content.fetch(request);
      };
      const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => broken };

      const startedAt = Date.now();
      expect(await refreshStaleCatalogs(ctx)).toMatchObject({ failed: 1 });
      // Ends after the SDK's reconnect delays, not the scheduled refresh deadline.
      expect(Date.now() - startedAt).toBeLessThan(SCHEDULED_REFRESH_DEFAULTS.timeoutMs / 4);
      // The allowance for the optional lists let at most a few resumes through before one was refused.
      expect(resumes).toBeLessThan(3);
      const events = await audit(s.db, 'gateway.connection.refresh');
      expect(events.at(-1)).toMatchObject({
        outcome: 'error',
        detail: { trigger: 'scheduled', code: 'budget_exceeded' },
      });
      // The budget, not the upstream, stopped the refresh: the status stays and the reason is shown.
      expect(await s.ctx.connections.get(OWNER, connection.id)).toMatchObject({
        status: 'connected',
        lastError: BUDGET_EXCEEDED.message,
      });
    },
    15_000,
  );

  it('lets a refresh finish when the budget refuses a background reconnect whose id its own stream shares', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const upstream = s.options.fetch;
    if (!upstream) throw new Error('missing fetch');
    const stream = { headers: { 'content-type': 'text/event-stream' } };
    let reconnects = 0;
    // The upstream numbers each stream's events from 1. The standalone stream closes after its
    // event 1, so the SDK reconnects it with id 1 while tools/list, whose stream also sent an
    // event 1, is still pending: the reconnect may resume either stream, so it is unsure.
    const resumable: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET') {
        if (request.headers.get('last-event-id') === '1') reconnects += 1;
        return new Response('id: 1\nretry: 50\ndata: \n\n', stream);
      }
      const body = await request.clone().text();
      if (body.includes('"tools/list"')) {
        const answer = await upstream(request);
        const result = await answer.text();
        const message = result.startsWith('{') ? result : (/^data: (.*)$/m.exec(result)?.[1] ?? '');
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start: async (controller) => {
              controller.enqueue(encoder.encode('id: 1\ndata: \n\n'));
              await new Promise((resolve) => setTimeout(resolve, 300));
              controller.enqueue(encoder.encode(`id: 2\ndata: ${message}\n\n`));
              controller.close();
            },
          }),
          stream,
        );
      }
      return upstream(request);
    };
    const ctx: GatewayContext = { ...s.ctx, upstreamFetch: () => resumable };

    // With room to spare, the SDK does reconnect the standalone stream while tools/list is pending.
    expect((await refreshConnection(ctx, connection, { maxRequests: 10 })).ok).toBe(true);
    expect(reconnects).toBeGreaterThan(0);

    // At the scheduled budget every such reconnect is refused before it is sent, and the refusal
    // of an unsure resume does not decide the refresh, which finishes with the list's result.
    reconnects = 0;
    s.clock.now = NOW + DAY;
    expect(await refreshStaleCatalogs(ctx, { now: s.clock.now })).toMatchObject({ refreshed: 1 });
    expect(reconnects).toBe(0);
    expect(await s.ctx.connections.get(OWNER, connection.id)).toMatchObject({ status: 'connected', lastError: null });
    expect(await lastRefreshed(s.ctx, connection.id)).toBe(NOW + DAY);
  });

  it('counts a manual failure only once while a scheduled claim is in flight', async () => {
    const s = await setup();
    const down = await s.addConnection('down', null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await claimCatalogRefresh(s.db, OWNER, down.id, NOW, NOW + 70_000)).toBe(true);
    expect(await refreshState(s.db, down.id)).toEqual({ failures: 1, lease_until: NOW + 70_000 });

    // The claim already counted this attempt; the manual failure meanwhile does not count again.
    s.clock.now = NOW + 1_000;
    expect((await refreshConnection(s.ctx, down)).ok).toBe(false);
    expect(await refreshState(s.db, down.id)).toEqual({ failures: 1, lease_until: NOW + 70_000 });

    // Once the lease has expired, a manual failure counts as usual.
    s.clock.now = NOW + 2 * 60_000;
    expect((await refreshConnection(s.ctx, down)).ok).toBe(false);
    expect(await refreshState(s.db, down.id)).toEqual({ failures: 2, lease_until: NOW + 70_000 });
  });

  it('forgets earlier failures when a connection test succeeds', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    await s.db
      .prepare('INSERT INTO catalog_refresh_state (connection_id, owner, attempted_at, failures) VALUES (?, ?, ?, 6)')
      .bind(connection.id, OWNER, NOW)
      .run();
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0 });

    expect((await testUpstream(s.ctx, connection)).ok).toBe(true);

    expect(await refreshState(s.db, connection.id)).toEqual({ failures: 0, lease_until: null });
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 1, refreshed: 1 });
  });

  it('writes no run audit event when nothing was due', async () => {
    const s = await setup();
    await s.addConnection('alpha', NOW);
    expect(await refreshStaleCatalogs(s.ctx)).toMatchObject({ selected: 0, orphansDeleted: 0 });
    expect(await audit(s.db, 'gateway.catalog.scheduled_refresh')).toEqual([]);
  });
});

describe('gateway module scheduled run', () => {
  async function seedAudit(db: SqlDatabase, at: number) {
    await db
      .prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')")
      .bind(`old-${at}`, at)
      .run();
  }

  async function countOld(db: SqlDatabase) {
    return (await db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'test'").first<{ n: number }>())?.n;
  }

  it('refreshes due catalogs and purges expired audit events', async () => {
    const s = await setup();
    const connection = await s.addConnection('alpha', null);
    await seedAudit(s.db, NOW - 400 * DAY);
    const module = createGatewayModule(s.options);

    const result = await module.runScheduled(s.services, { now: NOW });

    expect(result.failed).toEqual([]);
    expect(result.refresh).toMatchObject({ refreshed: 1 });
    expect(result.purge).toMatchObject({ deleted: 1, complete: true });
    expect(await countOld(s.db)).toBe(0);
    expect(await lastRefreshed(s.ctx, connection.id)).toBe(NOW);
  });

  it('still purges when the module is not enabled or its refresh fails', async () => {
    const disabled = await setup({ MODULES: '' });
    await seedAudit(disabled.db, NOW - 400 * DAY);
    const off = await createGatewayModule(disabled.options).runScheduled(disabled.services, { now: NOW });
    expect(off).toMatchObject({ refresh: null, failed: [], purge: { deleted: 1 } });

    const broken = await setup();
    await seedAudit(broken.db, NOW - 400 * DAY);
    await touchServiceTenant(broken.db, service('aksvc_idle'), NOW - SERVICE_TENANT_PURGE_IDLE_MS - HOUR);
    await broken.addConnection('idle', null, 'aksvc_idle');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const services = { ...broken.services, config: { ...broken.services.config, dataEncryptionKeys: '{"k1":"x"}' } };
    const result = await createGatewayModule(broken.options).runScheduled(services, { now: NOW });
    // The idle tenant step needs the keyring too (it revokes upstream grants before deleting).
    expect(result).toMatchObject({
      refresh: null,
      jobs: null,
      failed: ['service_tenants', 'refresh', 'jobs'],
      purge: { deleted: 1 },
    });
    expect(await countOld(broken.db)).toBe(0);
    // An unusable keyring stops the purge before anything is read: the idle tenant keeps everything.
    for (const table of ['service_tenants', 'upstream_connections', 'upstream_credentials']) {
      const column = table === 'service_tenants' ? 'subject' : 'owner';
      const row = await broken.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = 'aksvc_idle'`)
        .first<{ n: number }>();
      expect(row?.n).toBe(1);
    }
  });

  it('refreshes up to the configured SCHEDULED_REFRESH_LIMIT within the run budget', async () => {
    const s = await setup({ SCHEDULED_REFRESH_LIMIT: '3' });
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await s.addConnection(name, null);
    const module = createGatewayModule(s.options);
    // Workers Free affords two connections at their worst case; the third stays due.
    const free = await module.runScheduled(s.services, { now: NOW });
    expect(free.refresh).toMatchObject({ selected: 2 });
    expect(free.deferred).toEqual(['job_maintenance', 'job_recovery']);
    expect(free.budgetRemaining.queries).toBeLessThan(3);
    // The paid budget lets the configured limit decide.
    s.clock.now = NOW + 1;
    const paid = await module.runScheduled(s.services, { now: NOW + 1, runBudget: WORKERS_PAID_RUN_BUDGET });
    expect(paid.refresh).toMatchObject({ selected: 3 });
    expect(paid.deferred).toEqual([]);
    expect(paid.jobs).toMatchObject({ recovered: 0, deferred: 0 });
    // So does SCHEDULED_RUN_BUDGET=paid in the configuration.
    const configured = await setup({ SCHEDULED_REFRESH_LIMIT: '3', SCHEDULED_RUN_BUDGET: 'paid' });
    for (const name of ['a', 'b', 'c', 'd']) await configured.addConnection(name, null);
    const run = await createGatewayModule(configured.options).runScheduled(configured.services, { now: NOW });
    expect(run.refresh).toMatchObject({ selected: 3 });
    expect(run.budgetRemaining.queries).toBeGreaterThan(WORKERS_FREE_RUN_BUDGET.queries);
    // An explicit option still wins over the configuration.
    s.clock.now = NOW + 2;
    expect((await module.runScheduled(s.services, { now: NOW + 2, limit: 1 })).refresh).toMatchObject({
      selected: 1,
    });
  });

  it('purges up to the requested rounds and refuses out-of-range purge rounds', async () => {
    const s = await setup();
    const insert = s.db.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')");
    await s.db.batch(Array.from({ length: 1_500 }, (_, i) => insert.bind(`old-${i}`, NOW - 400 * DAY)));
    const module = createGatewayModule(s.options);
    // The default stays sized for Workers Free: 2 rounds of 500.
    expect((await module.runScheduled(s.services, { now: NOW })).purge).toMatchObject({
      deleted: 1_000,
      complete: false,
    });
    await s.db.batch(Array.from({ length: 1_000 }, (_, i) => insert.bind(`again-${i}`, NOW - 400 * DAY)));
    expect((await module.runScheduled(s.services, { now: NOW, purgeAuditRounds: 15 })).purge).toMatchObject({
      deleted: 1_500,
      complete: true,
    });
    await expect(module.runScheduled(s.services, { purgeAuditRounds: 0 })).rejects.toThrow(RangeError);
    // Rounds that could never fit the run budget would defer the purge forever, so they are refused.
    await expect(
      module.runScheduled(s.services, { purgeAuditRounds: 30, runBudget: { queries: 45, fetches: 50 } }),
    ).rejects.toThrow(RangeError);
    await expect(module.runScheduled(s.services, { purgeCounterRounds: 101 })).rejects.toThrow(RangeError);
  });

  it('keeps the free run budget when SCHEDULED_RUN_BUDGET says free', async () => {
    const s = await setup({ SCHEDULED_REFRESH_LIMIT: '3', SCHEDULED_RUN_BUDGET: 'free' });
    for (const name of ['a', 'b', 'c', 'd']) await s.addConnection(name, null);
    const run = await createGatewayModule(s.options).runScheduled(s.services, { now: NOW });
    expect(run.refresh).toMatchObject({ selected: 2 });
    expect(run.budgetRemaining).toEqual({ queries: 0, fetches: WORKERS_FREE_RUN_BUDGET.fetches - 2 * 24 });
  });

  it('does nothing without a database', async () => {
    const s = await setup();
    const result = await createGatewayModule(s.options).runScheduled({ ...s.services, db: undefined });
    expect(result).toEqual({
      refresh: null,
      purge: null,
      serviceTenantsPurged: null,
      jobs: null,
      events: null,
      artifactsCollected: null,
      failed: [],
      deferred: [],
      budgetRemaining: WORKERS_FREE_RUN_BUDGET,
    });
  });
});

describe('compatible tool changes in scheduled maintenance', () => {
  /** Refreshes a connection of `owner`, rewords one of its tools and refreshes it again. */
  async function reworded(s: Awaited<ReturnType<typeof setup>>, name: string, owner?: string) {
    const connection = await s.addConnection(name, null, owner);
    await refreshStaleCatalogs(s.ctx, { limit: 10 });
    const list = s.tools.get(`${name}.test`);
    if (!list) throw new Error('missing upstream');
    list.current = list.current.map((tool) => (tool.name === 'echo' ? { ...tool, description: 'Reworded' } : tool));
    s.clock.now += 2 * HOUR;
    const result = await refreshStaleCatalogs(s.ctx, { maxAgeMs: HOUR, limit: 10 });
    return { result, tool: await s.ctx.catalog.get(connection.owner, connection.id, 'echo') };
  }

  it('keeps the tool of a person in automatic mode running as approved', async () => {
    const s = await setup();
    const { result, tool } = await reworded(s, 'person');
    expect(result).toMatchObject({ refreshed: 1, kept: 1, quarantined: 0 });
    expect(tool).toMatchObject({
      state: 'active',
      description: 'Echo text back',
      pendingUpdate: { description: 'Reworded' },
    });
    const [, second] = await audit(s.db, 'gateway.connection.refresh');
    expect(second).toMatchObject({ detail: { trigger: 'scheduled', changed: 1, kept: 1, quarantined: 0 } });
  });

  it("follows the setting in a service client's newest token, never the preset", async () => {
    const s = await setup();
    const seen = (mode: 'automatic' | 'review' | undefined, exp: number) =>
      touchServiceTenant(
        s.db,
        { ...service('aksvc_night'), expiresAt: exp, ...(mode ? { agentAccess: { mode } } : {}) },
        s.clock.now,
      );
    // No record yet, as when writing it failed: still no person's account.
    expect((await reworded(s, 'none', 'aksvc_night')).tool?.state).toBe('quarantined');
    await seen(undefined, 1);
    expect((await reworded(s, 'one', 'aksvc_night')).tool?.state).toBe('quarantined');
    await seen('automatic', 2);
    expect((await reworded(s, 'two', 'aksvc_night')).tool?.state).toBe('active');
    // An older token that arrives late changes nothing.
    await seen('review', 1);
    expect((await reworded(s, 'three', 'aksvc_night')).tool?.state).toBe('active');
    await seen('review', 3);
    expect((await reworded(s, 'four', 'aksvc_night')).tool?.state).toBe('quarantined');
  });
});

describe('service principal tenants in scheduled maintenance', () => {
  it('skips a service tenant unseen for a day, and never a user tenant', async () => {
    const s = await setup();
    const person = await s.addConnection('person', null);
    await touchServiceTenant(s.db, service('aksvc_active'), NOW - HOUR);
    const active = await s.addConnection('active', null, 'aksvc_active');
    await touchServiceTenant(s.db, service('aksvc_idle'), NOW - SERVICE_TENANT_REFRESH_IDLE_MS - HOUR);
    const idle = await s.addConnection('idle', null, 'aksvc_idle');

    const result = await refreshStaleCatalogs(s.ctx, { limit: 5 });

    expect(result).toMatchObject({ selected: 2, refreshed: 2 });
    expect(await lastRefreshed(s.ctx, person.id)).toBe(NOW);
    expect(await lastRefreshed(s.ctx, active.id, 'aksvc_active')).toBe(NOW);
    expect(await lastRefreshed(s.ctx, idle.id, 'aksvc_idle')).toBeNull();
    expect(s.listCalls.get('idle.test')).toBeUndefined();
  });

  it('counts every client of one service owner as one owner in the fair rotation', async () => {
    const s = await setup();
    for (const client of ['aksvc_a1', 'aksvc_a2']) {
      await touchServiceTenant(s.db, service(client, 'team-1'), NOW - HOUR);
      await s.addConnection(client.slice(6), null, client);
    }
    const person = await s.addConnection('person', NOW - 2 * DAY, 'user-2');

    const result = await refreshStaleCatalogs(s.ctx, { limit: 2 });

    // Two never-refreshed service connections would win alone; sharing an owner, one waits.
    expect(result).toMatchObject({ selected: 2, refreshed: 2 });
    expect(await lastRefreshed(s.ctx, person.id, 'user-2')).toBe(NOW);
    expect([s.listCalls.get('a1.test'), s.listCalls.get('a2.test')].filter(Boolean)).toHaveLength(1);
  });

  it('deletes a service tenant idle for 30 days, audited as a system action, and keeps the rest', async () => {
    const s = await setup();
    const person = await s.addConnection('person', NOW - 2 * DAY);
    await touchServiceTenant(s.db, service('aksvc_gone'), NOW - SERVICE_TENANT_PURGE_IDLE_MS - HOUR);
    const gone = await s.addConnection('gone', null, 'aksvc_gone');
    await s.db
      .prepare(
        "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES ('p1', 'aksvc_gone', 'user', '*', 'invoke', 'deny', 1)",
      )
      .run();
    // A settled job the tenant started, kept by its own expiry well past the tenant's last call.
    await s.db
      .prepare(
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
           poll_interval_ms, created_at, updated_at, expires_at)
         VALUES ('j1', 'aksvc_gone', 'aksvc_gone', 'gateway:write', 'catalog_refresh', '{}', 'd', 'mcp', 'completed',
           1000, 1, 1, ?)`,
      )
      .bind(NOW + DAY)
      .run();
    await touchServiceTenant(s.db, service('aksvc_kept'), NOW - SERVICE_TENANT_PURGE_IDLE_MS + HOUR);
    const kept = await s.addConnection('kept', NOW - 2 * DAY, 'aksvc_kept');
    // The tenant's writes left change counters behind, which the purge must not leave or recreate.
    for (const owner of ['aksvc_gone', 'aksvc_kept']) {
      expect(await s.db.prepare('SELECT 1 FROM catalog_revisions WHERE owner = ?').bind(owner).first()).not.toBeNull();
    }

    const result = await createGatewayModule(s.options).runScheduled(s.services, { now: NOW, limit: 5 });

    expect(result).toMatchObject({ serviceTenantsPurged: 1, failed: [] });
    const count = async (table: string, owner: string) =>
      (await s.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ?`).bind(owner).first<{ n: number }>())?.n;
    for (const table of ['upstream_connections', 'upstream_credentials', 'policies', 'jobs']) {
      expect(await count(table, 'aksvc_gone')).toBe(0);
    }
    expect(await s.db.prepare("SELECT 1 FROM service_tenants WHERE subject = 'aksvc_gone'").first()).toBeNull();
    expect(await s.db.prepare("SELECT 1 FROM catalog_revisions WHERE owner = 'aksvc_gone'").first()).toBeNull();
    expect(await s.db.prepare("SELECT 1 FROM catalog_revisions WHERE owner = 'aksvc_kept'").first()).not.toBeNull();
    expect(await s.ctx.connections.get('aksvc_kept', kept.id)).not.toBeNull();
    expect(await s.ctx.connections.get(OWNER, person.id)).not.toBeNull();
    expect(s.listCalls.get('gone.test')).toBeUndefined();

    const [purge] = await audit(s.db, 'gateway.service_tenant.purge');
    expect(purge).toMatchObject({ subject: 'aksvc_gone', client_id: SCHEDULER_CLIENT_ID, target: 'aksvc_gone' });
    expect(purge?.detail).toMatchObject({ reason: 'inactive', connections: 1, serviceOwner: 'user:user-9' });
    const kind = await s.db
      .prepare("SELECT principal_kind FROM audit_events WHERE action = 'gateway.service_tenant.purge'")
      .first<{ principal_kind: string }>();
    expect(kind?.principal_kind).toBe('system');
    expect(gone.id).toBeTruthy();

    // Nothing else is idle: the next run deletes nothing.
    expect((await createGatewayModule(s.options).runScheduled(s.services, { now: NOW })).serviceTenantsPurged).toBe(0);
  });

  it('keeps a tenant whose client called again before the purge', async () => {
    const s = await setup();
    const old = NOW - SERVICE_TENANT_PURGE_IDLE_MS - HOUR;
    await touchServiceTenant(s.db, service('aksvc_back'), old);
    await s.addConnection('back', null, 'aksvc_back');
    // Seen again by another runtime between the selection and the delete batch.
    const racing: SqlDatabase = {
      prepare: (sql) => s.db.prepare(sql),
      batch: async (statements) => {
        await s.db.prepare("UPDATE service_tenants SET last_seen_at = ? WHERE subject = 'aksvc_back'").bind(NOW).run();
        return s.db.batch(statements);
      },
    };
    expect(await purgeIdleServiceTenants({ ...s.ctx, db: racing }, schedulerPrincipal, NOW)).toMatchObject({
      purged: 0,
      worked: true,
    });
    expect(await audit(s.db, 'gateway.service_tenant.purge')).toEqual([]);
    expect(
      (
        await s.db
          .prepare("SELECT COUNT(*) AS n FROM upstream_connections WHERE owner = 'aksvc_back'")
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
    expect(await s.db.prepare("SELECT 1 FROM catalog_revisions WHERE owner = 'aksvc_back'").first()).not.toBeNull();
  });

  it('never records, skips or deletes a service tenant whose client ID is not its subject', async () => {
    const s = await setup();
    // A custom verifier reporting a person's subject as a service principal.
    const mislabelled: Principal = { ...service('user-5'), clientId: 'aksvc_other' };
    const old = NOW - SERVICE_TENANT_PURGE_IDLE_MS - HOUR;
    await touchServiceTenant(s.db, mislabelled, old);
    expect((await s.db.prepare('SELECT COUNT(*) AS n FROM service_tenants').first<{ n: number }>())?.n).toBe(0);
    const person = await s.addConnection('person', null, 'user-5');
    // Unrecorded, its tenant is refreshed and kept like any user tenant, however long ago it was seen.
    const result = await createGatewayModule(s.options).runScheduled(s.services, { now: NOW, limit: 5 });

    expect(result).toMatchObject({ serviceTenantsPurged: 0, failed: [] });
    expect(await s.ctx.connections.get('user-5', person.id)).not.toBeNull();
    expect(await lastRefreshed(s.ctx, person.id, 'user-5')).toBe(NOW);
    expect(await audit(s.db, 'gateway.service_tenant.purge')).toEqual([]);
  });

  it('records only service principals, at most once per touch interval', async () => {
    const s = await setup();
    await touchServiceTenant(s.db, { ...service('user-3'), kind: 'user' }, NOW);
    await touchServiceTenant(s.db, service('aksvc_t'), NOW);
    await touchServiceTenant(s.db, service('aksvc_t'), NOW + 60_000);
    const rows = await s.db.prepare('SELECT subject, service_owner, last_seen_at FROM service_tenants').all();
    expect(rows.results).toEqual([{ subject: 'aksvc_t', service_owner: 'user:user-9', last_seen_at: NOW }]);
    await touchServiceTenant(s.db, service('aksvc_t'), NOW + 2 * HOUR);
    const later = await s.db.prepare('SELECT last_seen_at FROM service_tenants').first<{ last_seen_at: number }>();
    expect(later?.last_seen_at).toBe(NOW + 2 * HOUR);
  });
});

describe('the hosts the owner of a service client named, in scheduled work', () => {
  const limited = (hosts: string[] | undefined, expiresAt: number): Principal => ({
    ...service('aksvc_t'),
    expiresAt,
    ...(hosts ? { agentAccess: { hosts } } : {}),
  });

  it('refreshes only connections on them, as the newest token says', async () => {
    const s = await setup();
    const kept = await s.addConnection('kept', NOW - 2 * DAY, 'aksvc_t');
    const dropped = await s.addConnection('dropped', NOW - 2 * DAY, 'aksvc_t');
    const person = await s.addConnection('person', NOW - 2 * DAY);
    await touchServiceTenant(s.db, limited(undefined, 100), NOW);
    // Narrowed within the touch interval, then an older token, still valid, is used once more.
    await touchServiceTenant(s.db, limited(['kept.test'], 200), NOW);
    await touchServiceTenant(s.db, limited(undefined, 100), NOW);

    expect(await refreshStaleCatalogs(s.ctx, { limit: 5 })).toMatchObject({ refreshed: 2, failed: 1 });
    expect(await lastRefreshed(s.ctx, kept.id, 'aksvc_t')).toBe(NOW);
    expect(await lastRefreshed(s.ctx, person.id)).toBe(NOW);
    expect(s.listCalls.get('dropped.test')).toBeUndefined();
    expect((await s.ctx.connections.get('aksvc_t', dropped.id))?.lastErrorCode).toBe('blocked_destination');

    await touchServiceTenant(s.db, limited(undefined, 300), NOW);
    s.clock.now = NOW + HOUR;
    expect(await refreshStaleCatalogs(s.ctx, { limit: 5, maxAgeMs: 2 * HOUR })).toMatchObject({ refreshed: 1 });
    expect(s.listCalls.get('dropped.test')).toBe(1);
  });

  it('resumes an abandoned job within them, and contacts nothing under a limit it cannot read', async () => {
    const s = await setup();
    const connection = await s.addConnection('dropped', NOW, 'aksvc_t');
    for (const hosts of [JSON.stringify(['kept.test']), 'broken']) {
      await touchServiceTenant(s.db, limited(['kept.test'], 200), NOW);
      await s.db.prepare('UPDATE service_tenants SET agent_hosts = ?').bind(hosts).run();
      await createRefreshJob(s.ctx, limited(undefined, 0), connection, { origin: 'rest', requiredScope: 'mcp:manage' });
      s.clock.now += HOUR / 2;
      expect(await gatewayJobRunner(s.ctx).recover(1, { bounded: true })).toMatchObject({ recovered: 1 });
      expect(s.listCalls.size).toBe(0);
    }
  });
});

describe('REST connections in the scheduled run', () => {
  async function addRest(s: Awaited<ReturnType<typeof setup>>, owner = OWNER) {
    const added = await s.ctx.connections.add(owner, {
      name: `rest-${owner}`,
      url: 'https://api.rest.test/v1',
      credential: parseCredential({ type: 'none' }),
      kind: 'rest',
    });
    const store = createApiVaultStore(s.db, () => NOW);
    await s.db.batch([
      ...store.insertEnvironment(
        owner,
        added.id,
        {
          id: `env-${owner}`,
          name: 'default',
          baseUrl: 'https://api.rest.test/v1',
          variables: {},
          credentialQuery: null,
          active: true,
        },
        { subject: owner, clientId: owner },
      ),
      // A second environment holding its own sealed credential.
      ...store.insertEnvironment(
        owner,
        added.id,
        {
          id: `env-own-${owner}`,
          name: 'own',
          baseUrl: 'https://api.rest.test/v1',
          variables: {},
          credentialQuery: null,
          active: false,
          credential: await s.ctx.vault.encrypt(
            parseCredential({ type: 'api_key', headers: { Authorization: 'Bearer sealed-environment-token' } }),
            environmentCredentialBinding(owner, added.id, `env-own-${owner}`),
          ),
        },
        { subject: owner, clientId: owner },
      ),
      ...store.insertOperations(owner, added.id, [validateOperation({ name: 'get', method: 'GET', path: '/x' })], {
        subject: owner,
        clientId: owner,
      }),
    ]);
    return added;
  }

  it('never selects a REST connection while API_VAULT_ENABLED is off, so no run records a failure for it', async () => {
    const s = await setup();
    const rest = await addRest(s);
    await s.addConnection('mcp', null);
    // The MCP connection is refreshed; the REST one is never selected, now or on the next run.
    expect(await refreshStaleCatalogs(s.ctx, { limit: 5 })).toMatchObject({ selected: 1, refreshed: 1 });
    expect(await refreshStaleCatalogs(s.ctx, { limit: 5 })).toMatchObject({ selected: 0 });
    const touched = await s.db
      .prepare('SELECT COUNT(*) AS n FROM audit_events WHERE target = ?')
      .bind(rest.id)
      .first<{ n: number }>();
    expect(touched?.n).toBe(0);
    expect(
      await s.db.prepare('SELECT 1 FROM catalog_refresh_state WHERE connection_id = ?').bind(rest.id).first(),
    ).toBeNull();
    // Turned on, the same connection is due and refreshed from its stored operations.
    const on = await setup({ API_VAULT_ENABLED: 'true' });
    await addRest(on);
    expect(await refreshStaleCatalogs(on.ctx, { limit: 5 })).toMatchObject({ selected: 1, refreshed: 1 });
  });

  it("deletes an idle service tenant's REST operations and environments with its connections", async () => {
    const s = await setup();
    await touchServiceTenant(s.db, service('aksvc_rest'), NOW - SERVICE_TENANT_PURGE_IDLE_MS - HOUR);
    await addRest(s, 'aksvc_rest');
    await addRest(s);
    expect(await purgeIdleServiceTenants(s.ctx, schedulerPrincipal, NOW)).toMatchObject({ purged: 1 });
    const count = async (table: string, owner: string) =>
      (await s.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ?`).bind(owner).first<{ n: number }>())?.n;
    for (const table of ['upstream_connections', 'api_operations']) {
      expect(await count(table, 'aksvc_rest')).toBe(0);
      expect(await count(table, OWNER)).toBe(1);
    }
    expect(await count('api_environments', 'aksvc_rest')).toBe(0);
    expect(await count('api_environments', OWNER)).toBe(2);
    // No sealed environment credential is left behind for the purged tenant (the delete trigger).
    const sealed = async (owner: string) =>
      (
        await s.db
          .prepare('SELECT COUNT(*) AS n FROM api_environments WHERE owner = ? AND credential_ciphertext IS NOT NULL')
          .bind(owner)
          .first<{ n: number }>()
      )?.n;
    expect(await sealed('aksvc_rest')).toBe(0);
    expect(await sealed(OWNER)).toBe(1);
    expect(
      (
        await s.db.prepare('SELECT COUNT(*) AS n FROM api_environments WHERE credential_ciphertext IS NOT NULL').first<{
          n: number;
        }>()
      )?.n,
    ).toBe(1);
  });
});
