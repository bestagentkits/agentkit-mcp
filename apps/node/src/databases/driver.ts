import { failureReason, refusalOf, type WriteState } from './failure.js';
import { mongo } from './mongo.js';
import { writeMongo } from './mongo-write.js';
import {
  type DatabaseChange,
  DatabaseError,
  type DatabaseRead,
  type DatabaseResult,
  type DatabaseSource,
  type DatabaseWrite,
  finish,
  type MetadataRequest,
  RAW_TIMEOUT,
  type RawResult,
  type RawStatement,
  TIMEOUT,
  validatePlan,
  validateWrite,
} from './plan.js';
import { runStatement } from './raw.js';
import { d1, mysql, postgres, sqlite } from './sql.js';
import { writeD1, writeMysql, writePostgres } from './sql-write.js';

export {
  type DatabaseChange,
  DatabaseError,
  type DatabaseRead,
  type DatabaseResult,
  type DatabaseSource,
  type DatabaseWrite,
} from './plan.js';

const active = new Map<string, number>();

async function execute(source: DatabaseSource, q: DatabaseRead | MetadataRequest | null, signal: AbortSignal) {
  switch (source.engine) {
    case 'postgres':
    case 'supabase':
      return postgres(source, q, signal);
    case 'sqlite':
      return sqlite(source, q, signal);
    case 'mysql':
      return mysql(source, q, signal);
    case 'd1':
      return d1(source, q, signal);
    case 'mongodb':
      return mongo(source, q, signal);
    default:
      throw new DatabaseError('invalid_source');
  }
}

/** One-shot driver boundary. Neither native error objects nor their messages leave the runner. */
export async function readDatabase(
  source: DatabaseSource,
  query: DatabaseRead,
  signal?: AbortSignal,
): Promise<DatabaseResult> {
  return withDatabase(source, signal, async (combined) => {
    validatePlan(query);
    return finish(query, await execute(source, query, combined), source.engine !== 'mongodb');
  });
}

async function change(source: DatabaseSource, q: DatabaseWrite, signal: AbortSignal, state: WriteState) {
  switch (source.engine) {
    case 'postgres':
    case 'supabase':
      return writePostgres(source, q, signal, state);
    case 'mysql':
      return writeMysql(source, q, signal, state);
    case 'd1':
      return writeD1(source, q, signal, state);
    case 'mongodb':
      return writeMongo(source, q, signal, state);
    default:
      // A SQLite source is a read-only snapshot.
      throw new DatabaseError('write_refused', 'read_only');
  }
}

/**
 * One insert or bounded update. A failure says whether anything can have changed:
 * `write_uncertain` once the request that makes it permanent may have left. Never retried here.
 */
export async function writeDatabase(
  source: DatabaseSource,
  write: DatabaseWrite,
  signal?: AbortSignal,
): Promise<DatabaseChange> {
  const state: WriteState = { sent: false };
  try {
    return await withDatabase(source, signal, async (combined) => {
      validateWrite(write);
      try {
        return await change(source, write, combined, state);
      } catch (error) {
        const refused = refusalOf(error);
        if (refused) throw new DatabaseError('write_refused', refused);
        throw error;
      }
    });
  } catch (error) {
    const answered = error instanceof DatabaseError && ['write_refused', 'too_many_rows'].includes(error.code);
    if (state.sent && !answered) throw new DatabaseError('write_uncertain');
    throw error;
  }
}

/** A statement the caller wrote, on a connection that gives full access. */
export async function statementOnDatabase(
  source: DatabaseSource,
  statement: RawStatement,
  signal?: AbortSignal,
): Promise<RawResult> {
  const state: WriteState = { sent: false };
  try {
    return await withDatabase(
      source,
      signal,
      (combined) => runStatement(source, statement, combined, state),
      RAW_TIMEOUT,
    );
  } catch (error) {
    const answered =
      error instanceof DatabaseError && ['statement_failed', 'too_many_rows', 'write_refused'].includes(error.code);
    if (state.sent && !answered) throw new DatabaseError('write_uncertain');
    throw error;
  }
}

export async function inspectMetadata(
  source: DatabaseSource,
  signal: AbortSignal,
  request: MetadataRequest | null = null,
) {
  return withDatabase(source, signal, (combined) => execute(source, request, combined));
}

async function withDatabase<T>(
  source: DatabaseSource,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  timeout = TIMEOUT,
): Promise<T> {
  if (signal?.aborted) throw new DatabaseError('cancelled');
  if (!source?.url || typeof source.url !== 'string') throw new DatabaseError('invalid_source');
  const key = source.url;
  const count = active.get(key) ?? 0;
  if (count >= 2) throw new DatabaseError('source_busy');

  const deadline = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    // Keep the slot reserved until the driver actually cleans up, even when
    // an HTTP timeout cannot confirm cancellation at the provider.
    const onAbort = () => new DatabaseError(deadline.aborted ? 'query_timeout' : 'cancelled');
    active.set(key, count + 1);
    const read = run(combined).finally(() => {
      const left = (active.get(key) ?? 1) - 1;
      if (left) active.set(key, left);
      else active.delete(key);
    });
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(onAbort());
      combined.addEventListener('abort', abort, { once: true });
      void read.then(resolve, reject).finally(() => combined.removeEventListener('abort', abort));
      if (combined.aborted) abort();
    });
  } catch (error) {
    if (combined.aborted) throw new DatabaseError(deadline.aborted ? 'query_timeout' : 'cancelled');
    if (error instanceof DatabaseError) throw error;
    const code = (error as { code?: unknown })?.code;
    if (['42703', '42P01', 'ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE'].includes(String(code)))
      throw new DatabaseError('schema_changed');
    if (['57014', 'ER_QUERY_TIMEOUT', '50'].includes(String(code))) throw new DatabaseError('query_timeout');
    const { reason, driverCode } = failureReason(error);
    throw new DatabaseError('query_failed', reason, driverCode);
  }
}
