import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import type { OtlpConfig } from '../../src/config.js';
import { sealedAuditCursorCodecs, sealedCursorCodec } from '../../src/observability/cursor.js';
import { auditRecord, errorCodeOf } from '../../src/observability/envelope.js';
import {
  createObservabilityService,
  ObservabilityQueryError,
  type ObservabilityServiceOptions,
} from '../../src/observability/query-service.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

const user = (subject: string, clientId = 'client-1'): Principal => ({
  subject,
  clientId,
  scopes: ['observability:read'],
  expiresAt: 0,
  kind: 'user',
});

interface Row {
  id: string;
  at: number;
  subject: string;
  action: string;
  outcome: string;
  target?: string | null;
  detail?: Record<string, unknown> | null;
  /** Stored detail text as is, for rows a JSON object cannot express (malformed, arrays). */
  rawDetail?: string;
}

/** The detail column as the sink writes it, or the raw text a test supplies. */
const storedDetail = (row: Row) =>
  row.rawDetail ?? (row.detail === undefined || row.detail === null ? null : JSON.stringify(row.detail));

async function insert(db: SqlDatabase, rows: readonly Row[]) {
  await db.batch(
    rows.map((row) =>
      db
        .prepare(
          `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail, invocation_id)
           VALUES (?, ?, ?, 'client-1', 'user', ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.at,
          row.subject,
          row.action,
          row.target ?? null,
          row.outcome,
          storedDetail(row),
          // The sink stores the invocation id in its own column too.
          typeof row.detail?.invocationId === 'string' ? row.detail.invocationId : null,
        ),
    ),
  );
}

async function setup(overrides: Partial<ObservabilityServiceOptions> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const service = createObservabilityService({
    db,
    now: () => NOW,
    cursors: sealedCursorCodec(vault),
    auditCursors: sealedAuditCursorCodecs(vault),
    retentionDays: 90,
    telemetry: undefined,
    eventsEnabled: false,
    ...overrides,
  });
  return { db, vault, service };
}

const errorOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ObservabilityQueryError) return error.code;
    throw error;
  }
  return null;
};

describe('diagnostics envelope', () => {
  it('maps an audit row to a diagnostics/v1 record without inventing missing ids', () => {
    const record = auditRecord({
      id: 'a1',
      at: NOW,
      client_id: 'client-1',
      principal_kind: 'delegated',
      actor_chain: '["agent-1"]',
      service_owner: null,
      enterprise: null,
      invocation_id: null,
      action: 'gateway.tool.invoke',
      target: 'conn-1/echo',
      outcome: 'error',
      detail: JSON.stringify({ connectionId: 'conn-1', invocationId: 'inv-1', code: 'timeout', durationMs: 12 }),
    });
    expect(record).toMatchObject({
      schema: 'diagnostics/v1',
      source: 'audit',
      eventTime: '2026-12-06T12:00:00.000Z',
      ingestTime: '2026-12-06T12:00:00.000Z',
      severity: 'error',
      component: 'gateway.tool',
      errorCode: 'timeout',
      principal: { kind: 'delegated', clientId: 'client-1', actorChain: ['agent-1'], serviceOwner: null },
      correlation: {
        requestId: null,
        traceId: null,
        spanId: null,
        invocationId: 'inv-1',
        connectionId: 'conn-1',
        approvalId: null,
        jobId: null,
        eventId: null,
        artifactId: null,
      },
    });
  });

  it('reads ids from the target only for actions whose target is that id', () => {
    const base = {
      id: 'x',
      at: NOW,
      client_id: null,
      principal_kind: null,
      actor_chain: null,
      service_owner: null,
      enterprise: null,
      detail: null,
      invocation_id: null,
    };
    const of = (action: string, outcome: string, target: string) =>
      auditRecord({ ...base, action, outcome, target }).correlation;
    expect(of('gateway.approval.decide', 'success', 'ap-1').approvalId).toBe('ap-1');
    // A refused approval step's target may be an id the caller made up, so it is never correlated.
    expect(of('gateway.approval.consume', 'denied', 'conn-1/echo').approvalId).toBeNull();
    expect(of('gateway.approval.decide', 'denied', 'forged').approvalId).toBeNull();
    expect(of('gateway.job.create', 'success', 'job-1')).toMatchObject({ jobId: 'job-1', connectionId: null });
    expect(of('gateway.job.create', 'denied', 'conn-1')).toMatchObject({ jobId: null, connectionId: 'conn-1' });
    expect(of('gateway.artifact.pull', 'error', 'files.example.com').artifactId).toBeNull();
    expect(of('gateway.artifact.download', 'success', 'art-1').artifactId).toBe('art-1');
    expect(of('gateway.connection.import', 'error', 'whatever').connectionId).toBeNull();
    // A tool invocation refused before its connection resolved names the server, not an id.
    expect(of('gateway.tool.invoke', 'denied', 'my-server').connectionId).toBeNull();
  });

  it('derives error codes only for failures and refusals', () => {
    const of = (outcome: string, detail: unknown) => errorCodeOf(outcome, JSON.stringify(detail));
    expect(of('success', { code: 'x' })).toBeNull();
    expect(of('approval_required', { reason: 'risk_unknown' })).toBeNull();
    expect(of('error', { upstreamError: true, reason: 'policy_allow' })).toBe('tool_error');
    expect(of('denied', { reason: 'policy_denied' })).toBe('policy_denied');
    expect(of('error', {})).toBe('unknown');
    expect(errorCodeOf('error', '{broken')).toBe('unknown');
    expect(errorCodeOf('error', null)).toBe('unknown');
  });

  it('redacts sensitive detail keys again on read and keeps scalars only', () => {
    const record = auditRecord({
      id: 'r',
      at: NOW,
      client_id: null,
      principal_kind: null,
      actor_chain: null,
      service_owner: null,
      enterprise: null,
      invocation_id: null,
      action: 'gateway.connection.add',
      target: null,
      outcome: 'success',
      detail: JSON.stringify({
        apiToken: 'tok-123',
        Authorization: 'Bearer abc',
        clientSecret: 's3cr3t',
        nested: { password: 'p' },
        list: ['a'],
        long: 'x'.repeat(1000),
        ok: 'value',
      }),
    });
    expect(record.detail).toEqual({
      apiToken: '[redacted]',
      Authorization: '[redacted]',
      clientSecret: '[redacted]',
      long: 'x'.repeat(256),
      ok: 'value',
    });
    expect(JSON.stringify(record)).not.toMatch(/tok-123|Bearer abc|s3cr3t/);
  });

  it('treats malformed stored detail as empty', () => {
    const record = auditRecord({
      id: 'm',
      at: NOW,
      client_id: null,
      principal_kind: null,
      actor_chain: 'not json',
      service_owner: null,
      enterprise: null,
      invocation_id: null,
      action: 'gateway.tool.invoke',
      target: null,
      outcome: 'error',
      detail: '{broken',
    });
    expect(record.detail).toEqual({});
    expect(record.principal.actorChain).toBeNull();
    expect(record.errorCode).toBe('unknown');
  });
});

describe('observability query service: owner isolation', () => {
  it('never returns another owner’s rows, whatever id or filter is given', async () => {
    const { db, service } = await setup();
    await insert(db, [
      {
        id: 'mine-1',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'success',
        detail: { invocationId: 'inv-a', connectionId: 'c-a' },
      },
      {
        id: 'theirs-1',
        at: NOW - HOUR,
        subject: 'bob',
        action: 'gateway.tool.invoke',
        outcome: 'error',
        detail: { invocationId: 'inv-b', connectionId: 'c-b', code: 'timeout' },
      },
      {
        id: 'anon-1',
        at: NOW - HOUR,
        subject: 'mallory',
        action: 'gateway.tool.invoke',
        outcome: 'denied',
        target: 'c-a',
      },
    ]);
    expect(await service.getLog('alice', 'theirs-1')).toBeNull();
    expect(await service.getLog('alice', 'mine-1')).not.toBeNull();
    expect(await service.getInvocation('alice', 'inv-b')).toBeNull();
    const page = await service.searchLogs('alice', { connectionId: 'c-b' });
    expect(page.items).toEqual([]);
    const byTarget = await service.searchLogs('alice', { target: 'c-a' });
    expect(byTarget.items).toEqual([]);
    const all = await service.searchLogs('alice', {});
    expect(all.items.map((item) => item.id)).toEqual(['mine-1']);
    expect((await service.errors('alice', {})).groups).toEqual([]);
    expect((await service.overview('alice', {})).outcomes).toMatchObject({ total: 1, success: 1, error: 0 });
  });

  it('scopes connection health, approvals and jobs to the owner', async () => {
    const { db, service } = await setup();
    const at = NOW - HOUR;
    await db.batch([
      db
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at, last_error_code, last_error_at)
           VALUES ('c1', 'alice', 'one', 'https://a.example', 'none', 'connected', 1, ?, ?, NULL, NULL),
                  ('c2', 'alice', 'two', 'https://b.example', 'none', 'error', 1, ?, ?, 'timeout', ?),
                  ('c3', 'alice', 'three', 'https://c.example', 'none', 'connected', 0, ?, ?, NULL, NULL),
                  ('c4', 'bob', 'bobs', 'https://d.example', 'none', 'error', 1, ?, ?, 'timeout', ?)`,
        )
        .bind(at, at, at, at, at, at, at, at, at, at),
      db
        .prepare(
          `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest, status, created_at, expires_at)
           VALUES ('ap1', 'alice', 'c', 'c1', 't', 'f', 'd', 'pending', ?, ?), ('ap2', 'bob', 'c', 'c4', 't', 'f', 'd', 'pending', ?, ?)`,
        )
        .bind(at, NOW + HOUR, at, NOW + HOUR),
      db
        .prepare(
          `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status, poll_interval_ms, created_at, updated_at, expires_at)
           VALUES ('j1', 'alice', 'c', 's', 'catalog_refresh', '{}', 'd', 'rest', 'failed', 1000, ?, ?, ?),
                  ('j2', 'bob', 'c', 's', 'catalog_refresh', '{}', 'd', 'rest', 'failed', 1000, ?, ?, ?)`,
        )
        .bind(at, at, NOW + DAY, at, at, NOW + DAY),
    ]);
    const overview = await service.overview('alice', {});
    expect(overview.connections).toMatchObject({ total: 3, healthy: 1, unhealthy: 1, disabled: 1 });
    expect(overview.connections.attention.map((item) => item.id)).toEqual(['c2']);
    expect(overview.approvals.pending).toBe(1);
    expect(overview.jobs.failed).toBe(1);
    expect(overview.eventDeliveries).toBeNull();
    const health = await service.health('alice');
    expect(health.connections.items.map((item) => item.id).sort()).toEqual(['c1', 'c2', 'c3']);
    expect(health.connections.items.find((item) => item.id === 'c2')).toMatchObject({
      healthy: false,
      lastErrorCode: 'timeout',
      lastErrorAt: new Date(at).toISOString(),
    });
    expect(JSON.stringify(health)).not.toContain('bobs');
  });
});

