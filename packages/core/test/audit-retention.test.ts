import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AuditSink,
  logAuditSink,
  MAX_AUDIT_PAYLOAD_BYTES,
  purgeAuditBefore,
  redactPayload,
  serializePayload,
  sqlAuditSink,
  withoutPayloads,
} from '../src/audit/audit.js';
import type { Principal } from '../src/auth/verifier.js';
import { createGatewayModule, purgeExpiredGatewayData } from '../src/modules/gateway/index.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../src/store/sql.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3);
const principal: Principal = { subject: 'user-1', clientId: 'client-1', scopes: [], expiresAt: NOW / 1000 + 300 };

async function freshDb() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  return db;
}

async function seed(db: SqlDatabase, ats: number[], withPayload = true) {
  const statements = ats.flatMap((at, i) => {
    const id = `e-${i}-${at}`;
    const event = db
      .prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')")
      .bind(id, at);
    return withPayload
      ? [event, db.prepare("INSERT INTO audit_payloads (event_id, at, payload) VALUES (?, ?, '{}')").bind(id, at)]
      : [event];
  });
  await db.batch(statements);
}

async function remaining(db: SqlDatabase, table: 'audit_events' | 'audit_payloads') {
  const { results } = await db.prepare(`SELECT at FROM ${table} ORDER BY at`).all<{ at: number }>();
  return results.map((row) => row.at);
}

afterEach(() => vi.restoreAllMocks());

describe('audit purge', () => {
  it('removes only events and payloads older than the cutoff', async () => {
    const db = await freshDb();
    const cutoff = NOW - 30 * DAY;
    await seed(db, [cutoff - DAY, cutoff - 1, cutoff, cutoff + 1, NOW]);
    expect(await purgeAuditBefore(db, cutoff)).toEqual({ deleted: 2, payloadsDeleted: 2, complete: true });
    expect(await remaining(db, 'audit_events')).toEqual([cutoff, cutoff + 1, NOW]);
    expect(await remaining(db, 'audit_payloads')).toEqual([cutoff, cutoff + 1, NOW]);
    // Idempotent.
    expect(await purgeAuditBefore(db, cutoff)).toEqual({ deleted: 0, payloadsDeleted: 0, complete: true });
  });

  it('works through a backlog larger than one delete batch', async () => {
    const db = await freshDb();
    await seed(
      db,
      Array.from({ length: 1_234 }, (_, i) => NOW - 400 * DAY + i),
      false,
    );
    await seed(db, [NOW]);
    expect(await purgeAuditBefore(db, NOW - DAY)).toEqual({ deleted: 1_234, payloadsDeleted: 0, complete: true });
    expect(await remaining(db, 'audit_events')).toEqual([NOW]);
  });

  it('stops after maxRounds and reports the backlog as incomplete', async () => {
    const db = await freshDb();
    await seed(
      db,
      Array.from({ length: 1_234 }, (_, i) => NOW - 400 * DAY + i),
      false,
    );
    expect(await purgeAuditBefore(db, NOW - DAY, 2)).toEqual({ deleted: 1_000, payloadsDeleted: 0, complete: false });
    expect(await purgeAuditBefore(db, NOW - DAY, 2)).toEqual({ deleted: 234, payloadsDeleted: 0, complete: true });
    await expect(purgeAuditBefore(db, NOW - DAY, 0)).rejects.toThrow(RangeError);
    await expect(purgeAuditBefore(db, NOW - DAY, 101)).rejects.toThrow(RangeError);
  });

  it('refuses a cutoff that is not a Unix time in milliseconds', async () => {
    const db = await freshDb();
    await expect(purgeAuditBefore(db, Number.NaN)).rejects.toThrow(RangeError);
    await expect(purgeAuditBefore(db, -1)).rejects.toThrow(RangeError);
  });

  it('applies the default 90-day retention and removes ended rate limit counters', async () => {
    const db = await freshDb();
    await seed(db, [NOW - 91 * DAY, NOW - 89 * DAY]);
    await db
      .prepare(
        "INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at) VALUES ('u', 'tool_call', 60000, ?, 1, ?), ('u', 'tool_call', 86400000, ?, 1, ?)",
      )
      .bind(NOW - 120_000, NOW - 60_000, NOW, NOW + DAY)
      .run();
    expect(await purgeExpiredGatewayData(db, { now: NOW })).toEqual({
      deleted: 1,
      payloadsDeleted: 1,
      complete: true,
      rateLimitCountersDeleted: 1,
    });
    expect(await remaining(db, 'audit_events')).toEqual([NOW - 89 * DAY]);
  });

  it('uses the retention and clock configured on the gateway module', async () => {
    const db = await freshDb();
    await seed(db, [NOW - 8 * DAY, NOW - 6 * DAY]);
    const module = createGatewayModule({ auditRetentionDays: 7, now: () => NOW });
    expect(await module.purgeExpired(db)).toMatchObject({ deleted: 1, complete: true });
    expect(await remaining(db, 'audit_events')).toEqual([NOW - 6 * DAY]);
  });

  it('prepares the schema itself, so a cron run on a new database succeeds', async () => {
    const db = openNodeSqlite();
    expect(await purgeExpiredGatewayData(db, { now: NOW })).toMatchObject({ deleted: 0, complete: true });
  });

  it('refuses an out-of-range retention', async () => {
    const db = await freshDb();
    await expect(purgeExpiredGatewayData(db, { auditRetentionDays: 0 })).rejects.toThrow(RangeError);
    await expect(purgeExpiredGatewayData(db, { auditRetentionDays: 1.5 })).rejects.toThrow(RangeError);
    expect(() => createGatewayModule({ auditRetentionDays: 10_000 })).toThrow(RangeError);
  });
});

