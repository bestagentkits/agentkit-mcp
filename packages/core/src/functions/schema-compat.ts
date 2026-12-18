import { canonicalJson } from '../policy/canonical-json.js';

/**
 * Input and output schemas of reusable functions (ADR 0043) and the compatibility check between two
 * versions. A function schema is a JSON Schema in a small, decidable subset, so whether one version
 * accepts everything another accepted can be answered exactly enough to refuse a breaking edit:
 *
 * - keywords: `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`,
 *   `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `pattern`,
 *   `minItems`, `maxItems`, and the annotations `title`, `description`, `default`, `examples`,
 *   `format` and `$schema`. No references, combinators or conditionals.
 * - the root is `{"type": "object", ...}`, as an MCP tool's input and output schemas are.
 *
 * `breaksBetween(narrow, wide)` lists why some value valid under `narrow` may be invalid under `wide`.
 * The check is conservative: when it cannot prove a value stays valid it reports a break, never the
 * other way round. A new version is compatible when every input the previous one accepted is still
 * accepted (`breaksBetween(oldInput, newInput)` is empty) and every output it can return was a valid
 * output before (`breaksBetween(newOutput, oldOutput)` is empty).
 */

export const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const;
type SchemaType = (typeof SCHEMA_TYPES)[number];

const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', 'format', '$schema']);
const NUMBER_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
]);
const KEYWORDS = new Set([
  ...ANNOTATIONS,
  ...NUMBER_KEYWORDS,
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'pattern',
]);

export const SCHEMA_SUBSET_LIMITS = Object.freeze({
  maxDepth: 10,
  maxNodes: 2000,
  maxEnumValues: 64,
  maxPatternLength: 256,
  maxProperties: 64,
});

type Schema = Record<string, unknown>;

const isObject = (value: unknown): value is Schema =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Why `schema` is not a function schema, as a message naming a JSON path (never a value), or null
 * when it is one. `where` names the schema (`inputSchema`).
 */
