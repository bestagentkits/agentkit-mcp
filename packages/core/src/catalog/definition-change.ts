import { canonicalJson } from '../policy/canonical-json.js';

/**
 * Why a changed tool definition may break a caller that knows the approved one, as fixed codes that
 * never carry upstream text:
 * - `input_changed`: arguments that were valid may be refused now, or mean something else (a new
 *   default).
 * - `output_changed`: a result may no longer have the shape the approved definition promised.
 * - `hints_riskier`: the upstream withdrew a safety hint, or calls the tool destructive now.
 * - `view_changed`: the MCP Apps view link changed.
 */
export const CHANGE_REASONS = ['input_changed', 'output_changed', 'hints_riskier', 'view_changed'] as const;
export type ChangeReason = (typeof CHANGE_REASONS)[number];

/** The parts of a definition the classifier compares; wording is not one of them. */
export interface ComparedDefinition {
  inputSchema: unknown;
  outputSchema: unknown;
  annotations: unknown;
  /** The stored MCP Apps view link, as text. */
  view: string | null;
}

type Schema = Record<string, unknown>;
/** What the caller does with the schema: it fills in the input and reads the output. */
type Side = 'input' | 'output';

const MAX_DEPTH = 64;
/** Schema nodes one comparison may visit; a larger one counts as breaking, so it cannot use up the runtime. */
const MAX_STEPS = 20_000;

/** Keywords that only describe. */
const WORDING = new Set(['title', 'description', '$comment', 'examples']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const SCHEMA_LISTS = new Set(['anyOf', 'allOf', 'oneOf', 'prefixItems']);
const SCHEMA_VALUES = new Set([
  'items',
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'contains',
  'not',
  'if',
  'then',
  'else',
]);
const LOWER_BOUNDS = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'];
const UPPER_BOUNDS = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'];
/** Constraints that only leaving out loosens; two different ones are not compared. */
const CONSTRAINTS = ['pattern', 'format', 'multipleOf', 'uniqueItems'];
/** Keywords {@link Comparison.within} reads one by one; any other must be the same on both sides. */
const COMPARED = new Set([
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'anyOf',
  ...LOWER_BOUNDS,
  ...UPPER_BOUNDS,
  ...CONSTRAINTS,
]);

class TooLarge extends Error {}

const isObject = (value: unknown): value is Schema =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => canonicalJson(value ?? null);
const same = (a: unknown, b: unknown) => text(a) === text(b);
/** A keyword's own value: a schema is untrusted, so nothing is read from a prototype. */
const keyword = (schema: Schema, key: string): unknown => (Object.hasOwn(schema, key) ? schema[key] : undefined);

/** One comparison of two schemas, within a fixed number of steps. */
class Comparison {
  private steps = 0;

  constructor(private readonly side: Side) {}

  private step(depth: number, count = 1): void {
    this.steps += count;
    if (depth > MAX_DEPTH || this.steps > MAX_STEPS) throw new TooLarge();
  }

  /** The schema without its wording. A property that happens to be named `title` stays. */
  strip(schema: unknown, depth = 0): unknown {
    this.step(depth);
    if (!isObject(schema)) return schema;
    const kept: [string, unknown][] = [];
    for (const [key, value] of Object.entries(schema)) {
      if (WORDING.has(key)) continue;
      if (SCHEMA_MAPS.has(key) && isObject(value)) {
        const inner = Object.entries(value).map(([name, item]) => [name, this.strip(item, depth + 1)] as const);
        kept.push([key, Object.fromEntries(inner)]);
      } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
        kept.push([key, value.map((item) => this.strip(item, depth + 1))]);
      } else {
        kept.push([key, SCHEMA_VALUES.has(key) ? this.strip(value, depth + 1) : value]);
      }
    }
    return Object.fromEntries(kept);
  }

  /** Whether the schema points to another one, which {@link within} does not follow. */
  refers(schema: unknown, depth = 0): boolean {
    this.step(depth);
    if (Array.isArray(schema)) return schema.some((item) => this.refers(item, depth + 1));
    if (!isObject(schema)) return false;
    return Object.entries(schema).some(
      ([key, value]) =>
        key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef' || this.refers(value, depth + 1),
    );
  }

  /**
   * Whether every value `a` accepts is also accepted by `b`, as far as a caller who read the approved
   * schema can tell: a field only the new side declares counts as one the caller does not use, though
   * an open schema would let it. False when it cannot tell.
   */
  within(a: unknown, b: unknown, depth = 0): boolean {
    this.step(depth);
    if (b === true || a === false) return true;
    if (a === true) return this.within({}, b, depth);
    if (!isObject(a) || !isObject(b)) return same(a, b);
    if (Object.keys(b).length === 0) return true;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!COMPARED.has(key) && !same(keyword(a, key), keyword(b, key))) return false;
    }
    return (
      typesWithin(keyword(a, 'type'), keyword(b, 'type')) &&
      this.valuesWithin(a, b) &&
      limitsWithin(a, b) &&
      this.fieldsWithin(a, b, depth) &&
      this.itemsWithin(a, b, depth) &&
      this.branchesWithin(a, b, depth)
    );
  }

  private valuesWithin(a: Schema, b: Schema): boolean {
    for (const key of ['enum', 'const']) {
      if (!Object.hasOwn(b, key)) continue;
      // A schema that has both is not one to reason about.
      if (Object.hasOwn(b, 'enum') && Object.hasOwn(b, 'const')) return same([a.enum, a.const], [b.enum, b.const]);
      const allowed = key === 'const' ? [b.const] : b.enum;
      const given = Object.hasOwn(a, 'const') ? [a.const] : keyword(a, 'enum');
      if (!Array.isArray(allowed) || !Array.isArray(given)) return false;
      this.step(0, given.length + allowed.length);
      const accepted = new Set(allowed.map(text));
      return given.every((value) => accepted.has(text(value)));
    }
    return true;
  }

  private fieldsWithin(a: Schema, b: Schema, depth: number): boolean {
    const given = keyword(a, 'required') ?? [];
    const required = keyword(b, 'required') ?? [];
    if (!Array.isArray(given) || !Array.isArray(required)) return false;
    const always = new Set(given);
    if (!required.every((name) => always.has(name))) return false;

    const fieldsA = keyword(a, 'properties') ?? {};
    const fieldsB = keyword(b, 'properties') ?? {};
    if (!isObject(fieldsA) || !isObject(fieldsB)) return false;
    const restB = keyword(b, 'additionalProperties') ?? true;
    for (const [name, field] of Object.entries(fieldsA)) {
      if (Object.hasOwn(fieldsB, name)) {
        if (!this.within(field, fieldsB[name], depth + 1)) return false;
      } else if (this.side === 'input' || !this.within(field, restB, depth + 1)) {
        // The caller fills in a field the tool no longer names, or reads one it was told not to expect.
        return false;
      }
    }
    // The caller reads a field the tool no longer names.
    if (this.side === 'output' && !Object.keys(fieldsB).every((name) => Object.hasOwn(fieldsA, name))) return false;
    return this.within(keyword(a, 'additionalProperties') ?? true, restB, depth + 1);
  }

  private itemsWithin(a: Schema, b: Schema, depth: number): boolean {
    const items = keyword(b, 'items');
    return items === undefined || this.within(keyword(a, 'items') ?? true, items, depth + 1);
  }

  private branchesWithin(a: Schema, b: Schema, depth: number): boolean {
    const wider = keyword(b, 'anyOf');
    if (wider === undefined) return true;
    const branches = keyword(a, 'anyOf') ?? [a];
    if (!Array.isArray(wider) || !Array.isArray(branches)) return false;
    return branches.every((branch) => wider.some((other) => this.within(branch, other, depth + 1)));
  }
}

