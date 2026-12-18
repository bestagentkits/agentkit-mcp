import { isCredentialName, looksLikeCredential } from '../literal-secrets.js';
import { isReservedHeader, OPERATION_NAME } from '../model.js';
import { isRecord, setOwn } from './structured.js';
import { IMPORT_LIMITS, ImportError, type Omissions } from './types.js';

/**
 * Helpers every import format shares: operation names and tags in the stored forms, bounded text,
 * JSON Schema cleaning (documentation keywords and examples dropped, OpenAPI 3.0 `nullable`
 * rewritten), local `$ref` resolution with cycle and expansion bounds, schemas inferred from JSON
 * samples (types only, never values), and the secret checks that keep credentials out of
 * definitions.
 */

/** `getUserById`, `Get user by id`, `GET /users/{id}` → `get_user_by_id`, `get_users_id`. */
export function operationName(raw: string): string {
  let name = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase()
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  if (!/^[a-z]/.test(name)) name = `op_${name}`;
  name = name.slice(0, 64).replace(/_+$/, '');
  return OPERATION_NAME.test(name) ? name : 'operation';
}

/** A name not yet in `taken` (adding `_2`, `_3`, ... within 64 characters), recorded as taken. */
export function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) {
    const tail = `_${suffix}`;
    name = `${base.slice(0, 64 - tail.length)}${tail}`;
  }
  taken.add(name);
  return name;
}

/** A tag in the stored form (`[a-z0-9][a-z0-9_-]{0,31}`), or null when nothing usable is left. */
export function tagName(raw: string): string | null {
  const tag = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return tag === '' ? null : tag;
}

export function tagsOf(raw: readonly unknown[]): string[] {
  const tags = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const tag = tagName(entry);
    if (tag) tags.add(tag);
    if (tags.size >= 16) break;
  }
  return [...tags];
}

/** Text cut to `max` characters (with an omission when cut), or undefined when empty. */
export function bounded(raw: unknown, max: number, omissions: Omissions, at: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (text === '') return undefined;
  if (text.length <= max) return text;
  omissions.add('truncated', at, `${at} was cut to ${max} characters`);
  return text.slice(0, max);
}

/** Whether a header, query parameter or variable must not be kept: it names or holds a secret. */
export function isSecret(name: string, value?: string): boolean {
  return isCredentialName(name) || (value !== undefined && looksLikeCredential(value));
}

/** Whether a header name carries a credential (the `Authorization`-like headers and API keys). */
export function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === 'authorization' || lower === 'proxy-authorization' || lower === 'x-api-key' || isCredentialName(name)
  );
}

/** Headers an import never turns into a fixed header or parameter, besides credentials. */
export function isOwnedHeader(name: string): boolean {
  return isReservedHeader(name) || name.toLowerCase() === 'content-type';
}

/** JSON Schema keywords kept on import; documentation, examples and vendor extensions are dropped. */
const SCHEMA_KEYWORDS = new Set([
  'type',
  'format',
  'enum',
  'const',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'items',
  'prefixItems',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxProperties',
  'minProperties',
  'required',
  'properties',
  'additionalProperties',
  'patternProperties',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'description',
  'title',
  'default',
  'nullable',
]);
/** Keywords whose value is a map of schemas. */
const SCHEMA_MAPS = new Set(['properties', 'patternProperties']);
/** Keywords whose value is a list of schemas. */
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
/** Keywords whose value is one schema. */
const SCHEMA_ONE = new Set(['items', 'additionalProperties', 'not']);

/**
 * Resolves local `#/...` JSON pointers of one document, with a budget over the whole import: each
 * value inlined from a reference counts, so references that fan out exponentially stop at the bound
 * (`import_too_complex`) instead of exhausting memory.
 */
export class RefResolver {
  private expanded = 0;
  constructor(private readonly root: unknown) {}

  /** The value `ref` points at, or undefined when it points nowhere. */
  target(ref: string): unknown {
    if (ref === '#') return this.root;
    let node: unknown = this.root;
    for (const raw of ref.slice(2).split('/')) {
      const key = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~');
      if (Array.isArray(node) && /^\d+$/.test(key)) node = node[Number(key)];
      else if (isRecord(node) && Object.hasOwn(node, key)) node = node[key];
      else return undefined;
    }
    return node;
  }

  /** Follow `$ref` hops (at most `maxRefDepth`) to a value that is not a reference. */
  deref(value: unknown): unknown {
    let node = value;
    for (let hops = 0; isRecord(node) && typeof node.$ref === 'string'; hops++) {
      if (hops >= IMPORT_LIMITS.maxRefDepth) {
        throw new ImportError('import_too_complex', `A $ref chain is longer than ${IMPORT_LIMITS.maxRefDepth} hops`);
      }
      node = this.target(node.$ref);
    }
    return node;
  }

