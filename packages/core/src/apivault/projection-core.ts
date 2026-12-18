import { DEFAULT_UPSTREAM_MAX_RESULT_BYTES } from '../config.js';

/**
 * Shared pieces of the projection engines: the typed error, the limits, the work budget and the
 * value helpers both syntaxes evaluate with. Every helper here walks iteratively and charges the
 * budget, so a deep or wide hostile value costs a bounded amount of work before it is refused.
 */

export type ProjectionErrorCode = 'invalid_projection' | 'projection_too_complex';
/** Which limit a `projection_too_complex` error passed. */
export type ProjectionLimit = 'expression_length' | 'expression_nodes' | 'nesting' | 'visits' | 'depth' | 'output';

/** A refused projection. Messages are engine-written and never quote the input value. */
export class ProjectionError extends Error {
  override name = 'ProjectionError';
  constructor(
    readonly code: ProjectionErrorCode,
    message: string,
    /** Offset in the expression of a syntax or type error, counted in UTF-16 code units from 0. */
    readonly position?: number,
    /** For `projection_too_complex`, the limit that was passed. */
    readonly limit?: ProjectionLimit,
  ) {
    super(message);
  }
}

export interface ProjectionLimits {
  /** Longest expression accepted, in UTF-16 code units. */
  maxExpressionLength: number;
  /** Most AST nodes one expression may parse into. */
  maxExpressionNodes: number;
  /** Deepest bracket, parenthesis and operand nesting of one expression. */
  maxNesting: number;
  /** Work budget of one evaluation: values visited, compared or produced. */
  maxVisits: number;
  /** Deepest value the engine walks into (recursive descent, equality, serialization). */
  maxDepth: number;
  /** Largest result, measured as the UTF-8 bytes of its JSON serialization. */
  maxOutputBytes: number;
}

/** Defaults: the result cap is the upstream result cap, so a projection never returns more than a call may. */
export const DEFAULT_PROJECTION_LIMITS: Readonly<ProjectionLimits> = Object.freeze({
  maxExpressionLength: 512,
  maxExpressionNodes: 256,
  maxNesting: 32,
  maxVisits: 200_000,
  maxDepth: 128,
  maxOutputBytes: DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
});

export function invalid(message: string, position: number): ProjectionError {
  return new ProjectionError('invalid_projection', message, position);
}

export function tooComplex(limit: ProjectionLimit, message: string): ProjectionError {
  return new ProjectionError('projection_too_complex', message, undefined, limit);
}

/** The work budget of one evaluation. */
export class Budget {
  private visits = 0;
  constructor(readonly limits: ProjectionLimits) {}

  charge(units = 1): void {
    this.visits += units;
    if (this.visits > this.limits.maxVisits) {
      throw tooComplex('visits', `The projection needs more than ${this.limits.maxVisits} steps on this value`);
    }
  }

  checkDepth(depth: number): void {
    if (depth > this.limits.maxDepth) {
      throw tooComplex('depth', `The projection reaches deeper than ${this.limits.maxDepth} levels`);
    }
  }
}

export type JsonObject = { [key: string]: unknown };

/** A JSON object (not an array, not null). Values come from `JSON.parse`, so no class instances. */
export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property only: `__proto__`, `constructor` and the like are plain data, never inherited. */
export function ownMember(value: unknown, name: string): { found: boolean; value: unknown } {
  if (isObject(value) && Object.hasOwn(value, name)) return { found: true, value: value[name] };
  return { found: false, value: undefined };
}

/** A null-prototype object built with defined properties, so no key can reach a prototype setter. */
export function newObject(entries: Iterable<readonly [string, unknown]>): JsonObject {
  const object = Object.create(null) as JsonObject;
  for (const [key, value] of entries) {
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return object;
}

/** Own enumerable values of an object, charged one step each. */
export function objectValues(value: JsonObject, budget: Budget): unknown[] {
  const keys = Object.keys(value);
  budget.charge(keys.length);
  return keys.map((key) => value[key]);
}

/**
 * Deep equality of two JSON values, iterative and charged per pair compared. Object key order does
 * not matter; array order does.
 */
export function deepEqual(a: unknown, b: unknown, budget: Budget): boolean {
  const stack: Array<[unknown, unknown, number]> = [[a, b, 0]];
  while (stack.length > 0) {
    const [x, y, depth] = stack.pop() as [unknown, unknown, number];
    budget.charge();
    budget.checkDepth(depth);
    if (x === y) continue;
    if (Array.isArray(x)) {
      if (!Array.isArray(y) || x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) stack.push([x[i], y[i], depth + 1]);
      continue;
    }
    if (isObject(x)) {
      if (!isObject(y)) return false;
      const keys = Object.keys(x);
      if (keys.length !== Object.keys(y).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(y, key)) return false;
        stack.push([x[key], y[key], depth + 1]);
      }
      continue;
    }
    // Distinct primitives (NaN never comes from JSON).
    return false;
  }
  return true;
}

