import { fork } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { Client } from 'pg';
import {
  checkSchema,
  DatabaseError,
  type DatabaseRead,
  type DatabaseSource,
  MAX_BYTES,
  sqlPlan,
  TIMEOUT,
} from './plan.js';

type Read = (stmt: string, values: (boolean | number | string)[]) => Promise<Record<string, unknown>[]>;
async function checkedRead(q: DatabaseRead, dialect: Parameters<typeof sqlPlan>[1], read: Read, signal: AbortSignal) {
  const plan = sqlPlan(q, dialect);
  signal.throwIfAborted();
  checkSchema(q, await read(plan.schema, plan.schemaValues), dialect);
  signal.throwIfAborted();
  return read(plan.select, plan.values);
}

export function sqlConnection(source: DatabaseSource) {
  const url = new URL(source.url);
  if (
    !url.username ||
    !url.hostname ||
    url.hash ||
    !/^\/[^/]+$/.test(url.pathname) ||
    (url.search && url.search !== '?sslmode=require') ||
    (source.engine === 'mysql' ? url.protocol !== 'mysql:' : !['postgres:', 'postgresql:'].includes(url.protocol))
  )
    throw new DatabaseError('invalid_source');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ssl =
    source.engine === 'supabase' || url.search || !['127.0.0.1', '::1'].includes(host)
      ? { rejectUnauthorized: true, verifyIdentity: true }
      : undefined;
  return {
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    host,
    port: Number(url.port) || (source.engine === 'mysql' ? 3306 : 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl,
  };
}

/** One short-lived, read-only transaction per call. No session state crosses principals. */
export async function postgres(source: DatabaseSource, q: DatabaseRead, signal: AbortSignal) {
  const client = new Client({ ...sqlConnection(source), connectionTimeoutMillis: TIMEOUT, query_timeout: TIMEOUT });
  const close = () => {
    void client.end().catch(() => {});
  };
  client.on('error', close);
  signal.addEventListener('abort', close, { once: true });
  try {
    await client.connect();
    signal.throwIfAborted();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(
      "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '1s'; SET LOCAL search_path = pg_catalog",
    );
    // Unnamed parameterized statements also work with transaction-mode Supabase poolers.
    const rows = await checkedRead(
      q,
      'postgres',
      async (sql, params) => (await client.query(sql, params)).rows,
      signal,
    );
    await client.query('ROLLBACK');
    return rows;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

export async function mysql(source: DatabaseSource, q: DatabaseRead, signal: AbortSignal) {
  const client = await createConnection({
    ...sqlConnection(source),
    connectTimeout: TIMEOUT,
    multipleStatements: false,
    flags: ['-LOCAL_FILES'],
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  const close = () => client.destroy();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    await client.query('SET SESSION MAX_EXECUTION_TIME = 5000');
    await client.query('START TRANSACTION READ ONLY');
    const rows = await checkedRead(
      q,
      'mysql',
      async (sql, params) => (await client.execute<RowDataPacket[]>(sql, params))[0],
      signal,
    );
    await client.rollback();
    return rows;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

/** SQLite snapshots must be mounted read-only by the operator. IPC contains no credentials or arbitrary runner options. */
export async function sqlite(source: DatabaseSource, q: DatabaseRead, signal: AbortSignal) {
  if (!isAbsolute(source.url) || source.url.includes('\0')) throw new DatabaseError('invalid_source');
  const entry = new URL(import.meta.url.endsWith('.ts') ? './worker.mjs' : './database-worker.js', import.meta.url);
  const child = fork(entry, [], { env: {}, silent: true, execArgv: ['--max-old-space-size=64'] });
  const close = () => child.kill('SIGKILL');
  const exited = once(child, 'exit');
  signal.addEventListener('abort', close, { once: true });
  const plan = sqlPlan(q, 'sqlite');
  const request = async (data: object) => {
    const result = once(child, 'message', { signal });
    child.send(data);
    const [message] = await result;
    if (!Array.isArray(message)) throw new DatabaseError('query_failed');
    return message as Record<string, unknown>[];
  };
  try {
    return await Promise.race([
      (async () => {
        const columns = await request({ path: source.url, schema: plan.schema });
        checkSchema(q, columns, 'sqlite');
        signal.throwIfAborted();
        return request({ select: plan.select, values: plan.values, maxBytes: MAX_BYTES });
      })(),
      exited.then(() => {
        throw new DatabaseError('query_failed');
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', close);
    close();
    await exited;
  }
}

async function d1Rows(response: Response) {
  if (!response.ok || !response.body) throw new DatabaseError('query_failed');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > 2 * MAX_BYTES) {
      await reader.cancel();
      throw new DatabaseError('result_too_large');
    }
    chunks.push(part.value);
  }
  const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (
    answer?.success !== true ||
    !Array.isArray(answer.result) ||
    answer.result.length !== 1 ||
    answer.result[0]?.success !== true ||
    !Array.isArray(answer.result[0]?.results) ||
    answer.result[0]?.meta?.rows_written !== 0
  )
    throw new DatabaseError('query_failed');
  return answer.result[0].results as Record<string, unknown>[];
}

export async function d1(source: DatabaseSource, q: DatabaseRead, signal: AbortSignal) {
  if (
    !source.token ||
    !/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-fA-F0-9]{32}\/d1\/database\/[a-fA-F0-9-]{36}\/query$/.test(
      source.url,
    )
  )
    throw new DatabaseError('invalid_source');
  return checkedRead(
    q,
    'sqlite',
    async (sql, params) =>
      d1Rows(
        await fetch(source.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.token}` },
          redirect: 'error',
          signal,
          body: JSON.stringify({ sql, params }),
        }),
      ),
    signal,
  );
}
