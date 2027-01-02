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
  MAX_METADATA_ROWS,
  type MetadataRequest,
  sqlPlan,
  TABLE_PAGE,
  TIMEOUT,
} from './plan.js';
import { sqlTlsMode, type TlsMode } from './tls.js';

// These fixed metadata requests deliberately omit defaults, comments and sample values.
// Never concatenate user-provided identifiers into a metadata request.
function metadataQuery(
  dialect: 'postgres' | 'mysql' | 'sqlite',
  request: MetadataRequest | null = null,
): { sql: string; values: string[] } {
  const limit = `LIMIT ${MAX_METADATA_ROWS}`;
  const values: string[] = [];
  const bind = (value: string) => {
    values.push(value);
    return dialect === 'postgres' ? `$${values.length}` : '?';
  };
  if (dialect === 'sqlite') {
    const tables =
      "sqlite_schema s WHERE s.type IN ('table','view') AND s.name NOT GLOB 'sqlite_*' AND s.name NOT GLOB '_cf_*'";
    if (request && 'list' in request) {
      const { search, after, column } = request.list;
      let sql = `SELECT s.name AS object_name FROM ${tables} AND instr(lower(s.name), lower(${bind(search)})) > 0 AND s.name > ${bind(after)}`;
      if (column) sql += ` AND EXISTS (SELECT 1 FROM pragma_table_info(s.name) WHERE name = ${bind(column)})`;
      return { sql: `${sql} ORDER BY s.name LIMIT ${TABLE_PAGE + 1}`, values };
    }
    const one = request ? ` AND s.name = ${bind(request.describe)}` : '';
    const from = tables.replace('sqlite_schema s', 'sqlite_schema s JOIN pragma_table_info(s.name) p');
    return {
      sql: `SELECT s.name AS object_name, p.name AS name, p.type AS type FROM ${from}${one} ORDER BY s.name, p.cid ${limit}`,
      values,
    };
  }
  const pg = dialect === 'postgres';
  const table = pg ? 'table_name' : 'TABLE_NAME';
  const visible = pg
    ? "table_schema='public' AND has_column_privilege(format('%I.%I',table_schema,table_name),column_name,'SELECT')"
    : "TABLE_SCHEMA=DATABASE() AND FIND_IN_SET('select',PRIVILEGES)";
  if (request && 'list' in request) {
    const { search, after, column } = request.list;
    const found = pg
      ? `strpos(lower(${table}), lower(${bind(search)})) > 0`
      : `INSTR(LOWER(${table}), LOWER(${bind(search)})) > 0`;
    let sql = `SELECT DISTINCT ${table} AS object_name FROM information_schema.columns WHERE ${visible} AND ${found} AND ${table} > ${bind(after)}`;
    if (column)
      sql += ` AND ${table} IN (SELECT ${table} FROM information_schema.columns WHERE ${visible} AND ${pg ? 'column_name' : 'COLUMN_NAME'} = ${bind(column)})`;
    return { sql: `${sql} ORDER BY ${table} LIMIT ${TABLE_PAGE + 1}`, values };
  }
  const one = request ? ` AND ${table} = ${bind(request.describe)}` : '';
  const columns = pg
    ? 'table_name AS object_name, column_name AS name, data_type AS type'
    : 'TABLE_NAME AS object_name, COLUMN_NAME AS name, COLUMN_TYPE AS type';
  const order = pg ? 'table_name, ordinal_position' : 'TABLE_NAME, ORDINAL_POSITION';
  return {
    sql: `SELECT ${columns} FROM information_schema.columns WHERE ${visible}${one} ORDER BY ${order} ${limit}`,
    values,
  };
}

type Query = DatabaseRead | MetadataRequest | null;
/** A checked SELECT for a snapshot, which only the SQLite worker takes as it is. */
type Select = { select: string; values: (boolean | number | string | null)[] };
const isRead = (q: Query): q is DatabaseRead => !!q && 'object' in q;

