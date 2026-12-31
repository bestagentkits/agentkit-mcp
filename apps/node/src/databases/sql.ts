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
  sqlPlan,
  TIMEOUT,
} from './plan.js';
import { sqlTlsMode, type TlsMode } from './tls.js';

// These fixed metadata requests deliberately omit defaults, comments and sample values.
// Never concatenate user-provided identifiers into a metadata request.
function metadataQuery(dialect: 'postgres' | 'mysql' | 'sqlite') {
  const limit = `LIMIT ${MAX_METADATA_ROWS}`;
  if (dialect === 'postgres')
    return `SELECT table_name AS object_name, column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema='public' AND has_column_privilege(format('%I.%I',table_schema,table_name),column_name,'SELECT') ORDER BY table_name, ordinal_position ${limit}`;
  if (dialect === 'mysql')
    return `SELECT TABLE_NAME AS object_name, COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.columns WHERE TABLE_SCHEMA=DATABASE() AND FIND_IN_SET('select',PRIVILEGES) ORDER BY TABLE_NAME, ORDINAL_POSITION ${limit}`;
  return `SELECT s.name AS object_name, p.name AS name, p.type AS type FROM sqlite_schema s JOIN pragma_table_info(s.name) p WHERE s.type IN ('table','view') AND s.name NOT GLOB 'sqlite_*' AND s.name NOT GLOB '_cf_*' ORDER BY s.name, p.cid ${limit}`;
}

type Read = (stmt: string, values: (boolean | number | string)[]) => Promise<Record<string, unknown>[]>;
async function checkedRead(
  q: DatabaseRead | null,
  dialect: Parameters<typeof sqlPlan>[1],
  read: Read,
  signal: AbortSignal,
) {
  if (q === null) return read(metadataQuery(dialect), []);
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

async function postgresClient(source: DatabaseSource, signal: AbortSignal) {
  const { options, plaintextFallback } = sqlConnection(source);
  const open = async (ssl: object | false) => {
    const client = new Client({
      ...options,
      // An empty string or an unset value would make the driver read the process environment.
      password: options.password || (() => ''),
      ssl,
      stream: source.access?.pgStream,
      connectionTimeoutMillis: TIMEOUT,
      query_timeout: TIMEOUT,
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
export async function postgres(source: DatabaseSource, q: DatabaseRead | null, signal: AbortSignal) {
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

async function mysqlClient(source: DatabaseSource, signal: AbortSignal) {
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

export async function mysql(source: DatabaseSource, q: DatabaseRead | null, signal: AbortSignal) {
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
export async function sqlite(source: DatabaseSource, q: DatabaseRead | null, signal: AbortSignal) {
  const path = source.access?.snapshot ? source.access.snapshot(source.url) : source.url;
  if (!isAbsolute(path) || path.includes('\0')) throw new DatabaseError('invalid_source');
  const entry = new URL(import.meta.url.endsWith('.ts') ? './worker.mjs' : './database-worker.js', import.meta.url);
  const child = fork(entry, [], { env: {}, silent: true, execArgv: ['--max-old-space-size=64'] });
  const close = () => child.kill('SIGKILL');
  const exited = once(child, 'exit');
  signal.addEventListener('abort', close, { once: true });
  const plan = q && sqlPlan(q, 'sqlite');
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
        if (!q || !plan) return request({ path, schema: metadataQuery('sqlite') });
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

export async function d1(source: DatabaseSource, q: DatabaseRead | null, signal: AbortSignal) {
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
        q ? 2 * MAX_BYTES : 32 * MAX_BYTES,
      ),
    signal,
  );
}