describe('observability query service: windows', () => {
  it('defaults to the last 24 hours and refuses windows over 7 days or inverted', async () => {
    const { db, service } = await setup();
    await insert(db, [
      { id: 'recent', at: NOW - HOUR, subject: 'alice', action: 'gateway.tool.invoke', outcome: 'success' },
      { id: 'old', at: NOW - 2 * DAY, subject: 'alice', action: 'gateway.tool.invoke', outcome: 'success' },
    ]);
    const page = await service.searchLogs('alice', {});
    expect(page.window).toEqual({ since: new Date(NOW - DAY).toISOString(), until: new Date(NOW).toISOString() });
    expect(page.items.map((item) => item.id)).toEqual(['recent']);
    const wide = await service.searchLogs('alice', { since: new Date(NOW - 7 * DAY).toISOString() });
    expect(wide.items.map((item) => item.id)).toEqual(['recent', 'old']);
    // "The last 7 days" by the caller's clock: cut to 7 days, so the window itself never grows.
    const late = await service.searchLogs('alice', { since: new Date(NOW - 7 * DAY - 5 * 60_000).toISOString() });
    expect(late.window.since).toBe(new Date(NOW - 7 * DAY).toISOString());
    const tooWide = { since: new Date(NOW - 7 * DAY - 5 * 60_000 - 1).toISOString() };
    expect(await errorOf(service.searchLogs('alice', tooWide))).toBe('invalid_request');
    expect(await errorOf(service.overview('alice', tooWide))).toBe('invalid_request');
    expect(await errorOf(service.errors('alice', tooWide))).toBe('invalid_request');
    const inverted = { since: new Date(NOW - HOUR).toISOString(), until: new Date(NOW - 2 * HOUR).toISOString() };
    expect(await errorOf(service.searchLogs('alice', inverted))).toBe('invalid_request');
    // A future until is clamped to now, so a window cannot be pushed past the clock to widen it.
    const future = await service.searchLogs('alice', { until: new Date(NOW + 3 * DAY).toISOString() });
    expect(future.window.until).toBe(new Date(NOW).toISOString());
    // Offsets other than Z are accepted and answered in UTC.
    const offset = await service.searchLogs('alice', { since: '2026-12-06T13:00:00+02:00' });
    expect(offset.window.since).toBe('2026-12-06T11:00:00.000Z');
  });

  it('flags windows reaching past the retention horizon as partial', async () => {
    const { service } = await setup({ retentionDays: 1 });
    const inside = await service.overview('alice', {});
    expect(inside).toMatchObject({ retentionDays: 1, partial: false, partialReasons: [] });
    const past = await service.overview('alice', { since: new Date(NOW - 3 * DAY).toISOString() });
    expect(past).toMatchObject({ partial: true, partialReasons: ['retention'] });
  });
});

