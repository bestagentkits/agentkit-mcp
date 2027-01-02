import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { refusalOf, type WriteState } from './failure.js';
import {
  checkSchema,
  type DatabaseChange,
  DatabaseError,
  type DatabaseRead,
  type DatabaseSource,
  type DatabaseWrite,
  finish,
  MAX_BYTES,
} from './plan.js';
import { checkD1, mysqlClient, postgresClient, type Read } from './sql.js';

type Value = boolean | number | string | null;
type Dialect = 'postgres' | 'mysql' | 'sqlite';

const quoted = (dialect: Dialect) => (key: string) => (dialect === 'postgres' ? `"${key}"` : `\`${key}\``);
const bound = (dialect: Dialect, value: Value): Value =>
  dialect === 'sqlite' && typeof value === 'boolean' ? Number(value) : value;

/** The one statement a write runs. Identifiers are validated, every value is bound. */
export function writeStatement(q: DatabaseWrite, dialect: Dialect) {
  const quote = quoted(dialect);
  const pg = dialect === 'postgres';
  const table = (pg ? 'public.' : '') + quote(q.object);
  const values: Value[] = [];
  const bind = (value: Value) => {
    values.push(bound(dialect, value));
    return pg ? `$${values.length}` : '?';
  };
  const set = Object.entries(q.values);
  if (q.kind === 'insert') {
    if (!q.roleOnly) set.unshift([q.tenantField, q.tenant]);
    const columns = set.map(([name]) => quote(name)).join(', ');
    const binds = set.map(([, value]) => bind(value)).join(', ');
    const returning = dialect === 'mysql' ? '' : ` RETURNING ${Object.keys(q.fields).map(quote).join(', ')}`;
    return { sql: `INSERT INTO ${table} (${columns}) VALUES (${binds})${returning}`, values };
  }
  // Empty for a delete, which binds its filters first.
  const assignments = set.map(([name, value]) => `${quote(name)} = ${bind(value)}`).join(', ');
  const terms: [string, Value][] = Object.entries(q.filters);
  if (!q.roleOnly) terms.unshift([q.tenantField, q.tenant]);
  /** Same equality as a read, so an update never reaches a row the matching read would not show. */
  const where = () =>
    terms
      .map(([name, value]) => {
        const field = quote(name);
        if (typeof value !== 'string') return `${field} = ${bind(value)}`;
        if (pg) return `${field}::text COLLATE "C" = ${bind(value)}`;
        // The plain comparison lets an index narrow the locked rows; the binary one decides.
        if (dialect === 'mysql')
          return `${field} = ${bind(value)} AND CAST(${field} AS BINARY) = CAST(${bind(value)} AS BINARY)`;
        return `${field} COLLATE BINARY = ${bind(value)}`;
      })
      .join(' AND ');
  const verb = q.kind === 'delete' ? `DELETE FROM ${table}` : `UPDATE ${table} SET ${assignments}`;
  let sql = `${verb} WHERE ${where()}`;
  // D1 has no transaction over HTTP, so the row limit is part of the statement itself.
  if (dialect === 'sqlite')
    sql += ` AND (SELECT COUNT(*) FROM (SELECT 1 FROM ${table} WHERE ${where()} LIMIT ${q.limit + 1})) <= ${q.limit}`;
  return { sql, values };
}

/** The columns this write touches must still have the reviewed types. */
const expected = (q: DatabaseWrite): DatabaseRead => ({
  object: q.object,
  tenantField: q.tenantField,
  tenant: q.tenant,
  ...(q.roleOnly ? { roleOnly: true } : {}),
  fields: Object.fromEntries(Object.keys(q.values).map((key) => [key, q.fields[key]])) as DatabaseRead['fields'],
  filters: q.filters,
  limit: q.limit,
});

/** Never fails a committed write: a row that cannot be shown is left out. */
function shownRow(q: DatabaseWrite, raw: Record<string, unknown> | undefined): DatabaseChange['row'] {
  if (!raw) return undefined;
  try {
    const read = { ...expected(q), fields: q.fields, limit: 1 };
    return finish(read, [{ ...raw, '_ak.tooBig': 0 }]).rows[0];
  } catch {
    return undefined;
  }
}

const inserted = (row: DatabaseChange['row']): DatabaseChange => ({ affected: 1, ...(row ? { row } : {}) });

