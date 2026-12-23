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
/**
 * What comparing one schema, and every changed tool of one catalog refresh, may cost: about one step
 * per schema node, list entry and 256 characters of text read. Past it a change counts as breaking, so
 * an upstream cannot use up the runtime with its definitions.
 */
const MAX_STEPS = 50_000;
const MAX_REFRESH_STEPS = 1_000_000;
/** Longest schema (or hints) compared, in characters of JSON; also bounds what waits beside the row. */
const MAX_TEXT = 128 * 1024;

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
/** Keywords beside which a schema may name fields that its own `properties` does not. */
const SIDE_SCHEMAS = [
  'anyOf',
  'allOf',
  'oneOf',
  'if',
  'then',
  'else',
  'not',
  'patternProperties',
  'propertyNames',
  'dependentSchemas',
  'dependentRequired',
];
/** Keywords whose meaning depends on every other one beside them. */
const UNEVALUATED = ['unevaluatedProperties', 'unevaluatedItems'];
/** References that stay valid when wording is left out: to the whole schema or a named definition. */
const PLAIN_REFERENCE = /^#(\/(\$defs|definitions)\/[^/]+)?$/;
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
/** A keyword's own value: a schema is untrusted, so nothing is read from a prototype. */
const keyword = (schema: Schema, key: string): unknown => (Object.hasOwn(schema, key) ? schema[key] : undefined);

/** Steps left for the comparisons that share it: those of one catalog refresh. */
export interface ComparisonBudget {
  steps: number;
}
export const comparisonBudget = (): ComparisonBudget => ({ steps: MAX_REFRESH_STEPS });

/**
 * Raised when {@link definitionChange} changes its mind about some definitions, so one it judged
 * before is judged again; until then a waiting definition costs no second comparison.
 */
export const JUDGEMENT = 1;

/** One comparison of two schemas, within a fixed number of steps. */
class Comparison {
  private steps = 0;
  private readonly texts = new WeakMap<object, string>();

  constructor(
    private readonly side: Side,
    private readonly budget: ComparisonBudget,
  ) {}

  private step(depth: number, count = 1): void {
    this.steps += count;
    this.budget.steps -= count;
    if (depth > MAX_DEPTH || this.steps > MAX_STEPS || this.budget.steps < 0) throw new TooLarge();
  }

  /** The value as canonical JSON, at a cost that grows with its length. */
  private text(value: unknown): string {
    const object = value !== null && typeof value === 'object' ? value : null;
    const known = object ? this.texts.get(object) : undefined;
    const json = known ?? canonicalJson(value ?? null);
    if (object && known === undefined) this.texts.set(object, json);
    this.step(0, 1 + Math.ceil(json.length / 256));
    return json;
  }

