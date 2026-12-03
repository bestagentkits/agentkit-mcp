import { dereference, type Schema, type SchemaDraft, validate } from '@cfworker/json-schema';

/**
 * Bounded validation of `mcp_call_tool` arguments against an upstream tool's catalogued
 * `inputSchema`. The schema comes from an upstream server, so it is treated as hostile input:
 *
 * - Only local references (`$ref` / `$recursiveRef` starting with `#`) are accepted. Nothing is ever
 *   fetched; a remote reference refuses the schema instead of silently skipping the subschema.
 * - Schema size, nesting depth, node count, enum length and regex length are capped before any
 *   compilation, and patterns with nested unbounded quantifiers (the classic catastrophic
 *   backtracking shape) are refused.
 * - The time bound is a work budget: every reference resolution is counted and validation stops past
 *   `maxRefResolutions`. Wall clocks do not advance during synchronous code on Workers, so a step
 *   budget is the bound that holds in every runtime. Without references the work is linear in the
 *   (capped) schema and argument sizes; references are the only way to amplify it.
 *
 * A schema outside these bounds is refused (`schema_unsupported`) and the call fails closed: the
 * gateway never forwards arguments it could not check. Dialect follows `$schema` (2020-12 when
 * absent, as MCP specifies); draft-04, draft-07, 2019-09 and 2020-12 are supported.
 */
export interface SchemaLimits {
  /** Serialized schema size in UTF-8 bytes. */
  maxSchemaBytes: number;
  /** JSON nesting depth of the schema document. */
  maxSchemaDepth: number;
  /** Total JSON values (objects, arrays and scalars) in the schema document. */
  maxSchemaNodes: number;
  /** Entries in any single `enum`. */
  maxEnumValues: number;
  /** Characters in any `pattern` or `patternProperties` key. */
  maxPatternLength: number;
  /** Reference resolutions during one validation (the work budget). */
  maxRefResolutions: number;
  /** JSON nesting depth of the arguments. */
  maxArgumentDepth: number;
  /** Total JSON values in the arguments. */
  maxArgumentNodes: number;
}

export const SCHEMA_LIMITS: Readonly<SchemaLimits> = Object.freeze({
  maxSchemaBytes: 256 * 1024,
  maxSchemaDepth: 64,
  maxSchemaNodes: 10_000,
  maxEnumValues: 1_000,
  maxPatternLength: 512,
  maxRefResolutions: 10_000,
  maxArgumentDepth: 64,
  maxArgumentNodes: 20_000,
});

export type SchemaRefusal =
  | 'too_large'
  | 'too_deep'
  | 'too_complex'
  | 'remote_ref'
  | 'unresolved_ref'
  | 'unsupported_dialect'
  | 'unsupported_keyword'
  | 'unsafe_pattern'
  | 'invalid_schema';

export type ArgumentCheck =
  | { ok: true }
  /** The arguments do not match the schema. `path` is a JSON Pointer into the arguments ('' is the root). */
  | { ok: false; code: 'invalid_arguments'; path: string; keyword: string; message: string }
  /** The schema cannot be checked within the bounds, so the call is refused. */
  | { ok: false; code: 'schema_unsupported'; reason: SchemaRefusal; message: string };

const MAX_MESSAGE_CHARS = 300;

const DIALECTS: Record<string, SchemaDraft> = {
  'json-schema.org/draft/2020-12/schema': '2020-12',
  'json-schema.org/draft/2019-09/schema': '2019-09',
  'json-schema.org/draft-07/schema': '7',
  'json-schema.org/draft-04/schema': '4',
};

/** Keywords whose value is one subschema, an array of subschemas, or a map of subschemas. */
const SUBSCHEMA = new Set([
  'items',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);
const SUBSCHEMA_ARRAY = new Set(['prefixItems', 'items', 'allOf', 'anyOf', 'oneOf']);
const SUBSCHEMA_MAP = new Set(['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']);
/** Reference keywords whose semantics the validator does not implement; accepting them would under-validate. */
const UNSUPPORTED_KEYWORDS = new Set(['$dynamicRef', '$dynamicAnchor']);

class SchemaRefused extends Error {
  constructor(
    readonly reason: SchemaRefusal,
    message: string,
  ) {
    super(message);
  }
}

class ArgumentsTooLarge extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Iteratively measure a JSON value's depth and node count, throwing `onExceed` past either cap. */
function measure(value: unknown, maxDepth: number, maxNodes: number, onExceed: (what: 'depth' | 'nodes') => Error) {
  const stack: Array<[unknown, number]> = [[value, 1]];
  let nodes = 0;
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    nodes += 1;
    if (nodes > maxNodes) throw onExceed('nodes');
    if (depth > maxDepth) throw onExceed('depth');
    if (Array.isArray(current)) {
      for (const item of current) stack.push([item, depth + 1]);
    } else if (isObject(current)) {
      for (const item of Object.values(current)) stack.push([item, depth + 1]);
    }
  }
}

