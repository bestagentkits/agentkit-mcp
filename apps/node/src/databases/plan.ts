import { isSecretField } from '@agentkit-mcp/core';
import type { LookupFunction, Socket } from 'node:net';

/** Injected by the adapter after parsing. Never accepted from JSON or included in portable definitions. */
export interface ManagedAccess {
  pgStream?: () => Socket;
  mysqlStream?: (host: string, port: number) => Socket;
  lookup?: LookupFunction;
  fetchD1?: typeof fetch;
  snapshot?: (id: string) => string;
}

/** A registered source never comes from tool arguments. */
export interface DatabaseSource {
  engine: 'postgres' | 'supabase' | 'mysql' | 'sqlite' | 'mongodb' | 'd1';
  url: string;
  token?: string;
  access?: ManagedAccess;
}
type Primitive = string | number | boolean;
type Field = 'string' | 'number' | 'boolean';
export interface DatabaseRead {
  object: string;
  tenantField: string;
  tenant: string;
  roleOnly?: boolean;
  fields: Record<string, Field>;
  filters: Record<string, Primitive>;
  limit: number;
  groupBy?: string;
}
export interface DatabaseResult {
  rows: Record<string, Primitive | null>[];
  truncated: boolean;
}
export class DatabaseError extends Error {
  constructor(
    readonly code:
      | 'schema_changed'
      | 'query_timeout'
      | 'cancelled'
      | 'invalid_query'
      | 'invalid_source'
      | 'result_too_large'
      | 'query_failed'
      | 'source_busy'
      | 'too_many_rows'
      | 'write_refused'
      | 'write_uncertain'
      | 'statement_failed',
    /** Fixed words for the owner's setup form and audit trail, never driver text. */
    readonly reason?: string,
    readonly driverCode?: string,
    /** The server's own words about a statement the caller wrote. Only such a caller sees them. */
    readonly detail?: string,
  ) {
    super(code);
  }
}

/** One row inserted, or the rows matching every filter changed or deleted, never more than `limit`. */
export interface DatabaseWrite {
  kind: 'insert' | 'update' | 'delete';
  object: string;
  tenantField: string;
  tenant: string;
  roleOnly?: boolean;
  /** Types of every column the grant exposes; only these can be written or filtered on. */
  fields: Record<string, Field>;
  values: Record<string, Primitive | null>;
  filters: Record<string, Primitive>;
  limit: number;
}
export interface DatabaseChange {
  affected: number;
  /** The inserted row, where the engine can return it. */
  row?: Record<string, Primitive | null>;
  /** The generated key, where the engine reports one instead of the row. */
  id?: string;
}

export const MAX_BYTES = 128 * 1024;
/** Schema discovery: up to 256 tables, the gateway's schema limit, at 32 columns each. */
export const MAX_DISCOVERED_OBJECTS = 256;
export const MAX_METADATA_ROWS = MAX_DISCOVERED_OBJECTS * 32;
export const TIMEOUT = 5000;
/** A statement the caller wrote may join and aggregate, so it gets longer than a fixed read. */
export const RAW_TIMEOUT = 20_000;
/** Rows a statement may change before it is rolled back, unless the caller says otherwise. */
export const DEFAULT_MAX_ROWS = 100;

/**
 * A statement the caller wrote, for a connection that gives full access: `sql` and `params` for the
 * SQL engines, `collection` and `pipeline`, or a `command`, for MongoDB. `query` only reads.
 */
export interface RawStatement {
  kind: 'query' | 'execute';
  sql?: string;
  params?: (Primitive | null)[];
  collection?: string;
  pipeline?: Record<string, unknown>[];
  command?: Record<string, unknown>;
  /** Most rows returned. */
  limit: number;
  /** Most rows changed. */
  maxRows: number;
}
export interface RawResult {
  rows: Record<string, unknown>[];
  truncated: boolean;
  affected?: number;
}
/** One page of table names when a connection shares every table. */
export const TABLE_PAGE = 100;
/** Live metadata for all-tables connections: one page of names, or one table's columns. */
export type MetadataRequest = { list: { search: string; after: string; column?: string } } | { describe: string };
export const identifier = (key: string) =>
  /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);

function validScalar(value: unknown) {
  if (typeof value === 'number')
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (typeof value === 'string')
    return value.length <= 4096 && !/[\uD800-\uDFFF]/u.test(value) && !value.includes('\0');
  return typeof value === 'boolean';
}

