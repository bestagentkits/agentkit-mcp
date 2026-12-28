import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditWriteError, sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/verifier.js';
import type { EventWrite } from '../../src/events/index.js';
import { type AttentionInboxOptions, createAttentionInbox } from '../../src/modules/gateway/attention-inbox.js';
import { listRuleSettings, updateRuleSettings } from '../../src/modules/gateway/attention-settings.js';
import {
  AttentionRuleUpdate,
  INCIDENT_RULES,
  MAX_ALERT_NOTIFICATIONS_PER_HOUR,
} from '../../src/observability/attention-views.js';
import { sealedIncidentCursorCodec } from '../../src/observability/cursor.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import type { UpstreamConnection } from '../../src/upstream/connection-model.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

/** Per-owner rule settings of the Attention Inbox and its `attention.incident.opened` notifications. */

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
    status: 'error',
    enabled: true,
    trustAnnotations: false,
    autoApproveContent: false,
    appsFederation: false,
    negotiatedVersion: null,
    serverInfo: null,
    lastError: null,
    lastRefreshedAt: null,
    lastSuccessAt: NOW - HOUR,
    lastErrorCode: 'timeout',
    lastErrorAt: NOW - MINUTE,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    ...over,
  };
}

let db: SqlDatabase;
let clock: { now: number };
let connections: UpstreamConnection[];
let inbox: (over?: Partial<AttentionInboxOptions>) => ReturnType<typeof createAttentionInbox>;

beforeEach(async () => {
  db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  clock = { now: NOW };
  connections = [];
  inbox = (over = {}) =>
    createAttentionInbox({
      db,
      now: () => clock.now,
      connections: {
        list: async (owner) => connections.filter((c) => c.owner === owner),
        oauthGrantSummaries: async () => [],
      },
      cursors: sealedIncidentCursorCodec(vault),
      eventsEnabled: true,
      artifacts: undefined,
      exporter: undefined,
      exporterConfigured: false,
      localTraces: undefined,
      ...over,
    });
});
afterEach(() => vi.restoreAllMocks());

const run = (sql: string, ...values: (string | number | null)[]) =>
  db
    .prepare(sql)
    .bind(...values)
    .run();

async function incidents() {
  const { results } = await db
    .prepare(
      'SELECT fingerprint, severity, status, resolution, reopen_count FROM attention_incidents ORDER BY fingerprint',
    )
    .all<{ fingerprint: string; severity: string; status: string; resolution: string | null; reopen_count: number }>();
  return results;
}