  charge(count = 1): void {
    this.expanded += count;
    if (this.expanded > IMPORT_LIMITS.maxRefExpansion) {
      throw new ImportError(
        'import_too_complex',
        `Resolving references would produce more than ${IMPORT_LIMITS.maxRefExpansion} values`,
      );
    }
  }
}

/**
 * A schema with every local reference inlined and only {@link SCHEMA_KEYWORDS} kept. A reference
 * back into a schema being inlined (recursion) becomes `{}` with a `recursive_schema` omission;
 * `nullable: true` (OpenAPI 3.0) adds `"null"` to the type. Examples and defaults that look like a
 * credential are never kept.
 */
export function cleanSchema(
  raw: unknown,
  resolver: RefResolver,
  omissions: Omissions,
  at: string,
  stack: string[] = [],
  depth = 0,
): Record<string, unknown> {
  resolver.charge();
  if (depth > IMPORT_LIMITS.maxDepth) {
    throw new ImportError('import_too_complex', `A schema nests deeper than ${IMPORT_LIMITS.maxDepth} levels`);
  }
  if (isRecord(raw) && typeof raw.$ref === 'string') {
    const ref = raw.$ref;
    if (stack.includes(ref)) {
      omissions.add('recursive_schema', at, `${at} refers to itself; the recursive part accepts any value`);
      return {};
    }
    const target = resolver.target(ref);
    if (target === undefined) {
      omissions.add('schema_truncated', at, `${at} refers to a missing definition; it accepts any value`);
      return {};
    }
    return cleanSchema(target, resolver, omissions, at, [...stack, ref], depth + 1);
  }
  if (raw === true || !isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!SCHEMA_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAPS.has(key) && isRecord(value)) {
      const map: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(value)) {
        setOwn(map, name, cleanSchema(schema, resolver, omissions, at, stack, depth + 1));
      }
      out[key] = map;
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      out[key] = value.map((schema) => cleanSchema(schema, resolver, omissions, at, stack, depth + 1));
    } else if (SCHEMA_ONE.has(key) && (isRecord(value) || value === true)) {
      out[key] = cleanSchema(value, resolver, omissions, at, stack, depth + 1);
    } else if (SCHEMA_ONE.has(key) && value === false) {
      out[key] = false;
    } else if (key === 'default') {
      if (typeof value !== 'string' || !looksLikeCredential(value)) out[key] = value;
    } else if (key === 'nullable') {
    } else if (!SCHEMA_ONE.has(key) && !SCHEMA_LISTS.has(key) && !SCHEMA_MAPS.has(key)) {
      out[key] = value;
    }
  }
  if (raw.nullable === true) {
    const type = out.type;
    if (typeof type === 'string') out.type = [type, 'null'];
    else if (Array.isArray(type) && !type.includes('null')) out.type = [...type, 'null'];
  }
  return out;
}

/** Drop `null` from a parameter schema's type (a parameter is never sent as JSON null). */
export function parameterSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out = { ...schema };
  if (Array.isArray(out.type)) {
    const types = out.type.filter((type) => type !== 'null');
    out.type = types.length === 1 ? types[0] : types;
  }
  if (out.type === undefined) out.type = 'string';
  if (isRecord(out.items)) out.items = parameterSchema(out.items);
  return out;
}

/**
 * The JSON Schema of a JSON sample: types and structure only, never a value (a sample may hold
 * data or secrets). Arrays take their first item's schema.
 */
export function inferSchema(sample: unknown, depth = 0): Record<string, unknown> {
  if (depth > 16) return {};
  if (sample === null) return {};
  if (Array.isArray(sample)) {
    return sample.length > 0 ? { type: 'array', items: inferSchema(sample[0], depth + 1) } : { type: 'array' };
  }
  if (isRecord(sample)) {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sample).slice(0, 200)) {
      setOwn(properties, key, inferSchema(value, depth + 1));
    }
    return { type: 'object', properties };
  }
  if (typeof sample === 'number') return { type: Number.isInteger(sample) ? 'integer' : 'number' };
  if (typeof sample === 'boolean') return { type: 'boolean' };
  return { type: 'string' };
}

/** The serialized size of a value, in bytes. */
export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** Replace `{{name}}` Postman/variable references in JSON text by a placeholder string, so it parses. */
export function neutralizeTemplates(text: string): string {
  return text.replace(/"?\{\{[^{}]*\}\}"?/g, (match) => (match.startsWith('"') ? match : '"{{}}"'));
}
