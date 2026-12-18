import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ARTIFACT_BYTES_PER_OWNER, MAX_ARTIFACTS_PER_OWNER } from '../../src/artifacts/artifact-service.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/verifier.js';
import {
  type AttentionInboxOptions,
  createAttentionInbox,
  incidentIdFor,
  transitionIncident,
} from '../../src/modules/gateway/attention-inbox.js';
import {
  EXPORTER_OBSERVATION_FRESH_MS,
  INCIDENT_SEEN_REFRESH_MS,
  IncidentId,
  MAX_ACTIVE_INCIDENTS,
  MAX_INCIDENT_WRITES,
  MAX_RESOLVED_INCIDENTS,
} from '../../src/observability/attention-views.js';
import { sealedIncidentCursorCodec } from '../../src/observability/cursor.js';
import { ObservabilityQueryError } from '../../src/observability/query-service.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import type { OtlpSignal, SignalHealth } from '../../src/telemetry/otlp-exporter.js';
import type { UpstreamConnection } from '../../src/upstream/connection-model.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import type { OAuthGrantDescription } from '../../src/upstream/oauth-grant.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const OWNER = 'user-1';

const person = (subject = OWNER): Principal =>
  ({ subject, clientId: 'console', scopes: ['mcp:manage'], kind: 'user' }) as Principal;

function connection(over: Partial<UpstreamConnection> = {}): UpstreamConnection {
  return {
    id: 'conn-1',
    owner: OWNER,
    name: 'docs',
    kind: 'mcp',
    url: 'https://upstream.test/mcp',
    authType: 'api_key',
    status: 'connected',
    enabled: true,
    trustAnnotations: false,
    autoApproveContent: false,
    appsFederation: false,
    negotiatedVersion: null,
    serverInfo: null,
    lastError: null,
    lastRefreshedAt: null,
    lastSuccessAt: NOW - HOUR,
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    ...over,
  };
}

const grant = (over: Partial<OAuthGrantDescription> = {}): OAuthGrantDescription => ({
  issuer: 'https://as.test',
  resource: 'https://upstream.test/mcp',
  scope: null,
  expiresAt: NOW + HOUR,
  refreshable: false,
  registration: 'dynamic',
  obtainedAt: NOW - HOUR,
  ...over,
});

const signalHealth = (over: Partial<SignalHealth> = {}): SignalHealth => ({
  enabled: true,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailureClass: null,
  dropped: 0,
  lastDropAt: null,
  dropping: false,
  queuePressure: 0,
  ...over,
});

interface World {
  db: SqlDatabase;
  clock: { now: number };
  connections: UpstreamConnection[];
  grants: { connectionId: string; owner: string; grant: OAuthGrantDescription | null }[];
  inbox: (over?: Partial<AttentionInboxOptions>) => ReturnType<typeof createAttentionInbox>;
}

async function world(): Promise<World> {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const clock = { now: NOW };
  const connections: UpstreamConnection[] = [];
  const grants: World['grants'] = [];
  const inbox = (over: Partial<AttentionInboxOptions> = {}) =>
    createAttentionInbox({
      db,
      now: () => clock.now,
      connections: {
        list: async (owner) => connections.filter((c) => c.owner === owner),
        oauthGrantSummaries: async (owner) =>
          grants.filter((g) => g.owner === owner).map(({ connectionId, grant }) => ({ connectionId, grant })),
      },
      cursors: sealedIncidentCursorCodec(vault),
      eventsEnabled: true,
      artifacts: undefined,
      exporter: undefined,
      exporterConfigured: false,
      localTraces: undefined,
      ...over,
    });
  return { db, clock, connections, grants, inbox };
}

const run = (db: SqlDatabase, sql: string, ...values: (string | number | null)[]) =>
  db
    .prepare(sql)
    .bind(...values)
    .run();

async function incidents(db: SqlDatabase, owner = OWNER) {
  const { results } = await db
    .prepare('SELECT * FROM attention_incidents WHERE owner = ? ORDER BY fingerprint')
    .bind(owner)
    .all<{ id: string; fingerprint: string; status: string; resolution: string | null; reopen_count: number }>();
  return results;
}

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => vi.restoreAllMocks());

