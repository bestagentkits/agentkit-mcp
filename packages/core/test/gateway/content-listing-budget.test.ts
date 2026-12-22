import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { MAX_CATALOG_ITEMS_PER_LIST, MAX_PROMPT_ARGUMENTS } from '../../src/catalog/catalog-items.js';
import { toolNameHash } from '../../src/catalog/index.js';
import { CONTENT_PAGE_SIZE } from '../../src/modules/gateway/content-source.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { MAX_CONNECTIONS_PER_OWNER } from '../../src/modules/gateway/limits.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createTestApp, rpc } from '../helpers.js';
import { FREE_D1_QUERIES_PER_INVOCATION, type Query, recordingDatabase } from './gateway-harness.js';

const OWNER = 'user-1';
const CONNECTIONS = MAX_CONNECTIONS_PER_OWNER;
const ITEMS = MAX_CATALOG_ITEMS_PER_LIST;
/** The longest description a stored definition may hold. */
const LONG = 'd'.repeat(1000);

/**
 * The largest content catalog an owner can hold: 50 connections, each with 50 resources, 50
 * templates and 50 prompts of maximal size (a prompt declares 32 arguments with 1,000-character
 * descriptions, about 33 KB), plus quarantined rows and another owner's rows that listing must skip.
 */
async function largeCatalog() {
  const raw = openNodeSqlite();
  await ensureSchema(raw);
  const { db, log } = recordingDatabase(raw);
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: btoa('k'.repeat(32)) }) },
    { db, modules: [createGatewayModule({})], audit: sqlAuditSink(db) },
  );
  const agent = await issuer.sign({ scope: 'mcp:discover mcp:invoke', sub: OWNER, client_id: 'agent' });
  const prompt = (name: string) =>
    JSON.stringify({
      name,
      title: null,
      description: LONG,
      arguments: Array.from({ length: MAX_PROMPT_ARGUMENTS }, (_, i) => ({
        name: `a${i}`,
        description: LONG,
        required: false,
      })),
    });
  for (const owner of [OWNER, 'user-2']) {
    for (let c = 0; c < CONNECTIONS; c++) {
      const id = `${owner}-conn-${String(c).padStart(2, '0')}`;
      await raw
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'none', 'connected', 1, 1, 1)`,
        )
        .bind(id, owner, `server-${c}`, `https://s${c}.example/mcp`)
        .run();
      const rows: [kind: string, key: string, definition: string, state: string, hash: string | null][] = [];
      for (let i = 0; i < ITEMS; i++) {
        const name = `p${String(i).padStart(2, '0')}`;
        // Every tenth item waits for approval and is never listed.
        const state = i % 10 === 9 ? 'quarantined' : 'active';
        rows.push(
          [
            'resource',
            `file:///r/${name}`,
            JSON.stringify({
              uri: `file:///r/${name}`,
              name,
              title: null,
              description: LONG,
              mimeType: null,
              size: null,
            }),
            state,
            null,
          ],
          [
            'resource_template',
            `file:///t/${name}/{x}`,
            JSON.stringify({
              uriTemplate: `file:///t/${name}/{x}`,
              name,
              title: null,
              description: LONG,
              mimeType: null,
            }),
            state,
            null,
          ],
          ['prompt', name, prompt(name), state, await toolNameHash(name)],
        );
      }
      await raw.batch(
        rows.map(([kind, key, definition, state, hash]) =>
          raw
            .prepare(
              `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint,
                 approved_fingerprint, state, discovered_at, name_hash)
               VALUES (?, ?, ?, ?, ?, 'f', 'f', ?, 1, ?)`,
            )
            .bind(id, owner, kind, key, definition, state, hash),
        ),
      );
    }
  }

  async function mcp(method: string, params: Record<string, unknown>) {
    const request = rpc(method, params);
    const res = await fetchApp('https://gw.test/mcp', {
      ...request,
      headers: { ...request.headers, authorization: `Bearer ${agent}` },
    });
    const body = await res.text();
    const json = res.headers.get('content-type')?.includes('text/event-stream')
      ? body
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .at(-1)
      : body;
    return JSON.parse(json ?? '{}');
  }

  /** One request with the D1 queries it made. */
  async function measure(method: string, params: Record<string, unknown>) {
    const before = log.length;
    const reply = await mcp(method, params);
    return { reply, queries: log.slice(before) };
  }

  return { raw, measure };
}