/** Length of the unbounded quantifier (`*`, `+`, `{n,}`) starting at `i`, or 0 when there is none. */
function unboundedQuantifierAt(pattern: string, i: number): number {
  const char = pattern[i];
  if (char === '*' || char === '+') return 1;
  if (char !== '{') return 0;
  const match = /^\{\d+,\}/.exec(pattern.slice(i, i + 16));
  return match ? match[0].length : 0;
}

/**
 * Whether a pattern applies an unbounded quantifier to a group that itself contains one, such as
 * `(a+)+` or `(\w*\s?)*` (bounded counts like `(\d{1,3}\.){3}` are fine). A heuristic: it does not
 * catch every super-linear regex (overlapping alternations, for example), and the runtime's CPU
 * limit remains the backstop.
 */
export function hasNestedQuantifier(pattern: string): boolean {
  const groups: boolean[] = [];
  let quantifiedInside = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '[') {
      // Skip a character class; `]` right after `[` or `[^` is literal.
      i += pattern[i + 1] === '^' ? 2 : 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      continue;
    }
    if (char === '(') {
      groups.push(quantifiedInside);
      quantifiedInside = false;
      continue;
    }
    if (char === ')') {
      const inner: boolean = quantifiedInside;
      quantifiedInside = (groups.pop() ?? false) || inner;
      if (inner && unboundedQuantifierAt(pattern, i + 1) > 0) return true;
      continue;
    }
    if (unboundedQuantifierAt(pattern, i) > 0) quantifiedInside = true;
  }
  return false;
}

function checkPattern(pattern: unknown, limits: SchemaLimits): void {
  if (typeof pattern !== 'string') throw new SchemaRefused('invalid_schema', 'A pattern is not a string');
  if (pattern.length > limits.maxPatternLength) {
    throw new SchemaRefused('unsafe_pattern', `A pattern is longer than ${limits.maxPatternLength} characters`);
  }
  try {
    new RegExp(pattern, 'u');
  } catch {
    throw new SchemaRefused('invalid_schema', 'A pattern is not a valid regular expression');
  }
  if (hasNestedQuantifier(pattern)) {
    throw new SchemaRefused('unsafe_pattern', 'A pattern nests unbounded quantifiers');
  }
}

function checkReference(keyword: string, value: unknown): void {
  if (typeof value !== 'string') throw new SchemaRefused('invalid_schema', `${keyword} is not a string`);
  if (!value.startsWith('#')) {
    throw new SchemaRefused('remote_ref', `${keyword} points outside the schema; only local references are supported`);
  }
}

/** Walk the schema's keywords (depth is already capped) and refuse anything outside the bounds. */
function inspectSchema(schema: unknown, limits: SchemaLimits): void {
  if (typeof schema === 'boolean') return;
  if (!isObject(schema)) throw new SchemaRefused('invalid_schema', 'A subschema is not an object or boolean');
  for (const [keyword, value] of Object.entries(schema)) {
    if (UNSUPPORTED_KEYWORDS.has(keyword)) {
      throw new SchemaRefused('unsupported_keyword', `${keyword} is not supported`);
    }
    if (keyword === '$ref' || keyword === '$recursiveRef') checkReference(keyword, value);
    else if (keyword === 'pattern') checkPattern(value, limits);
    else if (keyword === 'enum') {
      if (!Array.isArray(value)) throw new SchemaRefused('invalid_schema', 'enum is not an array');
      if (value.length > limits.maxEnumValues) {
        throw new SchemaRefused('too_large', `An enum has more than ${limits.maxEnumValues} values`);
      }
    }
    if (SUBSCHEMA_ARRAY.has(keyword) && Array.isArray(value)) {
      for (const item of value) inspectSchema(item, limits);
    } else if (SUBSCHEMA.has(keyword)) {
      inspectSchema(value, limits);
    } else if (SUBSCHEMA_MAP.has(keyword)) {
      if (!isObject(value)) throw new SchemaRefused('invalid_schema', `${keyword} is not an object`);
      for (const [name, item] of Object.entries(value)) {
        if (keyword === 'patternProperties') checkPattern(name, limits);
        inspectSchema(item, limits);
      }
    } else if (keyword === 'dependencies' && isObject(value)) {
      // Draft-07 `dependencies` mixes subschemas and property-name arrays.
      for (const item of Object.values(value)) if (!Array.isArray(item)) inspectSchema(item, limits);
    }
  }
}

