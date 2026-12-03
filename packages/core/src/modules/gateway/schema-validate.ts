import { dereference, type Schema, type SchemaDraft, validate } from '@cfworker/json-schema';
import { matchUnits, type RegexCost, RegexTooComplex, regexCost } from './regex-cost.js';

/**
 * Bounded validation of `mcp_call_tool` arguments against an upstream tool's catalogued
 * `inputSchema`. The schema comes from an upstream server, so it is treated as hostile input:
 *
 * - Only local references (`$ref` starting with `#`) are accepted. Nothing is ever fetched; a remote
 *   reference refuses the schema instead of silently skipping the subschema. `$recursiveRef`,
 *   `$recursiveAnchor`, `$dynamicRef` and `$dynamicAnchor` are refused: the validator implements
 *   them only partly (and applies `$recursiveRef` in every dialect), so accepting them would either
 *   under-validate or bypass the work budget.
 * - Schema size, nesting depth, node count, enum length and regex length are capped before any
 *   compilation, and patterns with nested unbounded quantifiers (the classic catastrophic
 *   backtracking shape) are refused. These checks run on every subschema the validator can reach:
 *   the root, every subschema in a keyword position, and every `$ref` target, transitively. Objects
 *   under vendor keywords (`x-ui`, ...) are not schemas unless a `$ref` reaches them, so a tool is
 *   not refused for annotations the validator never evaluates.
 * - `format` is an annotation in 2020-12 and is never asserted: it is removed from the private copy
 *   the validator sees, so no format regex runs on caller input.
 * - A `pattern` that is valid without the Unicode (`u`) flag but not with it (for example `\_`) is
 *   not asserted (the upstream still applies it); the validator compiles patterns with `u`. Such a
 *   `patternProperties` key refuses the schema, because dropping it would change which properties
 *   `additionalProperties` covers.
 *
 * Cost bound: every validation runs under a fixed work budget (`maxWorkUnits`). Every reachable
 * schema object is instrumented so that each evaluation of it is charged `VISIT_UNITS` plus the
 * per-visit loops the validator runs over its own keyword values (branches, `properties`,
 * `required`, `enum`, ...), and the arguments are read through a proxy that charges every value
 * read, every key listing (per key and per key character) and every string a string keyword scans
 * (per character). The quadratic `uniqueItems` comparison reads the array once per pair, so it is
 * charged too. A failing evaluation's errors are copied into every enclosing result, so each
 * evaluation is also charged in proportion to its possible call depth (its chain of same-instance
 * evaluations plus the argument depth times the longest such chain); reference cycles that never
 * consume the arguments are refused, so that chain is finite. Once the budget is spent the call is refused (`too_complex`); measured on Node the
 * budget is roughly 100 ms of validation work at worst. `uniqueItems` is also pre-checked in linear
 * time with structural hashes: when no argument array has duplicates the keyword is dropped (it
 * holds everywhere); otherwise, if the reachable `uniqueItems` nodes times the sum of squared array
 * lengths exceeds `maxUniqueItemsComparisons`, the arguments are refused before validation starts.
 * Every `pattern` match and every super-linear `patternProperties` match is charged an upper bound
 * on its backtracking (see `regex-cost.ts`: polynomial in the string or key length, or exponential
 * for ambiguous repeated groups) before it runs, so `a*b` or `^a*a*b` on a long string is refused
 * instead of matched, while anchored linear patterns stay linear. That bound comes from a static
 * analysis of the pattern built never to underestimate the degree, not from the engine itself.
 * Preparing a schema is outside the budget but bounded by the schema limits: indexing is linear in
 * the schema size, and each distinct pattern is compiled and analysed once, in time linear in its
 * length, up to `maxPatternChars` in total; prepared schemas are cached. Wall clocks do not advance
 * during synchronous code on Workers, so these step and size bounds are what holds in every runtime;
 * the Worker CPU limit is the backstop.
 *
 * A schema outside these bounds is refused (`schema_unsupported`) and the call fails closed: the
 * gateway never forwards arguments it could not check. Dialect follows `$schema` (2020-12 when
 * absent or unrecognized, as MCP specifies); draft-04, draft-06 (checked as draft-07), draft-07,
 * 2019-09 and 2020-12 are supported, and draft-03 or older is refused.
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
  /**
   * Total characters of the distinct patterns one schema may contain; each is compiled and analysed
   * once when the schema is prepared, in time linear in its length.
   */
  maxPatternChars: number;
  /** Work units one validation may spend (see `VISIT_UNITS` for the scale). */
  maxWorkUnits: number;
  /** JSON nesting depth of the arguments. */
  maxArgumentDepth: number;
  /** Total JSON values in the arguments. */
  maxArgumentNodes: number;
  /** Serialized size of the arguments in UTF-8 bytes. */
  maxArgumentBytes: number;
  /**
   * Estimated pairwise `uniqueItems` comparisons when some argument array holds duplicates: the
   * reachable schema nodes asserting `uniqueItems` times the sum of every argument array's squared
   * length (the validator's own check is quadratic in the array length).
   */
  maxUniqueItemsComparisons: number;
}

