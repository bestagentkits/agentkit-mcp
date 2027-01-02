import { createHash, createHmac } from 'node:crypto';
import { isSecretField } from '@agentkit-mcp/core';
import type { Tool } from '@modelcontextprotocol/server';
import {
  DatabaseError,
  type DatabaseRead,
  type DatabaseWrite,
  DEFAULT_MAX_ROWS,
  type RawStatement,
} from '../databases/plan.js';
import { listTables, loadTable } from './all-tables.js';
import {
  check,
  type Fields,
  type Grant,
  limit,
  names,
  type RunnerConfig,
  type RunnerObject,
  record,
  type SavedRead,
} from './config.js';

type Ready =
  | { plan: DatabaseRead; version: number }
  | { write: DatabaseWrite; version: number }
  | { statement: RawStatement; version: number }
  | { metadata: Record<string, unknown> };
/** `live` reads the schema first, for a connection that shares every table. */
type Action = Ready | { live: (signal: AbortSignal) => Promise<Ready> };
export interface RunnerTool {
  tool: Tool;
  revision: string;
  prepare(args: unknown): Action;
}

const schema = (properties: NonNullable<Tool['inputSchema']['properties']>, required = Object.keys(properties)) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false,
});

const durationSchema = { type: 'integer', minimum: 0, maximum: 60_000 };

function selectFields(object: RunnerObject, fields: string[]): Fields {
  check(fields.every((k) => Object.hasOwn(object.fields, k)));
  return Object.fromEntries(fields.map((k) => [k, object.fields[k]])) as Fields;
}

function filtersFor(object: RunnerObject, args: unknown, parameters?: string[]): DatabaseRead['filters'] {
  const values = record(args, parameters ?? Object.keys(object.filters));
  if (parameters) check(Object.keys(values).length === parameters.length);
  const filters: DatabaseRead['filters'] = {};
  for (const [key, v] of Object.entries(values)) {
    check(typeof v === object.filters[key]);
    if (typeof v === 'string') check(v.length <= 4096);
    filters[key] = v as string | number | boolean;
  }
  return filters;
}

