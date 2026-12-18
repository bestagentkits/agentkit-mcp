import type { ParameterConstraint } from './sharing-model.js';

/**
 * Parameter constraints of a share (ADR 0039) against the operation they narrow. A constraint names
 * a top-level argument of the operation's tool, or `body.<field>` for a top-level field of an
 * object body, and each keyword must fit the argument's declared type: a bound that JSON Schema
 * would skip for the value's type (`maximum` on a string, `pattern` on a number) would look
 * configured and never apply. The schema a call is checked against also states the type each
 * keyword needs, so a value of another type is refused rather than let through.
 */

type JsonSchema = Record<string, unknown>;

const STRING_KEYWORDS = ['pattern', 'minLength', 'maxLength'] as const;
const NUMBER_KEYWORDS = ['minimum', 'maximum'] as const;

const isObject = (value: unknown): value is JsonSchema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The schema of the argument a constraint names, or null when the operation has no such argument. */
export function constraintTarget(inputSchema: JsonSchema, name: string): JsonSchema | null {
  const properties = isObject(inputSchema.properties) ? inputSchema.properties : {};
  const dot = name.indexOf('.');
  if (dot < 0) {
    const own = properties[name];
    return Object.hasOwn(properties, name) && isObject(own) ? own : null;
  }
  if (name.slice(0, dot) !== 'body') return null;
  const field = name.slice(dot + 1);
  const body = properties.body;
  if (!Object.hasOwn(properties, 'body') || !isObject(body) || !isObject(body.properties)) return null;
  const target = body.properties[field];
  return Object.hasOwn(body.properties, field) && isObject(target) ? target : null;
}

/** The JSON types a schema declares, or null when it declares none. */
function declaredTypes(schema: JsonSchema): Set<string> | null {
  const { type } = schema;
  if (typeof type === 'string') return new Set([type]);
  if (Array.isArray(type) && type.every((entry) => typeof entry === 'string')) return new Set(type as string[]);
  return null;
}

const isArrayTarget = (schema: JsonSchema | null) => schema !== null && (declaredTypes(schema)?.has('array') ?? false);

/** The type a constraint's keywords need of the value (or of each item, for an array argument). */
function keywordType(constraint: ParameterConstraint): 'string' | 'number' | null {
  if (STRING_KEYWORDS.some((keyword) => constraint[keyword] !== undefined)) return 'string';
  if (NUMBER_KEYWORDS.some((keyword) => constraint[keyword] !== undefined)) return 'number';
  return null;
}

function fits(value: unknown, types: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return types.has('string');
  if (typeof value === 'boolean') return types.has('boolean');
  if (typeof value === 'number') return types.has('number') || (types.has('integer') && Number.isInteger(value));
  return false;
}

/**
 * Why a constraint can never apply to the operation's argument, or null when it can. The message
 * names the constraint's argument and keywords, never a submitted value.
 */
export function constraintProblem(
  inputSchema: JsonSchema,
  name: string,
  constraint: ParameterConstraint,
): string | null {
  const target = constraintTarget(inputSchema, name);
  if (!target) {
    return name.includes('.')
      ? `"${name}" names no argument the operation takes; only body.<field>, a top-level field of an object body, may be named with a dot`
      : `"${name}" is not an argument of the operation`;
  }
  const array = isArrayTarget(target);
  if (constraint.maxItems !== undefined && !array)
    return `maxItems applies only to an array argument; "${name}" is not one`;
  const item = array ? (isObject(target.items) ? target.items : {}) : target;
  const types = declaredTypes(item);
  if (
    STRING_KEYWORDS.some((k) => constraint[k] !== undefined) &&
    NUMBER_KEYWORDS.some((k) => constraint[k] !== undefined)
  ) {
    return `"${name}" mixes string keywords (pattern, minLength, maxLength) with number bounds (minimum, maximum)`;
  }
  const needs = keywordType(constraint);
  if (types && needs === 'string' && !types.has('string')) {
    return `pattern, minLength and maxLength apply to strings; "${name}" is declared ${[...types].join(' or ')}`;
  }
  if (types && needs === 'number' && !types.has('number') && !types.has('integer')) {
    return `minimum and maximum apply to numbers; "${name}" is declared ${[...types].join(' or ')}`;
  }
  if (types && constraint.enum?.some((value) => !fits(value, types))) {
    return `every enum value of "${name}" must be of its declared type (${[...types].join(' or ')})`;
  }
  return null;
}

/**
 * The JSON schema the arguments of one call must match under its operation's parameter
 * constraints. A constraint on an array argument applies to each of its items, and `maxItems` to the
 * array itself; `body.<field>` constrains that field of the body; each keyword also requires the
 * type it bounds. An argument (or body field) the call does not send is not constrained.
 */
export function constraintSchema(
  constraints: Record<string, ParameterConstraint>,
  inputSchema: JsonSchema,
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const nested: Record<string, Record<string, JsonSchema>> = {};
  for (const [name, constraint] of Object.entries(constraints)) {
    const { maxItems, ...scalar } = constraint;
    const needs = keywordType(constraint);
    const item: JsonSchema = { ...scalar, ...(needs ? { type: needs } : {}) };
    const schema = isArrayTarget(constraintTarget(inputSchema, name))
      ? { type: 'array', items: item, ...(maxItems === undefined ? {} : { maxItems }) }
      : item;
    const dot = name.indexOf('.');
    if (dot < 0) {
      properties[name] = schema;
    } else {
      const parent = name.slice(0, dot);
      nested[parent] = { ...(nested[parent] ?? {}), [name.slice(dot + 1)]: schema };
    }
  }
  for (const [parent, fields] of Object.entries(nested)) {
    properties[parent] = { ...(properties[parent] ?? {}), properties: fields };
  }
  return { type: 'object', properties };
}