export async function writePostgres(
  source: DatabaseSource,
  q: DatabaseWrite,
  signal: AbortSignal,
  state: WriteState,
): Promise<DatabaseChange> {
  const { client, release } = await postgresClient(source, signal);
  try {
    await client.query('BEGIN');
    await client.query(
      "SET LOCAL statement_timeout = '4s'; SET LOCAL lock_timeout = '2s'; SET LOCAL search_path = pg_catalog, public",
    );
    // A view could write rows outside what it shows, with its owner's rights.
    const table = await client.query(
      "SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r','p')",
      [q.object],
    );
    if (!table.rows.length) throw new DatabaseError('write_refused', 'not_a_table');
    const schema = await client.query(
      "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [q.object],
    );
    checkSchema(expected(q), schema.rows, 'postgres');
    signal.throwIfAborted();
    const statement = writeStatement(q, 'postgres');
    const result = await client.query(statement.sql, statement.values);
    const affected = result.rowCount ?? 0;
    if (q.kind !== 'insert' && affected > q.limit) throw new DatabaseError('too_many_rows');
    signal.throwIfAborted();
    state.sent = true;
    await client.query('COMMIT');
    return q.kind === 'insert' ? inserted(shownRow(q, result.rows[0])) : { affected };
  } finally {
    // An unfinished transaction is rolled back when its connection closes.
    release();
  }
}

export async function writeMysql(
  source: DatabaseSource,
  q: DatabaseWrite,
  signal: AbortSignal,
  state: WriteState,
): Promise<DatabaseChange> {
  const client = await mysqlClient(source, signal);
  const close = () => client.destroy();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    // Without strict mode a server may silently shorten or zero a value.
    await client.query("SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_ALL_TABLES'), innodb_lock_wait_timeout = 2");
    const [tables] = await client.execute<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB'",
      [q.object],
    );
    if (!tables.length) throw new DatabaseError('write_refused', 'not_a_table');
    await client.query('START TRANSACTION');
    const [columns] = await client.execute<RowDataPacket[]>(
      'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [q.object],
    );
    checkSchema(expected(q), columns, 'mysql');
    signal.throwIfAborted();
    const statement = writeStatement(q, 'mysql');
    const [result] = await client.execute<ResultSetHeader>(statement.sql, statement.values);
    // mysql2 reports matched rows, including ones that already held the new value.
    const affected = result.affectedRows;
    if (q.kind !== 'insert' && affected > q.limit) throw new DatabaseError('too_many_rows');
    signal.throwIfAborted();
    state.sent = true;
    await client.commit();
    if (q.kind !== 'insert') return { affected };
    return { affected, ...(result.insertId ? { id: String(result.insertId) } : {}) };
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

interface D1Answer {
  success?: boolean;
  errors?: { message?: unknown }[];
  result?: { success?: boolean; results?: Record<string, unknown>[]; meta?: { changes?: number } }[];
}

export async function writeD1(
  source: DatabaseSource,
  q: DatabaseWrite,
  signal: AbortSignal,
  state: WriteState,
): Promise<DatabaseChange> {
  checkD1(source);
  const send = async (sql: string, params: Value[]) => {
    const response = await (source.access?.fetchD1 ?? fetch)(source.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.token}` },
      redirect: source.access ? 'manual' : 'error',
      signal,
      body: JSON.stringify({ sql, params }),
    });
    const text = await response.text();
    // A 4xx answer means D1 did not run the statement.
    if (response.status >= 400 && response.status < 500) {
      const refused = response.status === 401 || response.status === 403 ? 'permission' : refusalOf({ message: text });
      throw new DatabaseError('write_refused', refused ?? 'rejected');
    }
    if (!response.ok || text.length > 2 * MAX_BYTES) throw new DatabaseError('query_failed');
    const answer = JSON.parse(text) as D1Answer;
    const first = answer.result?.[0];
    if (answer.success !== true || first?.success !== true || !Array.isArray(first.results))
      throw new DatabaseError('query_failed');
    return { rows: first.results, changes: first.meta?.changes ?? 0 };
  };
  const read: Read = async (sql, params) => (await send(sql, params)).rows;
  const table = await read("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", [q.object]);
  if (!table.length) throw new DatabaseError('write_refused', 'not_a_table');
  checkSchema(expected(q), await read(`PRAGMA table_info(\`${q.object}\`)`, []), 'sqlite');
  if (q.kind !== 'insert') {
    // Says "too many" instead of changing nothing; the statement's own guard covers a race.
    const terms = Object.entries(q.filters);
    if (!q.roleOnly) terms.unshift([q.tenantField, q.tenant]);
    const where = terms
      .map(([name, value]) => `\`${name}\`${typeof value === 'string' ? ' COLLATE BINARY' : ''} = ?`)
      .join(' AND ');
    const params = terms.map(([, value]) => (typeof value === 'boolean' ? Number(value) : value));
    const count = `SELECT COUNT(*) AS n FROM (SELECT 1 FROM \`${q.object}\` WHERE ${where} LIMIT ${q.limit + 1})`;
    const found = Number((await read(count, params))[0]?.n ?? 0);
    if (found > q.limit) throw new DatabaseError('too_many_rows');
    if (!found) return { affected: 0 };
  }
  signal.throwIfAborted();
  const statement = writeStatement(q, 'sqlite');
  state.sent = true;
  const result = await send(statement.sql, statement.values);
  if (q.kind === 'insert') return inserted(shownRow(q, result.rows[0]));
  return { affected: result.changes };
}
