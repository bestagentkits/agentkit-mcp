import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AuditSink,
  droppedAuditRecords,
  purgeAuditBefore,
  recordWithChange,
  retentionClassOf,
  scrubAuditText,
  sqlAuditSink,
  withoutPayloads,
} from '../src/audit/audit.js';
import type { Principal } from '../src/auth/verifier.js';
import { purgeExpiredGatewayData, resolveDiagnosticRetentionDays } from '../src/modules/gateway/index.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { batchChanges, ensureSchema, type SqlDatabase } from '../src/store/sql.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 6);
const principal: Principal = { subject: 'user-1', clientId: 'client-1', scopes: [], expiresAt: 0, kind: 'user' };

async function freshDb() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  await db.prepare('CREATE TABLE things (id TEXT PRIMARY KEY)').run();
  return db;
}

/** Make every audit insert fail, as a storage outage on that table would. */
async function breakAuditWrites(db: SqlDatabase) {
  await db
    .prepare(
      `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
       BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
    )
    .run();
}

const count = async (db: SqlDatabase, table: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;

afterEach(() => vi.restoreAllMocks());

describe('durable audit evidence', () => {
  it('commits a change and its evidence together', async () => {
    const db = await freshDb();
    const sink = withoutPayloads(sqlAuditSink(db));
    const [inserted] = await recordWithChange(db, sink, principal, {
      statements: [db.prepare('INSERT INTO things (id) VALUES (?)').bind('t1')],
      event: { action: 'gateway.policy.add', outcome: 'success', target: 't1' },
      guard: { sql: 'EXISTS (SELECT 1 FROM things WHERE id = ?)', params: ['t1'] },
    });
    expect(batchChanges(inserted)).toBe(1);
    expect(await count(db, 'things')).toBe(1);
    expect(await count(db, 'audit_events')).toBe(1);
  });

  it('writes no evidence when the guard says the change did not apply', async () => {
    const db = await freshDb();
    await recordWithChange(db, sqlAuditSink(db), principal, {
      statements: [db.prepare("INSERT INTO things (id) SELECT 't1' WHERE 0")],
      event: { action: 'gateway.policy.add', outcome: 'success', target: 't1' },
      guard: { sql: 'EXISTS (SELECT 1 FROM things WHERE id = ?)', params: ['t1'] },
    });
    expect(await count(db, 'audit_events')).toBe(0);
  });

  it('fails closed: a change whose evidence cannot be stored is not applied', async () => {
    const db = await freshDb();
    await breakAuditWrites(db);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      recordWithChange(db, sqlAuditSink(db), principal, {
        statements: [db.prepare('INSERT INTO things (id) VALUES (?)').bind('t1')],
        event: { action: 'gateway.approval.decide', outcome: 'success', target: 't1' },
      }),
    ).rejects.toMatchObject({ name: 'AuditWriteError', applied: false });
    expect(await count(db, 'things')).toBe(0);
    const line = JSON.parse(String(error.mock.calls[0]?.[0]));
    expect(line).toMatchObject({ schema: 'log/v1', event: 'durable_write_failed', outcome: 'error' });
    expect(String(error.mock.calls[0]?.[0])).not.toContain('storage unavailable');
  });

  it('records after the change with a sink that cannot batch, and reports its failure', async () => {
    const db = await freshDb();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    const sink: AuditSink = {
      async record(_principal, event) {
        seen.push(event.action);
      },
    };
    const results = await recordWithChange(db, sink, principal, {
      statements: [db.prepare("INSERT INTO things (id) SELECT 't0' WHERE 0")],
      event: { action: 'gateway.policy.add', outcome: 'success' },
      applied: (r) => batchChanges(r[0]) > 0,
    });
    expect(batchChanges(results[0])).toBe(0);
    expect(seen).toEqual([]);
    await recordWithChange(db, sink, principal, {
      statements: [db.prepare('INSERT INTO things (id) VALUES (?)').bind('t1')],
      event: { action: 'gateway.policy.add', outcome: 'success' },
    });
    expect(seen).toEqual(['gateway.policy.add']);
    const failing: AuditSink = {
      async record() {
        throw new Error('sink down');
      },
    };
    await expect(
      recordWithChange(db, failing, principal, {
        statements: [db.prepare('INSERT INTO things (id) VALUES (?)').bind('t2')],
        event: { action: 'gateway.policy.add', outcome: 'success' },
      }),
    ).rejects.toMatchObject({ name: 'AuditWriteError', applied: true });
    // Recorded after the change, so the change stands.
    expect(await count(db, 'things')).toBe(2);
  });
});

describe('best-effort audit writes', () => {
  it('count a dropped write by retention class and never fail the request', async () => {
    const db = await freshDb();
    await breakAuditWrites(db);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = droppedAuditRecords();
    const sink = sqlAuditSink(db);
    await sink.record(principal, { action: 'gateway.catalog.scheduled_refresh', outcome: 'error' });
    await sink.record(principal, { action: 'gateway.tool.invoke', outcome: 'success' });
    const after = droppedAuditRecords();
    expect(after.diagnostic - before.diagnostic).toBe(1);
    expect(after.security - before.security).toBe(1);
    expect(after.since).toBe(before.since);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      schema: 'log/v1',
      event: 'audit_write_dropped',
      errorCode: 'audit_write_failed',
    });
  });

  it('mark operational checks diagnostic and everything else security', async () => {
    expect(retentionClassOf('gateway.catalog.scheduled_refresh')).toBe('diagnostic');
    expect(retentionClassOf('gateway.connection.test')).toBe('diagnostic');
    expect(retentionClassOf('gateway.approval.decide')).toBe('security');
    expect(retentionClassOf('gateway.something.new')).toBe('security');
    const db = await freshDb();
    const sink = sqlAuditSink(db);
    await sink.record(principal, { action: 'gateway.connection.test', outcome: 'success' });
    await sink.record(principal, { action: 'gateway.policy.remove', outcome: 'success' });
    const { results } = await db
      .prepare('SELECT action, retention_class FROM audit_events ORDER BY action')
      .all<{ action: string; retention_class: string | null }>();
    expect(results).toEqual([
      { action: 'gateway.connection.test', retention_class: 'diagnostic' },
      { action: 'gateway.policy.remove', retention_class: null },
    ]);
  });
});

describe('independent retention', () => {
  async function seed(db: SqlDatabase, rows: [string, number, 'diagnostic' | null][]) {
    await db.batch(
      rows.map(([id, at, retention]) =>
        db
          .prepare(
            "INSERT INTO audit_events (id, at, subject, action, outcome, retention_class) VALUES (?, ?, 'u', 'x', 'success', ?)",
          )
          .bind(id, at, retention),
      ),
    );
  }
  const left = async (db: SqlDatabase) =>
    (await db.prepare('SELECT id FROM audit_events ORDER BY id').all<{ id: string }>()).results.map((row) => row.id);

  it('purges diagnostics after 7 days and security audit after 90 by default', async () => {
    const db = await freshDb();
    await seed(db, [
      ['diag-new', NOW - 6 * DAY, 'diagnostic'],
      ['diag-old', NOW - 8 * DAY, 'diagnostic'],
      ['sec-mid', NOW - 30 * DAY, null],
      ['sec-old', NOW - 91 * DAY, null],
      ['diag-ancient', NOW - 120 * DAY, 'diagnostic'],
    ]);
    const result = await purgeExpiredGatewayData(db, { now: NOW });
    expect(result).toMatchObject({ deleted: 3, complete: true });
    expect(await left(db)).toEqual(['diag-new', 'sec-mid']);
  });

  it('works through a diagnostics backlog larger than one batch without touching security rows', async () => {
    const db = await freshDb();
    const rows: [string, number, 'diagnostic' | null][] = Array.from({ length: 1_200 }, (_, i) => [
      `d${String(i).padStart(4, '0')}`,
      NOW - 10 * DAY - i,
      'diagnostic',
    ]);
    rows.push(['s-keep', NOW - 10 * DAY, null]);
    await seed(db, rows);
    const first = await purgeAuditBefore(db, NOW - 90 * DAY, 1, NOW - 7 * DAY);
    expect(first).toEqual({ deleted: 500, payloadsDeleted: 0, complete: false });
    const rest = await purgeAuditBefore(db, NOW - 90 * DAY, 15, NOW - 7 * DAY);
    expect(rest).toEqual({ deleted: 700, payloadsDeleted: 0, complete: true });
    expect(await left(db)).toEqual(['s-keep']);
  });

  it('uses the partial index for the diagnostics purge', async () => {
    const db = await freshDb();
    const plan = await db
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM audit_events WHERE retention_class = 'diagnostic' AND at < ? LIMIT ?")
      .bind(NOW, 500)
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail).join(' ')).toContain('audit_events_diagnostic_at');
  });

  it('keeps the diagnostics retention within the audit retention', () => {
    expect(resolveDiagnosticRetentionDays(undefined, 90)).toBe(7);
    expect(resolveDiagnosticRetentionDays(undefined, 3)).toBe(3);
    expect(resolveDiagnosticRetentionDays(30, 90)).toBe(30);
    expect(() => resolveDiagnosticRetentionDays(91, 90)).toThrow(RangeError);
    expect(() => resolveDiagnosticRetentionDays(0, 90)).toThrow(RangeError);
  });
});

describe('audit text scrubbing cost', () => {
  // Each pattern fails to match these 4 KiB values; an unbounded run retried from every position
  // made the email, JWT and URL patterns quadratic here (several ms per value on every audit write).
  const hostile = {
    'local-part run': 'a'.repeat(4096),
    'dotted run, no usable @': `${'a.'.repeat(2047)}@@`,
    'numeric labels': `a@b${'.1'.repeat(2047)}`,
    'repeated @': 'a@'.repeat(2048),
    'JWT prefixes': 'eyJ-'.repeat(1024),
    'JWT prefixes after dashes': '-eyJA'.repeat(820),
    'JWT prefixes with one dot each': '-eyJAAAA.'.repeat(456),
    'scheme-like run': 'a.'.repeat(2048),
  };

  it.each(Object.entries(hostile))('stays linear on a hostile value (%s)', (_name, value) => {
    expect(value.length).toBeGreaterThanOrEqual(4096);
    scrubAuditText(value);
    // The fastest run counts: a pause of the machine only ever adds time to some of them.
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 20; run++) {
      const started = performance.now();
      scrubAuditText(value);
      fastest = Math.min(fastest, performance.now() - started);
    }
    // Linear scrubbing takes well under 0.1 ms here; the quadratic patterns took 4 to 8 ms.
    expect(fastest).toBeLessThan(1.5);
  });

  it('still redacts what the bounded patterns cover', () => {
    const long = `${'a'.repeat(80)}@example.com`;
    expect(scrubAuditText(`to ${long} and x.y+tag@mail.example.co.uk`)).toBe('to [redacted] and [redacted]');
    expect(scrubAuditText('see https://user:pw@host.example/p?token=abc')).not.toContain('pw@');
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ4In0', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
    expect(scrubAuditText(`id ${jwt} end`)).toBe('id [redacted] end');
  });

  it('redacts credentials after a long joined prefix or a dash', () => {
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ4In0', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
    const joined = 'request-failed-for-endpoint-at-https://user:pw@host.example/?token=abc';
    expect(scrubAuditText(joined)).not.toContain('pw@');
    expect(scrubAuditText(joined)).not.toContain('token=abc');
    expect(scrubAuditText(`session-${jwt} end`)).toBe('session-[redacted] end');
    expect(scrubAuditText(`a.${jwt}.tail`)).toBe('a.[redacted].tail');
    expect(scrubAuditText(`x${jwt}`)).toBe(`x${jwt}`);
    expect(scrubAuditText('release-1.2.3 and eyJ.ab.cd')).toBe('release-1.2.3 and eyJ.ab.cd');
  });
});