describe('health snapshot', () => {
  it('reports unknown and disabled truthfully, never as healthy', async () => {
    const snapshot = await w.inbox({ eventsEnabled: false }).snapshot(OWNER);
    expect(snapshot.liveness.status).toBe('healthy');
    expect(snapshot.readiness.status).toBe('healthy');
    const { signals } = snapshot.functional;
    expect(signals.connections.status).toBe('disabled');
    expect(signals.events.status).toBe('disabled');
    expect(signals.artifacts.status).toBe('disabled');
    expect(signals.auth.status).toBe('disabled');
    // Nothing the owner uses is failing, but several functions are off: healthy only where observed.
    expect(signals.approvals.status).toBe('healthy');
    expect(snapshot.functional.status).toBe('healthy');
    expect(snapshot.instance.telemetryExporter.status).toBe('disabled');
    expect(snapshot.instance.localTraces.status).toBe('disabled');
    expect(snapshot.instance.scheduler.status).toBe('unknown');
    expect(snapshot.attention).toEqual({ open: 0, acknowledged: 0, truncated: false, unevaluated: [] });
  });

  it('keeps the instance aggregate free of counts and of times finer than the minute', async () => {
    const exporter = {
      health: () =>
        ({
          traces: signalHealth({ lastSuccessAt: NOW - 12_345, dropped: 999 }),
          metrics: signalHealth({ enabled: false }),
          logs: signalHealth({ enabled: false }),
        }) satisfies Record<OtlpSignal, SignalHealth>,
    };
    const snapshot = await w.inbox({ exporter, exporterConfigured: true }).snapshot(OWNER);
    for (const signal of Object.values(snapshot.instance)) {
      expect(Object.keys(signal).sort()).toEqual(['observedAt', 'reason', 'status']);
      if (signal.observedAt !== null) expect(Date.parse(signal.observedAt) % MINUTE).toBe(0);
    }
    expect(snapshot.instance.telemetryExporter.status).toBe('healthy');
    expect(JSON.stringify(snapshot.instance)).not.toContain('999');
  });

  it('reports a signal whose read fails as unknown and leaves its incidents as they are', async () => {
    w.connections.push(connection());
    await run(
      w.db,
      `INSERT INTO catalog_tools (connection_id, owner, name, revision, input_schema, fingerprint, risk, state, discovered_at)
       VALUES ('conn-1', ?, 'search', 1, '{}', 'f2', 'low', 'quarantined', ?)`,
      OWNER,
      NOW,
    );
    await w.inbox().snapshot(OWNER);
    expect((await incidents(w.db)).map((row) => [row.fingerprint, row.status])).toEqual([
      ['schema_drift/connection/conn-1', 'open'],
    ]);
    // The catalog becomes unreadable: the drift may or may not have cleared, so nothing is resolved.
    const failing: SqlDatabase = {
      ...w.db,
      prepare: (sql) => {
        if (sql.includes('FROM catalog_tools')) throw new Error('storage unavailable');
        return w.db.prepare(sql);
      },
      batch: (statements) => w.db.batch(statements),
    };
    await run(w.db, 'DELETE FROM catalog_tools');
    const snapshot = await w.inbox({ db: failing }).snapshot(OWNER);
    expect(snapshot.functional.signals.catalog.status).toBe('unknown');
    expect(snapshot.attention.unevaluated).toEqual(['schema_drift']);
    expect((await incidents(w.db))[0]?.status).toBe('open');
    // Readable again and cleared: recovered.
    await w.inbox().snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
  });

  it('answers readiness failing, with every signal unknown, when storage does not answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const down: SqlDatabase = {
      prepare: () => {
        throw new Error('storage unavailable');
      },
      batch: async () => {
        throw new Error('storage unavailable');
      },
    };
    const snapshot = await w.inbox({ db: down }).snapshot(OWNER);
    expect(snapshot.readiness.status).toBe('failing');
    expect(snapshot.instance.database.status).toBe('failing');
    expect(new Set(Object.values(snapshot.functional.signals).map((s) => s.status))).toEqual(new Set(['unknown']));
    expect(snapshot.functional.status).toBe('unknown');
  });
});