/** UTF-8 bytes of a string as `JSON.stringify` writes it, quotes excluded, counted without allocating. */
function jsonStringBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) bytes += 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 6;
    } else if (code >= 0xd800 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}

/**
 * The UTF-8 bytes of `JSON.stringify(value)`, measured iteratively and refused as soon as it passes `maxBytes` or the depth limit. A value
 * that repeats one subtree many times (`[@, @, @]` nested) is measured as it would serialize, so the
 * expansion is caught here.
 */
export function measureOutput(value: unknown, budget: Budget, maxBytes = budget.limits.maxOutputBytes): number {
  let total = 0;
  const add = (bytes: number) => {
    total += bytes;
    if (total > maxBytes) {
      throw tooComplex('output', `The projection result is larger than ${maxBytes} bytes`);
    }
  };
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    budget.checkDepth(depth);
    if (typeof current === 'string') {
      // Check the cheap lower bound first so a huge string is refused before it is scanned.
      add(current.length + 2);
      add(jsonStringBytes(current) - current.length);
    } else if (Array.isArray(current)) {
      budget.charge();
      add(2 + Math.max(0, current.length - 1));
      for (let i = current.length - 1; i >= 0; i--) stack.push([current[i], depth + 1]);
    } else if (isObject(current)) {
      budget.charge();
      const keys = Object.keys(current);
      add(2 + Math.max(0, keys.length - 1));
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i] as string;
        stack.push([key, depth + 1]);
        add(1);
        stack.push([current[key], depth + 1]);
      }
    } else {
      budget.charge();
      add(current === undefined ? 4 : String(current).length);
    }
  }
  return total;
}

/**
 * The indices a slice selects, with Python semantics (RFC 9535 section 2.3.4.2.2 and the JMESPath
 * slice): negative bounds count from the end, out-of-range bounds are clamped, step 0 selects nothing.
 */
export function sliceIndices(
  length: number,
  start: number | null,
  end: number | null,
  step: number | null,
  budget: Budget,
): number[] {
  const by = step ?? 1;
  if (by === 0) return [];
  const normalize = (i: number) => (i >= 0 ? i : length + i);
  const indices: number[] = [];
  if (by > 0) {
    const lower = Math.min(Math.max(normalize(start ?? 0), 0), length);
    const upper = Math.min(Math.max(normalize(end ?? length), 0), length);
    for (let i = lower; i < upper; i += by) {
      budget.charge();
      indices.push(i);
    }
  } else {
    const upper = Math.min(Math.max(normalize(start ?? length - 1), -1), length - 1);
    const lower = Math.min(Math.max(end === null ? -1 : normalize(end), -1), length - 1);
    for (let i = upper; lower < i; i += by) {
      budget.charge();
      indices.push(i);
    }
  }
  return indices;
}

/** A JSON string body after its opening quote, JSON or single-quote escapes allowed. */
export function readQuoted(source: string, start: number, quote: '"' | "'"): { value: string; end: number } {
  let value = '';
  let i = start + 1;
  while (i < source.length) {
    const char = source[i] as string;
    if (char === quote) return { value, end: i + 1 };
    if (char === '\\') {
      const next = source[i + 1];
      const simple: Record<string, string> = {
        '"': '"',
        "'": "'",
        '\\': '\\',
        '/': '/',
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
      };
      if (next !== undefined && Object.hasOwn(simple, next)) {
        value += simple[next];
        i += 2;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
        value += String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      throw invalid('Invalid escape in a string', i);
    }
    if (char.charCodeAt(0) < 0x20) throw invalid('Control character in a string', i);
    value += char;
    i += 1;
  }
  throw invalid('Unterminated string', start);
}

/** A decimal integer that is a safe integer, or a syntax error at `position`. */
export function safeInteger(text: string, position: number): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw invalid('Integer out of range', position);
  return value;
}