describe('observability query service: cursors', () => {
  async function seeded() {
    const ctx = await setup();
    const rows: Row[] = Array.from({ length: 25 }, (_, i) => ({
      id: `r-${String(i).padStart(2, '0')}`,
      // Pairs share a timestamp, so paging must break ties by id.
      at: NOW - HOUR + Math.floor(i / 2) * 1000,
      subject: 'alice',
      action: i % 2 === 0 ? 'gateway.tool.invoke' : 'gateway.connection.test',
      outcome: 'success',
    }));
    await insert(ctx.db, [
      ...rows,
      { id: 'bob-1', at: NOW - HOUR, subject: 'bob', action: 'gateway.tool.invoke', outcome: 'success' },
    ]);
    return ctx;
  }

  it('pages through every matching row once, newest first', async () => {
    const { service } = await seeded();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.searchLogs('alice', { limit: 7, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen).not.toContain('bob-1');
    const prefixed = await service.searchLogs('alice', { action: 'gateway.tool.*', limit: 100 });
    expect(prefixed.items).toHaveLength(13);
    expect(prefixed.nextCursor).toBeNull();
  });

  it('refuses a tampered cursor, another owner’s cursor and a cursor reused with other filters', async () => {
    const { service } = await seeded();
    const first = await service.searchLogs('alice', { limit: 5, outcome: 'success' });
    const cursor = first.nextCursor as string;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    // The cursor is opaque: it does not reveal the position or filters it carries.
    expect(atob(cursor.replace(/-/g, '+').replace(/_/g, '/'))).not.toContain('success');
    const flipped = `${cursor.slice(0, 40)}${cursor[40] === 'A' ? 'B' : 'A'}${cursor.slice(41)}`;
    expect(await errorOf(service.searchLogs('alice', { cursor: flipped }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchLogs('alice', { cursor: 'not-a-cursor' }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchLogs('bob', { cursor }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchLogs('alice', { cursor, outcome: 'error' }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchLogs('alice', { cursor, action: 'gateway.tool.invoke' }))).toBe(
      'invalid_cursor',
    );
    // Repeating the same filters is allowed.
    const next = await service.searchLogs('alice', { cursor, outcome: 'success', limit: 5 });
    expect(next.items).toHaveLength(5);
  });

  it('refuses a cursor a different keyring sealed', async () => {
    const { service } = await seeded();
    const otherKeyring = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) });
    const other = await setup({ cursors: sealedCursorCodec(createCredentialVault(await parseKeyring(otherKeyring))) });
    await insert(other.db, [
      { id: 'x1', at: NOW - HOUR, subject: 'alice', action: 'a.b', outcome: 'success' },
      { id: 'x2', at: NOW - HOUR, subject: 'alice', action: 'a.b', outcome: 'success' },
    ]);
    const forged = (await other.service.searchLogs('alice', { limit: 1 })).nextCursor as string;
    expect(await errorOf(service.searchLogs('alice', { cursor: forged }))).toBe('invalid_cursor');
  });
});

describe('observability query service: errors and invocations', () => {
  it('groups failures by action and error code with the latest record as sample', async () => {
    const { db, service } = await setup();
    await insert(db, [
      {
        id: 'e1',
        at: NOW - 3 * HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'error',
        detail: { code: 'timeout' },
      },
      {
        id: 'e2',
        at: NOW - 2 * HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'error',
        detail: { code: 'timeout' },
      },
      {
        id: 'e3',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'error',
        detail: { upstreamError: true, reason: 'policy_allow' },
      },
      {
        id: 'e4',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'denied',
        detail: { reason: 'policy_denied' },
      },
      { id: 'ok', at: NOW - HOUR, subject: 'alice', action: 'gateway.tool.invoke', outcome: 'success' },
    ]);
    const list = await service.errors('alice', {});
    expect(list.groups).toEqual([
      expect.objectContaining({
        errorCode: 'timeout',
        outcome: 'error',
        count: 2,
        sampleId: 'e2',
        component: 'gateway.tool',
      }),
      expect.objectContaining({ errorCode: 'policy_denied', outcome: 'denied', count: 1, sampleId: 'e4' }),
      expect.objectContaining({ errorCode: 'tool_error', outcome: 'error', count: 1, sampleId: 'e3' }),
    ]);
    // Every group's code matches the code its sample record carries.
    for (const group of list.groups) {
      expect((await service.getLog('alice', group.sampleId))?.errorCode).toBe(group.errorCode);
    }
    const limited = await service.errors('alice', { limit: 1 });
    expect(limited).toMatchObject({ partial: true, partialReasons: ['group_limit'] });
    expect((await service.errors('alice', { outcome: 'denied' })).groups).toHaveLength(1);
  });

  it('gathers an invocation and the records linked to it through its approval', async () => {
    const { db, service } = await setup();
    const t0 = NOW - HOUR;
    await db
      .prepare(
        `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest, status, created_at, expires_at, decided_at, consumed_at)
         VALUES ('ap-1', 'alice', 'client-1', 'c1', 'fails', 'f', 'd', 'consumed', ?, ?, ?, ?)`,
      )
      .bind(t0, t0 + 600_000, t0 + 1000, t0 + 2000)
      .run();
    await insert(db, [
      {
        id: 'i1',
        at: t0,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'approval_required',
        detail: { invocationId: 'inv-1', approvalId: 'ap-1', connectionId: 'c1' },
      },
      {
        id: 'd1',
        at: t0 + 1000,
        subject: 'alice',
        action: 'gateway.approval.decide',
        outcome: 'success',
        target: 'ap-1',
      },
      {
        id: 'c1',
        at: t0 + 2000,
        subject: 'alice',
        action: 'gateway.approval.consume',
        outcome: 'success',
        target: 'ap-1',
        detail: { invocationId: 'inv-2' },
      },
      {
        id: 'i2',
        at: t0 + 2001,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'success',
        detail: { invocationId: 'inv-2', connectionId: 'c1' },
      },
      // Another owner's record about the same approval id is never linked.
      { id: 'x', at: t0 + 1500, subject: 'bob', action: 'gateway.approval.decide', outcome: 'success', target: 'ap-1' },
    ]);
    const view = await service.getInvocation('alice', 'inv-1');
    expect(view?.records.map((record) => record.id)).toEqual(['i1']);
    expect(view?.linked).toEqual([
      expect.objectContaining({ relation: 'approval', approvalId: 'ap-1', status: 'consumed' }),
    ]);
    expect(view?.linked[0]?.records.map((record) => record.id)).toEqual(['d1', 'c1']);
    expect(view?.trace).toEqual({ traceId: null, availability: 'telemetry_disabled' });
    const retry = await service.getInvocation('alice', 'inv-2');
    expect(retry?.records.map((record) => record.id)).toEqual(['c1', 'i2']);
    expect(retry?.linked[0]?.records.map((record) => record.id)).toEqual(['i1', 'd1']);
  });

  it('marks a linked approval that is no longer among the owner’s approvals as unknown instead of guessing', async () => {
    const { db, service } = await setup({ telemetry: otlp() });
    await insert(db, [
      {
        id: 'i1',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.tool.invoke',
        outcome: 'approval_required',
        detail: { invocationId: 'inv-9', approvalId: 'gone' },
      },
    ]);
    const view = await service.getInvocation('alice', 'inv-9');
    expect(view).toMatchObject({ partial: true, partialReasons: ['approval_unknown'] });
    expect(view?.linked).toEqual([{ relation: 'approval', approvalId: 'gone', status: null, records: [] }]);
    expect(view?.trace).toEqual({ traceId: null, availability: 'not_recorded' });
  });

  it('looks invocations up through the partial invocation_id index', async () => {
    const { db } = await setup();
    const plan = await db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM audit_events WHERE subject = ? AND invocation_id = ? LIMIT 101')
      .bind('alice', 'inv-1')
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail).join(' ')).toContain('audit_events_invocation');
  });

  it('records the invocation id written by the audit sink', async () => {
    const { db, service } = await setup();
    const sink = sqlAuditSink(db);
    await sink.record(user('alice'), {
      action: 'gateway.tool.invoke',
      outcome: 'success',
      detail: { invocationId: 'inv-sink', connectionId: 'c1' },
      payload: { arguments: { password: 'never-returned' } },
    });
    const view = await service.getInvocation('alice', 'inv-sink');
    expect(view?.records).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain('never-returned');
  });
});

