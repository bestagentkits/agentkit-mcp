import { batchRows } from '../../store/sql.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import type { GatewayContext } from './context.js';

/**
 * What agents ran on a database, and the statements they saved (ADR 0094). A statement and its
 * parameters are sealed under the owner: they can hold the values the agent wrote. Rows a database
 * returned are never stored.
 */
const PURPOSE = 'database-statement';
export const DATABASE_LOG_DAYS = 30;
const DAY_MS = 86_400_000;
/** A longer call is logged with the start of its arguments. */
const MAX_LOGGED_BYTES = 64 * 1024;
export const MAX_SAVED_QUERIES = 100;
export const SAVED_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,62}$/;

/** The parts of a call that make a statement. */
const STATEMENT_KEYS = ['sql', 'params', 'collection', 'pipeline', 'command', 'limit', 'maxRows'] as const;
/** What a caller may still choose when it runs a saved statement. */
const OVERRIDES = ['params', 'limit', 'maxRows'] as const;

type Args = Record<string, unknown>;

async function seal(ctx: GatewayContext, owner: string, connectionId: string, value: unknown) {
  return JSON.stringify(await ctx.vault.sealData(value, { owner, connectionId }, PURPOSE));
}

/** Null when the key that sealed it is gone. */
async function open(ctx: GatewayContext, owner: string, connectionId: string, sealed: string | null) {
  if (!sealed) return null;
  try {
    return (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      { owner, connectionId },
      PURPOSE,
    )) as Args;
  } catch {
    return null;
  }
}

/** Written before the call is sent, so a call with no answer is on record too. */
export async function recordDatabaseCall(
  ctx: GatewayContext,
  call: { owner: string; connectionId: string; tool: string; client: string; args: Args },
): Promise<string> {
  const id = crypto.randomUUID();
  const now = ctx.now();
  const text = JSON.stringify(call.args);
  const fits = new TextEncoder().encode(text).byteLength <= MAX_LOGGED_BYTES;
  const kept = fits ? call.args : { truncated: true, start: text.slice(0, MAX_LOGGED_BYTES / 4) };
  const sealed = await seal(ctx, call.owner, call.connectionId, kept);
  await ctx.db.batch([
    ctx.db
      .prepare(
        `INSERT INTO database_call_log (id, owner, connection_id, tool, client_id, statement, outcome, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'sent', ?)`,
      )
      .bind(id, call.owner, call.connectionId, call.tool, call.client, sealed, now),
    // Every owner's expired entries, a few at a time, so that an owner who stopped calling is
    // cleared too. It is not in the scheduled run, whose query budget is full.
    ctx.db
      .prepare(
        'DELETE FROM database_call_log WHERE rowid IN (SELECT rowid FROM database_call_log WHERE created_at < ? LIMIT 100)',
      )
      .bind(now - DATABASE_LOG_DAYS * DAY_MS),
  ]);
  return id;
}

export async function finishDatabaseCall(
  ctx: GatewayContext,
  owner: string,
  id: string,
  result: { outcome: string; rows?: number | undefined; durationMs: number },
) {
  await ctx.db
    .prepare('UPDATE database_call_log SET outcome = ?, row_count = ?, duration_ms = ? WHERE owner = ? AND id = ?')
    .bind(result.outcome, result.rows ?? null, result.durationMs, owner, id)
    .run();
}

interface LogRow {
  id: string;
  tool: string;
  client_id: string;
  statement: string | null;
  outcome: string;
  row_count: number | null;
  duration_ms: number | null;
  created_at: number;
}