function typesWithin(a: unknown, b: unknown): boolean {
  if (b === undefined) return true;
  if (a === undefined) return false;
  const allowed = new Set<unknown>(Array.isArray(b) ? b : [b]);
  return (Array.isArray(a) ? a : [a]).every(
    (type) => allowed.has(type) || (type === 'integer' && allowed.has('number')),
  );
}

function limitsWithin(a: Schema, b: Schema): boolean {
  const holds = (key: string, compare: (value: number, limit: number) => boolean) => {
    const limit = keyword(b, key);
    if (limit === undefined) return true;
    const value = keyword(a, key);
    return typeof limit === 'number' && typeof value === 'number' ? compare(value, limit) : same(value, limit);
  };
  return (
    LOWER_BOUNDS.every((key) => holds(key, (value, limit) => value >= limit)) &&
    UPPER_BOUNDS.every((key) => holds(key, (value, limit) => value <= limit)) &&
    CONSTRAINTS.every((key) => holds(key, (value, limit) => value === limit))
  );
}

function schemaWithin(side: Side, a: unknown, b: unknown): boolean {
  const comparison = new Comparison(side);
  try {
    if (same(a, b)) return true;
    const plainA = comparison.strip(a);
    const plainB = comparison.strip(b);
    if (same(plainA, plainB)) return true;
    if (comparison.refers(plainA) || comparison.refers(plainB)) return false;
    return comparison.within(plainA, plainB);
  } catch (error) {
    if (error instanceof TooLarge || error instanceof RangeError) return false;
    throw error;
  }
}

/** A hint left out reads as the protocol's own default, which promises nothing. */
function hintsRiskier(approved: unknown, listed: unknown): boolean {
  const before = isObject(approved) ? approved : {};
  const after = isObject(listed) ? listed : {};
  const withdrawn = (hint: string, safe: boolean) => keyword(before, hint) === safe && keyword(after, hint) !== safe;
  return (
    withdrawn('readOnlyHint', true) ||
    withdrawn('destructiveHint', false) ||
    withdrawn('idempotentHint', true) ||
    withdrawn('openWorldHint', false) ||
    // Stated outright it raises the tool's risk class.
    (keyword(before, 'destructiveHint') !== true && keyword(after, 'destructiveHint') === true)
  );
}

/**
 * Compares a changed definition with the approved one. No reason means that a caller working from the
 * approved definition can keep calling the tool: only wording changed, or the tool takes more, promises
 * no less and declares no new risk. It reads what the upstream declares, not what the tool does, and
 * counts everything it cannot prove as breaking.
 */
export function definitionChange(approved: ComparedDefinition, listed: ComparedDefinition): ChangeReason[] {
  const reasons: ChangeReason[] = [];
  if (!schemaWithin('input', approved.inputSchema, listed.inputSchema)) reasons.push('input_changed');
  const promised = approved.outputSchema ?? null;
  const answered = listed.outputSchema ?? null;
  if (promised !== null && (answered === null || !schemaWithin('output', answered, promised))) {
    reasons.push('output_changed');
  }
  if (hintsRiskier(approved.annotations, listed.annotations)) reasons.push('hints_riskier');
  if (approved.view !== listed.view) reasons.push('view_changed');
  return reasons;
}