function otlp(): OtlpConfig {
  const config = {
    tracesUrl: 'https://collector.example.com:4318/v1/traces',
    unauthenticatedSampleRatio: 0.1,
    metricsUrl: 'https://collector.example.com:4318/v1/metrics',
  } as OtlpConfig;
  Object.defineProperty(config, 'headers', { value: { authorization: 'Bearer collector-key' }, enumerable: false });
  return config;
}

describe('observability query service: telemetry status', () => {
  it('reports exporter state and the collector host only, never headers or path', async () => {
    const { service } = await setup({ telemetry: otlp() });
    const status = service.telemetryStatus();
    expect(status).toEqual({
      schema: 'diagnostics/v1',
      localDiagnostics: true,
      collector: { endpointHost: 'collector.example.com:4318', headersConfigured: true },
      traces: {
        exporting: true,
        protocol: 'otlp/http-json',
        endpointHost: 'collector.example.com:4318',
        unauthenticatedSampleRatio: 0.1,
        health: null,
      },
      metrics: { exporting: true, health: null },
      logs: { exporting: false, health: null },
      localTraces: {
        storing: false,
        recording: null,
        successSampleRatio: 0.1,
        slowThresholdMs: 2000,
        maxTracesPerOwner: 250,
        retentionDays: 7,
      },
    });
    expect(JSON.stringify(status)).not.toMatch(/collector-key|v1\/traces/);
    const counts = { since: NOW - HOUR, stored: 3, sampledOut: 7, skipped: 1, failed: 23, lastFailureAt: NOW - 61_234 };
    const storing = (await setup({ localTraces: { stats: () => counts } })).service.telemetryStatus().localTraces;
    // Volume counts include other owners' requests, so only write failures are shown, and only
    // coarsely: the count rounds down to a power of ten and the time to the minute.
    expect(storing).toMatchObject({ storing: true });
    expect(storing.recording).toEqual({
      scope: 'process',
      since: new Date(NOW - HOUR).toISOString(),
      failed: 10,
      lastFailureAt: new Date(NOW - 120_000).toISOString(),
    });
    const off = (await setup()).service.telemetryStatus();
    expect(off.traces).toEqual({
      exporting: false,
      protocol: null,
      endpointHost: null,
      unauthenticatedSampleRatio: null,
      health: null,
    });
    expect(off.collector).toBeNull();
  });

  it('reports per-signal exporter health without volume, and only for exported signals', async () => {
    const quiet = {
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureClass: null,
      dropped: 0,
      lastDropAt: null,
      dropping: false,
      queuePressure: 0,
    };
    const health = {
      traces: { ...quiet, enabled: true, lastSuccessAt: NOW - 1_000 },
      metrics: {
        ...quiet,
        enabled: true,
        lastFailureAt: NOW - 500,
        lastFailureClass: 'http_5xx' as const,
        dropped: 1234,
        lastDropAt: NOW - 400,
        dropping: true,
        queuePressure: 0.4,
      },
      logs: { ...quiet, enabled: false },
    };
    const status = (await setup({ telemetry: otlp(), exporter: { health: () => health } })).service.telemetryStatus();
    // Health times are rounded down to the minute.
    expect(status.traces.health).toEqual({
      scope: 'process',
      lastSuccessAt: new Date(NOW - 60_000).toISOString(),
      lastFailureAt: null,
      lastFailureClass: null,
      lastDropAt: null,
      dropping: false,
      queuePressure: 0,
    });
    expect(status.metrics.health).toMatchObject({
      lastFailureAt: new Date(NOW - 60_000).toISOString(),
      lastFailureClass: 'http_5xx',
      lastDropAt: new Date(NOW - 60_000).toISOString(),
      dropping: true,
      queuePressure: 0.4,
    });
    expect(status.logs.health).toBeNull();
    // The exact drop count tracks every owner's request rate during an outage, so it stays internal.
    expect(JSON.stringify(status)).not.toMatch(/collector-key|sent|queued|dropped|1234/);
  });
});