function dialectOf(schema: Record<string, unknown>): SchemaDraft {
  const declared = schema.$schema;
  if (declared === undefined) return '2020-12';
  if (typeof declared === 'string') {
    const key = declared.replace(/^https?:\/\//, '').replace(/#$/, '');
    const draft = DIALECTS[key];
    if (draft) return draft;
  }
  throw new SchemaRefused('unsupported_dialect', 'The schema declares an unsupported $schema dialect');
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}...` : text;
}

/** `#/a/b%20c` (the validator's URI-fragment pointer) to the plain JSON Pointer `/a/b c`. */
function pointerFromLocation(location: string): string {
  const fragment = location.startsWith('#') ? location.slice(1) : location;
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** Check `args` against `inputSchema` within `limits`. Never throws and never fetches. */
export function validateArguments(
  inputSchema: unknown,
  args: Record<string, unknown>,
  limits: SchemaLimits = SCHEMA_LIMITS,
): ArgumentCheck {
  let draft: SchemaDraft;
  let schema: Schema;
  try {
    if (!isObject(inputSchema)) throw new SchemaRefused('invalid_schema', 'The input schema is not an object');
    const bytes = new TextEncoder().encode(JSON.stringify(inputSchema)).byteLength;
    if (bytes > limits.maxSchemaBytes) {
      throw new SchemaRefused('too_large', `The input schema is larger than ${limits.maxSchemaBytes} bytes`);
    }
    measure(inputSchema, limits.maxSchemaDepth, limits.maxSchemaNodes, (what) =>
      what === 'depth'
        ? new SchemaRefused('too_deep', `The input schema nests deeper than ${limits.maxSchemaDepth} levels`)
        : new SchemaRefused('too_large', `The input schema has more than ${limits.maxSchemaNodes} nodes`),
    );
    draft = dialectOf(inputSchema);
    inspectSchema(inputSchema, limits);
    // The validator annotates the schema in place, so work on a private copy of the catalog value.
    schema = structuredClone(inputSchema) as Schema;
  } catch (error) {
    return refusal(error);
  }

  try {
    measure(args, limits.maxArgumentDepth, limits.maxArgumentNodes, () => new ArgumentsTooLarge());
  } catch {
    return {
      ok: false,
      code: 'invalid_arguments',
      path: '',
      keyword: 'size',
      message: `The arguments exceed ${limits.maxArgumentNodes} values or ${limits.maxArgumentDepth} levels of nesting`,
    };
  }

  try {
    const lookup = dereference(schema);
    let resolutions = 0;
    // Every $ref / $recursiveRef resolution reads the lookup, so counting reads bounds the work.
    const budgeted = new Proxy(lookup, {
      get(target, key, receiver) {
        resolutions += 1;
        if (resolutions > limits.maxRefResolutions) {
          throw new SchemaRefused('too_complex', 'The input schema needs too much work to check');
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const result = validate(args, schema, draft, budgeted, true);
    if (result.valid) return { ok: true };
    // Report the deepest failing location; the validator lists enclosing failures first.
    let failing = result.errors[0];
    let deepest = -1;
    for (const unit of result.errors) {
      const depth = unit.instanceLocation.split('/').length;
      if (depth >= deepest) {
        deepest = depth;
        failing = unit;
      }
    }
    return {
      ok: false,
      code: 'invalid_arguments',
      path: failing ? pointerFromLocation(failing.instanceLocation) : '',
      keyword: failing?.keyword ?? 'schema',
      message: truncate(failing?.error ?? 'The arguments do not match the input schema'),
    };
  } catch (error) {
    return refusal(error);
  }
}

function refusal(error: unknown): ArgumentCheck {
  if (error instanceof SchemaRefused) {
    return { ok: false, code: 'schema_unsupported', reason: error.reason, message: error.message };
  }
  // Deep recursion through references (a cycle that never consumes the instance) overflows the stack.
  if (error instanceof RangeError) {
    return {
      ok: false,
      code: 'schema_unsupported',
      reason: 'too_complex',
      message: 'The input schema recurses without bound',
    };
  }
  // The validator's own messages can list every schema URI, so they are never surfaced.
  const unresolved = error instanceof Error && error.message.startsWith('Unresolved $ref');
  return {
    ok: false,
    code: 'schema_unsupported',
    reason: unresolved ? 'unresolved_ref' : 'invalid_schema',
    message: unresolved ? 'The input schema has a reference that does not resolve' : 'The input schema is not valid',
  };
}