export async function listDatabaseCalls(
  ctx: GatewayContext,
  owner: string,
  connectionId: string,
  page: { limit: number; offset: number },
) {
  const rows = batchRows<LogRow>(
    await ctx.db
      .prepare(
        `SELECT id, tool, client_id, statement, outcome, row_count, duration_ms, created_at FROM database_call_log
         WHERE owner = ? AND connection_id = ? AND created_at >= ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      )
      .bind(owner, connectionId, ctx.now() - DATABASE_LOG_DAYS * DAY_MS, page.limit + 1, page.offset)
      .all(),
  );
  const items = await Promise.all(
    rows.slice(0, page.limit).map(async (row) => ({
      id: row.id,
      at: new Date(row.created_at).toISOString(),
      tool: row.tool,
      client: row.client_id,
      outcome: row.outcome,
      rows: row.row_count,
      durationMs: row.duration_ms,
      statement: await open(ctx, owner, connectionId, row.statement),
    })),
  );
  return { items, nextOffset: rows.length > page.limit ? page.offset + page.limit : null };
}

export async function listSavedQueries(ctx: GatewayContext, owner: string, connectionId: string) {
  const rows = batchRows<{ name: string; tool: string; statement: string; updated_at: number }>(
    await ctx.db
      .prepare(
        `SELECT name, tool, statement, updated_at FROM database_saved_queries
         WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ?`,
      )
      .bind(owner, connectionId, MAX_SAVED_QUERIES)
      .all(),
  );
  return Promise.all(
    rows.map(async (row) => ({
      name: row.name,
      tool: row.tool,
      updatedAt: new Date(row.updated_at).toISOString(),
      statement: await open(ctx, owner, connectionId, row.statement),
    })),
  );
}

export async function deleteSavedQuery(ctx: GatewayContext, owner: string, connectionId: string, name: string) {
  const removed = await ctx.db
    .prepare('DELETE FROM database_saved_queries WHERE owner = ? AND connection_id = ? AND name = ?')
    .bind(owner, connectionId, name)
    .run();
  return removed.meta.changes > 0;
}

/** Saving under a name that exists replaces it. False when the connection is full. */
export async function saveQuery(
  ctx: GatewayContext,
  owner: string,
  connectionId: string,
  query: { name: string; tool: string; args: Args },
) {
  const statement = Object.fromEntries(
    STATEMENT_KEYS.filter((key) => query.args[key] !== undefined).map((key) => [key, query.args[key]]),
  );
  const saved = await ctx.db
    .prepare(
      `INSERT INTO database_saved_queries (owner, connection_id, name, tool, statement, updated_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE
         (SELECT COUNT(*) FROM database_saved_queries WHERE owner = ? AND connection_id = ? AND name <> ?) < ?
       ON CONFLICT (owner, connection_id, name) DO UPDATE SET
         statement = excluded.statement, updated_at = excluded.updated_at
         WHERE database_saved_queries.tool = excluded.tool`,
    )
    .bind(
      owner,
      connectionId,
      query.name,
      query.tool,
      await seal(ctx, owner, connectionId, statement),
      ctx.now(),
      owner,
      connectionId,
      query.name,
      MAX_SAVED_QUERIES,
    )
    .run();
  return saved.meta.changes > 0;
}

export type StatementRequest = { list: true } | { args: Args; saveAs?: string | undefined } | { problem: string };

/**
 * Turns `saved`, `save_as` and `list_saved` of a custom statement call into the call to send, before
 * anything binds its arguments: an approval then shows and binds the statement that will run.
 */
export async function statementRequest(
  ctx: GatewayContext,
  owner: string,
  connectionId: string,
  tool: string,
  args: Args,
): Promise<StatementRequest> {
  const { saved, save_as: saveAs, list_saved: list, ...rest } = args;
  if (list === true) return { list: true };
  if (saveAs !== undefined && (typeof saveAs !== 'string' || !SAVED_NAME.test(saveAs)))
    return { problem: 'save_as is a name of up to 63 letters, digits, spaces, _ . or -' };
  if (saved === undefined) return { args: rest, saveAs: saveAs as string | undefined };
  const row = await ctx.db
    .prepare('SELECT tool, statement FROM database_saved_queries WHERE owner = ? AND connection_id = ? AND name = ?')
    .bind(owner, connectionId, typeof saved === 'string' ? saved : '')
    .first<{ tool: string; statement: string }>();
  if (!row) return { problem: 'No saved query of that name. Pass list_saved to db_query to see them.' };
  if (row.tool !== tool) return { problem: `That saved query runs with ${row.tool}` };
  const statement = await open(ctx, owner, connectionId, row.statement);
  if (!statement) return { problem: 'That saved query can no longer be read. Save it again.' };
  if (Object.keys(rest).some((key) => !(OVERRIDES as readonly string[]).includes(key)))
    return { problem: 'With saved, pass only params, limit or maxRows' };
  return { args: { ...statement, ...rest }, saveAs: saveAs as string | undefined };
}

/** A removed connection takes its log and saved queries with it. */
export function forgetDatabaseRecords(ctx: Pick<GatewayContext, 'db'>, owner: string, connectionId: string) {
  return ['database_call_log', 'database_saved_queries'].map((table) =>
    ctx.db.prepare(`DELETE FROM ${table} WHERE owner = ? AND connection_id = ?`).bind(owner, connectionId),
  );
}