export type Read = (stmt: string, values: (boolean | number | string)[]) => Promise<Record<string, unknown>[]>;
async function checkedRead(q: Query, dialect: Parameters<typeof sqlPlan>[1], read: Read, signal: AbortSignal) {
  if (!isRead(q)) {
    const metadata = metadataQuery(dialect, q);
    return read(metadata.sql, metadata.values);
  }
  const plan = sqlPlan(q, dialect);
  signal.throwIfAborted();
  checkSchema(q, await read(plan.schema, plan.schemaValues), dialect);
  signal.throwIfAborted();
  return read(plan.select, plan.values);
}

const sslOptions: Record<Exclude<TlsMode, 'disable'>, object> = {
  prefer: { rejectUnauthorized: false, verifyIdentity: false },
  unverified: { rejectUnauthorized: false, verifyIdentity: false },
  // node-postgres reads `checkServerIdentity`, mysql2 reads `verifyIdentity`.
  'verify-ca': { rejectUnauthorized: true, verifyIdentity: false, checkServerIdentity: () => undefined },
  'verify-full': { rejectUnauthorized: true, verifyIdentity: true },
};

export function sqlConnection(source: DatabaseSource) {
  const url = new URL(source.url);
  const requested = sqlTlsMode(url);
  if (
    !url.username ||
    !url.hostname ||
    url.hash ||
    !/^\/[^/]+$/.test(url.pathname) ||
    requested === null ||
    (source.engine === 'mysql' ? url.protocol !== 'mysql:' : !['postgres:', 'postgresql:'].includes(url.protocol))
  )
    throw new DatabaseError('invalid_source');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = ['127.0.0.1', '::1'].includes(host);
  const mode = requested ?? (source.engine !== 'supabase' && loopback ? 'disable' : 'verify-full');
  return {
    options: {
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      host,
      port: Number(url.port) || (source.engine === 'mysql' ? 3306 : 5432),
      database: decodeURIComponent(url.pathname.slice(1)),
      ssl: mode === 'disable' ? undefined : sslOptions[mode],
    },
    /** `prefer` and `allow`: connect without TLS when the TLS attempt cannot connect. */
    plaintextFallback: mode === 'prefer',
  };
}

