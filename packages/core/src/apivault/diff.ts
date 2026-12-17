import type { RestOperation } from './model.js';

/**
 * The diff engine of REST collections (ADR 0035): what changed between two states of a collection
 * (two versions, or the current state and an import), operation by operation and environment by
 * environment, and which changes break a caller. It reads definitions only, never a credential,
 * and is shared by import previews, version diffs and (later) monitoring's dependency impact.
 *
 * Breaking changes, for a caller written against `before`:
 * - an operation removed, or its method or path template changed;
 * - a parameter or the body newly required, a parameter added as required, or removed (inputs are
 *   closed: an argument the operation no longer declares is refused), or moved to another location;
 * - a type narrowed: fewer allowed types, an enum added or shrunk, a tighter length, range or
 *   item bound, a new pattern or format, `additionalProperties` closed, a body property newly
 *   required, at any depth of a parameter or body schema;
 * - an environment removed (a call naming it is refused).
 */

/** An environment as a version records it: its definition, never its credential. */
export interface SnapshotEnvironment {
  name: string;
  baseUrl: string;
  variables: Record<string, string>;
  credentialQuery: string | null;
  active: boolean;
  /** Whether it sends its own credential slot (`environment:<id>`) rather than the connection's. */
  ownCredential: boolean;
}

export interface CollectionSnapshot {
  operations: RestOperation[];
  environments: SnapshotEnvironment[];
}

export const BREAKING_CODES = [
  'operation_removed',
  'method_changed',
  'path_changed',
  'parameter_added_required',
  'parameter_now_required',
  'parameter_removed',
  'parameter_moved',
  'body_added_required',
  'body_now_required',
  'body_removed',
  'body_property_required',
  'type_narrowed',
  'environment_removed',
] as const;
export type BreakingCode = (typeof BREAKING_CODES)[number];

export interface BreakingChange {
  code: BreakingCode;
  /** Where: a parameter name, `body`, or a schema path below them. */
  at: string;
}

export interface OperationChange {
  name: string;
  /** Top-level fields of the definition that differ. */
  fields: string[];
  breaking: BreakingChange[];
}

export interface EnvironmentChange {
  name: string;
  fields: string[];
}

export interface CollectionDiff {
  operations: { added: string[]; removed: string[]; changed: OperationChange[]; unchanged: number };
  environments: { added: string[]; removed: string[]; changed: EnvironmentChange[]; unchanged: number };
  /** Every breaking change, flattened, with the operation or environment it belongs to. */
  breaking: (BreakingChange & { operation?: string; environment?: string })[];
}

const OPERATION_FIELDS = [
  'title',
  'description',
  'tags',
  'method',
  'path',
  'parameters',
  'body',
  'risk',
  'headers',
  'query',
  'pagination',
  'response',
  'timeoutMs',
] as const satisfies readonly (keyof RestOperation)[];
const ENVIRONMENT_FIELDS = [
  'baseUrl',
  'variables',
  'credentialQuery',
  'active',
  'ownCredential',
] as const satisfies readonly (keyof SnapshotEnvironment)[];

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function types(schema: Schema): string[] | null {
  if (typeof schema.type === 'string') return [schema.type];
  if (Array.isArray(schema.type)) return schema.type.filter((type): type is string => typeof type === 'string');
  return null;
}

/** Whether `after` accepts fewer values than `before`, by the keywords a caller can trip over. */
function narrowings(before: Schema, after: Schema, at: string, out: BreakingChange[], depth = 0): void {
  if (depth > 16) return;
  const narrowed = () => out.push({ code: 'type_narrowed', at });
  const beforeTypes = types(before);
  const afterTypes = types(after);
  // `integer` is a narrowing of `number`; `number` widens `integer`.
  const allowed = (list: string[] | null, type: string) =>
    list === null || list.includes(type) || (type === 'integer' && list.includes('number'));
  if (afterTypes && (beforeTypes === null || beforeTypes.some((type) => !allowed(afterTypes, type)))) {
    narrowed();
    return;
  }
  if (Array.isArray(after.enum)) {
    const previous = Array.isArray(before.enum) ? before.enum.map(canonicalJson) : null;
    const next = new Set(after.enum.map(canonicalJson));
    if (previous === null || previous.some((value) => !next.has(value))) {
      narrowed();
      return;
    }
  }
  if (after.const !== undefined && !same(after.const, before.const)) {
    narrowed();
    return;
  }
  const tighter = (key: string, direction: 'max' | 'min') => {
    const a = before[key];
    const b = after[key];
    if (typeof b !== 'number') return false;
    if (typeof a !== 'number') return true;
    return direction === 'max' ? b < a : b > a;
  };
  if (
    tighter('maxLength', 'max') ||
    tighter('minLength', 'min') ||
    tighter('maximum', 'max') ||
    tighter('minimum', 'min') ||
    tighter('exclusiveMaximum', 'max') ||
    tighter('exclusiveMinimum', 'min') ||
    tighter('maxItems', 'max') ||
    tighter('minItems', 'min') ||
    tighter('maxProperties', 'max') ||
    tighter('minProperties', 'min') ||
    (after.pattern !== undefined && after.pattern !== before.pattern) ||
    (after.format !== undefined && after.format !== before.format) ||
    (after.multipleOf !== undefined && after.multipleOf !== before.multipleOf) ||
    (after.uniqueItems === true && before.uniqueItems !== true) ||
    (after.additionalProperties === false && before.additionalProperties !== false)
  ) {
    narrowed();
    return;
  }
  const beforeRequired = new Set(Array.isArray(before.required) ? before.required : []);
  for (const name of Array.isArray(after.required) ? after.required : []) {
    if (!beforeRequired.has(name)) out.push({ code: 'body_property_required', at: `${at}.${String(name)}` });
  }
  const beforeProperties = isSchema(before.properties) ? before.properties : {};
  const afterProperties = isSchema(after.properties) ? after.properties : {};
  for (const [name, schema] of Object.entries(afterProperties)) {
    const previous = beforeProperties[name];
    if (isSchema(schema) && isSchema(previous)) narrowings(previous, schema, `${at}.${name}`, out, depth + 1);
  }
  if (isSchema(before.items) && isSchema(after.items)) narrowings(before.items, after.items, `${at}[]`, out, depth + 1);
}

