/**
 * Canonical JSON: object keys sorted by UTF-16 code unit order, no whitespace, otherwise
 * `JSON.stringify` semantics (undefined/function members dropped from objects, `null` in arrays).
 * Two argument objects that serialize to the same upstream JSON produce the same string. Throws on
 * values JSON cannot represent faithfully: non-finite numbers, bigint, cycles and a top-level value
 * with no JSON form.
 */
export function canonicalJson(value: unknown): string {
  const out = encode(value, new Set());
  if (out === undefined) throw new TypeError('Value has no JSON representation');
  return out;
}

function encode(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('Non-finite numbers have no canonical JSON form');
      return JSON.stringify(value);
    case 'bigint':
      throw new TypeError('BigInt has no canonical JSON form');
    case 'object':
      break;
    default:
      return undefined;
  }
  const object = value as object;
  if (seen.has(object)) throw new TypeError('Cyclic value has no JSON form');
  seen.add(object);
  try {
    if (Array.isArray(object)) return `[${object.map((item) => encode(item, seen) ?? 'null').join(',')}]`;
    const record = object as Record<string, unknown>;
    const members: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const encoded = encode(record[key], seen);
      if (encoded !== undefined) members.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${members.join(',')}}`;
  } finally {
    seen.delete(object);
  }
}
