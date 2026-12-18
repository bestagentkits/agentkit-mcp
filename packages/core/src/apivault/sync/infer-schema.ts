import { looksLikeCredential } from '../literal-secrets.js';

/**
 * Schema inference of the sync suggestions (ADR 0045): JSON values become JSON Schemas of their
 * **types only**, never their values (no example, enum, default, format or pattern is ever taken),
 * so a secret a log or a payload still holds can never reach a stored schema. Every walk is bounded
 * (depth, properties per object, items sampled per array) and linear in what it reads.
 *
 * Object keys are kept as property names; a key that itself looks like a credential (a JWT or a
 * bearer value used as a key) is reported to the caller through `onSecretName`, which refuses the
 * evidence, because a name cannot be dropped without changing the schema it names. A key shaped like
 * personal data or a record id (an email address, a phone number, a long digit run, a UUID or a long
 * hex id: the keys of a map keyed by user or record) is not a property name at all; it is dropped and
 * reported through `onTruncated`, so a value used as a key never reaches a stored schema.
 *
 * Merging folds many observed schemas into one in place, linear in what it reads: a merged object
 * keeps at most `maxProperties` properties, and a {@link MergeBudget} bounds the schema nodes one
 * piece of evidence can add, whatever the number of distinct shapes it holds.
 */

export type JsonSchema = Record<string, unknown>;

export const INFER_LIMITS = {
  maxDepth: 8,
  maxProperties: 64,
  maxArraySample: 20,
  maxNameChars: 64,
  /** Schema nodes the merges of one piece of evidence (a log, a history read) may add. */
  maxMergedNodes: 10_000,
} as const;

/** A property name safe to keep: printable, bounded. */
const NAME = /^[\x21-\x7e][\x20-\x7e]{0,63}$/;

/**
 * Whether an object key is shaped like personal data or a record id rather than a property name: an
 * email address, a phone number, a run of 6 or more digits, a UUID, or a hex id of 16 or more
 * characters. Such keys name a record (a map keyed by user, phone or id), never a field.
 */
export function personalName(key: string): boolean {
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(key)) return true;
  if (/\d{6,}/.test(key)) return true;
  if (/^\+?[\d\s().-]{7,}$/.test(key) && (key.match(/\d/g) ?? []).length >= 7) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(key)) return true;
  for (const run of key.match(/[0-9a-fA-F]{16,}/g) ?? []) {
    if (/\d/.test(run) && /[a-fA-F]/.test(run)) return true;
  }
  return false;
}

export interface InferContext {
  /** Called with where a key that looks like a credential was found; the evidence is then refused. */
  onSecretName(at: string): void;
  /** Called with where something was cut to fit a bound. */
  onTruncated(at: string): void;
  /** Called with where a string value that looks like a credential was read (and, as always, not kept). */
  onSecretValue?(at: string): void;
}

/** The scalar type of a string value read from a URL or header: integer, number, boolean or string. */
export function scalarTypeOf(raw: string): 'integer' | 'number' | 'boolean' | 'string' {
  if (/^-?(0|[1-9][0-9]{0,15})$/.test(raw)) return 'integer';
  if (/^-?(0|[1-9][0-9]{0,15})\.[0-9]{1,16}$/.test(raw)) return 'number';
  if (raw === 'true' || raw === 'false') return 'boolean';
  return 'string';
}