/** Derive both the advertised schema and the executable plan from a single local grant. */
function definition(
  config: RunnerConfig,
  grant: Grant,
  name: string,
): {
  description: string;
  inputSchema: Tool['inputSchema'];
  outputSchema?: Tool['outputSchema'];
  prepare: RunnerTool['prepare'];
} {
  const tenant = { tenant: grant.tenant, tenantField: config.tenantField, roleOnly: config.tenantField === '' };
  const saved = config.operations.find((op) => op.name === name);
  if (saved) {
    const object = config.objects.find((o) => o.name === saved.object);
    check(object);
    const fields = selectFields(object, saved.fields);
    return {
      description: `Run the approved ${name} report (v${saved.version}). Returns ${saved.fields.join(', ')}.`,
      inputSchema: savedSchema(object, saved),
      outputSchema: schema({
        rows: {
          type: 'array',
          maxItems: saved.limit,
          items: schema(
            Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type: [type, 'null'] }])),
          ),
        },
        meta: schema({
          returned: { type: 'integer', minimum: 0, maximum: saved.limit },
          truncated: { type: 'boolean' },
          nextCursor: { type: 'null', description: 'No pagination. Narrow the query if the result is truncated.' },
          prepareMs: durationSchema,
          executionMs: durationSchema,
          filteringMs: durationSchema,
          queueMs: { type: 'integer', const: 0 },
          version: { type: 'integer', const: saved.version },
        }),
      }),
      prepare: (args: unknown) => ({
        plan: {
          object: object.name,
          fields,
          ...tenant,
          filters: filtersFor(object, args, saved.parameters),
          limit: saved.limit,
        },
        version: saved.version,
      }),
    };
  }
  if (name === 'db_list_objects' && config.allTables) {
    return {
      description: 'List tables of this connection, in pages. Filter by part of a name with search.',
      inputSchema: schema(
        {
          search: { type: 'string', maxLength: 63 },
          after: { type: 'string', maxLength: 255, description: 'The next value of the previous page.' },
        },
        [],
      ),
      prepare: (args: unknown) => {
        const { search = '', after = '' } = record(args, ['search', 'after']);
        check(typeof search === 'string' && typeof after === 'string' && search.length <= 63 && after.length <= 255);
        return { live: async (signal) => ({ metadata: await listTables(config, search, after, signal) }) };
      },
    };
  }
  if (name === 'db_list_objects') {
    return {
      description: 'List objects approved for this connection.',
      inputSchema: schema({}),
      prepare: (args: unknown) => {
        record(args, []);
        return { metadata: { objects: grant.objects } };
      },
    };
  }
  const objectSchema: Record<string, string | number | string[]> = config.allTables
    ? { type: 'string', maxLength: 63, description: 'A table name from db_list_objects.' }
    : { type: 'string', enum: grant.objects };
  /** Answer from the saved definition, or from the live schema when every table is shared. */
  function withObject(params: Record<string, unknown>, use: (object: RunnerObject) => Ready): Action {
    if (!config.allTables) return use(resolve(params));
    const table = params.object;
    check(typeof table === 'string');
    return {
      live: async (signal) => {
        const object = await loadTable(config, table, signal);
        try {
          return use(object);
        } catch {
          // A hidden or unknown column, or a filter of the wrong type.
          throw new DatabaseError('invalid_query');
        }
      },
    };
  }
  function resolve(args: Record<string, unknown>) {
    const object = config.objects.find((o) => o.name === args.object);
    check(object && grant.objects.includes(object.name));
    return object;
  }
  if (name === 'db_query' || name === 'db_execute') return statementDefinition(config, name);
  if (name === 'db_insert' || name === 'db_update' || name === 'db_delete')
    return writeDefinition(name, tenant, objectSchema, withObject);
  if (name === 'db_describe') {
    return {
      description: 'Describe approved output fields and equality filters on one object.',
      inputSchema: schema({ object: objectSchema }),
      prepare: (args: unknown) =>
        withObject(record(args, ['object']), (object) => ({
          metadata: { object: object.name, fields: object.fields, filters: object.filters },
        })),
    };
  }
  const aggregate = name === 'db_aggregate';
  const selector = aggregate ? 'groupBy' : 'fields';
  const inputSchema = schema(
    {
      object: objectSchema,
      [selector]: aggregate
        ? { type: 'string' }
        : { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32, uniqueItems: true },
      filters: { type: 'object', maxProperties: 32, additionalProperties: { type: ['string', 'number', 'boolean'] } },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
    },
    ['object', selector],
  );
  return {
    description: aggregate
      ? 'Count documents by one allowed field with optional equality filters.'
      : 'Read selected fields with optional equality filters. Use db_describe for the allowed fields when available.',
    inputSchema,
    prepare: (args: unknown) => {
      const params = record(args, Object.keys(inputSchema.properties));
      const selected = names(aggregate ? [params.groupBy] : params.fields);
      const rowLimit = limit(params.limit === undefined ? 50 : params.limit);
      if (aggregate) check(typeof params.groupBy === 'string' && params.groupBy !== 'count');
      return withObject(params, (object) => {
        const fields = selectFields(object, selected);
        const filters = filtersFor(object, params.filters === undefined ? {} : params.filters);
        const plan: DatabaseRead = { ...tenant, object: object.name, fields, filters, limit: rowLimit };
        if (aggregate) plan.groupBy = params.groupBy as string;
        return { plan, version: 1 };
      });
    },
  };
}

const scalarMap = (types: string[]) => ({
  type: 'object',
  minProperties: 1,
  maxProperties: 32,
  additionalProperties: { type: types },
});