/** A write never names the tenant column or a secret-looking one, and an update always has a filter. */
export function validateWrite(q: DatabaseWrite) {
  const values = Object.entries(q.values);
  const filters = Object.entries(q.filters);
  const referenced = new Set([...values, ...filters].map(([key]) => key));
  if (!q.roleOnly) referenced.add(q.tenantField);
  const typed = ([key, v]: [string, unknown]) =>
    Object.hasOwn(q.fields, key) && validScalar(v) && typeof v === q.fields[key];
  if (
    !identifier(q.object) ||
    ![...referenced].every(identifier) ||
    new Set([...referenced].map((k) => k.toLowerCase())).size !== referenced.size ||
    !Number.isInteger(q.limit) ||
    q.limit < 1 ||
    q.limit > 200 ||
    (q.kind === 'delete' ? values.length !== 0 : !values.length) ||
    values.length > 32 ||
    filters.length > 32 ||
    (q.kind === 'insert' ? filters.length !== 0 : !filters.length) ||
    [...values, ...filters].some(([key]) => key.toLowerCase() === q.tenantField.toLowerCase()) ||
    (q.roleOnly === true
      ? q.tenantField !== '' || q.tenant !== ''
      : !identifier(q.tenantField) || typeof q.tenant !== 'string' || !q.tenant || !validScalar(q.tenant)) ||
    !values.every((entry) => (entry[1] === null ? Object.hasOwn(q.fields, entry[0]) : typed(entry))) ||
    values.some(([key]) => isSecretField(key)) ||
    !filters.every(typed)
  )
    throw new DatabaseError('invalid_query');
}

/** Tenant scope cannot be overridden by operation parameters. Reject case collisions on case-insensitive engines. */
export function validatePlan(q: DatabaseRead) {
  const names = Object.keys(q.fields);
  const filters = Object.keys(q.filters);
  const referenced = new Set([...names, ...filters]);
  if (!q.roleOnly) referenced.add(q.tenantField);
  if (
    !identifier(q.object) ||
    (q.roleOnly !== undefined && typeof q.roleOnly !== 'boolean') ||
    ![...referenced].every(identifier) ||
    new Set([...referenced].map((k) => k.toLowerCase())).size !== referenced.size ||
    !Number.isInteger(q.limit) ||
    q.limit < 1 ||
    q.limit > 200 ||
    !names.length ||
    names.length > 32 ||
    filters.length > 32 ||
    names.includes(q.tenantField) ||
    filters.includes(q.tenantField) ||
    (q.roleOnly === true
      ? q.tenantField !== '' || q.tenant !== ''
      : !identifier(q.tenantField) || typeof q.tenant !== 'string' || !q.tenant || !validScalar(q.tenant)) ||
    (q.groupBy !== undefined && (!Object.hasOwn(q.fields, q.groupBy) || q.groupBy === 'count')) ||
    !Object.values(q.fields).every((f) => ['string', 'number', 'boolean'].includes(f)) ||
    !Object.entries(q.filters).every(
      ([key, v]) => validScalar(v) && (!Object.hasOwn(q.fields, key) || q.fields[key] === typeof v),
    )
  )
    throw new DatabaseError('invalid_query');
}

type SqlDialect = 'postgres' | 'mysql' | 'sqlite';
export function sqlPlan(q: DatabaseRead, dialect: SqlDialect) {
  validatePlan(q);
  const pg = dialect === 'postgres';
  const quote = (key: string) => (pg ? `"${key}"` : `\`${key}\``);
  const object = (pg ? 'public.' : '') + quote(q.object);
  const conditions: [string, Primitive][] = Object.entries(q.filters);
  if (!q.roleOnly) conditions.unshift([q.tenantField, q.tenant]);
  const values = conditions.map(([, v]) => (dialect === 'sqlite' && typeof v === 'boolean' ? Number(v) : v));
  const where = conditions
    .map(([name, value], i) => {
      const bind = pg ? `$${i + 1}` : '?';
      const field = quote(name);
      if (typeof value === 'string') {
        // The tenant comparison must be exact even on a case-insensitive database.
        if (dialect === 'mysql') return `CAST(${field} AS BINARY) = CAST(${bind} AS BINARY)`;
        if (pg) return `${field}::text COLLATE "C" = ${bind}`;
        return `${field} COLLATE BINARY = ${bind}`;
      }
      return `${field} = ${bind}`;
    })
    .join(' AND ');
  const columns = q.groupBy ? [q.groupBy] : Object.keys(q.fields);
  const aggregate = q.groupBy ? `, COUNT(*) AS ${quote('count')}` : '';
  const grouping = q.groupBy ? ` GROUP BY ${quote(q.groupBy)}` : '';
  // Bound the entire row before a driver buffers it. Keep a separate marker for
  // legitimate nulls, and calculate the byte size once in the inner projection.
  const length = (key: string) =>
    dialect === 'sqlite'
      ? `length(CAST(${quote(key)} AS BLOB))`
      : pg
        ? `octet_length(${quote(key)}::text)::bigint`
        : `OCTET_LENGTH(${quote(key)})`;
  const bytes = columns.map((k) => `COALESCE(${length(k)}, 0)`).join(' + ');
  const marker = quote('_ak.tooBig');
  const inner = `SELECT ${columns.map(quote).join(', ')}${aggregate}, CASE WHEN ${bytes} > ${MAX_BYTES} THEN 1 ELSE 0 END AS ${marker} FROM ${object} WHERE ${where || '1 = 1'}${grouping} LIMIT ${q.limit + 1}`;
  const projection = columns.map((k) => `CASE WHEN ${marker} = 1 THEN NULL ELSE ${quote(k)} END AS ${quote(k)}`);
  if (q.groupBy) projection.push(quote('count'));
  const select = `SELECT ${projection.join(', ')}, ${marker} FROM (${inner}) AS ak_read`;
  if (pg)
    return {
      select,
      values,
      schema:
        "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      schemaValues: [q.object],
    };
  if (dialect === 'mysql')
    return {
      select,
      values,
      schema:
        'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      schemaValues: [q.object],
    };
  return { select, values, schema: `PRAGMA table_info(${quote(q.object)})`, schemaValues: [] };
}

