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
import { parseConfig } from '../src/config.js';
import { createGatewayModule, purgeExpiredGatewayData } from '../src/modules/gateway/index.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../src/store/sql.js';
import { credentialSecrets, parseStoredCredential } from '../src/upstream/credential.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3);
const principal: Principal = {
  subject: 'user-1',
  clientId: 'client-1',
  scopes: [],
  expiresAt: NOW / 1000 + 300,
  kind: 'user',
};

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

  it('stops after maxRounds and reports the backlog honestly', async () => {
    const db = await freshDb();
    await seed(
      db,
      Array.from({ length: 1_100 }, (_, i) => NOW - 400 * DAY + i),
      false,
    );
    // Two rounds of two statements: 1,000 events go, the rest wait for the next run.
    expect(await purgeAuditBefore(db, NOW, 2)).toEqual({ deleted: 1_000, payloadsDeleted: 0, complete: false });
    expect(await purgeAuditBefore(db, NOW, 2)).toEqual({ deleted: 100, payloadsDeleted: 0, complete: true });
  });

  it('keeps one gateway purge run within the D1 Free plan query budget', async () => {
    const db = await freshDb();
    await seed(
      db,
      Array.from({ length: 20_000 }, (_, i) => NOW - 400 * DAY + i),
      false,
    );
    let queries = 0;
    const counting: SqlDatabase = {
      prepare(sql) {
        queries++;
        return db.prepare(sql);
      },
      batch: (statements) => db.batch(statements),
    };
    await ensureSchema(counting);
    queries = 0;
    const result = await purgeExpiredGatewayData(counting, { now: NOW });
    expect(result.complete).toBe(false);
    expect(queries).toBeLessThanOrEqual(40);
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

  it('uses AUDIT_RETENTION_DAYS and DIAGNOSTIC_RETENTION_DAYS from the environment, under any module option', async () => {
    const env = {
      MCP_RESOURCE_URL: 'https://mcp.example.com/mcp',
      OAUTH_ISSUER: 'https://auth.example.com',
      MODULES: 'gateway',
      AUDIT_RETENTION_DAYS: '7',
      DIAGNOSTIC_RETENTION_DAYS: '2',
    };
    const config = parseConfig(env, { version: '1' });
    const db = await freshDb();
    await seed(db, [NOW - 8 * DAY, NOW - 6 * DAY]);
    // A diagnostic row three days old: kept by the audit retention, removed by the diagnostic one.
    await db
      .prepare(
        `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail, retention_class)
         VALUES ('diag', ?, 'u', 'c', 'user', 'gateway.connection.test', NULL, 'error', NULL, 'diagnostic')`,
      )
      .bind(NOW - 3 * DAY)
      .run();
    // The scheduled run reads the same windows, with the same statements as before.
    const result = await createGatewayModule({ now: () => NOW }).runScheduled({
      config,
      db,
      audit: sqlAuditSink(db),
      authenticate: async () => new Response(null, { status: 401 }),
    });
    expect(result.purge).toMatchObject({ deleted: 2, complete: true });
    expect(await remaining(db, 'audit_events')).toEqual([NOW - 6 * DAY]);

    // A module option still wins over the environment.
    const kept = await freshDb();
    await seed(kept, [NOW - 8 * DAY, NOW - 6 * DAY]);
    const module = createGatewayModule({ auditRetentionDays: 30, now: () => NOW });
    expect(await module.purgeExpired(kept, config)).toMatchObject({ deleted: 0, complete: true });
    expect(await createGatewayModule({ now: () => NOW }).purgeExpired(kept, config)).toMatchObject({ deleted: 1 });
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

  it.each([
    'auth',
    'key',
    'private_key',
    'privateKey',
    'access_key',
    'accessKey',
    'bearer',
    'jwt',
    'session',
    'sessionId',
    'passwd',
    'pwd',
    'passphrase',
    'signature',
    'otp',
    'pin',
    'dsn',
    'connectionString',
    'connection_string',
    'client_secret',
    'Authorization',
  ])('redacts the value under the key %s', (key) => {
    expect(redactPayload({ [key]: 'value-1234', keep: 'ok' })).toEqual({ [key]: '[redacted]', keep: 'ok' });
  });

  it('keeps ordinary keys such as query, text and pinned', () => {
    const plain = { query: 'q', text: 't', pinned: true, keyword: 'k', fingerprint: 'f' };
    expect(redactPayload(plain)).toEqual(plain);
  });

  it('scrubs bearer, basic and JWT-shaped values under innocuous keys and in arrays', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJlLXZhbHVl';
    const out = JSON.stringify(
      redactPayload({
        query: 'use Bearer sk-abcdefgh12345678 please',
        list: ['Basic dXNlcjpwYXNzd29yZA==', jwt, 'plain text'],
      }),
    );
    expect(out).not.toContain('sk-abcdefgh12345678');
    expect(out).not.toContain('dXNlcjpwYXNzd29yZA==');
    expect(out).not.toContain(jwt);
    expect(JSON.parse(out)).toEqual({
      query: 'use Bearer [redacted] please',
      list: ['Basic [redacted]', '[redacted]', 'plain text'],
    });
  });

  it('removes userinfo and sensitive query values from URLs in text', () => {
    const out = redactPayload({
      url: 'https://user:hunter2@example.com/path?token=abc123&page=2',
      note: 'connect to postgres://admin:s3cret@db.internal:5432/app now',
      plain: 'https://example.com/docs',
    }) as Record<string, string>;
    expect(out.url).toBe('https://example.com/path?token=REDACTED&page=2');
    expect(out.note).not.toContain('s3cret');
    expect(out.plain).toBe('https://example.com/docs');
  });

  it('strips the given credential values wherever they appear', () => {
    const secret = 'synthetic-upstream-key-0001';
    expect(redactPayload({ text: `my key is ${secret}`, [`k-${secret}`]: 1 }, [secret])).toEqual({
      text: 'my key is [redacted]',
      'k-[redacted]': 1,
    });
  });

  it('keeps a __proto__ key as an ordinary entry', () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
    const out = redactPayload(payload) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(out))).toEqual(payload);
  });

  it('scrubs a credential that straddles the length cap', () => {
    const secret = ['synthetic', 'straddling', 'value'].join('-');
    const text = `${'a'.repeat(MAX_AUDIT_PAYLOAD_BYTES - 5)}${secret}`;
    const out = redactPayload({ text }, [secret]) as { text: string };
    expect(out.text).not.toContain(secret.slice(0, 5));
    expect(out.text.endsWith('[truncated]')).toBe(true);
  });

  it('strips the token of a stored scheme credential on its own', () => {
    const token = ['synthetic', 'bare', 'value'].join('-');
    const secrets = credentialSecrets({ type: 'api_key', headers: { authorization: `Bearer ${token}` } });
    expect(redactPayload({ note: `echo ${token}` }, secrets)).toEqual({ note: 'echo [redacted]' });
  });

  it('strips the access token, refresh token and client secret of an OAuth grant', () => {
    const [access, refresh, secret] = ['access', 'refresh', 'client'].map((kind) =>
      ['synthetic', kind, 'value'].join('-'),
    ) as [string, string, string];
    const secrets = credentialSecrets(
      parseStoredCredential({
        type: 'oauth',
        oauth: {
          issuer: 'https://auth.test',
          tokenEndpoint: 'https://auth.test/token',
          resource: 'https://up.test/mcp',
          client: { id: 'client', secret, authMethod: 'client_secret_basic', registration: 'dynamic' },
          accessToken: access,
          refreshToken: refresh,
          obtainedAt: 0,
        },
      }),
    );
    expect(redactPayload({ note: `${access} ${refresh} ${secret} Bearer ${access}` }, secrets)).toEqual({
      note: '[redacted] [redacted] [redacted] [redacted]',
    });
  });

  it('bounds the work for very wide payloads', () => {
    const wide = Array.from({ length: 50_000 }, (_, i) => i);
    const out = redactPayload({ wide }) as { wide: unknown[] };
    expect(out.wide.length).toBe(1_001);
    expect(out.wide.at(-1)).toBe('[truncated] 49000 more');
    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(redactPayload(many) as object)).toHaveLength(1_001);
    const grid = Array.from({ length: 20 }, () => Array.from({ length: 1_000 }, () => 1));
    expect(JSON.stringify(redactPayload(grid))).toContain('[truncated]');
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