export const SCHEMA_LIMITS: Readonly<SchemaLimits> = Object.freeze({
  maxSchemaBytes: 256 * 1024,
  maxSchemaDepth: 64,
  maxSchemaNodes: 10_000,
  maxEnumValues: 1_000,
  maxPatternLength: 512,
  maxPatternChars: 65_536,
  maxWorkUnits: 1_000_000,
  maxArgumentDepth: 64,
  maxArgumentNodes: 20_000,
  maxArgumentBytes: 1024 * 1024,
  maxUniqueItemsComparisons: 1_000_000,
});

/**
 * Work units charged per schema evaluation. One unit is about 100 ns of validator work on Node, and
 * the other charges are scaled to it by measured cost: one evaluation costs about as much as ten
 * proxied value reads, and listing an object's keys through the proxy about nine reads per key.
 */
export const VISIT_UNITS = 10;
/** Charged per entry of a branch list (`anyOf`, `allOf`, `oneOf`, `prefixItems`, tuple `items`) on each visit. */
const BRANCH_UNITS = 3;
/** Charged per entry of other per-visit loops (`properties`, `required`, `enum`, `type`, ...) on each visit. */
const ENTRY_UNITS = 1;
/** Charged per argument value the validator reads. */
const READ_UNITS = 1;
/** Charged per key each time the validator lists an object's keys. */
const KEY_UNITS = 9;
/**
 * A failing evaluation's errors are copied into every enclosing evaluation's result, so each
 * evaluation is also charged its units times its possible call depth over this divisor (one error
 * copy costs about a sixth of a unit, and a plain evaluation is `VISIT_UNITS`).
 */
const COPY_DEPTH_DIVISOR = 64;
/** Characters of a string (value, key, or `const`/`enum` text) charged as one unit. */
const CHARS_PER_UNIT = 64;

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

/** Keywords whose value is one subschema (or, for `items`, possibly an array of subschemas). */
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
const SUBSCHEMA_ARRAY = new Set(['prefixItems', 'allOf', 'anyOf', 'oneOf']);
const SUBSCHEMA_MAP = new Set(['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']);
/**
 * Reference keywords the validator implements only partly: accepting them would under-validate, and
 * `$recursiveRef` would resolve without passing through the reference index.
 */
const UNSUPPORTED_KEYWORDS = new Set(['$dynamicRef', '$dynamicAnchor', '$recursiveRef', '$recursiveAnchor']);
/** Keyword maps whose entries the validator walks on every visit (in addition to branch lists). */
const PER_VISIT_MAPS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependentRequired',
  'dependencies',
]);
/** Keywords whose subschemas the validator evaluates against the same instance. */
const SAME_INSTANCE = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependencies',
]);
/** Keywords that make a visit scan the instance when it is a string. */
const STRING_KEYWORDS = ['minLength', 'maxLength', 'pattern'];
/** A UTF-16 surrogate without its pair; the validator cannot encode such a key as a JSON Pointer. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class SchemaRefused extends Error {
  constructor(
    readonly reason: SchemaRefusal,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Iteratively measure a JSON value's depth and node count, throwing `onExceed` past either cap. */
