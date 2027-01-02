import { isSecretField } from '@agentkit-mcp/core';
import { DatabaseError, MAX_BYTES, type RawResult } from './plan.js';

const HIDDEN = '[hidden]';

/** The first word of a statement, past any comments and opening parentheses (`#` is MySQL's). */
export function firstWord(sql: string) {
  return /^(?:\s|\(|(?:--|#)[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*([A-Za-z]+)/.exec(sql)?.[1]?.toLowerCase() ?? '';
}

/**
 * SQLite and D1 run every statement in a string, so exactly one is accepted: quoted text and
 * comments are skipped, and nothing but space or comments may follow a semicolon.
 */
export function singleStatement(sql: string): string {
  // The last but one alternative is a Tcl-style variable such as `$a(')`: SQLite reads it as one
  // token, so a quote inside it would put this scan out of step with the database.
  const token =
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[$@:#][A-Za-z0-9_$:\u0080-\uffff]*\(|['"`[]|\/\*|;/g;
  let end = -1;
  for (const match of sql.matchAll(token)) {
    const text = match[0];
    if (["'", '"', '`', '[', '/*'].includes(text) || /^[$@:#].*\($/s.test(text))
      throw new DatabaseError('invalid_query');
    if (text === ';' && end < 0) end = match.index;
  }
  if (end < 0) return sql;
  if (sql.slice(end + 1).replace(/--[^\n]*|\/\*[\s\S]*?\*\/|[\s;]/g, '')) throw new DatabaseError('invalid_query');
  return sql.slice(0, end);
}

const READS = ['select', 'with', 'values', 'table', 'show', 'explain', 'describe', 'desc'];

/** Functions that act outside the data, which a read-only transaction does not stop. */
const OUTSIDE_EFFECTS = /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_promote|lo_export|dblink\w*)\b/i;

/** The database enforces read-only too. This refuses what could leave that mode or write a file. */
export function checkReadStatement(sql: string, wrapped: boolean) {
  const word = firstWord(sql);
  const allowed = wrapped ? ['select', 'with', 'values'] : READS;
  if (!allowed.includes(word) || /\binto\s+(outfile|dumpfile)\b/i.test(sql) || OUTSIDE_EFFECTS.test(sql))
    throw new DatabaseError('invalid_query');
}

function plain(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (ArrayBuffer.isView(value)) return `[binary ${value.byteLength} bytes]`;
  // BSON values (ObjectId, Decimal128, Long) say their own form.
  if ('toJSON' in value && typeof value.toJSON === 'function') return value.toJSON();
  if (depth > 12) return '[nested]';
  if (Array.isArray(value)) return value.map((item) => plain(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, isSecretField(key) ? HIDDEN : plain(item, depth + 1)]),
  );
}

/**
 * Rows as JSON, within the row and byte limits. Columns named like passwords, tokens or keys are
 * hidden: a safety net only, since a statement can rename a column.
 */
export function shape(rows: readonly unknown[], limit: number): RawResult {
  const result: RawResult = { rows: [], truncated: rows.length > limit };
  let left = MAX_BYTES / 2;
  for (const row of rows.slice(0, limit)) {
    const next = plain(row) as Record<string, unknown>;
    left -= Buffer.byteLength(JSON.stringify(next)) + 1;
    if (left < 0) {
      if (!result.rows.length) throw new DatabaseError('result_too_large');
      result.truncated = true;
      break;
    }
    result.rows.push(next);
  }
  return result;
}