/** The types-only schema of a JSON value. */
export function inferSchema(value: unknown, context: InferContext, at = '$', depth = 0): JsonSchema {
  if (value === null) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  if (typeof value === 'string') {
    if (context.onSecretValue && value.length >= 8 && looksLikeCredential(value)) context.onSecretValue(at);
    return { type: 'string' };
  }
  if (depth >= INFER_LIMITS.maxDepth) {
    context.onTruncated(at);
    return {};
  }
  if (Array.isArray(value)) {
    let items: JsonSchema | null = null;
    const sample = value.length > INFER_LIMITS.maxArraySample ? value.slice(0, INFER_LIMITS.maxArraySample) : value;
    for (const item of sample) {
      const schema = inferSchema(item, context, `${at}[]`, depth + 1);
      items = items === null ? schema : mergeSchema(items, schema);
    }
    return items === null ? { type: 'array' } : { type: 'array', items };
  }
  if (typeof value === 'object') {
    const properties: Record<string, JsonSchema> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (looksLikeCredential(key)) {
        context.onSecretName(`${at}.<name>`);
        continue;
      }
      if (!NAME.test(key) || personalName(key)) {
        context.onTruncated(`${at}.<name>`);
        continue;
      }
      if (count >= INFER_LIMITS.maxProperties) {
        context.onTruncated(at);
        break;
      }
      count++;
      Object.defineProperty(properties, key, {
        value: inferSchema(entry, context, `${at}.${key}`, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { type: 'object', properties };
  }
  return {};
}

export const typesOf = (schema: JsonSchema): string[] =>
  typeof schema.type === 'string'
    ? [schema.type]
    : Array.isArray(schema.type)
      ? (schema.type as unknown[]).filter((type): type is string => typeof type === 'string')
      : [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The bound of the merges of one piece of evidence: how many schema nodes they may still add, and
 * where to report what was cut. One budget is shared by every merge of a log or a history read.
 */
export interface MergeBudget {
  nodes: number;
  onTruncated(at: string): void;
}

/** A budget of {@link INFER_LIMITS.maxMergedNodes} nodes. */
export function mergeBudget(onTruncated: (at: string) => void = () => undefined): MergeBudget {
  return { nodes: INFER_LIMITS.maxMergedNodes, onTruncated };
}

/** The nodes of a schema, counted up to `limit`. */
function countNodes(schema: JsonSchema, limit: number): number {
  let count = 0;
  const stack: unknown[] = [schema];
  while (stack.length > 0 && count <= limit) {
    const node = stack.pop();
    if (!isRecord(node)) continue;
    count++;
    if (isRecord(node.properties)) stack.push(...Object.values(node.properties));
    if (isRecord(node.items)) stack.push(node.items);
  }
  return count;
}

/** A deep copy of a types-only schema, so a merge never writes into a schema it was given. */
const copyOf = (schema: JsonSchema): JsonSchema => structuredClone(schema);

/**
 * Two types-only schemas of one value merged: objects by property, arrays by items, types united.
 * `into` is changed in place and returned (callers start from {@link mergeStart}, a copy they own);
 * `from` is only read. A merged object keeps at most {@link INFER_LIMITS.maxProperties} properties,
 * and with `budget` the nodes the merges add are bounded too; what does not fit is reported.
 */
export function mergeSchema(into: JsonSchema, from: JsonSchema, budget?: MergeBudget, depth = 0, at = '$'): JsonSchema {
  const ta = typesOf(into);
  const tb = typesOf(from);
  if (ta.length === 0) return copyOf(from);
  if (tb.length === 0 || depth > INFER_LIMITS.maxDepth) return into;
  if (ta.length === 1 && tb.length === 1 && ta[0] === tb[0]) {
    if (ta[0] === 'object') {
      if (!isRecord(into.properties)) into.properties = {};
      const target = into.properties as Record<string, JsonSchema>;
      const source = isRecord(from.properties) ? (from.properties as Record<string, JsonSchema>) : {};
      let count = Object.keys(target).length;
      for (const [key, right] of Object.entries(source)) {
        if (!isRecord(right)) continue;
        const left = Object.hasOwn(target, key) && isRecord(target[key]) ? (target[key] as JsonSchema) : undefined;
        if (left) {
          setOwn(target, key, mergeSchema(left, right, budget, depth + 1, `${at}.${key}`));
          continue;
        }
        if (count >= INFER_LIMITS.maxProperties) {
          budget?.onTruncated(at);
          break;
        }
        if (budget) {
          const nodes = countNodes(right, budget.nodes);
          if (nodes > budget.nodes) {
            budget.nodes = 0;
            budget.onTruncated(at);
            break;
          }
          budget.nodes -= nodes;
        }
        setOwn(target, key, copyOf(right));
        count++;
      }
      return into;
    }
    if (ta[0] === 'array') {
      const ia = isRecord(into.items) ? (into.items as JsonSchema) : undefined;
      const ib = isRecord(from.items) ? (from.items as JsonSchema) : undefined;
      if (ia && ib) into.items = mergeSchema(ia, ib, budget, depth + 1, `${at}[]`);
      else if (ib) into.items = copyOf(ib);
      return into;
    }
    return into;
  }
  const all = [...new Set([...ta, ...tb])].sort();
  if (all.every((type) => type === 'integer' || type === 'number')) return { type: 'number' };
  return { type: all };
}

/** The start of a fold of merges: a copy of the first schema, which the merges then change in place. */
export const mergeStart = (first: JsonSchema): JsonSchema => copyOf(first);

/**
 * The merge of `schemas` (at least one): a fold from a copy of the first, in place, under `budget`.
 * At most `limit` schemas are read; the rest are counted by the caller as evidence only.
 */
export function mergeAll(schemas: readonly JsonSchema[], budget: MergeBudget, limit = MAX_MERGED_SAMPLES): JsonSchema {
  let merged = mergeStart(schemas[0] as JsonSchema);
  const end = Math.min(schemas.length, limit);
  for (let index = 1; index < end; index++) merged = mergeSchema(merged, schemas[index] as JsonSchema, budget);
  if (schemas.length > limit) budget.onTruncated('$');
  return merged;
}

/** Observed schemas one merged schema (a body, an answer) folds at most. */
export const MAX_MERGED_SAMPLES = 200;

function setOwn(target: Record<string, JsonSchema>, key: string, value: JsonSchema): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Whether a value of `observed` type is accepted by a declared schema's type: no declared type accepts
 * anything, `number` accepts `integer`, and a string declared type accepts any scalar read from a URL.
 */
export function typeAccepted(declared: JsonSchema, observed: string, fromText: boolean): boolean {
  const types = typesOf(declared);
  if (types.length === 0) return true;
  if (types.includes(observed)) return true;
  if (observed === 'integer' && types.includes('number')) return true;
  // A URL or header carries text: a declared string accepts digits and `true` alike.
  if (fromText && types.includes('string')) return true;
  return false;
}

/** The declared type widened to accept `observed` as well. */
export function widened(declared: JsonSchema, observed: string): JsonSchema {
  const types = typesOf(declared);
  if (types.length === 0) return declared;
  const all = [...new Set([...types, observed])].sort();
  const { type: _type, ...rest } = declared;
  return { ...rest, type: all.length === 1 ? all[0] : all };
}
