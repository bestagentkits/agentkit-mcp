import type { DatabaseSource } from '../databases/driver.js';

export type Fields = Record<string, 'string' | 'number' | 'boolean'>;
export interface RunnerObject {
  name: string;
  fields: Fields;
  filters: Fields;
}
export interface SavedRead {
  name: string;
  version: number;
  object: string;
  fields: string[];
  parameters: string[];
  limit: number;
}
export interface Grant {
  bearer: string;
  tenant: string;
  tools: string[];
  objects: string[];
}
export interface RunnerConfig {
  source: DatabaseSource;
  revisionKey: string;
  tenantField: string;
  /** Every table the login can read, resolved at call time; `objects` is then empty. */
  allTables?: true;
  objects: RunnerObject[];
  operations: SavedRead[];
  grants: Grant[];
}

export function check(test: unknown): asserts test {
  // This message is also safe when the invalid value was a secret.
  if (!test) throw new Error('Invalid database runner configuration or request');
}

export function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  check(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  if (allowed) check(Object.keys(value).every((key) => allowed.includes(key)));
  return value as Record<string, unknown>;
}

/** Every table discovery can return fits one configuration. */
const MAX_OBJECTS = 256;

function list<T>(value: unknown, parse: (item: unknown) => T, min = 1, max = 64): T[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max);
  return value.map(parse);
}

function unique(values: string[]): string[] {
  check(values.length === new Set(values).size);
  return values;
}

function identifier(value: unknown): string {
  check(typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(value));
  check(!Object.hasOwn(Object.prototype, value) && value !== 'prototype');
  return value;
}

function parseFields(value: unknown, tenantField: string, min: number): Fields {
  const entries = Object.entries(record(value));
  check(entries.length >= min && entries.length <= 32);
  const fields: Fields = {};
  for (const [key, type] of entries) {
    check(identifier(key).toLowerCase() !== tenantField.toLowerCase());
    check(type === 'string' || type === 'number' || type === 'boolean');
    fields[key] = type;
  }
  unique(Object.keys(fields).map((name) => name.toLowerCase()));
  return fields;
}

export function names(value: unknown, min = 1, max = 64): string[] {
  return unique(list(value, identifier, min, max));
}

export function limit(value: unknown): number {
  check(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200);
  return value;
}

function secret(value: unknown): string {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value));
  return value;
}

/** Parse a local file into independent immutable-by-ownership definitions. No defaults for grants. */
export function parseConfig(value: unknown, allowRoleOnly = false): RunnerConfig {
  const config = record(value, [
    'source',
    'revisionKey',
    'tenantField',
    'allTables',
    'objects',
    'operations',
    'grants',
  ]);
  const { engine, url, token } = record(config.source, ['engine', 'url', 'token']);
  check(
    engine === 'postgres' ||
      engine === 'supabase' ||
      engine === 'mysql' ||
      engine === 'sqlite' ||
      engine === 'mongodb' ||
      engine === 'd1',
  );
  check(typeof url === 'string' && url.length > 0 && url.length <= 8192);
  check(engine === 'd1' ? typeof token === 'string' && token.length > 0 : token === undefined);
  const source: DatabaseSource = { engine, url, ...(typeof token === 'string' ? { token } : {}) };
  const revisionKey = secret(config.revisionKey);
  // Only a sealed direct binding may delegate row isolation to the database role.
  // Standalone runners and portable imports must always have a tenant field.
  const roleOnly = allowRoleOnly && config.tenantField === undefined;
  const tenantField = roleOnly ? '' : identifier(config.tenantField);
  // Only a sealed direct binding may share every table, like the role-only row scope.
  const allTables = config.allTables !== undefined;
  if (allTables) check(allowRoleOnly && config.allTables === true);
  const objects = list(
    config.objects,
    (item) => {
      const object = record(item, ['name', 'fields', 'filters']);
      const fields = parseFields(object.fields, tenantField, 1);
      const filters = parseFields(object.filters === undefined ? {} : object.filters, tenantField, 0);
      for (const key of Object.keys(filters)) check(!Object.hasOwn(fields, key) || filters[key] === fields[key]);
      unique([...new Set([...Object.keys(fields), ...Object.keys(filters)])].map((key) => key.toLowerCase()));
      return { name: identifier(object.name), fields, filters };
    },
    allTables ? 0 : 1,
    allTables ? 0 : MAX_OBJECTS,
  );
  unique(objects.map((o) => o.name.toLowerCase()));
  const operations = list(
    config.operations === undefined ? [] : config.operations,
    (item) => {
      const op = record(item, ['name', 'version', 'object', 'fields', 'parameters', 'limit']);
      const object = objects.find((o) => o.name === op.object);
      check(object);
      const name = identifier(op.name);
      check(!name.startsWith('db_'));
      const fields = names(op.fields);
      const parameters = names(op.parameters, 0);
      check(
        fields.every((k) => Object.hasOwn(object.fields, k)) &&
          parameters.every((k) => Object.hasOwn(object.filters, k)),
      );
      check(typeof op.version === 'number' && Number.isSafeInteger(op.version) && op.version > 0);
      return {
        name,
        version: op.version,
        object: object.name,
        fields,
        parameters,
        limit: limit(op.limit === undefined ? 50 : op.limit),
      };
    },
    0,
  );
  unique(operations.map((o) => o.name));
  const builtins = [
    'db_list_objects',
    'db_describe',
    ...(engine === 'mongodb' ? ['db_find', 'db_aggregate'] : ['db_select']),
    // A SQLite source is a read-only snapshot.
    ...(engine === 'sqlite' ? [] : ['db_insert', 'db_update', 'db_delete']),
    // A statement of the caller's own reaches every table and row, so only a sealed direct
    // binding that shares all of them may offer one.
    ...(allTables && roleOnly ? ['db_query', ...(engine === 'sqlite' ? [] : ['db_execute'])] : []),
  ];
  const grants = list(config.grants, (item) => {
    const grant = record(item, ['bearer', 'tenant', 'tools', 'objects']);
    const bearer = secret(grant.bearer);
    check(bearer !== revisionKey);
    if (roleOnly) check(grant.tenant === undefined);
    const tenant = roleOnly ? '' : grant.tenant;
    check(
      typeof tenant === 'string' &&
        (roleOnly || tenant.trim().length > 0) &&
        tenant.length <= 256 &&
        !tenant.includes('\0'),
    );
    const tools = names(grant.tools);
    const visible = names(grant.objects === undefined ? [] : grant.objects, 0, MAX_OBJECTS);
    check(visible.every((name) => objects.some((o) => o.name === name)));
    check(
      tools.every((name) =>
        builtins.includes(name)
          ? allTables || visible.length > 0
          : !allTables && operations.some((op) => op.name === name),
      ),
    );
    return { bearer, tenant, tools, objects: visible };
  });
  if (allowRoleOnly) check(grants.length === 1);
  unique(grants.map((g) => g.bearer));
  return { source, revisionKey, tenantField, ...(allTables ? { allTables } : {}), objects, operations, grants };
}