function writeDefinition(
  name: 'db_insert' | 'db_update' | 'db_delete',
  tenant: Pick<DatabaseWrite, 'tenant' | 'tenantField' | 'roleOnly'>,
  objectSchema: Record<string, string | number | string[]>,
  withObject: (params: Record<string, unknown>, use: (object: RunnerObject) => Ready) => Action,
): ReturnType<typeof definition> {
  const kind = name === 'db_insert' ? 'insert' : name === 'db_update' ? 'update' : 'delete';
  const filters = scalarMap(['string', 'number', 'boolean']);
  const rows = { type: 'integer', minimum: 1, maximum: 200, default: 1 };
  const inputSchema =
    kind === 'insert'
      ? schema({ object: objectSchema, values: scalarMap(['string', 'number', 'boolean', 'null']) })
      : kind === 'update'
        ? schema(
            { object: objectSchema, set: scalarMap(['string', 'number', 'boolean', 'null']), filters, limit: rows },
            ['object', 'set', 'filters'],
          )
        : schema({ object: objectSchema, filters, limit: rows }, ['object', 'filters']);
  return {
    description: {
      insert:
        'Insert a row: add or create one new record in a table. Use db_describe for the columns; password, token and key columns cannot be written. Send dates as YYYY-MM-DD HH:MM:SS.',
      update:
        'Update rows: change, edit or set columns of the rows matching every equality filter. Refused, changing nothing, when more than limit rows match (default 1). Use db_describe for the columns; password, token and key columns cannot be written.',
      delete:
        'Delete rows: remove the records matching every equality filter. Refused, deleting nothing, when more than limit rows match (default 1).',
    }[kind],
    inputSchema,
    prepare: (args: unknown) => {
      const params = record(args, Object.keys(inputSchema.properties ?? {}));
      const values = kind === 'delete' ? {} : record(kind === 'update' ? params.set : params.values);
      const where = kind === 'insert' ? {} : record(params.filters);
      const rowLimit = limit(params.limit === undefined ? 1 : params.limit);
      check(kind === 'delete' || Object.keys(values).length > 0);
      check(kind === 'insert' || Object.keys(where).length > 0);
      return withObject(params, (object) => {
        const writable = Object.keys(values);
        check(writable.every((key) => Object.hasOwn(object.fields, key) && !isSecretField(key)));
        check(writable.every((key) => values[key] === null || typeof values[key] === object.fields[key]));
        return {
          write: {
            kind,
            object: object.name,
            fields: { ...object.filters, ...object.fields },
            values: values as DatabaseWrite['values'],
            filters: filtersFor(object, where),
            ...tenant,
            limit: rowLimit,
          },
          version: 1,
        };
      });
    },
  };
}

const MAX_STATEMENT = 20_000;

/**
 * A statement the caller writes. `saved`, `save_as` and `list_saved` are answered by the gateway,
 * which replaces them before the statement reaches this runner.
 */
