import { describe, expect, it } from 'vitest';
import { docText, schemaType, sdkDeclarations } from '../../src/codemode/type-declarations.js';

describe('Code Mode declarations: JSON Schema to TypeScript', () => {
  it('maps the common keywords', () => {
    expect(schemaType({ type: 'string' })).toBe('string');
    expect(schemaType({ type: 'integer' })).toBe('number');
    expect(schemaType({ type: ['string', 'null'] })).toBe('(string | null)');
    expect(schemaType({ enum: ['a', 'b', 1] })).toBe('("a" | "b" | 1)');
    expect(schemaType({ const: 'x' })).toBe('"x"');
    expect(schemaType({ type: 'array', items: { type: 'string' } })).toBe('string[]');
    expect(schemaType({ anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe('(string | number)');
    expect(schemaType({ type: 'object' })).toBe('Record<string, unknown>');
    expect(schemaType({ $ref: '#/defs/x' })).toBe('unknown');
    expect(
      schemaType({ type: 'object', properties: { id: { type: 'string' }, 'odd-key': {} }, required: ['id'] }),
    ).toBe('{\n  id: string;\n  "odd-key"?: unknown;\n}');
  });

  it('stops at a bounded depth instead of following a deep schema', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 50; i++) schema = { type: 'object', properties: { a: schema } };
    const text = schemaType(schema);
    expect(text).toContain('unknown');
    expect(text.split('\n').length).toBeLessThan(30);
  });

  it('cannot be broken out of by a description or a name', () => {
    expect(docText('a */ b')).toBe('a * / b');
    const text = sdkDeclarations([
      {
        server: 'x"; declare const y: 1; "',
        tool: '*/ evil',
        description: '*/ declare const pwned: true; /*',
        risk: 'read',
        inputSchema: { type: 'object' },
        outputSchema: null,
      },
    ]);
    expect(text).toContain('"x\\"; declare const y: 1; \\""');
    expect(text).toContain('"*/ evil"(args');
    expect(text).not.toContain('*/ declare const pwned');
  });
});