/** The breaking changes from `before` to `after` of one operation. */
export function operationBreaking(before: RestOperation, after: RestOperation): BreakingChange[] {
  const out: BreakingChange[] = [];
  if (before.method !== after.method) out.push({ code: 'method_changed', at: 'method' });
  if (before.path !== after.path) out.push({ code: 'path_changed', at: 'path' });
  const previous = new Map(before.parameters.map((parameter) => [parameter.name, parameter]));
  const next = new Map(after.parameters.map((parameter) => [parameter.name, parameter]));
  for (const [name, parameter] of next) {
    const old = previous.get(name);
    if (!old) {
      if (parameter.required) out.push({ code: 'parameter_added_required', at: name });
      continue;
    }
    if (old.in !== parameter.in) out.push({ code: 'parameter_moved', at: name });
    if (parameter.required && !old.required) out.push({ code: 'parameter_now_required', at: name });
    narrowings(old.schema, parameter.schema, name, out);
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) out.push({ code: 'parameter_removed', at: name });
  }
  if (before.body && !after.body) out.push({ code: 'body_removed', at: 'body' });
  else if (!before.body && after.body?.required) out.push({ code: 'body_added_required', at: 'body' });
  else if (before.body && after.body) {
    if (after.body.required && !before.body.required) out.push({ code: 'body_now_required', at: 'body' });
    narrowings(before.body.schema, after.body.schema, 'body', out);
  }
  return out;
}

/** The diff from `before` to `after`. */
export function diffCollections(before: CollectionSnapshot, after: CollectionSnapshot): CollectionDiff {
  const breaking: CollectionDiff['breaking'] = [];
  const beforeOps = new Map(before.operations.map((operation) => [operation.name, operation]));
  const afterOps = new Map(after.operations.map((operation) => [operation.name, operation]));
  const operations: CollectionDiff['operations'] = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const [name, operation] of afterOps) {
    const old = beforeOps.get(name);
    if (!old) {
      operations.added.push(name);
      continue;
    }
    const fields = OPERATION_FIELDS.filter((field) => !same(old[field], operation[field]));
    if (fields.length === 0) {
      operations.unchanged++;
      continue;
    }
    const changes = operationBreaking(old, operation);
    operations.changed.push({ name, fields, breaking: changes });
    for (const change of changes) breaking.push({ ...change, operation: name });
  }
  for (const name of beforeOps.keys()) {
    if (!afterOps.has(name)) {
      operations.removed.push(name);
      breaking.push({ code: 'operation_removed', at: name, operation: name });
    }
  }
  const beforeEnvs = new Map(before.environments.map((environment) => [environment.name, environment]));
  const afterEnvs = new Map(after.environments.map((environment) => [environment.name, environment]));
  const environments: CollectionDiff['environments'] = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const [name, environment] of afterEnvs) {
    const old = beforeEnvs.get(name);
    if (!old) {
      environments.added.push(name);
      continue;
    }
    const fields = ENVIRONMENT_FIELDS.filter((field) => !same(old[field], environment[field]));
    if (fields.length === 0) environments.unchanged++;
    else environments.changed.push({ name, fields });
  }
  for (const name of beforeEnvs.keys()) {
    if (!afterEnvs.has(name)) {
      environments.removed.push(name);
      breaking.push({ code: 'environment_removed', at: name, environment: name });
    }
  }
  for (const list of [operations.added, operations.removed, environments.added, environments.removed]) list.sort();
  operations.changed.sort((a, b) => (a.name < b.name ? -1 : 1));
  environments.changed.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { operations, environments, breaking };
}