describe('Attention Inbox rules', () => {
  it('opens a connection failure for an upstream timeout, recovers it and reopens it on recurrence', async () => {
    const conn = connection({ status: 'error', lastErrorCode: 'timeout', lastErrorAt: NOW - MINUTE });
    w.connections.push(conn);
    await run(
      w.db,
      `INSERT INTO audit_events (id, at, subject, client_id, action, outcome, target, detail)
       VALUES ('audit-1', ?, ?, 'agent', 'gateway.tool.invoke', 'error', 'search', ?)`,
      NOW - MINUTE,
      OWNER,
      JSON.stringify({ connectionId: 'conn-1', errorCode: 'timeout', traceId: 'a'.repeat(32) }),
    );
    const inbox = w.inbox();
    const first = await inbox.listIncidents(OWNER, {});
    expect(first.items).toHaveLength(1);
    const [incident] = first.items;
    expect(incident).toMatchObject({
      rule: 'connection_failure',
      severity: 'error',
      status: 'open',
      resource: { type: 'connection', id: 'conn-1', name: 'docs' },
      facts: { lastErrorCode: 'timeout' },
      evidence: { auditIds: ['audit-1'], traceId: 'a'.repeat(32), logSearch: { connectionId: 'conn-1' } },
      nextStep: { method: 'GET', path: '/api/v1/connections/conn-1/health', tool: 'mcp_diagnose' },
      reopenCount: 0,
    });
    expect(incident?.nextStep.description).toContain('POST /api/v1/connections/conn-1/test');

    // The upstream answers again: the incident resolves itself.
    w.connections[0] = { ...conn, status: 'connected', lastSuccessAt: NOW };
    w.clock.now += MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items).toEqual([]);
    const resolved = await inbox.getIncident(OWNER, incident?.id ?? '');
    expect(resolved).toMatchObject({ status: 'resolved', resolution: 'recovered' });

    // It recurs (a disconnect this time): the same incident reopens, counted.
    w.connections[0] = { ...conn, lastErrorCode: 'transport_error' };
    w.clock.now += MINUTE;
    const again = await inbox.listIncidents(OWNER, {});
    expect(again.items.map((item) => [item.id, item.status, item.reopenCount])).toEqual([[incident?.id, 'open', 1]]);
    expect(again.items[0]?.facts.lastErrorCode).toBe('transport_error');
  });

  it('leaves refresh-failure incidents alone and reports connections unknown when the refresh state is unreadable', async () => {
    w.connections.push(connection());
    await run(
      w.db,
      "INSERT INTO catalog_refresh_state (connection_id, owner, failures) VALUES ('conn-1', ?, 2)",
      OWNER,
    );
    await w.inbox().snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open' });
    const failing: SqlDatabase = {
      ...w.db,
      prepare: (sql) => {
        if (sql.includes('FROM catalog_refresh_state')) throw new Error('storage unavailable');
        return w.db.prepare(sql);
      },
      batch: (statements) => w.db.batch(statements),
    };
    w.clock.now += MINUTE;
    const snapshot = await w.inbox({ db: failing }).snapshot(OWNER);
    expect(snapshot.functional.signals.connections).toMatchObject({ status: 'unknown', count: 1 });
    expect(snapshot.functional.signals.catalogRefresh.status).toBe('unknown');
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open', reopen_count: 0 });
  });

  it('reports stale auth and a failing catalog refresh as their own incidents', async () => {
    w.connections.push(
      connection({
        id: 'conn-a',
        name: 'a',
        status: 'auth_required',
        lastErrorCode: 'auth_required',
        authType: 'oauth',
      }),
      connection({ id: 'conn-b', name: 'b' }),
      connection({ id: 'conn-c', name: 'c', enabled: false, status: 'error' }),
    );
    await run(
      w.db,
      "INSERT INTO catalog_refresh_state (connection_id, owner, failures) VALUES ('conn-b', ?, 3)",
      OWNER,
    );
    const snapshot = await w.inbox().snapshot(OWNER);
    expect(snapshot.functional.signals.connections).toMatchObject({ status: 'failing', count: 2 });
    expect(snapshot.functional.signals.auth.status).toBe('failing');
    const page = await w.inbox().listIncidents(OWNER, {});
    const byRule = Object.fromEntries(page.items.map((item) => [item.rule, item]));
    expect(byRule.auth_stale).toMatchObject({ severity: 'error', resource: { id: 'conn-a' } });
    expect(byRule.auth_stale?.nextStep.description).toContain('POST /api/v1/connections/conn-a/oauth/start');
    expect(byRule.connection_failure).toMatchObject({ severity: 'warning', facts: { refreshFailures: 3 } });
    // A disabled connection raises nothing.
    expect(page.items.some((item) => item.resource.id === 'conn-c')).toBe(false);
  });

  it('flags an expired grant that cannot renew itself and leaves a renewable one alone', async () => {
    w.connections.push(
      connection({ id: 'conn-x', name: 'expired', authType: 'oauth' }),
      connection({ id: 'conn-y', name: 'soon', authType: 'oauth' }),
      connection({ id: 'conn-z', name: 'renewable', authType: 'oauth' }),
    );
    w.grants.push(
      { owner: OWNER, connectionId: 'conn-x', grant: grant({ expiresAt: NOW - MINUTE }) },
      { owner: OWNER, connectionId: 'conn-y', grant: grant({ expiresAt: NOW + HOUR }) },
      { owner: OWNER, connectionId: 'conn-z', grant: grant({ expiresAt: NOW - MINUTE, refreshable: true }) },
    );
    const page = await w.inbox().listIncidents(OWNER, {});
    expect(page.items.map((item) => [item.rule, item.resource.id, item.severity]).sort()).toEqual([
      ['auth_expiring', 'conn-x', 'error'],
      ['auth_expiring', 'conn-y', 'warning'],
    ]);
    expect(page.items[0]?.nextStep).toMatchObject({ method: 'POST' });
    expect(JSON.stringify(page)).not.toMatch(/accessToken|refreshToken/);

    // A grant that cannot be read is unknown, not healthy, and its incident is left alone.
    w.grants[0] = { owner: OWNER, connectionId: 'conn-x', grant: null };
    w.grants.splice(1, 1);
    const snapshot = await w.inbox().snapshot(OWNER);
    expect(snapshot.functional.signals.auth.status).toBe('unknown');
    const rows = await incidents(w.db);
    expect(rows.find((row) => row.fingerprint.endsWith('conn-x'))?.status).toBe('open');
    expect(rows.find((row) => row.fingerprint.endsWith('conn-y'))?.status).toBe('resolved');
  });

  it('opens one incident for stuck jobs and one for failed jobs', async () => {
    const job = (id: string, status: string, over: { lease?: number | null; created?: number; updated?: number }) =>
      run(
        w.db,
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
                           lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         VALUES (?, ?, 'agent', 'mcp:manage', 'catalog_refresh', '{}', 'd', 'rest', ?, ?, 1000, ?, ?, ?)`,
        id,
        OWNER,
        status,
        over.lease ?? null,
        over.created ?? NOW - HOUR,
        over.updated ?? NOW - HOUR,
        NOW + DAY,
      );
    await job('job-stuck', 'working', { lease: NOW - 10 * MINUTE });
    await job('job-live', 'working', { lease: NOW + MINUTE });
    await job('job-failed', 'failed', { updated: NOW - HOUR });
    await job('job-old-failure', 'failed', { updated: NOW - 2 * DAY });
    const snapshot = await w.inbox().snapshot(OWNER);
    expect(snapshot.functional.signals.jobs).toMatchObject({ status: 'failing', count: 1 });
    const page = await w.inbox().listIncidents(OWNER, {});
    expect(page.items.map((item) => [item.rule, item.facts.sampleJobId]).sort()).toEqual([
      ['job_failed', 'job-failed'],
      ['job_stuck', 'job-stuck'],
    ]);
    expect(page.items.find((item) => item.rule === 'job_stuck')?.nextStep.path).toBe('/api/v1/jobs/job-stuck');
  });

  it('deduplicates repeated failing deliveries of one subscription into one incident', async () => {
    await run(
      w.db,
      `INSERT INTO event_subscriptions (id, owner, created_by_client_id, url, types, status, key_id, iv, ciphertext, created_at, updated_at)
       VALUES ('sub-1', ?, 'console', 'https://hook.test', '[]', 'active', 'k', 'iv', 'c', ?, ?)`,
      OWNER,
      NOW,
      NOW,
    );
    const delivery = (id: string, event: string, status: string, attempts: number) =>
      run(
        w.db,
        `INSERT INTO event_deliveries (id, event_id, subscription_id, owner, status, attempts, next_attempt_at,
                                       last_error_code, created_at, updated_at, expires_at)
         VALUES (?, ?, 'sub-1', ?, ?, ?, ?, 'http_500', ?, ?, ?)`,
        id,
        event,
        OWNER,
        status,
        attempts,
        NOW,
        NOW - MINUTE,
        NOW - MINUTE,
        NOW + DAY,
      );
    await delivery('d-1', 'event-1', 'pending', 2);
    const inbox = w.inbox();
    await inbox.snapshot(OWNER);
    // The same event delivered again and another one given up: still one incident, now an error.
    await delivery('d-2', 'event-2', 'dead', 8);
    await inbox.snapshot(OWNER);
    await inbox.snapshot(OWNER);
    const rows = await incidents(w.db);
    expect(rows.map((row) => row.fingerprint)).toEqual(['event_delivery_failure/subscription/sub-1']);
    const [item] = (await inbox.listIncidents(OWNER, {})).items;
    expect(item).toMatchObject({ severity: 'error', facts: { dead: 1, retrying: 1, lastErrorCode: 'http_500' } });
  });

  it('raises a full artifact quota as an error and a nearly full one as a warning', async () => {
    let usage = { count: MAX_ARTIFACTS_PER_OWNER, bytes: 0 };
    const artifacts = { usage: async () => usage };
    const inbox = w.inbox({ artifacts });
    const full = await inbox.snapshot(OWNER);
    expect(full.functional.signals.artifacts.status).toBe('failing');
    expect((await inbox.listIncidents(OWNER, {})).items[0]).toMatchObject({
      rule: 'artifact_quota',
      severity: 'error',
      facts: { count: MAX_ARTIFACTS_PER_OWNER, maxCount: MAX_ARTIFACTS_PER_OWNER },
    });
    usage = { count: 1, bytes: Math.ceil(MAX_ARTIFACT_BYTES_PER_OWNER * 0.95) };
    w.clock.now += MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items[0]?.severity).toBe('warning');
    usage = { count: 1, bytes: 10 };
    w.clock.now += MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items).toEqual([]);
  });

  it('reports an exporter outage and its recovery, and a process that has exported nothing changes nothing', async () => {
    let traces = signalHealth({ lastSuccessAt: NOW - HOUR, lastFailureAt: NOW - MINUTE, lastFailureClass: 'network' });
    const exporter = {
      health: () => ({ traces, metrics: signalHealth({ enabled: false }), logs: signalHealth({ enabled: false }) }),
    };
    const inbox = w.inbox({ exporter, exporterConfigured: true });
    const outage = await inbox.snapshot(OWNER);
    expect(outage.instance.telemetryExporter.status).toBe('degraded');
    expect((await inbox.listIncidents(OWNER, {})).items[0]).toMatchObject({
      rule: 'exporter_failure',
      severity: 'warning',
      facts: { signal: 'traces', failureClass: 'network' },
    });
    traces = { ...traces, dropping: true, lastDropAt: NOW };
    w.clock.now += MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items[0]?.severity).toBe('error');

    // Another process that has exported nothing yet neither recovers nor reopens it.
    const quiet = w.inbox({
      exporter: { health: () => ({ ...exporter.health(), traces: signalHealth() }) },
      exporterConfigured: true,
    });
    expect((await quiet.listIncidents(OWNER, {})).items).toHaveLength(1);

    traces = signalHealth({ lastSuccessAt: NOW + 2 * MINUTE, lastFailureAt: NOW - MINUTE });
    w.clock.now += 2 * MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items).toEqual([]);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
  });

  it('acts on fresh export outcomes only, so processes holding older ones do not flap the incident', async () => {
    const only = (traces: SignalHealth) => ({
      health: () => ({ traces, metrics: signalHealth({ enabled: false }), logs: signalHealth({ enabled: false }) }),
    });
    // Process A saw the collector fail; it has not exported since.
    const a = w.inbox({
      exporter: only(signalHealth({ lastSuccessAt: NOW - HOUR, lastFailureAt: NOW - MINUTE })),
      exporterConfigured: true,
    });
    await a.snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open' });
    // Process B exported successfully after that failure: the collector is back.
    w.clock.now += MINUTE;
    const b = w.inbox({
      exporter: only(signalHealth({ lastSuccessAt: NOW + 30_000, lastFailureAt: NOW - HOUR })),
      exporterConfigured: true,
    });
    await b.snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
    // A still holds its older failure: it does not re-open the incident.
    w.clock.now += MINUTE;
    await a.snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', reopen_count: 0 });

    // A success older than the failure the incident records does not recover it.
    await run(w.db, 'DELETE FROM attention_incidents');
    w.clock.now = NOW;
    await a.snapshot(OWNER);
    w.clock.now += MINUTE;
    await w
      .inbox({ exporter: only(signalHealth({ lastSuccessAt: NOW - 2 * MINUTE })), exporterConfigured: true })
      .snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open' });
    // Past the freshness window, A's failure is unobserved: it neither keeps nor raises anything new.
    w.clock.now = NOW + EXPORTER_OBSERVATION_FRESH_MS + MINUTE;
    await run(w.db, 'DELETE FROM attention_incidents');
    await a.snapshot(OWNER);
    expect(await incidents(w.db)).toEqual([]);
  });

  it('re-opens an exporter incident on a failure newer than the clear, even when observed after the resolution', async () => {
    const only = (traces: SignalHealth) => ({
      health: () => ({ traces, metrics: signalHealth({ enabled: false }), logs: signalHealth({ enabled: false }) }),
    });
    await w
      .inbox({ exporter: only(signalHealth({ lastFailureAt: NOW - MINUTE })), exporterConfigured: true })
      .snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open' });
    // B exported successfully at +10 s; A then failed at +20 s; B's read resolves the incident at +1 min.
    const b = w.inbox({ exporter: only(signalHealth({ lastSuccessAt: NOW + 10_000 })), exporterConfigured: true });
    const a = w.inbox({ exporter: only(signalHealth({ lastFailureAt: NOW + 20_000 })), exporterConfigured: true });
    w.clock.now = NOW + MINUTE;
    await b.snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', resolution: 'recovered' });
    // A's failure is older than the resolution but newer than the clear it was based on.
    w.clock.now = NOW + 2 * MINUTE;
    await a.snapshot(OWNER);
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'open', reopen_count: 1 });
  });

  it('raises approvals waiting too long and rate limits refusing requests', async () => {
    await run(
      w.db,
      `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest, status, created_at, expires_at)
       VALUES ('ap-1', ?, 'agent', 'conn-1', 'search', 'f', 'a', 'pending', ?, ?)`,
      OWNER,
      NOW - 6 * MINUTE,
      NOW + 4 * MINUTE,
    );
    await run(
      w.db,
      `INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, refused, expires_at)
       VALUES (?, 'tool_call', 60000, ?, 61, 3, ?)`,
      OWNER,
      NOW - 30_000,
      NOW + 30_000,
    );
    const page = await w.inbox().listIncidents(OWNER, {});
    expect(page.items.map((item) => [item.rule, item.resource.type, item.resource.id]).sort()).toEqual([
      ['approval_waiting', 'approvals', 'pending'],
      ['rate_limited', 'rate_limit', 'tool_call'],
    ]);
    // The window ends and the approval expires: both resolve themselves.
    w.clock.now += 5 * MINUTE;
    expect((await w.inbox().listIncidents(OWNER, {})).items).toEqual([]);
  });

  it('closes the incidents of a feature that was turned off as disabled', async () => {
    let usage = { count: MAX_ARTIFACTS_PER_OWNER, bytes: 0 };
    await w.inbox({ artifacts: { usage: async () => usage } }).snapshot(OWNER);
    usage = { count: 0, bytes: 0 };
    const snapshot = await w.inbox().snapshot(OWNER);
    expect(snapshot.functional.signals.artifacts.status).toBe('disabled');
    expect((await incidents(w.db))[0]).toMatchObject({ status: 'resolved', resolution: 'disabled' });
  });
});

describe('Attention Inbox lifecycle', () => {
  const failing = () => connection({ status: 'error', lastErrorCode: 'timeout' });

  it('refuses a transition that lost a race, auditing nothing, and answers the row as written', async () => {
    w.connections.push(failing());
    const [incident] = (await w.inbox().listIncidents(OWNER, {})).items;
    const id = incident?.id ?? '';
    // An acknowledge commits between the resolve's read and its write.
    const racing: SqlDatabase = {
      ...w.db,
      prepare: (sql) => w.db.prepare(sql),
      batch: async (statements) => {
        await run(
          w.db,
          "UPDATE attention_incidents SET status = 'acknowledged', acknowledged_at = ? WHERE id = ?",
          NOW + 1,
          id,
        );
        return w.db.batch(statements);
      },
    };
    const audit = sqlAuditSink(w.db);
    expect(await transitionIncident(racing, audit, person(), id, 'resolve', NOW + 2)).toEqual({
      ok: false,
      error: 'invalid_transition',
      status: 'acknowledged',
    });
    const { results } = await w.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.observability.incident.resolve'")
      .all<{ n: number }>();
    expect(results[0]?.n).toBe(0);
    // Without a race, the answer is the stored row, the earlier acknowledgement included.
    const resolved = await transitionIncident(w.db, audit, person(), id, 'resolve', NOW + 3);
    expect(resolved).toMatchObject({
      ok: true,
      incident: {
        status: 'resolved',
        resolution: 'manual',
        acknowledgedAt: new Date(NOW + 1).toISOString(),
        resolvedAt: new Date(NOW + 3).toISOString(),
      },
    });
  });

  it('gives concurrent first evaluations the same incident id', async () => {
    w.connections.push(failing());
    // Both evaluations read before either writes.
    let release: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = 0;
    const gated: SqlDatabase = {
      ...w.db,
      prepare: (sql) => w.db.prepare(sql),
      batch: async (statements) => {
        waiting += 1;
        if (waiting === 2) release();
        await bothRead;
        return w.db.batch(statements);
      },
    };
    const answers = await Promise.all([
      w.inbox({ db: gated }).listIncidents(OWNER, {}),
      w.inbox({ db: gated }).listIncidents(OWNER, {}),
    ]);
    const stored = await incidents(w.db);
    expect(stored).toHaveLength(1);
    for (const answer of answers) expect(answer.items.map((item) => item.id)).toEqual([stored[0]?.id]);
    // Each evaluation planned the id derived from owner and fingerprint, so the losing insert named the same row.
    const derived = await incidentIdFor(OWNER, 'connection_failure/connection/conn-1');
    expect(stored[0]?.id).toBe(derived);
    expect(IncidentId.safeParse(derived).success).toBe(true);
    expect(await incidentIdFor(OWNER, 'connection_failure/connection/conn-1')).toBe(derived);
    expect(await incidentIdFor('user-2', 'connection_failure/connection/conn-1')).not.toBe(derived);
    expect(await w.inbox().getIncident(OWNER, stored[0]?.id ?? '')).not.toBeNull();
  });

  it('closes the incidents of a connection the owner disabled or deleted as such, not as recovered', async () => {
    w.connections.push(failing(), { ...failing(), id: 'conn-2', name: 'other' }, { ...failing(), id: 'conn-3' });
    await w.inbox().snapshot(OWNER);
    expect(await incidents(w.db)).toHaveLength(3);
    w.connections.splice(0, 3, { ...failing(), enabled: false }, { ...failing(), id: 'conn-3', status: 'connected' });
    w.clock.now += MINUTE;
    await w.inbox().snapshot(OWNER);
    expect((await incidents(w.db)).map((row) => [row.fingerprint, row.status, row.resolution])).toEqual([
      ['connection_failure/connection/conn-1', 'resolved', 'disabled'],
      ['connection_failure/connection/conn-2', 'resolved', 'resource_removed'],
      ['connection_failure/connection/conn-3', 'resolved', 'recovered'],
    ]);
    expect((await w.inbox().getIncident(OWNER, (await incidents(w.db))[1]?.id ?? ''))?.resolution).toBe(
      'resource_removed',
    );
  });

  it('keeps owners apart', async () => {
    w.connections.push(failing(), { ...failing(), id: 'conn-2', owner: 'user-2', name: 'theirs' });
    const mine = await w.inbox().listIncidents(OWNER, {});
    const theirs = await w.inbox().listIncidents('user-2', {});
    expect(mine.items.map((item) => item.resource.id)).toEqual(['conn-1']);
    expect(theirs.items.map((item) => item.resource.id)).toEqual(['conn-2']);
    const id = mine.items[0]?.id ?? '';
    expect(await w.inbox().getIncident('user-2', id)).toBeNull();
    const audit = sqlAuditSink(w.db);
    expect(await transitionIncident(w.db, audit, person('user-2'), id, 'acknowledge', NOW)).toEqual({
      ok: false,
      error: 'not_found',
    });
    // A cursor sealed for one owner does not open for another.
    w.connections.push(...Array.from({ length: 3 }, (_, i) => ({ ...failing(), id: `conn-m${i}` })));
    const page = await w.inbox().listIncidents(OWNER, { limit: 2 });
    expect(page.nextCursor).not.toBeNull();
    await expect(w.inbox().listIncidents('user-2', { cursor: page.nextCursor ?? '' })).rejects.toBeInstanceOf(
      ObservabilityQueryError,
    );
  });

  it('acknowledges, resolves and reopens with durable audit, refusing transitions out of order', async () => {
    w.connections.push(failing());
    const inbox = w.inbox();
    const [incident] = (await inbox.listIncidents(OWNER, {})).items;
    const id = incident?.id ?? '';
    const audit = sqlAuditSink(w.db);
    const acked = await transitionIncident(w.db, audit, person(), id, 'acknowledge', NOW + 1);
    expect(acked).toMatchObject({ ok: true, incident: { status: 'acknowledged' } });
    expect(await transitionIncident(w.db, audit, person(), id, 'acknowledge', NOW + 2)).toEqual({
      ok: false,
      error: 'invalid_transition',
      status: 'acknowledged',
    });
    // Acknowledged incidents stay acknowledged while the condition persists.
    w.clock.now += INCIDENT_SEEN_REFRESH_MS;
    expect((await inbox.listIncidents(OWNER, {})).items[0]?.status).toBe('acknowledged');

    const resolved = await transitionIncident(w.db, audit, person(), id, 'resolve', NOW + 3);
    expect(resolved).toMatchObject({ ok: true, incident: { status: 'resolved', resolution: 'manual' } });
    // The condition still holds, so the next evaluation reopens it.
    w.clock.now += MINUTE;
    expect((await inbox.listIncidents(OWNER, {})).items[0]).toMatchObject({ id, status: 'open', reopenCount: 1 });

    const { results } = await w.db
      .prepare(
        "SELECT action, target, detail FROM audit_events WHERE action LIKE 'gateway.observability.incident.%' ORDER BY at",
      )
      .all<{ action: string; target: string; detail: string }>();
    expect(results.map((row) => [row.action, row.target, JSON.parse(row.detail)])).toEqual([
      ['gateway.observability.incident.acknowledge', id, { rule: 'connection_failure', from: 'open' }],
      ['gateway.observability.incident.resolve', id, { rule: 'connection_failure', from: 'acknowledged' }],
    ]);
  });

  it('bounds writes per evaluation and active incidents, and prunes resolved ones', async () => {
    const total = MAX_ACTIVE_INCIDENTS + 30;
    for (let i = 0; i < total; i += 1) {
      w.connections.push({ ...failing(), id: `conn-${String(i).padStart(3, '0')}`, name: `c${i}` });
    }
    const inbox = w.inbox();
    await inbox.snapshot(OWNER);
    expect((await incidents(w.db)).length).toBe(MAX_INCIDENT_WRITES);
    let snapshot = await inbox.snapshot(OWNER);
    while ((await incidents(w.db)).length < MAX_ACTIVE_INCIDENTS) snapshot = await inbox.snapshot(OWNER);
    snapshot = await inbox.snapshot(OWNER);
    expect((await incidents(w.db)).length).toBe(MAX_ACTIVE_INCIDENTS);
    expect(snapshot.attention).toMatchObject({ open: MAX_ACTIVE_INCIDENTS, truncated: true });

    // Resolved rows beyond the cap, or past retention, are pruned on the next write.
    w.connections.length = 0;
    w.clock.now += MINUTE;
    for (let i = 0; i < 4; i += 1) await inbox.snapshot(OWNER);
    const resolvedCount = (await incidents(w.db)).filter((row) => row.status === 'resolved').length;
    expect(resolvedCount).toBe(MAX_RESOLVED_INCIDENTS);
    await run(w.db, 'UPDATE attention_incidents SET resolved_at = ? WHERE owner = ?', NOW - 31 * DAY, OWNER);
    w.connections.push(failing());
    await inbox.snapshot(OWNER);
    expect((await incidents(w.db)).map((row) => row.status)).toEqual(['open']);
  });

  it('pages with a sealed cursor bound to its filters', async () => {
    for (let i = 0; i < 5; i += 1) w.connections.push({ ...failing(), id: `conn-${i}`, name: `c${i}` });
    const inbox = w.inbox();
    const first = await inbox.listIncidents(OWNER, { limit: 3 });
    expect(first.items).toHaveLength(3);
    const second = await inbox.listIncidents(OWNER, { limit: 3, cursor: first.nextCursor ?? '' });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(5);
    await expect(
      inbox.listIncidents(OWNER, { cursor: first.nextCursor ?? '', status: 'resolved' }),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
    expect((await inbox.listIncidents(OWNER, { status: 'resolved' })).items).toEqual([]);
    expect((await inbox.listIncidents(OWNER, { rule: 'auth_stale' })).items).toEqual([]);
  });
});