async function count(table: string) {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

const audit = () => sqlAuditSink(db);
const set = (rule: Parameters<typeof updateRuleSettings>[3], update: Record<string, unknown>) =>
  updateRuleSettings(db, audit(), person(), rule, AttentionRuleUpdate.parse(update), clock.now);

/** An outbox hook as the gateway installs it with MCP Events on, recording what it was handed. */
function fakeOutbox() {
  const writes: EventWrite[] = [];
  const committed: unknown[][] = [];
  const outbox = (write: EventWrite) => {
    writes.push(write);
    return { statements: write.statements, afterCommit: (results: readonly unknown[]) => committed.push([...results]) };
  };
  return { outbox, writes, committed };
}

describe('Attention Inbox rule settings', () => {
  it('lists every rule with its defaults, changes only what is named and audits each change', async () => {
    const before = await listRuleSettings(db, OWNER, NOW, true);
    expect(before.find((rule) => rule.rule === 'approval_waiting')).toMatchObject({
      threshold: 5,
      thresholdDefault: 5,
      thresholdUnit: 'minutes',
      sustainMinutes: 0,
      minSamples: 1,
      severity: null,
      notify: true,
      updatedAt: null,
    });
    expect(before.find((rule) => rule.rule === 'auth_stale')).toMatchObject({ threshold: null, minSamples: null });
    expect(before.find((rule) => rule.rule === 'event_delivery_failure')?.notify).toBe(false);

    const changed = await set('approval_waiting', { threshold: 30, sustainMinutes: 10, snoozeMinutes: 60 });
    expect(changed).toMatchObject({
      ok: true,
      rule: { threshold: 30, sustainMinutes: 10, snoozedUntil: new Date(NOW + HOUR).toISOString() },
    });
    // Another change keeps the earlier ones; null restores a default.
    expect(await set('approval_waiting', { threshold: null, severity: 'error' })).toMatchObject({
      ok: true,
      rule: { threshold: 5, sustainMinutes: 10, severity: 'error' },
    });
    const { results } = await db
      .prepare(
        "SELECT target, detail FROM audit_events WHERE action = 'gateway.observability.attention_rule.update' ORDER BY at, rowid",
      )
      .all<{ target: string; detail: string }>();
    expect(results.map((row) => [row.target, JSON.parse(row.detail)])).toEqual([
      ['approval_waiting', { rule: 'approval_waiting', threshold: 30, sustainMinutes: 10, snoozeMinutes: 60 }],
      ['approval_waiting', { rule: 'approval_waiting', threshold: null, severity: 'error' }],
    ]);
    // Another owner sees only defaults.
    expect((await listRuleSettings(db, 'user-2', NOW, true)).every((rule) => rule.updatedAt === null)).toBe(true);
  });

  it('refuses settings a rule does not support, and an empty or out-of-range change', async () => {
    expect(await set('auth_stale', { threshold: 3 })).toMatchObject({ ok: false, error: 'invalid_setting' });
    expect(await set('artifact_quota', { threshold: 10 })).toMatchObject({
      ok: false,
      message: expect.stringContaining('between 50 and 100'),
    });
    expect(await set('auth_expiring', { minSamples: 2 })).toMatchObject({ ok: false, error: 'invalid_setting' });
    expect(await set('event_delivery_failure', { notify: true })).toMatchObject({
      ok: false,
      error: 'invalid_setting',
    });
    expect(AttentionRuleUpdate.safeParse({}).success).toBe(false);
    expect(AttentionRuleUpdate.safeParse({ sustainMinutes: 24 * 60 + 1 }).success).toBe(false);
    expect(AttentionRuleUpdate.safeParse({ notify: true, extra: 1 }).success).toBe(false);
    expect(await count('attention_rule_settings')).toBe(0);
  });

  it('applies nothing when the audit record cannot be stored', async () => {
    await run(
      `CREATE TRIGGER fail_rule_audit BEFORE INSERT ON audit_events
       WHEN NEW.action = 'gateway.observability.attention_rule.update' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(set('job_failed', { minSamples: 5 })).rejects.toBeInstanceOf(AuditWriteError);
    expect(await count('attention_rule_settings')).toBe(0);
  });

  it('raises approvals against the owner threshold', async () => {
    await run(
      `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest, status, created_at, expires_at)
       VALUES ('ap-1', ?, 'agent', 'conn-1', 'search', 'f', 'a', 'pending', ?, ?)`,
      OWNER,
      NOW - 10 * MINUTE,
      NOW + HOUR,
    );
    await set('approval_waiting', { threshold: 30 });
    const snapshot = await inbox().snapshot(OWNER);
    expect(snapshot.functional.signals.approvals.status).toBe('healthy');
    expect(await incidents()).toEqual([]);
    await set('approval_waiting', { threshold: 5 });
    const raised = await inbox().snapshot(OWNER);
    expect(raised.functional.signals.approvals.reason).toContain('5 minutes');
    expect((await incidents()).map((row) => row.fingerprint)).toEqual(['approval_waiting/approvals/pending']);
  });

  it('opens an incident only after its condition held for the sustained window', async () => {
    connections.push(connection());
    await set('connection_failure', { sustainMinutes: 10 });
    await inbox().snapshot(OWNER);
    expect(await incidents()).toEqual([]);
    expect(await count('attention_pending')).toBe(1);
    clock.now += 5 * MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toEqual([]);
    clock.now += 5 * MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'open' }]);
    expect(await count('attention_pending')).toBe(0);

    // A condition that clears before the window ends opens nothing and forgets when it started.
    connections.push(connection({ id: 'conn-2', name: 'other' }));
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect(await count('attention_pending')).toBe(1);
    connections.splice(1, 1, connection({ id: 'conn-2', name: 'other', status: 'connected' }));
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect(await count('attention_pending')).toBe(0);
    expect(await incidents()).toHaveLength(1);
  });

  it('treats a finding below the minimum sample size as unobserved, and overrides severity', async () => {
    const failedJob = (id: string) =>
      run(
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
                           lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         VALUES (?, ?, 'agent', 'mcp:manage', 'catalog_refresh', '{}', 'd', 'rest', 'failed', NULL, 1000, ?, ?, ?)`,
        id,
        OWNER,
        NOW - HOUR,
        NOW - HOUR,
        NOW + DAY,
      );
    await failedJob('job-1');
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([
      { fingerprint: 'job_failed/jobs/failed', severity: 'warning', status: 'open' },
    ]);
    // Now three are needed: one failure neither raises nor resolves it.
    await set('job_failed', { minSamples: 3, severity: 'info' });
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'open', severity: 'warning' }]);
    await failedJob('job-2');
    await failedJob('job-3');
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'open', severity: 'info' }]);
  });

  it('keeps a resolved incident closed during its cooldown, and opens nothing for a snoozed rule', async () => {
    connections.push(connection());
    await set('connection_failure', { cooldownMinutes: 30 });
    await inbox().snapshot(OWNER);
    connections.splice(0, 1, connection({ status: 'connected' }));
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'resolved', resolution: 'recovered' }]);
    connections.splice(0, 1, connection());
    clock.now += 10 * MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'resolved' }]);
    clock.now += 30 * MINUTE;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'open', reopen_count: 1 }]);

    // Snoozed: a new condition opens nothing until the snooze ends; the open incident stays.
    await set('connection_failure', { snoozeMinutes: 60 });
    connections.push(connection({ id: 'conn-2', name: 'other' }));
    clock.now += MINUTE;
    await inbox().snapshot(OWNER);
    expect((await incidents()).map((row) => [row.fingerprint, row.status])).toEqual([
      ['connection_failure/connection/conn-1', 'open'],
    ]);
    clock.now += HOUR;
    await inbox().snapshot(OWNER);
    expect(await incidents()).toHaveLength(2);
  });

  it('changes nothing while the settings cannot be read', async () => {
    connections.push(connection());
    const failing: SqlDatabase = {
      ...db,
      prepare: (sql) => {
        if (sql.includes('FROM attention_rule_settings')) throw new Error('storage unavailable');
        return db.prepare(sql);
      },
      batch: (statements: SqlStatement[]) => db.batch(statements),
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const snapshot = await inbox({ db: failing }).snapshot(OWNER);
    expect(snapshot.functional.signals.connections.status).toBe('failing');
    expect(snapshot.attention.unevaluated).toHaveLength(INCIDENT_RULES.length);
    expect(await incidents()).toEqual([]);
  });
});

