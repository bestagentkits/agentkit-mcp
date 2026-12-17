import { describe, expect, it } from 'vitest';
import {
  breaksBetween,
  compatibility,
  SCHEMA_SUBSET_LIMITS,
  subsetRefusal,
} from '../../src/functions/schema-compat.js';
import { signatureOf } from '../../src/functions/signature.js';
import { diffSources } from '../../src/functions/source-diff.js';

const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
const str = { type: 'string' };

describe('function schema subset', () => {
  it('accepts the subset and names the first unsupported keyword by path', () => {
    expect(subsetRefusal(obj({ a: str }, { required: ['a'] }), 'inputSchema')).toBeNull();
    expect(subsetRefusal({ type: 'string' }, 'inputSchema')).toMatch(/object/);
    expect(subsetRefusal(obj({ a: { $ref: '#/x' } }), 'inputSchema')).toContain('inputSchema.properties.a.$ref');
    expect(subsetRefusal(obj({ a: { oneOf: [str] } }), 'outputSchema')).toContain('outputSchema.properties.a.oneOf');
  });

  it('refuses schemas past the depth and size caps', () => {
    let deep: Record<string, unknown> = str;
    for (let i = 0; i <= SCHEMA_SUBSET_LIMITS.maxDepth; i += 1) deep = obj({ a: deep });
    expect(subsetRefusal(deep, 'inputSchema')).not.toBeNull();
    const many = Object.fromEntries(
      Array.from({ length: SCHEMA_SUBSET_LIMITS.maxProperties + 1 }, (_, i) => [`p${i}`, str]),
    );
    expect(subsetRefusal(obj(many), 'inputSchema')).not.toBeNull();
  });
});

describe('function schema compatibility', () => {
  const closed = obj({ text: str }, { required: ['text'], additionalProperties: false });

  it('allows a new optional input on a closed object and refuses a new required one', () => {
    const widened = obj({ text: str, lang: str }, { required: ['text'] });
    expect(
      compatibility({ inputSchema: closed, outputSchema: obj({}) }, { inputSchema: widened, outputSchema: obj({}) }),
    ).toMatchObject({ input: [], output: [], breaking: false });
    const required = { ...widened, required: ['text', 'lang'] };
    expect(breaksBetween(closed, required)).toEqual([{ path: '$.lang', code: 'property_required' }]);
  });

  it('treats a typed new property on an open object as a narrowing', () => {
    const open = obj({ text: str }, { required: ['text'] });
    expect(breaksBetween(open, obj({ text: str, lang: str }, { required: ['text'] }))).toEqual([
      { path: '$.lang', code: 'type_not_covered' },
    ]);
  });

  it('detects narrowed types, enums, bounds and patterns', () => {
    expect(breaksBetween(obj({ n: { type: 'number' } }), obj({ n: { type: 'integer' } }))).toEqual([
      { path: '$.n', code: 'type_not_covered' },
    ]);
    expect(breaksBetween(obj({ n: { type: 'integer' } }), obj({ n: { type: 'number' } }))).toEqual([]);
    expect(breaksBetween(obj({ e: { enum: ['a', 'b'] } }), obj({ e: { enum: ['a'] } }))).toEqual([
      { path: '$.e', code: 'value_not_covered' },
    ]);
    expect(breaksBetween(obj({ e: { enum: ['a'] } }), obj({ e: { enum: ['a', 'b'] } }))).toEqual([]);
    expect(
      breaksBetween(obj({ s: { type: 'string', maxLength: 10 } }), obj({ s: { type: 'string', maxLength: 5 } })),
    ).toEqual([{ path: '$.s', code: 'bound_not_covered' }]);
    expect(breaksBetween(obj({ s: { type: 'string' } }), obj({ s: { type: 'string', pattern: '^a' } }))).toEqual([
      { path: '$.s', code: 'pattern_not_covered' },
    ]);
  });

  it('refuses closing an object that used to accept any property', () => {
    expect(breaksBetween(obj({}), obj({}, { additionalProperties: false }))).toEqual([
      { path: '$.*', code: 'property_not_allowed' },
    ]);
  });

  it('checks outputs in the other direction: a newly optional output breaks consumers', () => {
    const before = { inputSchema: closed, outputSchema: obj({ said: str }, { required: ['said'] }) };
    const after = { inputSchema: closed, outputSchema: obj({ said: str }) };
    expect(compatibility(before, after)).toMatchObject({
      input: [],
      output: [{ path: '$.said', code: 'property_required' }],
      breaking: true,
    });
    // Adding a required output is compatible.
    const more = { inputSchema: closed, outputSchema: obj({ said: str, n: str }, { required: ['said', 'n'] }) };
    expect(compatibility(before, more).breaking).toBe(false);
  });

  it('ignores annotations', () => {
    expect(breaksBetween(obj({ a: { ...str, description: 'x' } }), obj({ a: { ...str, title: 'y' } }))).toEqual([]);
  });
});

describe('function signatures and source diffs', () => {
  it('writes a TypeScript declaration from the two schemas', () => {
    expect(
      signatureOf(
        'say',
        obj({ text: str, n: { type: 'integer' } }, { required: ['text'] }),
        obj({ items: { type: 'array', items: str } }, { required: ['items'] }),
      ),
    ).toBe('declare function say(input: { text: string; n?: number }): Promise<{ items: Array<string> }>;');
  });

  it('counts changed lines and keeps context, and truncates huge diffs', () => {
    const diff = diffSources('a\nb\nc', 'a\nB\nc');
    expect(diff).toMatchObject({ added: 1, removed: 1, truncated: false });
    expect(diff.lines).toEqual(['  a', '- b', '+ B', '  c']);
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
    const other = Array.from({ length: 3000 }, (_, i) => `other ${i}`).join('\n');
    expect(diffSources(big, other).truncated).toBe(true);
  });
});
