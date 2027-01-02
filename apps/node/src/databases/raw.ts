import type { ResultSetHeader } from 'mysql2/promise';
import type { WriteState } from './failure.js';
import { mongoClient } from './mongo.js';
import { DatabaseError, type DatabaseSource, RAW_TIMEOUT, type RawResult, type RawStatement } from './plan.js';
import { checkD1, mysqlClient, postgresClient, sqlite } from './sql.js';
import { checkReadStatement, firstWord, shape, singleStatement } from './statement.js';

/**
 * MySQL statements that change the shape of a database, not rows: no row cap applies to them. Every
 * statement not listed here is capped.
 */
const SCHEMA = ['create', 'alter', 'drop', 'truncate', 'rename', 'grant', 'revoke'];

/** An error the server itself answered with, in its words, cut short. Transport errors carry none. */
function statementError(error: unknown): unknown {
  if (error instanceof DatabaseError) return error;
  const e = (error ?? {}) as { severity?: unknown; sqlMessage?: unknown; errmsg?: unknown; message?: unknown };
  const words =
    typeof e.sqlMessage === 'string'
      ? e.sqlMessage
      : typeof e.errmsg === 'string'
        ? e.errmsg
        : typeof e.severity === 'string' && typeof e.message === 'string'
          ? e.message
          : undefined;
  return words ? new DatabaseError('statement_failed', undefined, undefined, words.slice(0, 500)) : error;
}

