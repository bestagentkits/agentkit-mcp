import { IMPORT_LIMITS, ImportError } from './types.js';
import { parseYaml } from './yaml.js';

/**
 * Parse a JSON or YAML import document within the import bounds: size first, then a linear scan of
 * JSON nesting before `JSON.parse` sees it (so a hostile document cannot exhaust the stack), then a
 * walk that counts every value, bounds each array and object, and refuses any `$ref` that is not a
 * local `#/` pointer. Nothing is ever fetched.
 */

const encoder = new TextEncoder();

export function documentBytes(text: string): number {
  return encoder.encode(text).byteLength;
}

export function assertDocumentSize(text: string): void {
  if (documentBytes(text) > IMPORT_LIMITS.maxDocumentBytes) {
    throw new ImportError('import_too_large', `The document exceeds ${IMPORT_LIMITS.maxDocumentBytes} bytes`);
  }
}

/** Refuse JSON nested deeper than the bound, without recursion: one pass over the text. */
export function assertJsonDepth(text: string, limit: number = IMPORT_LIMITS.maxDepth): void {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    if (inString) {
      if (char === 0x5c) index++;
      else if (char === 0x22) inString = false;
      continue;
    }
    if (char === 0x22) inString = true;
    else if (char === 0x7b || char === 0x5b) {
      if (++depth > limit)
        throw new ImportError('import_too_complex', `The document nests deeper than ${limit} levels`);
    } else if (char === 0x7d || char === 0x5d) depth--;
  }
}

/** Parse JSON within the bounds; a syntax error is `invalid_import`. */
export function parseBoundedJson(text: string): unknown {
  assertDocumentSize(text);
  assertJsonDepth(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ImportError('invalid_import', 'The document is not valid JSON');
  }
  assertShape(value);
  return value;
}

/** Parse JSON (when the text starts like JSON) or the YAML subset, within the bounds. */
export function parseStructured(text: string): unknown {
  const start = text.trimStart()[0];
  if (start === '{' || start === '[') return parseBoundedJson(text);
  assertDocumentSize(text);
  const value = parseYaml(text);
  assertShape(value);
  return value;
}

/**
 * Walk a parsed document: at most {@link IMPORT_LIMITS} `maxNodes` values, `maxCollectionItems` per
 * array or object, `maxDepth` levels; every `$ref` string must be a local pointer (`#` or `#/...`).
 */
export function assertShape(root: unknown): void {
  let nodes = 0;
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    if (++nodes > IMPORT_LIMITS.maxNodes) {
      throw new ImportError('import_too_complex', `The document holds more than ${IMPORT_LIMITS.maxNodes} values`);
    }
    if (value === null || typeof value !== 'object') continue;
    if (depth >= IMPORT_LIMITS.maxDepth) {
      throw new ImportError('import_too_complex', `The document nests deeper than ${IMPORT_LIMITS.maxDepth} levels`);
    }
    const entries = Array.isArray(value) ? value : Object.values(value);
    if (entries.length > IMPORT_LIMITS.maxCollectionItems) {
      throw new ImportError(
        'import_too_complex',
        `An array or object holds more than ${IMPORT_LIMITS.maxCollectionItems} entries`,
      );
    }
    if (!Array.isArray(value) && Object.hasOwn(value, '$ref')) {
      const ref = (value as Record<string, unknown>).$ref;
      if (typeof ref === 'string' && ref !== '#' && !ref.startsWith('#/')) {
        throw new ImportError(
          'unsupported_ref',
          'The document refers to another document ($ref outside "#/"); only local references are resolved and nothing is fetched',
        );
      }
    }
    for (const entry of entries) stack.push({ value: entry, depth: depth + 1 });
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Set a property safely: a key such as `__proto__` becomes an own data property, never a prototype. */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