  same(a: unknown, b: unknown): boolean {
    if (a === undefined || b === undefined) return a === b;
    return this.text(a) === this.text(b);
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

  /** Where the schema points to: `none`, only to named `definitions`, or `elsewhere`. */
  references(schema: unknown, depth = 0): 'none' | 'definitions' | 'elsewhere' {
    this.step(depth);
    if (schema === null || typeof schema !== 'object') return 'none';
    let found: 'none' | 'definitions' = 'none';
    for (const [key, value] of Object.entries(schema)) {
      if (key === '$dynamicRef' || key === '$recursiveRef') return 'elsewhere';
      if (key === '$ref') {
        if (typeof value !== 'string' || !PLAIN_REFERENCE.test(value)) return 'elsewhere';
        found = 'definitions';
        continue;
      }
      const inner = this.references(value, depth + 1);
      if (inner === 'elsewhere') return inner;
      if (inner === 'definitions') found = inner;
    }
    return found;
  }

  /**
   * Whether `$schema` may be left out: the schema uses only keywords that every JSON Schema draft since
   * 6 reads alike, so another draft named at the top (a server's library was updated) changes nothing.
   */
  meansTheSameInEveryDraft(schema: unknown, depth = 0): boolean {
    this.step(depth);
    if (typeof schema === 'boolean') return true;
    if (!isObject(schema)) return false;
    const inner = (value: unknown) => this.meansTheSameInEveryDraft(value, depth + 1);
    return Object.entries(schema).every(([key, value]) => {
      if (key === 'properties') return isObject(value) && Object.values(value).every(inner);
      if (key === 'anyOf') return Array.isArray(value) && value.every(inner);
      if (key === 'items' || key === 'additionalProperties') return inner(value);
      if (key === 'exclusiveMinimum' || key === 'exclusiveMaximum') return typeof value === 'number';
      return key === 'default' || (key === '$schema' && depth === 0) || COMPARED.has(key);
    });
  }

  /** Whether the schema names a field anywhere, so a caller may rely on it. */
  private namesFields(schema: unknown, depth: number): boolean {
    this.step(depth);
    if (schema === null || typeof schema !== 'object') return false;
    return Object.entries(schema).some(
      ([key, value]) =>
        ((key === 'properties' || key === 'patternProperties' || key === 'required') &&
          value !== null &&
          typeof value === 'object' &&
          Object.keys(value).length > 0) ||
        this.namesFields(value, depth + 1),
    );
  }

  /**
   * Whether every value `a` accepts is also accepted by `b`, as far as a caller who read the approved
   * schema can tell: a field that only the new side names counts as one the caller does not use, when
   * the approved side names some and says nothing about others. False when it cannot tell. `shared` is
   * set where another part of the approved schema may describe the same value.
   */
  within(a: unknown, b: unknown, depth = 0, shared = false): boolean {
    this.step(depth);
    if (a === false) return true;
    if (b === true || (isObject(b) && Object.keys(b).length === 0)) {
      // It accepts anything, and so says nothing about the fields a caller fills in any more.
      return this.side === 'output' || !this.namesFields(a, depth);
    }
    if (a === true) return this.within({}, b, depth, shared);
    if (!isObject(a) || !isObject(b)) return this.same(a, b);
    this.step(depth, width(a) + width(b));
    if (UNEVALUATED.some((key) => Object.hasOwn(a, key) || Object.hasOwn(b, key))) return this.same(a, b);
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!COMPARED.has(key) && !this.same(keyword(a, key), keyword(b, key))) return false;
    }
    const inner = shared || SIDE_SCHEMAS.some((key) => Object.hasOwn(a, key));
    return (
      typesWithin(keyword(a, 'type'), keyword(b, 'type')) &&
      this.valuesWithin(a, b) &&
      this.limitsWithin(a, b) &&
      this.fieldsWithin(a, b, depth, inner) &&
      this.within(keyword(a, 'items') ?? true, keyword(b, 'items') ?? true, depth + 1, inner) &&
      this.branchesWithin(a, b, depth, inner)
    );
  }

  private valuesWithin(a: Schema, b: Schema): boolean {
    const [listed, constant] = [Object.hasOwn(b, 'enum'), Object.hasOwn(b, 'const')];
    if (!listed && !constant) return true;
    // A schema that has both is not one to reason about.
    if (listed && constant) return this.same([a.enum, a.const], [b.enum, b.const]);
    const allowed = constant ? [b.const] : b.enum;
    const given = Object.hasOwn(a, 'const') ? [a.const] : keyword(a, 'enum');
    if (!Array.isArray(allowed) || !Array.isArray(given)) return false;
    const accepted = new Set(allowed.map((value) => this.text(value)));
    return given.every((value) => accepted.has(this.text(value)));
  }

  private limitsWithin(a: Schema, b: Schema): boolean {
    const holds = (key: string, compare: (value: number, limit: number) => boolean) => {
      const limit = keyword(b, key);
      if (limit === undefined) return true;
      const value = keyword(a, key);
      return typeof limit === 'number' && typeof value === 'number' ? compare(value, limit) : this.same(value, limit);
    };
    return (
      LOWER_BOUNDS.every((key) => holds(key, (value, limit) => value >= limit)) &&
      UPPER_BOUNDS.every((key) => holds(key, (value, limit) => value <= limit)) &&
      CONSTRAINTS.every((key) => holds(key, (value, limit) => value === limit))
    );
  }

  private fieldsWithin(a: Schema, b: Schema, depth: number, shared: boolean): boolean {
    const given = keyword(a, 'required') ?? [];
    const required = keyword(b, 'required') ?? [];
    if (!Array.isArray(given) || !Array.isArray(required)) return false;
    const always = new Set(given);
    if (!required.every((name) => always.has(name))) return false;

    const fieldsA = keyword(a, 'properties') ?? {};
    const fieldsB = keyword(b, 'properties') ?? {};
    if (!isObject(fieldsA) || !isObject(fieldsB)) return false;
    const restA = keyword(a, 'additionalProperties');
    const restB = keyword(b, 'additionalProperties') ?? true;
    for (const [name, field] of Object.entries(fieldsA)) {
      if (Object.hasOwn(fieldsB, name)) {
        if (!this.within(field, fieldsB[name], depth + 1, shared)) return false;
        continue;
      }
      // The caller fills in a field the tool no longer names, or reads one it was told not to expect.
      if (this.side === 'input' || Object.hasOwn(b, 'patternProperties')) return false;
      if (!this.within(field, restB, depth + 1)) return false;
    }
    // The caller sends a name the tool only required, and no longer knows.
    if (this.side === 'input' && !given.every((name) => Object.hasOwn(fieldsB, name) || required.includes(name))) {
      return false;
    }
    const added = Object.keys(fieldsB).filter((name) => !Object.hasOwn(fieldsA, name));
    if (added.length > 0) {
      // The caller reads a field the tool no longer names.
      if (this.side === 'output') return false;
      if (added.some((name) => always.has(name))) return false;
      // Where the approved schema is closed, no valid value has the field. Elsewhere another part of it may
      // have named the field already, or the caller fills a map with names of its own: one that says so, or
      // an inner object that names no field at all.
      if (restA !== false || Object.hasOwn(a, 'patternProperties')) {
        if (shared) return false;
        const isMap = restA !== undefined || (depth > 0 && Object.keys(fieldsA).length === 0);
        if (isMap && !added.every((name) => this.within(restA ?? true, fieldsB[name], depth + 1))) return false;
      }
    }
    return this.within(restA ?? true, restB, depth + 1, shared);
  }

  private branchesWithin(a: Schema, b: Schema, depth: number, shared: boolean): boolean {
    const [narrow, wide] = [keyword(a, 'anyOf'), keyword(b, 'anyOf')];
    if (wide === undefined) {
      if (narrow === undefined) return true;
      return this.within(narrow, true, depth + 1);
    }
    if (narrow === undefined && Array.isArray(wide)) {
      // What only has to be the same on both sides was compared already.
      const whole = Object.fromEntries(Object.entries(a).filter(([key]) => COMPARED.has(key)));
      return wide.some((other) => this.within(whole, other, depth + 1, shared));
    }
    if (!Array.isArray(wide) || !Array.isArray(narrow)) return false;
    return narrow.every((one) => wide.some((other) => this.within(one, other, depth + 1, true)));
  }
}

