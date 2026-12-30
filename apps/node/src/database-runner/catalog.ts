import { createHash, createHmac } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/server';
import type { DatabaseRead } from '../databases/plan.js';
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

type Action = { plan: DatabaseRead; version: number } | { metadata: Record<string, unknown> };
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
  const objectSchema = { type: 'string', enum: grant.objects };
  function resolve(args: Record<string, unknown>) {
    const object = config.objects.find((o) => o.name === args.object);
    check(object && grant.objects.includes(object.name));
    return object;
  }
  if (name === 'db_describe') {
    return {
      description: 'Describe approved output fields and equality filters on one object.',
      inputSchema: schema({ object: objectSchema }),
      prepare: (args: unknown) => {
        const object = resolve(record(args, ['object']));
        return { metadata: { object: object.name, fields: object.fields, filters: object.filters } };
      },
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
      const object = resolve(params);
      const fields = selectFields(object, names(aggregate ? [params.groupBy] : params.fields));
      const filters = filtersFor(object, params.filters === undefined ? {} : params.filters);
      const plan: DatabaseRead = {
        ...tenant,
        object: object.name,
        fields,
        filters,
        limit: limit(params.limit === undefined ? 50 : params.limit),
      };
      if (aggregate) {
        check(typeof params.groupBy === 'string' && params.groupBy !== 'count');
        plan.groupBy = params.groupBy;
      }
      return { plan, version: 1 };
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    };
    catalog.set(name, { tool, revision, prepare });
  }
  return catalog;
}