export async function postgresClient(source: DatabaseSource, signal: AbortSignal, queryTimeout = TIMEOUT) {
  const { options, plaintextFallback } = sqlConnection(source);
  const open = async (ssl: object | false) => {
    const client = new Client({
      ...options,
      // An empty string or an unset value would make the driver read the process environment.
      password: options.password || (() => ''),
      ssl,
      stream: source.access?.pgStream,
      connectionTimeoutMillis: TIMEOUT,
      query_timeout: queryTimeout,
    });
    const close = () => {
      void client.end().catch(() => {});
    };
    client.on('error', close);
    signal.addEventListener('abort', close, { once: true });
    const release = () => {
      signal.removeEventListener('abort', close);
      close();
    };
    // Ending a client that is still connecting never settles `connect()`, so also watch the
    // deadline: a silent server must not keep the source's slot forever.
    let stop = () => {};
    const aborted = new Promise<never>((_, reject) => {
      stop = () => reject(new DatabaseError('cancelled'));
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      signal.throwIfAborted();
      await Promise.race([client.connect(), aborted]);
      signal.removeEventListener('abort', stop);
      signal.throwIfAborted();
    } catch (error) {
      signal.removeEventListener('abort', stop);
      release();
      throw error;
    }
    return { client, release };
  };
  // A wrong password is final. Do not send it a second time.
  const final = (error: unknown) => signal.aborted || (error as { code?: unknown }).code === '28P01';
  try {
    return await open(options.ssl ?? false);
  } catch (error) {
    if (!plaintextFallback || final(error)) throw error;
  }
  // Workers cannot skip the certificate check, so try verified TLS before giving up on encryption.
  try {
    return await open(sslOptions['verify-full']);
  } catch (error) {
    if (final(error)) throw error;
  }
  return open(false);
}

/** One short-lived, read-only transaction per call. No session state crosses principals. */
export async function postgres(source: DatabaseSource, q: Query, signal: AbortSignal) {
  const { client, release } = await postgresClient(source, signal);
  try {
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
    release();
  }
}

export async function mysqlClient(source: DatabaseSource, signal: AbortSignal) {
  const { options, plaintextFallback } = sqlConnection(source);
  const open = (ssl: object | undefined) =>
    createConnection({
      ...options,
      ssl,
      // Without TLS, MySQL 8 accounts need the server's RSA key to send the password at all.
      // Only a URL that turned encryption off, or allowed a plain retry, gets here.
      ...(ssl ? {} : { allowPublicKeyRetrieval: true }),
      stream: source.access?.mysqlStream?.(options.host, options.port),
      connectTimeout: TIMEOUT,
      multipleStatements: false,
      // Use mysql2's static parser. Workers reject runtime code generation.
      disableEval: true,
      flags: ['-LOCAL_FILES'],
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
  const final = (error: unknown) => signal.aborted || (error as { code?: unknown }).code === 'ER_ACCESS_DENIED_ERROR';
  try {
    return await open(options.ssl);
  } catch (error) {
    if (!plaintextFallback || final(error)) throw error;
  }
  try {
    return await open(sslOptions['verify-full']);
  } catch (error) {
    if (final(error)) throw error;
  }
  return open(undefined);
}

export async function mysql(source: DatabaseSource, q: Query, signal: AbortSignal) {
  const client = await mysqlClient(source, signal);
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
export async function sqlite(source: DatabaseSource, q: Query | Select, signal: AbortSignal) {
  const path = source.access?.snapshot ? source.access.snapshot(source.url) : source.url;
  if (!isAbsolute(path) || path.includes('\0')) throw new DatabaseError('invalid_source');
  const entry = new URL(import.meta.url.endsWith('.ts') ? './worker.mjs' : './database-worker.js', import.meta.url);
  const child = fork(entry, [], { env: {}, silent: true, execArgv: ['--max-old-space-size=64'] });
  const close = () => child.kill('SIGKILL');
  const exited = once(child, 'exit');
  signal.addEventListener('abort', close, { once: true });
  const raw = !!q && 'select' in q;
  const plan = !raw && isRead(q) ? sqlPlan(q, 'sqlite') : null;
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
        if (raw) {
          await request({ path, schema: 'SELECT 1' });
          return request({ select: q.select, values: q.values, maxBytes: MAX_BYTES });
        }
        if (!isRead(q) || !plan) {
          const metadata = metadataQuery('sqlite', isRead(q) ? null : q);
          return request({ path, schema: metadata.sql, values: metadata.values });
        }
        const columns = await request({ path, schema: plan.schema });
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

async function d1Rows(response: Response, maxBytes: number) {
  if (!response.ok || !response.body) throw new DatabaseError('query_failed');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > maxBytes) {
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

export function checkD1(source: DatabaseSource) {
  if (
    !source.token ||
    !/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-fA-F0-9]{32}\/d1\/database\/[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}\/query$/.test(
      source.url,
    )
  )
    throw new DatabaseError('invalid_source');
}

export async function d1(source: DatabaseSource, q: Query, signal: AbortSignal) {
  checkD1(source);
  return checkedRead(
    q,
    'sqlite',
    async (sql, params) =>
      d1Rows(
        await (source.access?.fetchD1 ?? fetch)(source.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${source.token}` },
          // Workerd accepts manual redirects. d1Rows rejects *all* non-2xx responses.
          redirect: source.access ? 'manual' : 'error',
          signal,
          body: JSON.stringify({ sql, params }),
        }),
        // A schema listing is one row per column, so it needs more room than a read.
        isRead(q) ? 2 * MAX_BYTES : 32 * MAX_BYTES,
      ),
    signal,
  );
}