export function columnType(type: string, dialect: SqlDialect): Field | undefined {
  // Fixed decimals stay exact in PostgreSQL and MySQL. SQLite uses numeric
  // affinity instead. Reject unknown declarations, including untyped views.
  let actual: Field | undefined;
  if (/^(boolean|bool|tinyint\(1\))$/.test(type)) actual = 'boolean';
  else if (/^(numeric|decimal)(?:\(\d+(?:,\d+)?\))?(?: unsigned)?$/.test(type))
    actual = dialect === 'sqlite' ? 'number' : 'string';
  else if (
    /^(tinyint|smallint|int|integer|bigint|mediumint|float|real|double|double precision)(?:\(\d+(?:,\d+)?\))?(?: unsigned)?$/.test(
      type,
    )
  )
    actual = 'number';
  else if (
    /^(text|tinytext|mediumtext|longtext|uuid|character varying|varchar|nvarchar|char|character|date|timestamp|timestamp with time zone|timestamp without time zone|datetime)(?:\(\d+\))?$/.test(
      type,
    )
  )
    actual = 'string';
  return actual;
}

export function checkSchema(q: DatabaseRead, columns: Record<string, unknown>[], dialect: SqlDialect) {
  const types = new Map(columns.map((c) => [c.name, String(c.type).toLowerCase().trim()]));
  const expected = {
    ...Object.fromEntries(Object.entries(q.filters).map(([k, v]) => [k, typeof v])),
    ...q.fields,
    ...(q.roleOnly ? {} : { [q.tenantField]: 'string' }),
  };
  for (const [field, want] of Object.entries(expected)) {
    const type = types.get(field) ?? '';
    const actual = columnType(type, dialect);
    if (actual !== want) throw new DatabaseError('schema_changed');
  }
}

export function finish(q: DatabaseRead, rows: Record<string, unknown>[], sql = true): DatabaseResult {
  const fields = q.groupBy ? { [q.groupBy]: q.fields[q.groupBy], count: 'number' } : q.fields;
  const output: DatabaseResult = { rows: [], truncated: rows.length > q.limit };
  let remaining = MAX_BYTES - 64;
  for (const raw of rows.slice(0, q.limit)) {
    if (sql && Number(raw['_ak.tooBig']) !== 0) throw new DatabaseError('result_too_large');
    const row: DatabaseResult['rows'][number] = {};
    for (const [name, type] of Object.entries(fields)) {
      let v = raw[name];
      if (sql && type === 'boolean' && (v === 0 || v === 1)) v = !!v;
      if (sql && type === 'number' && typeof v === 'string' && /^-?\d+$/.test(v)) v = Number(v);
      if (type === 'string' && v instanceof Date) v = v.toISOString();
      if (v !== null && (typeof v !== type || (typeof v === 'number' && !validScalar(v))))
        throw new DatabaseError('schema_changed');
      row[name] = v as Primitive | null;
    }
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (remaining < 0) {
      if (output.rows.length === 0) throw new DatabaseError('result_too_large');
      output.truncated = true;
      break;
    }
    output.rows.push(row);
  }
  return output;
}
