import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listTables, loadTable } from '../../src/database-runner/all-tables.js';
import { catalogFor } from '../../src/database-runner/catalog.js';
import { parseConfig } from '../../src/database-runner/config.js';

const dir = mkdtempSync(join(tmpdir(), 'ak-all-tables-'));
const path = join(dir, 'reports.sqlite');
const signal = AbortSignal.timeout(20_000);
const bearer = 'b'.repeat(40);

const input = (tenantField?: string) => ({
  source: { engine: 'sqlite', url: path },
  revisionKey: 'r'.repeat(40),
  ...(tenantField ? { tenantField } : {}),
  allTables: true,
  objects: [],
  operations: [],
  grants: [
    { bearer, ...(tenantField ? { tenant: 'acme' } : {}), tools: ['db_list_objects', 'db_select'], objects: [] },
  ],
});

beforeAll(() => {
  const db = new DatabaseSync(path);
  for (let i = 0; i < 300; i++) db.exec(`CREATE TABLE t_${String(i).padStart(3, '0')} (id INTEGER, note TEXT)`);
  db.exec('CREATE TABLE users (id INTEGER, org TEXT, password_hash TEXT, name TEXT)');
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('a connection that shares every table', () => {
  it('pages through more tables than a selection holds', async () => {
    const config = parseConfig(input(), true);
    const seen: string[] = [];
    let after: string | null = '';
    while (after !== null) {
      const page: Awaited<ReturnType<typeof listTables>> = await listTables(config, '', after, signal);
      seen.push(...page.objects);
      after = page.next;
    }
    expect(seen).toHaveLength(301);
    expect((await listTables(config, 'USER', '', signal)).objects).toEqual(['users']);
  });

  it('reads the live columns without secret-looking or tenant ones', async () => {
    const config = parseConfig(input('org'), true);
    expect((await listTables(config, '', '', signal)).objects).toEqual(['users']);
    expect((await loadTable(config, 'users', signal)).fields).toEqual({ id: 'number', name: 'string' });
    await expect(loadTable(config, 't_001', signal)).rejects.toThrow('invalid_query');
    await expect(loadTable(config, "users'; --", signal)).rejects.toThrow('invalid_query');
  });

  it('plans a read of a named table and refuses a hidden column', async () => {
    const config = parseConfig(input(), true);
    const grant = config.grants[0];
    if (!grant) throw new Error('no grant');
    const select = catalogFor(config, grant).get('db_select');
    const prepare = async (fields: string[]) => {
      const action = select?.prepare({ object: 'users', fields });
      if (!action || !('live' in action)) throw new Error('expected a live read');
      return action.live(signal);
    };
    await expect(prepare(['name'])).resolves.toMatchObject({ plan: { object: 'users' } });
    await expect(prepare(['password_hash'])).rejects.toThrow('invalid_query');
  });

  it('is only accepted from a sealed direct binding', () => {
    expect(() => parseConfig(input('org'))).toThrow();
  });
});