export function subsetRefusal(schema: unknown, where: string): string | null {
  if (!isObject(schema) || schema.type !== 'object') return `${where}: the root must be {"type": "object", ...}`;
  let nodes = 0;
  const walk = (node: unknown, path: string, depth: number): string | null => {
    nodes += 1;
    if (nodes > SCHEMA_SUBSET_LIMITS.maxNodes) return `${where}: more than ${SCHEMA_SUBSET_LIMITS.maxNodes} schemas`;
    if (depth > SCHEMA_SUBSET_LIMITS.maxDepth) return `${path}: nested deeper than ${SCHEMA_SUBSET_LIMITS.maxDepth}`;
    if (typeof node === 'boolean') return null;
    if (!isObject(node)) return `${path}: a schema must be an object or a boolean`;
    for (const [key, value] of Object.entries(node)) {
      const at = `${path}.${key}`;
      if (!KEYWORDS.has(key)) return `${at}: keyword not supported in function schemas`;
      if (NUMBER_KEYWORDS.has(key) && (typeof value !== 'number' || !Number.isFinite(value))) {
        return `${at}: must be a number`;
      }
      if (key === 'type') {
        const types = Array.isArray(value) ? value : [value];
        if (types.length === 0 || types.some((type) => !(SCHEMA_TYPES as readonly unknown[]).includes(type))) {
          return `${at}: must name JSON Schema types`;
        }
      }
      if (key === 'pattern' && (typeof value !== 'string' || value.length > SCHEMA_SUBSET_LIMITS.maxPatternLength)) {
        return `${at}: must be a pattern of at most ${SCHEMA_SUBSET_LIMITS.maxPatternLength} characters`;
      }
      if (key === 'enum' && (!Array.isArray(value) || value.length > SCHEMA_SUBSET_LIMITS.maxEnumValues)) {
        return `${at}: must be a list of at most ${SCHEMA_SUBSET_LIMITS.maxEnumValues} values`;
      }
      if (key === 'required' && (!Array.isArray(value) || value.some((name) => typeof name !== 'string'))) {
        return `${at}: must be a list of property names`;
      }
      if (key === 'properties') {
        if (!isObject(value)) return `${at}: must be an object of schemas`;
        const names = Object.keys(value);
        if (names.length > SCHEMA_SUBSET_LIMITS.maxProperties) {
          return `${at}: more than ${SCHEMA_SUBSET_LIMITS.maxProperties} properties`;
        }
        for (const name of names) {
          const found = walk(value[name], `${at}.${name}`, depth + 1);
          if (found) return found;
        }
      }
      if (key === 'additionalProperties' || key === 'items') {
        const found = walk(value, at, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(schema, where, 0);
}

export const BREAK_CODES = [
  'type_not_covered',
  'value_not_covered',
  'bound_not_covered',
  'pattern_not_covered',
  'property_required',
  'property_not_allowed',
] as const;
export type BreakCode = (typeof BREAK_CODES)[number];

/** One reason a value valid under the narrow schema may be invalid under the wide one. */
export interface SchemaBreak {
  /** JSON path into the value (`$` is the root, `.*` any other property, `[]` any array item). */
  path: string;
  code: BreakCode;
}

const NOTHING = Symbol('nothing');
type Node = Schema | typeof NOTHING;

/** A schema position as a node: `true` or absent allows anything, `false` nothing. */
function node(value: unknown): Node {
  if (value === false) return NOTHING;
  return isObject(value) ? value : {};
}

/** The types a schema allows, or null for every type. `integer` is listed under `number` too. */
function typesOf(schema: Schema): Set<SchemaType> | null {
  if (schema.const !== undefined) return new Set([valueType(schema.const)]);
  if (Array.isArray(schema.enum)) return new Set(schema.enum.map(valueType));
  if (schema.type === undefined) return null;
  return new Set((Array.isArray(schema.type) ? schema.type : [schema.type]) as SchemaType[]);
}

function valueType(value: unknown): SchemaType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value as SchemaType;
}

function typeCovered(type: SchemaType, wide: Set<SchemaType> | null): boolean {
  if (wide === null) return true;
  return wide.has(type) || (type === 'integer' && wide.has('number'));
}

/** Whether `types` (null: any) may produce a value of `type`. */
const mayBe = (types: Set<SchemaType> | null, type: SchemaType) =>
  types === null || types.has(type) || (type === 'number' && types.has('integer'));

/** The listed values a schema allows, or null when it lists none. */
function valuesOf(schema: Schema): unknown[] | null {
  if (schema.const !== undefined) return [schema.const];
  return Array.isArray(schema.enum) ? schema.enum : null;
}

interface Bound {
  value: number;
  exclusive: boolean;
}

function lowerBound(schema: Schema): Bound | null {
  const min = typeof schema.minimum === 'number' ? schema.minimum : null;
  const exclusive = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : null;
  if (exclusive !== null && (min === null || exclusive >= min)) return { value: exclusive, exclusive: true };
  return min === null ? null : { value: min, exclusive: false };
}

function upperBound(schema: Schema): Bound | null {
  const max = typeof schema.maximum === 'number' ? schema.maximum : null;
  const exclusive = typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : null;
  if (exclusive !== null && (max === null || exclusive <= max)) return { value: exclusive, exclusive: true };
  return max === null ? null : { value: max, exclusive: false };
}

/** Whether the narrow bound is at least as tight as the wide one (`sign` 1 for lower, -1 for upper). */
function boundCovered(narrow: Bound | null, wide: Bound | null, sign: 1 | -1): boolean {
  if (wide === null) return true;
  if (narrow === null) return false;
  const delta = (narrow.value - wide.value) * sign;
  if (delta > 0) return true;
  return delta === 0 && (!wide.exclusive || narrow.exclusive);
}

/** A whole-number keyword where the narrow side must be at least (`atLeast`) or at most the wide one. */
function countCovered(narrow: unknown, wide: unknown, atLeast: boolean): boolean {
  if (typeof wide !== 'number') return true;
  if (typeof narrow !== 'number') return atLeast ? wide <= 0 : false;
  return atLeast ? narrow >= wide : narrow <= wide;
}

/** Whether one listed value satisfies the wide schema's type, value list and bounds. */
function valueFits(value: unknown, wide: Schema): boolean {
  if (!typeCovered(valueType(value), typesOf(wide))) return false;
  const listed = valuesOf(wide);
  if (listed && !listed.some((candidate) => canonicalJson(candidate) === canonicalJson(value))) return false;
  if (typeof value === 'number') {
    const low = lowerBound(wide);
    const high = upperBound(wide);
    if (low && !(value > low.value || (value === low.value && !low.exclusive))) return false;
    return !high || value < high.value || (value === high.value && !high.exclusive);
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof wide.minLength === 'number' && length < wide.minLength) return false;
    if (typeof wide.maxLength === 'number' && length > wide.maxLength) return false;
    // A pattern is not evaluated here: only an identical pattern on the narrow side covers it.
    return wide.pattern === undefined;
  }
  // Listed objects and arrays are covered only by a wide schema without structural constraints.
  if (value !== null && typeof value === 'object') {
    return (
      wide.properties === undefined &&
      wide.required === undefined &&
      wide.additionalProperties === undefined &&
      wide.items === undefined &&
      wide.minItems === undefined &&
      wide.maxItems === undefined
    );
  }
  return true;
}

const join = (path: string, name: string) =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? `${path}.${name}` : `${path}["${name}"]`;

/**
 * Why a value valid under `narrow` may be invalid under `wide` (empty when every such value is valid
 * under `wide`, as far as the subset can tell). Both are function schemas or positions in them.
 */
export function breaksBetween(narrowSchema: unknown, wideSchema: unknown, path = '$'): SchemaBreak[] {
  const narrow = node(narrowSchema);
  const wide = node(wideSchema);
  if (narrow === NOTHING) return [];
  if (wide === NOTHING) return [{ path, code: 'property_not_allowed' }];
  // A wide schema with annotations only accepts every value. This also ends the recursion: every
  // deeper call moves into a strictly smaller part of the wide schema, or reaches this case.
  if (Object.keys(wide).every((key) => ANNOTATIONS.has(key))) return [];
  const out: SchemaBreak[] = [];
  const narrowTypes = typesOf(narrow);
  const wideTypes = typesOf(wide);
  const listed = valuesOf(narrow);
  if (listed) {
    if (!listed.every((value) => valueFits(value, wide))) out.push({ path, code: 'value_not_covered' });
    return out;
  }
  if (narrowTypes === null ? wideTypes !== null : [...narrowTypes].some((type) => !typeCovered(type, wideTypes))) {
    out.push({ path, code: 'type_not_covered' });
  }
  if (valuesOf(wide)) out.push({ path, code: 'value_not_covered' });
  if (mayBe(narrowTypes, 'number')) {
    if (
      !boundCovered(lowerBound(narrow), lowerBound(wide), 1) ||
      !boundCovered(upperBound(narrow), upperBound(wide), -1)
    ) {
      out.push({ path, code: 'bound_not_covered' });
    }
  }
  if (mayBe(narrowTypes, 'string')) {
    if (
      !countCovered(narrow.minLength, wide.minLength, true) ||
      !countCovered(narrow.maxLength, wide.maxLength, false)
    ) {
      out.push({ path, code: 'bound_not_covered' });
    }
    if (wide.pattern !== undefined && narrow.pattern !== wide.pattern) out.push({ path, code: 'pattern_not_covered' });
  }
  if (mayBe(narrowTypes, 'array')) {
    if (!countCovered(narrow.minItems, wide.minItems, true) || !countCovered(narrow.maxItems, wide.maxItems, false)) {
      out.push({ path, code: 'bound_not_covered' });
    }
    out.push(...breaksBetween(narrow.items, wide.items, `${path}[]`));
  }
  if (mayBe(narrowTypes, 'object')) out.push(...objectBreaks(narrow, wide, path));
  return out;
}

function objectBreaks(narrow: Schema, wide: Schema, path: string): SchemaBreak[] {
  const out: SchemaBreak[] = [];
  const narrowRequired = new Set(Array.isArray(narrow.required) ? (narrow.required as string[]) : []);
  for (const name of Array.isArray(wide.required) ? (wide.required as string[]) : []) {
    if (!narrowRequired.has(name)) out.push({ path: join(path, name), code: 'property_required' });
  }
  const narrowProperties = isObject(narrow.properties) ? narrow.properties : {};
  const wideProperties = isObject(wide.properties) ? wide.properties : {};
  const names = new Set([...Object.keys(narrowProperties), ...Object.keys(wideProperties)]);
  for (const name of names) {
    const narrowAt = Object.hasOwn(narrowProperties, name) ? narrowProperties[name] : narrow.additionalProperties;
    const wideAt = Object.hasOwn(wideProperties, name) ? wideProperties[name] : wide.additionalProperties;
    out.push(...breaksBetween(narrowAt, wideAt, join(path, name)));
  }
  out.push(...breaksBetween(narrow.additionalProperties, wide.additionalProperties, `${path}.*`));
  return out;
}

/** The typed interface of one version. */
export interface FunctionSignature {
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export interface Compatibility {
  /** Inputs the earlier version accepted that the later one may refuse. */
  input: SchemaBreak[];
  /** Outputs the later version may return that the earlier one never could. */
  output: SchemaBreak[];
  breaking: boolean;
}

/** Whether `after` can replace `before` for every caller of `before`. */
export function compatibility(before: FunctionSignature, after: FunctionSignature): Compatibility {
  const input = breaksBetween(before.inputSchema, after.inputSchema);
  const output = breaksBetween(after.outputSchema, before.outputSchema);
  return { input, output, breaking: input.length > 0 || output.length > 0 };
}