function measure(
  value: unknown,
  maxDepth: number,
  maxNodes: number,
  onExceed: (what: 'depth' | 'nodes') => Error,
): number {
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
  return nodes;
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
 * `(a+)+` or `(?:-[a-z]+)*` (bounded counts like `(\d{1,3}\.){3}` are not). Such a pattern is refused
 * only when `regex-cost.ts` cannot prove its repetitions unambiguous: a slug pattern like
 * `^[a-z]+(?:-[a-z]+)*$` is linear and accepted, `(a+)+` is refused. Other super-linear patterns
 * are charged their estimated backtracking by the work budget.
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

function compiles(pattern: string, flags: string): boolean {
  try {
    new RegExp(pattern, flags);
    return true;
  } catch {
    return false;
  }
}

/** Regex analyses for one schema compilation: each distinct pattern once, under a total size cap. */
interface PatternAnalyses {
  /** Cost of each distinct pattern, or `null` when it compiles only without the `u` flag. */
  costs: Map<string, RegexCost | null>;
  /** Characters of the distinct patterns analysed so far. */
  chars: number;
}

/**
 * Check one regex the validator would compile and analyse its backtracking cost. Returns `false`
 * when the pattern is valid only without the `u` flag the validator uses, so it cannot be asserted
 * as written.
 */
function checkPattern(pattern: unknown, limits: SchemaLimits, analyses: PatternAnalyses): boolean {
  if (typeof pattern !== 'string') throw new SchemaRefused('invalid_schema', 'A pattern is not a string');
  if (pattern.length > limits.maxPatternLength) {
    throw new SchemaRefused('unsafe_pattern', `A pattern is longer than ${limits.maxPatternLength} characters`);
  }
  const known = analyses.costs.get(pattern);
  if (known !== undefined) return known !== null;
  analyses.chars += pattern.length;
  if (analyses.chars > limits.maxPatternChars) {
    throw new SchemaRefused(
      'too_complex',
      `The input schema's distinct patterns are longer than ${limits.maxPatternChars} characters in total`,
    );
  }
  if (!compiles(pattern, 'u')) {
    if (compiles(pattern, '')) {
      analyses.costs.set(pattern, null);
      return false;
    }
    throw new SchemaRefused('invalid_schema', 'A pattern is not a valid regular expression');
  }
  let cost: RegexCost;
  try {
    cost = regexCost(pattern);
  } catch (error) {
    if (error instanceof RegexTooComplex) {
      throw new SchemaRefused('unsafe_pattern', `${error.message}; such a pattern cannot be checked in bounded time`);
    }
    throw error;
  }
  // A nested repetition the analysis cannot prove unambiguous backtracks exponentially on short input.
  if (cost.exponent === Number.POSITIVE_INFINITY && hasNestedQuantifier(pattern)) {
    throw new SchemaRefused('unsafe_pattern', 'A pattern nests unbounded quantifiers ambiguously');
  }
  analyses.costs.set(pattern, cost);
  return true;
}

function checkReference(keyword: string, value: unknown): void {
  if (typeof value !== 'string') throw new SchemaRefused('invalid_schema', `${keyword} is not a string`);
  if (!value.startsWith('#')) {
    throw new SchemaRefused('remote_ref', `${keyword} points outside the schema; only local references are supported`);
  }
}

function checkSubschema(value: unknown): void {
  if (typeof value !== 'boolean' && !isObject(value)) {
    throw new SchemaRefused('invalid_schema', 'A subschema is not an object or boolean');
  }
}

/**
 * Check one schema object reachable by the validator and adapt the private copy in place: drop
 * `format` (an annotation), drop a `pattern` that needs non-Unicode regex syntax, and drop
 * `uniqueItems` when `stripUniqueItems` (the caller proved every argument array unique). Children
 * are shape-checked here and inspected as their own reachable entries, so this never recurses.
 * Returns whether the node asserts `uniqueItems`.
 */
function checkNode(
  node: Record<string, unknown>,
  limits: SchemaLimits,
  stripUniqueItems: boolean,
  analyses: PatternAnalyses,
): boolean {
  for (const [keyword, value] of Object.entries(node)) {
    if (UNSUPPORTED_KEYWORDS.has(keyword)) {
      throw new SchemaRefused('unsupported_keyword', `${keyword} is not supported`);
    }
    if (keyword === '$ref') checkReference(keyword, value);
    else if (keyword === 'pattern') {
      if (!checkPattern(value, limits, analyses)) delete node.pattern;
    } else if (keyword === 'enum') {
      if (!Array.isArray(value)) throw new SchemaRefused('invalid_schema', 'enum is not an array');
      if (value.length > limits.maxEnumValues) {
        throw new SchemaRefused('too_large', `An enum has more than ${limits.maxEnumValues} values`);
      }
    } else if (SUBSCHEMA.has(keyword)) {
      if (keyword === 'items' && Array.isArray(value)) value.forEach(checkSubschema);
      else checkSubschema(value);
    } else if (SUBSCHEMA_ARRAY.has(keyword)) {
      if (!Array.isArray(value)) throw new SchemaRefused('invalid_schema', `${keyword} is not an array`);
      value.forEach(checkSubschema);
    } else if (SUBSCHEMA_MAP.has(keyword)) {
      if (!isObject(value)) throw new SchemaRefused('invalid_schema', `${keyword} is not an object`);
      for (const [name, item] of Object.entries(value)) {
        if (keyword === 'patternProperties' && !checkPattern(name, limits, analyses)) {
          throw new SchemaRefused(
            'invalid_schema',
            'A patternProperties key is not a valid regular expression with the Unicode flag',
          );
        }
        checkSubschema(item);
      }
    } else if (keyword === 'dependencies' && isObject(value)) {
      // Draft-07 `dependencies` mixes subschemas and property-name arrays.
      for (const item of Object.values(value)) if (!Array.isArray(item)) checkSubschema(item);
    }
  }
  delete node.format;
  // The validator applies any truthy `uniqueItems`, so count and strip it by truthiness too.
  const unique = Boolean(node.uniqueItems);
  if (stripUniqueItems) delete node.uniqueItems;
  return unique;
}

function dialectOf(schema: Record<string, unknown>): SchemaDraft {
  const declared = schema.$schema;
  if (declared === undefined) return '2020-12';
  if (typeof declared !== 'string') {
    throw new SchemaRefused('unsupported_dialect', 'The schema declares a $schema that is not a string');
  }
  if (declared.includes('/draft/2019-09/')) return '2019-09';
  const numbered = /\/draft-0*(\d+)\/schema/.exec(declared);
  if (numbered) {
    const version = Number(numbered[1]);
    if (version <= 3) {
      throw new SchemaRefused('unsupported_dialect', 'The schema declares draft-03 or older, which is not supported');
    }
    if (version <= 5) return '4';
    if (version <= 7) return '7';
  }
  // 2020-12 itself, and any dialect URL without a recognizable draft, as MCP specifies for absence.
  return '2020-12';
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

function pointerSegment(key: string | number): string {
  return `/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

interface Compiled {
  schema: Schema;
  lookup: Record<string, Schema | boolean>;
  /** Reachable schema nodes asserting `uniqueItems`. */
  uniqueItemsNodes: number;
  /** The longest chain of evaluations against one instance (see `sameInstanceDepths`). */
  maxChain: number;
  /** Whether some `patternProperties` pattern is charged by argument key lengths. */
  matchesKeys: boolean;
}

/** A private, checked copy of a catalogued schema; the strip variant is built on first need. */
interface Prepared {
  draft: SchemaDraft;
  /** The catalogued schema's serialization, the source of every private copy. */
  serialized: string;
  full: Compiled;
  withoutUniqueItems?: Compiled;
}

/**
 * Every schema object the validator can evaluate: the root, each subschema in a keyword position
 * (read by the keyword's shape), each `$defs` / `definitions` entry, and each `$ref` target,
 * transitively. Objects under any other key (vendor keywords, `enum`, `default`, ...) are data
 * unless a `$ref` reaches them. Also returns the keyword maps met on the way (`properties`, `$defs`,
 * `dependencies`, ...): their keys are names, so none of them may also be evaluated as a schema.
 */
function reachableSchemas(
  root: Schema,
  lookup: Record<string, Schema | boolean>,
): { schemas: Set<Record<string, unknown>>; maps: Set<unknown> } {
  const schemas = new Set<Record<string, unknown>>();
  const maps = new Set<unknown>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isObject(node) || schemas.has(node)) continue;
    schemas.add(node);
    for (const [keyword, value] of Object.entries(node)) {
      if (SUBSCHEMA.has(keyword) || SUBSCHEMA_ARRAY.has(keyword)) {
        if (Array.isArray(value)) pending.push(...value);
        else pending.push(value);
      } else if (SUBSCHEMA_MAP.has(keyword) || keyword === 'dependencies') {
        if (!isObject(value)) continue;
        maps.add(value);
        // Draft-07 `dependencies` mixes subschemas and property-name arrays.
        for (const item of Object.values(value)) if (!Array.isArray(item)) pending.push(item);
      } else if (keyword === '$ref') {
        checkReference(keyword, value);
        // The validator resolves `__absolute_ref__ || $ref` against the index; follow the same key.
        const target = lookup[String((node as { __absolute_ref__?: unknown }).__absolute_ref__ || value)];
        if (target === undefined) {
          throw new SchemaRefused('unresolved_ref', 'The input schema has a reference that does not resolve');
        }
        pending.push(target);
      }
    }
  }
  return { schemas, maps };
}

/** The work units one evaluation of `node` costs before any string scanning (see `VISIT_UNITS`). */
function visitUnits(node: Record<string, unknown>): number {
  let units = VISIT_UNITS;
  for (const [keyword, value] of Object.entries(node)) {
    if (Array.isArray(value)) {
      units += value.length * (SUBSCHEMA_ARRAY.has(keyword) || keyword === 'items' ? BRANCH_UNITS : ENTRY_UNITS);
    } else if (PER_VISIT_MAPS.has(keyword) && isObject(value)) {
      for (const item of Object.values(value)) units += ENTRY_UNITS * (1 + (Array.isArray(item) ? item.length : 0));
    }
  }
  // `const` and `enum` compare the instance with their values on every visit.
  for (const keyword of ['const', 'enum']) {
    if (node[keyword] !== undefined) units += Math.ceil(JSON.stringify(node[keyword]).length / CHARS_PER_UNIT);
  }
  return units;
}

/** The subschemas `node` evaluates against its own instance, including its `$ref` target. */
function sameInstanceChildren(node: Record<string, unknown>, lookup: Record<string, Schema | boolean>): unknown[] {
  const children: unknown[] = [];
  for (const [keyword, value] of Object.entries(node)) {
    if (!SAME_INSTANCE.has(keyword)) continue;
    if (Array.isArray(value)) children.push(...value);
    else if (keyword === 'dependentSchemas' || keyword === 'dependencies') {
      if (isObject(value)) for (const item of Object.values(value)) if (!Array.isArray(item)) children.push(item);
    } else children.push(value);
  }
  if (typeof node.$ref === 'string') {
    children.push(lookup[String((node as { __absolute_ref__?: unknown }).__absolute_ref__ || node.$ref)]);
  }
  return children;
}

/**
 * For each reachable schema node, the longest chain of enclosing evaluations against the same
 * instance that can lead to it. A cycle of such evaluations never consumes the instance, so the
 * validator would recurse until the stack overflows; it is refused here.
 */
function sameInstanceDepths(
  schemas: Set<Record<string, unknown>>,
  lookup: Record<string, Schema | boolean>,
): Map<Record<string, unknown>, number> {
  const edges = new Map<Record<string, unknown>, Record<string, unknown>[]>();
  const incoming = new Map<Record<string, unknown>, number>();
  for (const node of schemas) incoming.set(node, 0);
  for (const node of schemas) {
    const children = sameInstanceChildren(node, lookup).filter(isObject);
    edges.set(node, children);
    for (const child of children) incoming.set(child, (incoming.get(child) ?? 0) + 1);
  }
  const depths = new Map<Record<string, unknown>, number>();
  const ready = [...schemas].filter((node) => incoming.get(node) === 0);
  for (const node of ready) depths.set(node, 0);
  while (ready.length > 0) {
    const node = ready.pop() as Record<string, unknown>;
    const depth = depths.get(node) ?? 0;
    for (const child of edges.get(node) ?? []) {
      depths.set(child, Math.max(depths.get(child) ?? 0, depth + 1));
      const left = (incoming.get(child) ?? 0) - 1;
      incoming.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  if (depths.size !== schemas.size) {
    throw new SchemaRefused('too_complex', 'The input schema references itself without consuming the arguments');
  }
  return depths;
}

/**
 * The work meter of the validation in progress. Validation is synchronous, so at most one is active;
 * instrumented schema nodes charge it and do nothing when it is unset.
 */
let activeMeter: WorkMeter | undefined;

class WorkMeter {
  private used = 0;
  /** Units a string-scanning evaluation costs: the length of the string or key read last. */
  stringUnits = 0;
  /** Length in code units of that string or key (what a `pattern` evaluated next is matched against). */
  stringLength = 0;
  /**
   * Nesting depth in the arguments of the value read last, an upper bound on the depth of the value
   * being evaluated: a value is read before it is evaluated, and evaluating it reads only deeper ones.
   */
  depth = 0;

  /** Per regex cost, the most one `patternProperties` pattern can cost over any argument object's keys. */
  private readonly keyMatches = new Map<RegexCost, number>();

  constructor(
    private readonly budget: number,
    /** The compiled schema's longest same-instance chain. */
    private readonly maxChain: number,
    /** Key lengths of every argument object; collected only when some pattern needs them. */
    private readonly keyLengths: readonly (readonly number[])[] = [],
  ) {}

  charge(units: number): void {
    this.used += units;
    if (this.used > this.budget) {
      throw new SchemaRefused('too_complex', 'Checking these arguments against the input schema needs too much work');
    }
  }

  /** The most matching `cost` against every key of one argument object can cost. */
  private keyMatchUnits(cost: RegexCost): number {
    let units = this.keyMatches.get(cost);
    if (units === undefined) {
      units = 0;
      for (const lengths of this.keyLengths) {
        let sum = 0;
        for (const length of lengths) sum += matchUnits(cost, length);
        units = Math.max(units, sum);
      }
      this.keyMatches.set(cost, units);
    }
    return units;
  }

  /**
   * Charge one evaluation of a node `chain` same-instance evaluations deep, before the validator
   * runs any of its regexes: its `pattern` against the string read last and its super-linear
   * `patternProperties` patterns against the widest key set.
   */
  visit(units: number, scansStrings: boolean, chain: number, matches: NodeMatches | undefined): void {
    let total = scansStrings ? units + this.stringUnits : units;
    if (matches) {
      if (matches.pattern) total += matchUnits(matches.pattern, this.stringLength);
      for (const cost of matches.keys) total += this.keyMatchUnits(cost);
    }
    const callDepth = chain + this.depth * (this.maxChain + 2);
    this.charge(total * (1 + callDepth / COPY_DEPTH_DIVISOR));
  }
}

/** The regexes one evaluation of a node may run whose backtracking is charged beyond a linear scan. */
interface NodeMatches {
  pattern?: RegexCost;
  /** Costs of the node's `patternProperties` patterns that are super-linear. */
  keys: RegexCost[];
}

/** Whether a regex can cost more than the linear scan every string keyword is already charged. */
const superLinear = (cost: RegexCost): boolean => cost.exponent > 1 || cost.factor > 1;

/** The node's charged regexes, from the analyses `checkNode` made of every reachable pattern. */
function nodeMatches(node: Record<string, unknown>, costs: Map<string, RegexCost | null>): NodeMatches | undefined {
  // Every reachable pattern was analysed; the fallback only keeps the charge sound if one was not.
  const costOf = (pattern: string): RegexCost => costs.get(pattern) ?? regexCost(pattern);
  const pattern = typeof node.pattern === 'string' ? costOf(node.pattern) : undefined;
  const keys = isObject(node.patternProperties)
    ? Object.keys(node.patternProperties).map(costOf).filter(superLinear)
    : [];
  if ((!pattern || !superLinear(pattern)) && keys.length === 0) return undefined;
  return pattern && superLinear(pattern) ? { pattern, keys } : { keys };
}

/**
 * Charge every evaluation of `node` to the active meter. The validator destructures
 * `__absolute_recursive_ref__` from every schema object it evaluates; that property is otherwise set
 * only for `$recursiveRef`, which is refused, so a getter there counts each evaluation exactly once.
 */
function instrument(node: Record<string, unknown>, chain: number, matches: NodeMatches | undefined): void {
  const units = visitUnits(node);
  const scansStrings = STRING_KEYWORDS.some((keyword) => node[keyword] !== undefined);
  Object.defineProperty(node, '__absolute_recursive_ref__', {
    enumerable: false,
    configurable: false,
    get(): undefined {
      activeMeter?.visit(units, scansStrings, chain, matches);
      return undefined;
    },
  });
}

function compile(serialized: string, limits: SchemaLimits, stripUniqueItems: boolean): Compiled {
  // The validator annotates the schema in place, so work on a private copy of the catalog value.
  const schema = JSON.parse(serialized) as Schema;
  const lookup = dereference(schema);
  const { schemas, maps } = reachableSchemas(schema, lookup);
  let uniqueItemsNodes = 0;
  const analyses: PatternAnalyses = { costs: new Map(), chars: 0 };
  for (const node of schemas) {
    // A keyword map evaluated as a schema would read property names as keywords (and lose a
    // property named `format` when that keyword is dropped below).
    if (maps.has(node)) throw new SchemaRefused('invalid_schema', 'A $ref points at a keyword map, not a schema');
    if (checkNode(node, limits, stripUniqueItems, analyses)) uniqueItemsNodes += 1;
  }
  const depths = sameInstanceDepths(schemas, lookup);
  let maxChain = 0;
  let matchesKeys = false;
  for (const [node, chain] of depths) {
    const matches = nodeMatches(node, analyses.costs);
    if (matches && matches.keys.length > 0) matchesKeys = true;
    instrument(node, chain, matches);
    maxChain = Math.max(maxChain, chain);
  }
  return { schema, lookup, uniqueItemsNodes, maxChain, matchesKeys };
}

function prepare(inputSchema: unknown, serialized: string | undefined, limits: SchemaLimits): Prepared {
  if (!isObject(inputSchema) || serialized === undefined) {
    throw new SchemaRefused('invalid_schema', 'The input schema is not an object');
  }
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > limits.maxSchemaBytes) {
    throw new SchemaRefused('too_large', `The input schema is larger than ${limits.maxSchemaBytes} bytes`);
  }
  measure(inputSchema, limits.maxSchemaDepth, limits.maxSchemaNodes, (what) =>
    what === 'depth'
      ? new SchemaRefused('too_deep', `The input schema nests deeper than ${limits.maxSchemaDepth} levels`)
      : new SchemaRefused('too_large', `The input schema has more than ${limits.maxSchemaNodes} nodes`),
  );
  const draft = dialectOf(inputSchema);
  try {
    return { draft, serialized, full: compile(serialized, limits, false) };
  } catch (error) {
    // The reference index throws on keys it cannot encode, duplicate ids or unparsable `$id`s.
    if (error instanceof SchemaRefused || error instanceof RangeError) throw error;
    throw new SchemaRefused('invalid_schema', 'The input schema is not valid');
  }
}

type Preparation = { ok: true; prepared: Prepared } | { ok: false; check: ArgumentCheck };

/**
 * Prepared default-limit schemas keyed by their exact serialization, so repeated calls of one tool do
 * not clone and index the schema again. Bounded by total serialized bytes, least recently used first.
 */
const CACHE_MAX_BYTES = 1024 * 1024;
const cache = new Map<string, Preparation>();
let cachedBytes = 0;

function cacheGet(key: string): Preparation | undefined {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function cachePut(key: string, value: Preparation): void {
  if (key.length > CACHE_MAX_BYTES / 4) return;
  cache.set(key, value);
  cachedBytes += key.length;
  for (const [oldest] of cache) {
    if (cachedBytes <= CACHE_MAX_BYTES) break;
    cache.delete(oldest);
    cachedBytes -= oldest.length;
  }
}

function preparation(inputSchema: unknown, limits: SchemaLimits): Preparation {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(inputSchema);
  } catch {
    return { ok: false, check: refusal(new SchemaRefused('invalid_schema', 'The input schema is not JSON')) };
  }
  const cacheable = limits === SCHEMA_LIMITS && serialized !== undefined;
  if (cacheable) {
    const hit = cacheGet(serialized as string);
    if (hit) return hit;
  }
  let result: Preparation;
  try {
    result = { ok: true, prepared: prepare(inputSchema, serialized, limits) };
  } catch (error) {
    result = { ok: false, check: refusal(error) };
  }
  if (cacheable) cachePut(serialized as string, result);
  return result;
}

function argumentRefusal(path: string, keyword: string, message: string): ArgumentCheck {
  return { ok: false, code: 'invalid_arguments', path, keyword, message };
}

/**
 * Walk the arguments once: refuse keys the validator cannot encode, and when the schema uses
 * `uniqueItems` (in `uniqueItemsNodes` reachable nodes), intern every value by structure (equal
 * values share an id, matching the validator's strict deep equality) to learn in linear time whether
 * any array holds duplicates. Returns whether every array is duplicate-free, or a refusal.
 */
function inspectArguments(args: unknown, uniqueItemsNodes: number, limits: SchemaLimits): boolean | ArgumentCheck {
  const needUniqueness = uniqueItemsNodes > 0;
  const ids = new Map<string, number>();
  const intern = (key: string): number => {
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return id;
  };
  const path: string[] = [];
  let allUnique = true;
  let refused: ArgumentCheck | undefined;
  /** Sum of every array's squared length, and the path of the longest array. */
  let squaredLengths = 0;
  let longest = { length: -1, path: '' };
  const visit = (value: unknown): number => {
    if (Array.isArray(value)) {
      const itemIds: number[] = [];
      value.forEach((item, index) => {
        path.push(pointerSegment(index));
        itemIds.push(visit(item));
        path.pop();
      });
      if (needUniqueness && new Set(itemIds).size !== itemIds.length) allUnique = false;
      squaredLengths += value.length * value.length;
      if (value.length > longest.length) longest = { length: value.length, path: path.join('') };
      return needUniqueness ? intern(`a${itemIds.join(',')}`) : 0;
    }
    if (isObject(value)) {
      const keys = Object.keys(value);
      for (const key of keys) {
        if (LONE_SURROGATE.test(key) && !refused) {
          refused = argumentRefusal(path.join(''), 'encoding', 'An argument key contains an unpaired UTF-16 surrogate');
        }
      }
      if (needUniqueness) keys.sort();
      const parts: string[] = [];
      for (const key of keys) {
        path.push(pointerSegment(key));
        const id = visit(value[key]);
        path.pop();
        if (needUniqueness) parts.push(`${JSON.stringify(key)}:${id}`);
      }
      return needUniqueness ? intern(`o${parts.join(',')}`) : 0;
    }
    return needUniqueness ? intern(`${typeof value}:${String(value)}`) : 0;
  };
  visit(args);
  if (refused) return refused;
  // Duplicates anywhere keep `uniqueItems` in the schema, and then every node asserting it compares
  // each array it reaches pairwise, stopping only at a duplicate in that array.
  if (!allUnique && uniqueItemsNodes * squaredLengths > limits.maxUniqueItemsComparisons) {
    return argumentRefusal(
      longest.path,
      'size',
      'The argument arrays are too long to check against uniqueItems while the arguments contain duplicate ' +
        'array items',
    );
  }
  return allUnique;
}

/**
 * The arguments as the validator reads them: every object and array behind a proxy that charges
 * `meter` for each value read (and each string by length) and for each key listing (per key and key
 * character). It also records the length of the string or key read last, which is the string a
 * string keyword evaluated next scans: the validator reads a value, then evaluates subschemas
 * against it, and evaluating a string reads nothing else from the arguments.
 */
function meteredArguments(args: Record<string, unknown>, meter: WorkMeter): Record<string, unknown> {
  const proxies = new WeakMap<object, object>();
  /** Nesting depth of each container in the arguments (the root is 0). */
  const depths = new WeakMap<object, number>([[args, 0]]);
  const wrap = <T>(value: T, depth: number): T => {
    if (typeof value !== 'object' || value === null) return value;
    let proxy = proxies.get(value);
    if (!proxy) {
      proxy = new Proxy(value, handler);
      proxies.set(value, proxy);
      depths.set(value, depth);
    }
    return proxy as T;
  };
  const handler: ProxyHandler<object> = {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      meter.depth = (depths.get(target) ?? 0) + 1;
      meter.stringLength = typeof value === 'string' ? value.length : 0;
      meter.stringUnits = Math.ceil(meter.stringLength / CHARS_PER_UNIT);
      meter.charge(READ_UNITS + meter.stringUnits);
      return wrap(value, meter.depth);
    },
    ownKeys(target) {
      meter.depth = (depths.get(target) ?? 0) + 1;
      const keys = Reflect.ownKeys(target);
      let characters = 0;
      let longest = 0;
      for (const key of keys) {
        if (typeof key !== 'string') continue;
        characters += key.length;
        longest = Math.max(longest, key.length);
      }
      // `propertyNames` evaluates keys as strings right after listing them.
      meter.stringLength = longest;
      meter.stringUnits = Math.ceil(longest / CHARS_PER_UNIT);
      meter.charge(KEY_UNITS * keys.length + Math.ceil(characters / CHARS_PER_UNIT));
      return keys;
    },
  };
  return wrap(args, 0);
}

/** The key lengths of every object in the (plain JSON) arguments. */
function objectKeyLengths(args: unknown): number[][] {
  const result: number[][] = [];
  const pending: unknown[] = [args];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) pending.push(...value);
    else if (isObject(value)) {
      result.push(Object.keys(value).map((key) => key.length));
      pending.push(...Object.values(value));
    }
  }
  return result;
}

/** Check `args` against `inputSchema` within `limits`. Never throws and never fetches. */
export function validateArguments(
  inputSchema: unknown,
  args: Record<string, unknown>,
  limits: SchemaLimits = SCHEMA_LIMITS,
): ArgumentCheck {
  const prep = preparation(inputSchema, limits);
  if (!prep.ok) return prep.check;
  const { prepared } = prep;

  try {
    measure(args, limits.maxArgumentDepth, limits.maxArgumentNodes, () => new RangeError());
  } catch {
    return argumentRefusal(
      '',
      'size',
      `The arguments exceed ${limits.maxArgumentNodes} values or ${limits.maxArgumentDepth} levels of nesting`,
    );
  }
  let serializedArguments: string;
  try {
    serializedArguments = JSON.stringify(args);
  } catch {
    return argumentRefusal('', 'type', 'The arguments are not plain JSON values');
  }
  if (new TextEncoder().encode(serializedArguments).byteLength > limits.maxArgumentBytes) {
    return argumentRefusal('', 'size', `The arguments exceed ${limits.maxArgumentBytes} bytes`);
  }
  // Check a plain copy of exactly what is forwarded: no getters, no frozen objects behind the
  // metering proxies, and no `undefined` values the validator would reject.
  const plain = JSON.parse(serializedArguments) as Record<string, unknown>;
  const inspected = inspectArguments(plain, prepared.full.uniqueItemsNodes, limits);
  if (typeof inspected !== 'boolean') return inspected;

  let compiled = prepared.full;
  try {
    if (compiled.uniqueItemsNodes > 0 && inspected) {
      // No argument array has duplicates, so every `uniqueItems` holds: drop it and skip the
      // validator's quadratic comparison. This is exact even under `not`, since the keyword is true.
      prepared.withoutUniqueItems ??= compile(prepared.serialized, limits, true);
      compiled = prepared.withoutUniqueItems;
    }
    const meter = new WorkMeter(
      limits.maxWorkUnits,
      compiled.maxChain,
      compiled.matchesKeys ? objectKeyLengths(plain) : [],
    );
    let result: ReturnType<typeof validate>;
    activeMeter = meter;
    try {
      result = validate(meteredArguments(plain, meter), compiled.schema, prepared.draft, compiled.lookup, true);
    } finally {
      activeMeter = undefined;
    }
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
    // The validator's own message embeds upstream schema text (const, enum, patterns, property
    // names), so the message is built from the keyword name alone.
    const keyword = failing && /^\$?[A-Za-z]{1,40}$/.test(failing.keyword) ? failing.keyword : 'schema';
    return argumentRefusal(
      failing ? pointerFromLocation(failing.instanceLocation) : '',
      keyword,
      `The value does not satisfy the "${keyword}" keyword of the input schema`,
    );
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
