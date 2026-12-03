/**
 * SkillX canonical JSON (an RFC 8785 subset): object members sorted by UTF-16 code units, no
 * whitespace, integral numbers in plain form, only the quote, the backslash and C0 controls escaped,
 * everything else raw UTF-8. A served manifest or status document must be exactly the canonical
 * encoding of its own parsed value; any byte difference (whitespace, member order, a duplicate member,
 * an escape, a number form, a BOM, trailing bytes, invalid UTF-8) is refused.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

const encoder = new TextEncoder();
// ignoreBOM keeps a byte order mark in the decoded text, so JSON.parse refuses it.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const SHORT_ESCAPES: Record<string, string> = {
  '"': '\\"',
  '\\': '\\\\',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

function encodeString(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: C0 controls are exactly what must be escaped.
  return `"${s.replace(/["\\\u0000-\u001f]/g, (c) => SHORT_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

/** Canonical JSON text of a parsed JSON value. */
export function canonicalJson(value: JsonValue): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonical JSON cannot encode a non-finite number');
      return String(value);
    case 'string':
      return encodeString(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  // The default sort compares UTF-16 code units, which is the canonical member order.
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${encodeString(k)}:${canonicalJson(value[k] as JsonValue)}`).join(',')}}`;
}

/** Canonical UTF-8 bytes of a parsed JSON value. */
export function canonicalBytes(value: JsonValue): Uint8Array {
  return encoder.encode(canonicalJson(value));
}

/**
 * Parse `doc` and return its top-level object only when `doc` is byte-for-byte the canonical
 * encoding of that object. Throws a plain Error describing the first difference otherwise.
 */
export function parseCanonicalObject(doc: Uint8Array): JsonObject {
  const text = strictUtf8.decode(doc);
  const value = JSON.parse(text) as JsonValue;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('document is not a JSON object');
  }
  if (!bytesEqual(canonicalBytes(value), doc)) throw new Error('document differs from its canonical encoding');
  return value;
}

/** The canonical bytes of `obj` without its `signature` member: exactly what a SkillX signature covers. */
export function signingPayload(obj: JsonObject): Uint8Array {
  const { signature: _signature, ...unsigned } = obj;
  return canonicalBytes(unsigned);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