function statementDefinition(config: RunnerConfig, name: 'db_query' | 'db_execute'): ReturnType<typeof definition> {
  const reads = name === 'db_query';
  const mongo = config.source.engine === 'mongodb';
  const statement: NonNullable<Tool['inputSchema']['properties']> = mongo
    ? reads
      ? {
          collection: { type: 'string', maxLength: 255 },
          pipeline: { type: 'array', maxItems: 100, items: { type: 'object' } },
        }
      : { command: { type: 'object' } }
    : {
        sql: { type: 'string', maxLength: MAX_STATEMENT },
        params: { type: 'array', maxItems: 100, items: { type: ['string', 'number', 'boolean', 'null'] } },
      };
  const bounds: NonNullable<Tool['inputSchema']['properties']> = {
    limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Most rows returned.' },
    ...(reads
      ? {}
      : {
          maxRows: {
            type: 'integer',
            minimum: 1,
            maximum: 10_000,
            default: DEFAULT_MAX_ROWS,
            description: 'Rows it may change before it is rolled back.',
          },
        }),
  };
  const saving: NonNullable<Tool['inputSchema']['properties']> = {
    saved: { type: 'string', maxLength: 63, description: 'Run the saved query of this name instead.' },
    save_as: { type: 'string', maxLength: 63, description: 'Save this statement under a name once it succeeds.' },
    ...(reads ? { list_saved: { type: 'boolean', description: 'List the saved queries and run nothing.' } } : {}),
  };
  const dialect = mongo
    ? reads
      ? 'an aggregation pipeline on one collection ($out, $merge and JavaScript are refused)'
      : 'one database command: insert, update, delete, findAndModify, aggregate (without $out or $merge), create, drop, createIndexes, dropIndexes or collMod'
    : `one ${config.source.engine} statement with ${config.source.engine === 'postgres' || config.source.engine === 'supabase' ? '$1, $2' : '?'} parameters`;
  return {
    description: reads
      ? `Run a custom read query: ${dialect}, read-only. For joins, aggregates, sorting and reports. Run or list saved queries with saved or list_saved.`
      : `Run custom SQL or a command that changes data or schema (insert, update, delete, upsert, alter, create or drop a table or index): ${dialect}. More than maxRows changed rows are rolled back${config.source.engine === 'd1' ? ' (not on D1, which cannot roll back)' : ''}.`,
    inputSchema: schema({ ...statement, ...bounds, ...saving }, []),
    prepare: (args: unknown) => {
      const p = record(args, Object.keys({ ...statement, ...bounds }));
      const rowLimit = limit(p.limit === undefined ? 50 : p.limit);
      const maxRows = p.maxRows === undefined ? DEFAULT_MAX_ROWS : p.maxRows;
      check(typeof maxRows === 'number' && Number.isInteger(maxRows) && maxRows >= 1 && maxRows <= 10_000);
      const query: RawStatement = { kind: reads ? 'query' : 'execute', limit: rowLimit, maxRows };
      if (!mongo) {
        check(typeof p.sql === 'string' && p.sql.trim().length > 0 && p.sql.length <= MAX_STATEMENT);
        const params = p.params === undefined ? [] : p.params;
        check(Array.isArray(params) && params.length <= 100);
        check(params.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v)));
        query.sql = p.sql;
        query.params = params as NonNullable<RawStatement['params']>;
      } else if (reads) {
        check(typeof p.collection === 'string' && Array.isArray(p.pipeline) && p.pipeline.length <= 100);
        query.collection = p.collection;
        query.pipeline = p.pipeline.map((stage) => record(stage));
      } else query.command = record(p.command);
      return { statement: query, version: 1 };
    },
  };
}

function savedSchema(object: RunnerObject, op: SavedRead) {
  const properties: NonNullable<Tool['inputSchema']['properties']> = {};
  for (const key of op.parameters) {
    const type = object.filters[key];
    check(type);
    properties[key] = type === 'string' ? { type, maxLength: 4096 } : { type };
  }
  return schema(properties);
}

export function catalogFor(config: RunnerConfig, grant: Grant) {
  // The public revision commits to target, tenant, tool and credential changes without
  // exposing their values or a reusable offline credential digest. Only the runner knows the key.
  const binding = createHmac('sha256', config.revisionKey)
    .update(
      JSON.stringify({
        source: config.source,
        tenantField: config.tenantField,
        allTables: config.allTables,
        objects: config.objects,
        operations: config.operations,
        grant,
      }),
    )
    .digest('hex');
  const catalog = new Map<string, RunnerTool>();
  for (const name of grant.tools) {
    const { description: detail, inputSchema, outputSchema, prepare } = definition(config, grant, name);
    const digest = createHash('sha256')
      .update(JSON.stringify({ binding, name, inputSchema, outputSchema }))
      .digest('hex');
    const description = `${detail} [${name} / ${config.source.engine} / ${digest}]`;
    const revision = createHash('sha256').update(description).digest('hex');
    const tool: Tool = {
      name,
      description,
      inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
      annotations: ['db_insert', 'db_update', 'db_delete', 'db_execute'].includes(name)
        ? // Everything but an insert can overwrite or remove what was there.
          { readOnlyHint: false, destructiveHint: name !== 'db_insert', idempotentHint: false, openWorldHint: true }
        : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    catalog.set(name, { tool, revision, prepare });
  }
  return catalog;
}
