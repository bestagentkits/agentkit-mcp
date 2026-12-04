/**
 * A small, deterministic YAML 1.2 writer for JSON-compatible values, enough for the committed
 * OpenAPI document. Keys keep insertion order. Strings that could read as another type or carry
 * YAML syntax are written as JSON strings, which YAML 1.2 parses identically.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const PLAIN = /^[A-Za-z_/][A-Za-z0-9_./{}-]*$/;
const RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~']);

function scalar(value: string | number | boolean | null): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('YAML: non-finite number');
    return String(value);
  }
  return PLAIN.test(value) && !RESERVED.has(value.toLowerCase()) ? value : JSON.stringify(value);
}

const isEmpty = (value: Json): boolean =>
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0);

const inline = (value: Json): string | null => {
  if (value === null || typeof value !== 'object') return scalar(value);
  if (isEmpty(value)) return Array.isArray(value) ? '[]' : '{}';
  return null;
};

function lines(value: Json, indent: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const simple = inline(item);
      if (simple !== null) return [`${indent}- ${simple}`];
      const [first = '', ...rest] = lines(item, `${indent}  `);
      return [`${indent}- ${first.slice(indent.length + 2)}`, ...rest];
    });
  }
  if (value === null || typeof value !== 'object') return [`${indent}${scalar(value)}`];
  return Object.entries(value).flatMap(([key, item]) => {
    const name = scalar(key);
    const simple = inline(item);
    return simple !== null ? [`${indent}${name}: ${simple}`] : [`${indent}${name}:`, ...lines(item, `${indent}  `)];
  });
}

export function toYaml(value: unknown): string {
  const json = JSON.parse(JSON.stringify(value)) as Json;
  const simple = inline(json);
  return `${simple ?? lines(json, '').join('\n')}\n`;
}