/** How many entries comparing this one schema reads, its inner schemas aside. */
function width(schema: Schema): number {
  let entries = 0;
  for (const value of Object.values(schema)) {
    entries += value !== null && typeof value === 'object' ? 1 + Object.keys(value).length : 1;
  }
  return entries;
}

function typesWithin(a: unknown, b: unknown): boolean {
  if (b === undefined) return true;
  if (a === undefined) return false;
  const allowed = new Set<unknown>(Array.isArray(b) ? b : [b]);
  return (Array.isArray(a) ? a : [a]).every(
    (type) => allowed.has(type) || (type === 'integer' && allowed.has('number')),
  );
}

function schemaWithin(side: Side, a: unknown, b: unknown, budget: ComparisonBudget): boolean {
  const comparison = new Comparison(side, budget);
  try {
    if (tooLong(a) || tooLong(b)) return false;
    const plainA = comparison.strip(a);
    const plainB = comparison.strip(b);
    const [pointsA, pointsB] = [comparison.references(plainA), comparison.references(plainB)];
    // Leaving out wording could hide what such a reference points to.
    if (pointsA === 'elsewhere' || pointsB === 'elsewhere') return comparison.same(a, b);
    if (comparison.same(plainA, plainB)) return true;
    if (pointsA !== 'none' || pointsB !== 'none') return false;
    const neutral = comparison.meansTheSameInEveryDraft(plainA) && comparison.meansTheSameInEveryDraft(plainB);
    return neutral ? comparison.within(withoutDraft(plainA), withoutDraft(plainB)) : comparison.within(plainA, plainB);
  } catch (error) {
    if (error instanceof TooLarge || error instanceof RangeError) return false;
    throw error;
  }
}

function withoutDraft(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  const { $schema: _, ...rest } = schema;
  return rest;
}

const tooLong = (value: unknown) => (JSON.stringify(value ?? null)?.length ?? 0) > MAX_TEXT;

/** A hint left out reads as the protocol's own default, which promises nothing. */
function hintsRiskier(approved: unknown, listed: unknown): boolean {
  if (tooLong(listed)) return true;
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
export function definitionChange(
  approved: ComparedDefinition,
  listed: ComparedDefinition,
  budget: ComparisonBudget = comparisonBudget(),
): ChangeReason[] {
  const reasons: ChangeReason[] = [];
  if (!schemaWithin('input', approved.inputSchema, listed.inputSchema, budget)) reasons.push('input_changed');
  const promised = approved.outputSchema ?? null;
  const answered = listed.outputSchema ?? null;
  if (promised !== null && (answered === null || !schemaWithin('output', answered, promised, budget))) {
    reasons.push('output_changed');
  }
  if (hintsRiskier(approved.annotations, listed.annotations)) reasons.push('hints_riskier');
  if (approved.view !== listed.view) reasons.push('view_changed');
  return reasons;
}
