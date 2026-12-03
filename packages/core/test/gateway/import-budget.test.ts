import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { MAX_IMPORT_ENTRIES } from '../../src/modules/gateway/rest-import.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { createTestApp } from '../helpers.js';
import {
  countingDatabase,
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
  KEYRING,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';

/** A config of `count` remote servers, each on its own host unless `sharedHost` is set. */
function servers(count: number, sharedHost = false) {
  return {
    mcpServers: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `server-${i}`,
        { url: `https://${sharedHost ? 'shared' : `s${i}`}.example/mcp`, headers: { 'X-Api-Key': `synthetic-${i}` } },
      ]),
    ),
  };
}

/**
 * An app over a D1-like database that counts every query, with DNS-over-HTTPS lookups counted as
 * the external subrequests they are on Workers. Setting `failWrites` makes multi-statement writes fail.
 */
async function importHarness() {
  const faults = {
    failWrites: false,
    /** Runs just before a failing write, as a concurrent request would. */
    beforeFailure: async () => {},
    /** Fail the read-back after the import's write committed. */
    failReadBack: false,
  };
  const raw = openNodeSqlite();
  const { db: counted, counter } = countingDatabase(raw);
  const db: SqlDatabase = {
    prepare: (sql) => {
      if (faults.failReadBack && sql.includes('AND (id IN (')) {
        faults.failReadBack = false;
        const broken = counted.prepare(sql);
        return {
          ...broken,
          bind: () => ({
            ...broken,
            all: async () => {
              throw new Error('D1_ERROR: network connection lost');
            },
          }),
        };
      }
      return counted.prepare(sql);
    },
    batch: async (statements) => {
      if (faults.failWrites && statements.length > 1) {
        await faults.beforeFailure();
        throw new Error('D1_ERROR: too many API requests');
      }
      return counted.batch(statements);
    },
  };
  const doh = { lookups: 0 };
  const resolver = createDohResolver({
    fetch: async (input) => {
      doh.lookups += 1;
      const type = new URL(String(input)).searchParams.get('type');
      const data = type === 'AAAA' ? '2606:2800:220:1:248:1893:25c8:1946' : '93.184.216.34';
      return Response.json({ Status: 0, Answer: [{ type: type === 'AAAA' ? 28 : 1, data }] });
    },
  });
  const module = createGatewayModule({ resolver });
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
    { db, modules: [module], audit: sqlAuditSink(db) },
  );
  const manager = await issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: 'client-1' });
  /** One request, with the D1 queries and external fetches it made. */
  async function post(path: string, body: unknown) {
    const before = { d1: counter.calls, fetches: doh.lookups };
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${manager}` },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      json: await res.json(),
      d1: counter.calls - before.d1,
      fetches: doh.lookups - before.fetches,
    };
  }
  // A warm runtime: schema checks run once per isolate, not per request.
  await post('/connections/import/preview', { config: servers(1) });
  return { raw, post, faults };
}

describe('config import budget', () => {
  it('previews and applies the largest import within the Workers Free per-invocation limits', async () => {
    const { raw, post } = await importHarness();
    const config = servers(MAX_IMPORT_ENTRIES);

    const preview = await post('/connections/import/preview', { config });
    expect(preview.status).toBe(200);
    expect(preview.json.summary).toEqual({ create: MAX_IMPORT_ENTRIES, skip: 0, refuse: 0 });
    // Two DNS-over-HTTPS lookups (A and AAAA) per distinct host, and no per-entry query.
    expect(preview.fetches).toBe(2 * MAX_IMPORT_ENTRIES);
    expect(preview.d1).toBe(3); // two rate limit windows and the list

    const applied = await post('/connections/import/apply', { config });
    expect(applied.status).toBe(200);
    expect(applied.json.summary).toEqual({ create: MAX_IMPORT_ENTRIES, skip: 0, refuse: 0 });
    expect(applied.fetches).toBe(2 * MAX_IMPORT_ENTRIES);
    // Six fixed queries (two rate limit windows, the list, the one write, the read-back, the summary)
    // plus one audit event per created connection.
    expect(applied.d1).toBe(6 + MAX_IMPORT_ENTRIES);
    for (const result of [preview, applied]) {
      expect(result.d1).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
      expect(result.fetches).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
    }
    expect((await raw.prepare('SELECT COUNT(*) AS n FROM upstream_connections').first<{ n: number }>())?.n).toBe(
      MAX_IMPORT_ENTRIES,
    );
  });

  it('resolves a host shared by many entries once per request', async () => {
    const { post } = await importHarness();
    const preview = await post('/connections/import/preview', { config: servers(MAX_IMPORT_ENTRIES, true) });
    expect(preview.json.summary.create).toBe(MAX_IMPORT_ENTRIES);
    expect(preview.fetches).toBe(2);
  });

  it('refuses a config over the cap before any lookup', async () => {
    const { post } = await importHarness();
    const preview = await post('/connections/import/preview', { config: servers(MAX_IMPORT_ENTRIES + 1) });
    expect(preview).toMatchObject({ status: 400, fetches: 0, json: { error: 'invalid_config' } });
  });

  it('says which entries landed and audits the outcome when the write fails', async () => {
    const { raw, post, faults } = await importHarness();
    faults.failWrites = true;
    const applied = await post('/connections/import/apply', { config: servers(3) });
    expect(applied.status).toBe(503);
    expect(applied.json).toMatchObject({ error: 'import_failed', summary: { create: 0, skip: 0, refuse: 3 } });
    for (const item of applied.json.items) {
      expect(item).toMatchObject({ action: 'refuse', reason: 'import_failed' });
      expect(item.id).toBeUndefined();
    }
    const audit = await raw
      .prepare("SELECT outcome, detail FROM audit_events WHERE action = 'gateway.connection.import'")
      .first<{ outcome: string; detail: string }>();
    expect(audit?.outcome).toBe('error');
    expect(JSON.parse(audit?.detail ?? '{}')).toEqual({ create: 0, skip: 0, refuse: 3, reason: 'import_failed' });
    expect(JSON.stringify(applied.json)).not.toContain('synthetic-');
  });

  it('never reports a same-named connection someone else added as one the failed import created', async () => {
    const { raw, post, faults } = await importHarness();
    faults.failWrites = true;
    faults.beforeFailure = async () => {
      await raw
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
           VALUES ('concurrent-id', 'user-1', 'server-0', 'https://other.example/mcp', 'none', 'pending', 1, 0, 0)`,
        )
        .run();
    };
    const applied = await post('/connections/import/apply', { config: servers(2) });
    expect(applied.status).toBe(503);
    expect(applied.json.summary).toEqual({ create: 0, skip: 0, refuse: 2 });
    expect(JSON.stringify(applied.json)).not.toContain('concurrent-id');
  });

  it('identifies the connections it created by id when only the read-back fails', async () => {
    const { raw, post, faults } = await importHarness();
    faults.failReadBack = true;
    const applied = await post('/connections/import/apply', { config: servers(3) });
    expect(applied.status).toBe(503);
    expect(applied.json.summary).toEqual({ create: 3, skip: 0, refuse: 0 });
    const { results } = await raw.prepare('SELECT id FROM upstream_connections ORDER BY name').all<{ id: string }>();
    expect(applied.json.items.map((item: { id?: string }) => item.id)).toEqual(results.map((row) => row.id));
  });
});
