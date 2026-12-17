import { looksLikeCredential } from '../literal-secrets.js';

/**
 * Schema inference of the sync suggestions (ADR 0045): JSON values become JSON Schemas of their
 * **types only**, never their values (no example, enum, default, format or pattern is ever taken),
 * so a secret a log or a payload still holds can never reach a stored schema. Every walk is bounded
 * (depth, properties per object, items sampled per array) and linear in what it reads.
 *
 * Object keys are kept as property names; a key that itself looks like a credential (a JWT or a
 * bearer value used as a key) is reported to the caller through `onSecretName`, which refuses the
 * evidence, because a name cannot be dropped without changing the schema it names.
 */

export type JsonSchema = Record<string, unknown>;

export const INFER_LIMITS = {
  maxDepth: 8,
  maxProperties: 64,
  maxArraySample: 20,
  maxNameChars: 64,
} as const;

/** A property name safe to keep: printable, bounded. */
const NAME = /^[\x21-\x7e][\x20-\x7e]{0,63}$/;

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
      if (!NAME.test(key)) {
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

/** Two types-only schemas of one value merged: objects by property, arrays by items, types united. */
export function mergeSchema(a: JsonSchema, b: JsonSchema, depth = 0): JsonSchema {
  const ta = typesOf(a);
  const tb = typesOf(b);
  if (ta.length === 0) return b;
  if (tb.length === 0 || depth > INFER_LIMITS.maxDepth) return a;
  if (ta.length === 1 && tb.length === 1 && ta[0] === tb[0]) {
    if (ta[0] === 'object') {
      const pa = isRecord(a.properties) ? a.properties : {};
      const pb = isRecord(b.properties) ? b.properties : {};
      const properties: Record<string, JsonSchema> = {};
      for (const key of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
        const left = isRecord(pa[key]) ? (pa[key] as JsonSchema) : undefined;
        const right = isRecord(pb[key]) ? (pb[key] as JsonSchema) : undefined;
        Object.defineProperty(properties, key, {
          value: left && right ? mergeSchema(left, right, depth + 1) : (left ?? right ?? {}),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return { type: 'object', properties };
    }
    if (ta[0] === 'array') {
      const ia = isRecord(a.items) ? (a.items as JsonSchema) : undefined;
      const ib = isRecord(b.items) ? (b.items as JsonSchema) : undefined;
      if (ia && ib) return { type: 'array', items: mergeSchema(ia, ib, depth + 1) };
      return ia || ib ? { type: 'array', items: (ia ?? ib) as JsonSchema } : { type: 'array' };
    }
    return a;
  }
  const all = [...new Set([...ta, ...tb])].sort();
  if (all.every((type) => type === 'integer' || type === 'number')) return { type: 'number' };
  return { type: all };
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