describe('audit payloads', () => {
  it('redacts sensitive keys at every depth and keeps the rest', () => {
    expect(
      redactPayload({
        query: 'q',
        Authorization: 'Bearer x',
        list: [{ client_secret: 'x', ok: true }, 3, null],
        deep: { headers: { a: 'b' } },
        weird: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      query: 'q',
      Authorization: '[redacted]',
      list: [{ client_secret: '[redacted]', ok: true }, 3, null],
      deep: { headers: '[redacted]' },
      weird: null,
    });
  });

  it('caps nesting depth', () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 20; i++) nested = { next: nested };
    expect(JSON.stringify(redactPayload(nested))).toContain('[truncated]');
  });

  it('stores an oversized payload as a bounded preview', () => {
    const json = serializePayload({ text: 'x'.repeat(MAX_AUDIT_PAYLOAD_BYTES * 2), password: 'hunter2' });
    expect(new TextEncoder().encode(json).byteLength).toBeLessThanOrEqual(MAX_AUDIT_PAYLOAD_BYTES);
    expect(json).not.toContain('hunter2');
    expect(JSON.parse(json)).toMatchObject({ truncated: true });
  });

  it('keeps the preview within the cap when escaping expands it', () => {
    const json = serializePayload({ text: '\u0001'.repeat(MAX_AUDIT_PAYLOAD_BYTES * 2) });
    expect(new TextEncoder().encode(json).byteLength).toBeLessThanOrEqual(MAX_AUDIT_PAYLOAD_BYTES);
    expect(JSON.parse(json)).toMatchObject({ truncated: true });
  });

  it('writes the payload redacted next to the event in the SQL sink', async () => {
    const db = await freshDb();
    await sqlAuditSink(db).record(principal, {
      action: 'test',
      outcome: 'success',
      detail: { token: 'abc', n: 1 },
      payload: { arguments: { apiKey: 'abc', text: 'hi' } },
    });
    const row = await db
      .prepare('SELECT e.detail, p.payload FROM audit_events e JOIN audit_payloads p ON p.event_id = e.id')
      .first<{ detail: string; payload: string }>();
    expect(JSON.parse(row?.detail ?? '')).toEqual({ token: '[redacted]', n: 1 });
    expect(JSON.parse(row?.payload ?? '')).toEqual({ arguments: { apiKey: '[redacted]', text: 'hi' } });
  });

  it('writes redacted payloads to the log sink', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await logAuditSink.record(principal, { action: 'test', outcome: 'success', payload: { secret: 's', a: 1 } });
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).payload).toEqual({ secret: '[redacted]', a: 1 });
  });

  it('drops payloads unless recording is enabled', async () => {
    const seen: unknown[] = [];
    const sink: AuditSink = {
      async record(_principal, event) {
        seen.push(event);
      },
    };
    await withoutPayloads(sink).record(principal, { action: 'a', outcome: 'success', payload: { text: 'x' } });
    expect(seen).toEqual([{ action: 'a', outcome: 'success' }]);
  });
});
