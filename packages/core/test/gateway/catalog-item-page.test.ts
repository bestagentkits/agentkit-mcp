import { describe, expect, it } from 'vitest';
import { type CatalogItemPosition, listCatalogItemPage } from '../../src/catalog/catalog-items.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';

const OWNER = 'user-1';

describe('catalog item pages', () => {
  it('pages in SQLite byte order, even where UTF-16 order disagrees', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    // U+FF5E sorts before U+1F600 by UTF-8 bytes (EF.. < F0..), but after it by UTF-16 code units
    // (FF5E > D83D), so a JavaScript string comparison would skip the second connection.
    const ids = ['conn-～', 'conn-\u{1F600}', 'conn-a'];
    for (const id of ids) {
      await db
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'none', 'connected', 1, 1, 1)`,
        )
        .bind(id, OWNER, `s${ids.indexOf(id)}`, `https://s${ids.indexOf(id)}.example/mcp`)
        .run();
      for (const key of ['k1', 'k2']) {
        await db
          .prepare(
            `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint,
               approved_fingerprint, state, discovered_at)
             VALUES (?, ?, 'prompt', ?, ?, 'f', 'f', 'active', 1)`,
          )
          .bind(id, OWNER, key, JSON.stringify({ name: key }))
          .run();
      }
    }
    const seen: string[] = [];
    let after: CatalogItemPosition | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const page: Awaited<ReturnType<typeof listCatalogItemPage<'prompt'>>> = await listCatalogItemPage(
        db,
        OWNER,
        'prompt',
        ids,
        after,
        1,
      );
      seen.push(...page.rows.map((row) => `${row.connectionId}/${row.key}`));
      if (!page.more) break;
      after = page.last;
    }
    expect(seen).toEqual([
      'conn-a/k1',
      'conn-a/k2',
      'conn-～/k1',
      'conn-～/k2',
      'conn-\u{1F600}/k1',
      'conn-\u{1F600}/k2',
    ]);
  });
});