describe('observability query service: hardening', () => {
  it('derives the same error code in SQL and TypeScript, so every group matches its sample', async () => {
    const { db, service } = await setup();
    const filler = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${String(i).padStart(2, '0')}`, i]));
    const cases: Array<Pick<Row, 'detail' | 'rawDetail'> & { action: string; expected: string }> = [
      { action: 'a.boolean', detail: { code: true }, expected: 'true' },
      { action: 'a.long', detail: { code: 'c'.repeat(300) }, expected: 'c'.repeat(256) },
      { action: 'a.astral', detail: { code: '\u{1F600}'.repeat(300) }, expected: '\u{1F600}'.repeat(256) },
      // A code past the entries a record shows still names the group and the record alike.
      { action: 'a.late', detail: { ...filler, code: 'late_code' }, expected: 'late_code' },
      { action: 'a.number', detail: { code: 123, reason: 'fallback' }, expected: 'fallback' },
      { action: 'a.real', detail: { code: 1.5 }, expected: 'unknown' },
      { action: 'a.empty', detail: { code: '', reason: 'empty_code' }, expected: 'empty_code' },
      { action: 'a.upstream', detail: { upstreamError: 1, reason: 'not_boolean' }, expected: 'not_boolean' },
      { action: 'a.malformed', rawDetail: '{broken', expected: 'unknown' },
      { action: 'a.array', rawDetail: '["code"]', expected: 'unknown' },
    ];
    await insert(
      db,
      cases.map((item, i) => ({
        id: `p${i}`,
        at: NOW - HOUR + i,
        subject: 'alice',
        action: item.action,
        outcome: 'error',
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.rawDetail ? { rawDetail: item.rawDetail } : {}),
      })),
    );
    const { groups } = await service.errors('alice', { limit: 50 });
    expect(groups).toHaveLength(cases.length);
    for (const item of cases) {
      const group = groups.find((candidate) => candidate.action === item.action);
      expect(group?.errorCode, item.action).toBe(item.expected);
      expect((await service.getLog('alice', group?.sampleId as string))?.errorCode, item.action).toBe(item.expected);
    }
  });

  it('scrubs credential-shaped text out of detail values on read', async () => {
    const { db, service } = await setup();
    await insert(db, [
      {
        id: 's1',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.resource.approve',
        outcome: 'success',
        detail: {
          item: 'https://user:hunter2@files.example.com/x?token=abc123',
          note: 'Bearer abcdefghijklmnop',
          jwt: 'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl',
        },
      },
    ]);
    const record = await service.getLog('alice', 's1');
    expect(JSON.stringify(record)).not.toMatch(/hunter2|abc123|abcdefghijklmnop|eyJzdWIiOi/);
    expect(record?.detail.item).toContain('files.example.com');
  });

  it('refuses a cursor sent with a changed until, or an until the first page did not name', async () => {
    const { db, service } = await setup();
    await insert(
      db,
      Array.from({ length: 4 }, (_, i) => ({
        id: `u${i}`,
        at: NOW - HOUR + i,
        subject: 'alice',
        action: 'a.b',
        outcome: 'success',
      })),
    );
    const until = new Date(NOW + DAY).toISOString();
    const bounded = (await service.searchLogs('alice', { until, limit: 1 })).nextCursor as string;
    expect((await service.searchLogs('alice', { cursor: bounded, until, limit: 1 })).items).toHaveLength(1);
    expect((await service.searchLogs('alice', { cursor: bounded, limit: 1 })).items).toHaveLength(1);
    const later = new Date(NOW + 2 * DAY).toISOString();
    expect(await errorOf(service.searchLogs('alice', { cursor: bounded, until: later }))).toBe('invalid_cursor');
    const open = (await service.searchLogs('alice', { limit: 1 })).nextCursor as string;
    expect(await errorOf(service.searchLogs('alice', { cursor: open, until: new Date(NOW).toISOString() }))).toBe(
      'invalid_cursor',
    );
  });

  it('follows only approvals the gateway resolved, never an id a caller made up', async () => {
    const { db, service } = await setup();
    await insert(db, [
      {
        id: 'f1',
        at: NOW - HOUR,
        subject: 'alice',
        action: 'gateway.approval.consume',
        outcome: 'denied',
        target: 'conn-1/echo',
        detail: { invocationId: 'inv-forged', reason: 'invalid_state' },
      },
      {
        id: 'f2',
        at: NOW - HOUR + 1,
        subject: 'alice',
        action: 'gateway.approval.consume',
        outcome: 'denied',
        target: 'made-up-id',
        detail: { invocationId: 'inv-forged', reason: 'not_found' },
      },
    ]);
    const view = await service.getInvocation('alice', 'inv-forged');
    expect(view?.records.map((record) => record.correlation.approvalId)).toEqual([null, null]);
    expect(view).toMatchObject({ linked: [], partial: false, partialReasons: [] });
  });

  it('keeps malformed stored detail from failing a search or the invocation lookup', async () => {
    const { db, service } = await setup();
    await insert(db, [
      { id: 'b1', at: NOW - HOUR, subject: 'alice', action: 'a.b', outcome: 'error', rawDetail: '{broken' },
      { id: 'b2', at: NOW - HOUR + 1, subject: 'alice', action: 'a.b', outcome: 'error', target: 'conn-1' },
    ]);
    await db.prepare("UPDATE audit_events SET invocation_id = 'inv-b' WHERE id = 'b1'").run();
    const page = await service.searchLogs('alice', { connectionId: 'conn-1' });
    expect(page.items.map((item) => item.id)).toEqual(['b2']);
    const view = await service.getInvocation('alice', 'inv-b');
    expect(view?.records.map((record) => record.id)).toEqual(['b1']);
    expect(view?.records[0]).toMatchObject({ detail: {}, errorCode: 'unknown' });
  });

  it('reports MCP Events deliveries by status when the feature is on, the owner’s only', async () => {
    const { db, service } = await setup({ eventsEnabled: true });
    const at = NOW - HOUR;
    await db.batch([
      db
        .prepare(
          `INSERT INTO event_subscriptions (id, owner, created_by_client_id, url, types, status, key_id, iv, ciphertext, created_at, updated_at)
           VALUES ('s-a', 'alice', 'c', 'https://hook.example', '[]', 'active', 'k1', 'iv', 'ct', ?, ?),
                  ('s-b', 'bob', 'c', 'https://hook.example', '[]', 'active', 'k1', 'iv', 'ct', ?, ?)`,
        )
        .bind(at, at, at, at),
      db
        .prepare(
          `INSERT INTO event_deliveries (id, event_id, subscription_id, owner, status, next_attempt_at, created_at, updated_at, expires_at)
           VALUES ('d1', 'e1', 's-a', 'alice', 'delivered', ?, ?, ?, ?),
                  ('d2', 'e2', 's-a', 'alice', 'failed', ?, ?, ?, ?),
                  ('d3', 'e3', 's-a', 'alice', 'delivered', ?, ?, ?, ?),
                  ('d4', 'e4', 's-b', 'bob', 'failed', ?, ?, ?, ?)`,
        )
        .bind(...Array.from({ length: 4 }, () => [at, at, at, NOW + DAY]).flat()),
    ]);
    const overview = await service.overview('alice', {});
    expect(overview.eventDeliveries).toEqual({ delivered: 2, failed: 1 });
  });
});