describe('Attention Inbox notifications', () => {
  it('records one event per opened incident, never for delivery failures, and once per opening', async () => {
    const hook = fakeOutbox();
    connections.push(connection());
    await run(
      `INSERT INTO event_subscriptions (id, owner, created_by_client_id, url, types, status, key_id, iv, ciphertext, created_at, updated_at, verified_at)
       VALUES ('sub-1', ?, 'console', 'https://hooks.example.com/x', '["attention.incident.opened"]', 'active', 'k', 'iv', 'c', ?, ?, ?)`,
      OWNER,
      NOW - DAY,
      NOW - DAY,
      NOW - DAY,
    );
    // A failing delivery of that subscription is an incident of its own, never notified.
    await run(
      `INSERT INTO event_outbox (id, owner, type, version, subject, data, occurred_at, expires_at)
       VALUES ('evt_old', ?, 'approval.required', 1, 'approvals/x', '{}', ?, ?)`,
      OWNER,
      NOW - HOUR,
      NOW + DAY,
    );
    await run(
      `INSERT INTO event_deliveries (id, event_id, subscription_id, owner, status, attempts, next_attempt_at, last_error_code, created_at, updated_at, expires_at)
       VALUES ('msg_old', 'evt_old', 'sub-1', ?, 'dead', 5, ?, 'http_500', ?, ?, ?)`,
      OWNER,
      NOW - HOUR,
      NOW - HOUR,
      NOW - HOUR,
      NOW + DAY,
    );
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect((await incidents()).map((row) => row.fingerprint)).toEqual([
      'connection_failure/connection/conn-1',
      'event_delivery_failure/subscription/sub-1',
    ]);
    const { results: events } = await db
      .prepare("SELECT type, subject, data FROM event_outbox WHERE type = 'attention.incident.opened'")
      .all<{ type: string; subject: string; data: string }>();
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.data ?? '{}')).toMatchObject({
      rule: 'connection_failure',
      severity: 'error',
      resourceType: 'connection',
      resourceId: 'conn-1',
      reopenCount: 0,
    });
    // Fanned out to the subscription, and the commit handed to the hook for an immediate attempt.
    expect(await db.prepare("SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'pending'").first()).toEqual({
      n: 1,
    });
    expect(hook.committed).toHaveLength(1);
    // A later read of the same open incident records nothing more.
    clock.now += 10 * MINUTE;
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect(await count("event_outbox WHERE type = 'attention.incident.opened'")).toBe(1);
  });

  it('caps notifications per hour, honours notify off, and sends nothing with MCP Events off', async () => {
    const hook = fakeOutbox();
    for (let i = 0; i < MAX_ALERT_NOTIFICATIONS_PER_HOUR + 5; i += 1) {
      connections.push(connection({ id: `conn-${i}`, name: `c${i}` }));
    }
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect(await count('attention_incidents')).toBe(MAX_ALERT_NOTIFICATIONS_PER_HOUR + 5);
    expect(await count("event_outbox WHERE type = 'attention.incident.opened'")).toBe(MAX_ALERT_NOTIFICATIONS_PER_HOUR);

    await run('DELETE FROM attention_incidents');
    await run('DELETE FROM event_outbox');
    await set('connection_failure', { notify: false });
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect(await count('event_outbox')).toBe(0);

    await run('DELETE FROM attention_incidents');
    await set('connection_failure', { notify: true });
    const before = hook.writes.length;
    await inbox({ outbox: hook.outbox, eventsEnabled: false }).snapshot(OWNER);
    await run('DELETE FROM attention_incidents');
    await inbox().snapshot(OWNER);
    expect(hook.writes.length).toBe(before);
    expect(await count('event_outbox')).toBe(0);
  });

  it('gives an incident raised again after it was pruned a new event id', async () => {
    const hook = fakeOutbox();
    connections.push(connection());
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    connections.splice(0, 1, connection({ status: 'connected' }));
    clock.now += MINUTE;
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'resolved' }]);
    // Pruned as resolved, then the condition returns: the same derived incident id, reopen count 0.
    await run('DELETE FROM attention_incidents');
    connections.splice(0, 1, connection({ lastErrorAt: clock.now }));
    clock.now += MINUTE;
    await inbox({ outbox: hook.outbox }).snapshot(OWNER);
    expect(await incidents()).toMatchObject([{ status: 'open', reopen_count: 0 }]);
    const { results } = await db
      .prepare("SELECT id, data FROM event_outbox WHERE type = 'attention.incident.opened' ORDER BY occurred_at")
      .all<{ id: string; data: string }>();
    expect(results).toHaveLength(2);
    expect(new Set(results.map((row) => row.id)).size).toBe(2);
    // The generation only shapes the id; the event data stays the documented fields.
    expect(Object.keys(JSON.parse(results[1]?.data ?? '{}')).sort()).toEqual([
      'incidentId',
      'reopenCount',
      'resourceId',
      'resourceType',
      'rule',
      'severity',
    ]);
  });

  it('counts the hourly cap from the owner and type index', async () => {
    const { results } = await db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM event_outbox
          WHERE owner = ? AND type = 'attention.incident.opened' AND occurred_at > ?`,
      )
      .bind(OWNER, NOW - HOUR)
      .all<{ detail: string }>();
    expect(results.map((row) => row.detail).join('\n')).toContain('event_outbox_owner_type_at');
  });
});

describe('Attention Inbox statement size', () => {
  it('binds at most 100 values in any statement, however many pending conditions cleared', async () => {
    let largest = 0;
    const measured: SqlDatabase = {
      prepare: (sql) => {
        const statement = db.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...values) => {
          largest = Math.max(largest, values.length);
          return bind(...values);
        };
        return statement;
      },
      batch: (statements: SqlStatement[]) => db.batch(statements),
    };
    const hook = fakeOutbox();
    for (let i = 0; i < 40; i += 1) connections.push(connection({ id: `conn-${i}`, name: `c${i}` }));
    await set('connection_failure', { sustainMinutes: 10 });
    await set('auth_expiring', { sustainMinutes: 10 });
    // Conditions of deleted connections that were held for a sustained window: all stale at once.
    const stale = 180;
    await db.batch(
      Array.from({ length: stale }, (_, i) =>
        db
          .prepare('INSERT INTO attention_pending (owner, fingerprint, since) VALUES (?, ?, ?)')
          .bind(OWNER, `${i % 2 ? 'auth_expiring' : 'connection_failure'}/connection/gone-${i}`, NOW - HOUR),
      ),
    );
    await inbox({ db: measured, outbox: hook.outbox }).snapshot(OWNER);
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThanOrEqual(100);
    // The cleanup committed with the rest of the evaluation.
    expect(await count("attention_pending WHERE fingerprint LIKE '%/gone-%'")).toBe(0);
    expect(await count('attention_pending')).toBe(40);

    // Past the window every held condition opens in the same bounded batch, with its notice.
    clock.now += 10 * MINUTE;
    largest = 0;
    await inbox({ db: measured, outbox: hook.outbox }).snapshot(OWNER);
    expect(await count("attention_incidents WHERE status = 'open'")).toBe(40);
    expect(largest).toBeLessThanOrEqual(100);
  });
});