/** Every catalog item read is an index search, never a scan or a sort. */
async function expectIndexedItemReads(raw: SqlDatabase, queries: readonly Query[]) {
  for (const query of queries.filter((q) => q.sql.includes('catalog_items'))) {
    const { results } = await raw
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.values)
      .all<{ detail: string }>();
    const plan = results.map((row) => row.detail).join('\n');
    expect(plan, query.sql).not.toMatch(/SCAN (i|catalog_items)\b/);
    expect(plan, query.sql).not.toContain('TEMP B-TREE');
  }
}

// Seeds thousands of rows, which takes longer than the default limit on a busy machine.
describe('content listing budget', { timeout: 30_000 }, () => {
  it.each([
    ['resources/list', 'resources'],
    ['resources/templates/list', 'resourceTemplates'],
    ['prompts/list', 'prompts'],
  ])('reads only one page of %s from D1, whatever the catalog holds', async (method, field) => {
    const h = await largeCatalog();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const { reply, queries } = await h.measure(method, cursor === undefined ? {} : { cursor });
      const entries = reply.result[field] as Array<{ uri?: string; uriTemplate?: string; name: string }>;
      expect(entries.length).toBeLessThanOrEqual(CONTENT_PAGE_SIZE);
      seen.push(...entries.map((entry) => entry.uri ?? entry.uriTemplate ?? entry.name));
      cursor = reply.result.nextCursor;
      const items = queries.filter((query) => query.sql.includes('catalog_items'));
      expect(queries.length).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
      // Static skills pages read nothing; a gateway page reads one page of items (one over, to know
      // whether another follows), never the owner's 7,500 rows.
      expect(items.length).toBeLessThanOrEqual(1);
      expect(items.reduce((sum, query) => sum + query.rows, 0)).toBeLessThanOrEqual(CONTENT_PAGE_SIZE + 1);
      await expectIndexedItemReads(h.raw, queries);
      pages += 1;
    } while (cursor);
    // Every active item of the owner's 50 connections is listed once, and none of user-2's.
    const federated = seen.filter((entry) => entry.startsWith('agentkit-mcp://upstream/') || entry.includes('__'));
    expect(federated).toHaveLength(CONNECTIONS * ITEMS * 0.9);
    expect(new Set(seen).size).toBe(seen.length);
    expect(pages).toBeGreaterThanOrEqual((CONNECTIONS * ITEMS * 0.9) / CONTENT_PAGE_SIZE);
  });

  it('refuses a malformed or forged cursor', async () => {
    const h = await largeCatalog();
    // The list chains sources (`<source>:<its cursor>`); find the gateway's position cursors.
    let cursor: string | undefined;
    let gateway: string | undefined;
    do {
      const { reply } = await h.measure('prompts/list', cursor === undefined ? {} : { cursor });
      cursor = reply.result.nextCursor;
      gateway = /^(\d+):u\//.exec(cursor ?? '')?.[1];
    } while (cursor && gateway === undefined);
    expect(gateway).toBeDefined();
    for (const inner of ['x', 'f/99999', 'f/-1', 'u/%E0%A4%A/k', `u/${'a'.repeat(9000)}/k`]) {
      const { reply } = await h.measure('prompts/list', { cursor: `${gateway}:${inner}` });
      expect(reply.error?.code, inner).toBe(-32602);
    }
    // A position past every item is an empty last page, not another owner's rows.
    const { reply } = await h.measure('prompts/list', { cursor: `${gateway}:u/zzzz/zzzz` });
    expect(reply.result.prompts).toEqual([]);
    expect(reply.result.nextCursor).toBeUndefined();
  });
});