async function rawPostgres(source: DatabaseSource, q: RawStatement, signal: AbortSignal, state: WriteState) {
  const sql = q.sql as string;
  const { client, release } = await postgresClient(source, signal, RAW_TIMEOUT);
  // The extended protocol takes one statement only, also when it has no parameters.
  const one = (text: string, values: unknown[] = []) =>
    client.query<Record<string, unknown>>({ text, values, queryMode: 'extended' } as never) as unknown as Promise<{
      rows: Record<string, unknown>[];
      rowCount: number | null;
      command?: string;
    }>;
  try {
    await client.query(q.kind === 'query' ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${RAW_TIMEOUT - 1000}ms'; SET LOCAL lock_timeout = '2s'`);
    signal.throwIfAborted();
    if (q.kind === 'query') {
      // A cursor keeps a large result at the server.
      if (['select', 'with', 'values', 'table'].includes(firstWord(sql))) {
        await one(`DECLARE ak_query NO SCROLL CURSOR FOR ${sql}`, q.params);
        return shape((await one(`FETCH FORWARD ${q.limit + 1} FROM ak_query`)).rows, q.limit);
      }
      return shape((await one(sql, q.params)).rows, q.limit);
    }
    // What the transaction changes, whatever the statement looks like: a CTE, EXPLAIN ANALYZE, a
    // function or a cascade changes rows that the statement's own count does not show. The counts
    // can hold earlier, unflushed work of a pooled session, hence the difference per table.
    const changes = async () => {
      const { rows } = await one(
        'SELECT relid::text AS id, (n_tup_ins + n_tup_upd + n_tup_del)::text AS n FROM pg_stat_xact_user_tables WHERE n_tup_ins + n_tup_upd + n_tup_del > 0',
      );
      return new Map(rows.map((row) => [row.id, Number(row.n)]));
    };
    const before = await changes();
    const result = await one(sql, q.params);
    let changed = 0;
    for (const [id, n] of await changes()) changed += Math.max(0, Number(n) - (before.get(id) ?? 0));
    // Foreign tables have no such counts: the command's own count covers them.
    const own = ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(result.command ?? '') ? (result.rowCount ?? 0) : 0;
    const affected = Math.max(own, changed);
    if (affected > q.maxRows) throw new DatabaseError('too_many_rows');
    signal.throwIfAborted();
    state.sent = true;
    await client.query('COMMIT');
    return { ...shape(result.rows, q.limit), affected };
  } catch (error) {
    throw statementError(error);
  } finally {
    release();
  }
}

async function rawMysql(source: DatabaseSource, q: RawStatement, signal: AbortSignal, state: WriteState) {
  const sql = q.sql as string;
  // MySQL and MariaDB run what is inside these comments, which the checks here skip.
  if (/\/\*M?!/i.test(sql)) throw new DatabaseError('invalid_query');
  const client = await mysqlClient(source, signal);
  const close = () => client.destroy();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    await client.query(`SET SESSION MAX_EXECUTION_TIME = ${RAW_TIMEOUT}, innodb_lock_wait_timeout = 2`);
    // Session-wide, so a statement that ends the transaction by itself is still refused a write.
    if (q.kind === 'query') await client.query('SET SESSION TRANSACTION READ ONLY');
    else await client.query('START TRANSACTION');
    // A prepared statement takes one statement only.
    const run = async () => (await client.execute(sql, q.params ?? []))[0] as unknown;
    if (q.kind === 'query') {
      if (['select', 'with'].includes(firstWord(sql)))
        await client.query(`SET SESSION sql_select_limit = ${q.limit + 1}`);
      return shape((await run()) as unknown[], q.limit);
    }
    const word = firstWord(sql);
    // EXPLAIN ANALYZE runs what it explains, outside the row cap. db_query explains reads. A
    // statement with no recognizable first word is refused too.
    if (['', 'explain', 'describe', 'desc', 'analyze'].includes(word)) throw new DatabaseError('invalid_query');
    // A schema statement commits by itself, and a procedure may: from here the outcome is the
    // server's answer.
    const capped = !SCHEMA.includes(word);
    if (!capped || word === 'call') state.sent = true;
    const result = await run();
    if (Array.isArray(result)) {
      state.sent = true;
      await client.commit();
      return { ...shape(result, q.limit), affected: 0 };
    }
    const affected = (result as ResultSetHeader).affectedRows ?? 0;
    if (capped && affected > q.maxRows) throw new DatabaseError('too_many_rows');
    signal.throwIfAborted();
    state.sent = true;
    await client.commit();
    return { rows: [], truncated: false, affected };
  } catch (error) {
    throw statementError(error);
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

/** SQLite snapshots are read-only. The wrapper admits nothing but one SELECT. */
const wrapped = (sql: string, limit: number) => {
  const one = singleStatement(sql);
  checkReadStatement(one, true);
  return `SELECT * FROM (${one}\n) LIMIT ${limit + 1}`;
};

async function rawD1(source: DatabaseSource, q: RawStatement, signal: AbortSignal, state: WriteState) {
  checkD1(source);
  const sql = q.kind === 'query' ? wrapped(q.sql as string, q.limit) : singleStatement(q.sql as string);
  const params = (q.params ?? []).map((value) => (typeof value === 'boolean' ? Number(value) : value));
  signal.throwIfAborted();
  if (q.kind === 'execute') state.sent = true;
  const response = await (source.access?.fetchD1 ?? fetch)(source.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.token}` },
    redirect: source.access ? 'manual' : 'error',
    signal,
    body: JSON.stringify({ sql, params }),
  });
  const text = await response.text();
  if (text.length > 4 * 1024 * 1024) throw new DatabaseError('result_too_large');
  if (response.status >= 500 || (response.status >= 300 && response.status < 400))
    throw new DatabaseError('query_failed');
  const answer = JSON.parse(text) as {
    success?: boolean;
    errors?: { message?: unknown }[];
    result?: { success?: boolean; results?: Record<string, unknown>[]; meta?: { changes?: number } }[];
  };
  const first = answer.result?.[0];
  if (!response.ok || answer.success !== true || first?.success !== true) {
    const words = answer.errors?.[0]?.message;
    throw new DatabaseError('statement_failed', undefined, undefined, String(words ?? 'Refused').slice(0, 500));
  }
  const shaped: RawResult = shape(first.results ?? [], q.limit);
  return q.kind === 'query' ? shaped : { ...shaped, affected: first.meta?.changes ?? 0 };
}

async function rawSqlite(source: DatabaseSource, q: RawStatement, signal: AbortSignal) {
  if (q.kind !== 'query') throw new DatabaseError('write_refused', 'read_only');
  const select = wrapped(q.sql as string, q.limit);
  try {
    return shape(await sqlite(source, { select, values: q.params ?? [] }, signal), q.limit);
  } catch (error) {
    if (error instanceof DatabaseError) throw error;
    throw new DatabaseError('statement_failed', undefined, undefined, 'SQLite refused the statement');
  }
}

/** Commands on the connection's own database. Anything else (users, server, other databases) is refused. */
const COMMANDS = [
  'insert',
  'update',
  'delete',
  'findAndModify',
  'aggregate',
  'create',
  'drop',
  'createIndexes',
  'dropIndexes',
  'collMod',
];
/** Server-side JavaScript, and for a read the stages that write. */
function forbidden(value: unknown, operators: string[], depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 20) return true;
  return Object.entries(value).some(([key, item]) => operators.includes(key) || forbidden(item, operators, depth + 1));
}
const SCRIPTS = ['$where', '$function', '$accumulator'];

type Doc = Record<string, unknown>;

/** What an update or delete command would reach, so that it can be refused before it runs. */
async function reached(db: import('mongodb').Db, command: Doc): Promise<number> {
  const [name] = Object.keys(command);
  const list = (name === 'update' ? command.updates : command.deletes) as Doc[] | undefined;
  if (name === 'insert') return Array.isArray(command.documents) ? command.documents.length : 0;
  if (name !== 'update' && name !== 'delete') return 0;
  if (!Array.isArray(list)) throw new DatabaseError('invalid_query');
  let total = 0;
  for (const entry of list) {
    // Only exact forms: the server reads `limit: false` or `multi: 1` as it likes.
    const exact =
      name === 'update'
        ? entry.multi === undefined || typeof entry.multi === 'boolean'
        : entry.limit === 0 || entry.limit === 1;
    if (!exact) throw new DatabaseError('invalid_query');
    const many = name === 'update' ? entry.multi === true : entry.limit === 0;
    total += many
      ? await db.collection(String(command[name])).countDocuments((entry.q ?? {}) as Doc, {
          maxTimeMS: RAW_TIMEOUT,
          // A collation can match more documents than the plain filter.
          ...(entry.collation ? { collation: entry.collation as never } : {}),
        })
      : 1;
  }
  return total;
}

async function rawMongo(source: DatabaseSource, q: RawStatement, signal: AbortSignal, state: WriteState) {
  const { BSON } = await import('mongodb');
  // `{"$oid": …}` and `{"$date": …}` are how JSON names an ObjectId and a date.
  const typed = (value: unknown) => BSON.EJSON.deserialize(value as Doc, { relaxed: true });
  const client = await mongoClient(source, signal, RAW_TIMEOUT);
  try {
    const db = client.db();
    if (q.kind === 'query') {
      if (!q.collection || !Array.isArray(q.pipeline) || forbidden(q.pipeline, [...SCRIPTS, '$out', '$merge']))
        throw new DatabaseError('invalid_query');
      const pipeline = q.pipeline.map((stage) => typed(stage) as Doc);
      const rows = await db
        .collection(q.collection)
        .aggregate([...pipeline, { $limit: q.limit + 1 }], { signal, maxTimeMS: RAW_TIMEOUT })
        .toArray();
      return shape(rows, q.limit);
    }
    const name = Object.keys(q.command ?? {})[0] ?? '';
    // $out and $merge can name another database, and write past the row cap.
    if (!COMMANDS.includes(name) || forbidden(q.command, [...SCRIPTS, '$out', '$merge']))
      throw new DatabaseError('invalid_query');
    const command = typed(q.command) as Doc;
    if ((await reached(db, command)) > q.maxRows) throw new DatabaseError('too_many_rows');
    signal.throwIfAborted();
    state.sent = true;
    const answer = (await db.command(command, { maxTimeMS: RAW_TIMEOUT } as never)) as Doc;
    const errors = answer.writeErrors as { errmsg?: unknown }[] | undefined;
    if (errors?.length)
      throw new DatabaseError(
        'statement_failed',
        undefined,
        undefined,
        `${Number(answer.n ?? 0)} applied, then: ${String(errors[0]?.errmsg).slice(0, 400)}`,
      );
    const cursor = answer.cursor as { firstBatch?: unknown[] } | undefined;
    const rows = cursor?.firstBatch ?? (answer.value ? [answer.value] : []);
    return { ...shape(rows, q.limit), affected: Number(answer.n ?? 0) };
  } catch (error) {
    throw statementError(error);
  } finally {
    await client.close();
  }
}

export async function runStatement(
  source: DatabaseSource,
  q: RawStatement,
  signal: AbortSignal,
  state: WriteState,
): Promise<RawResult> {
  if (source.engine === 'mongodb') return rawMongo(source, q, signal, state);
  if (typeof q.sql !== 'string' || !q.sql.trim()) throw new DatabaseError('invalid_query');
  if (q.kind === 'query' && source.engine !== 'd1' && source.engine !== 'sqlite') checkReadStatement(q.sql, false);
  if (source.engine === 'mysql') return rawMysql(source, q, signal, state);
  if (source.engine === 'd1') return rawD1(source, q, signal, state);
  if (source.engine === 'sqlite') return rawSqlite(source, q, signal);
  return rawPostgres(source, q, signal, state);
}
