import { describe, expect, it } from 'vitest';
import { hasNestedQuantifier, SCHEMA_LIMITS, validateArguments } from '../../src/modules/gateway/schema-validate.js';

describe('validateArguments', () => {
  it('accepts matching arguments and an empty schema', () => {
    expect(validateArguments({}, { anything: [1, { x: null }] })).toEqual({ ok: true });
    expect(validateArguments({ type: 'object', properties: { n: { type: 'integer', minimum: 1 } } }, { n: 2 })).toEqual(
      { ok: true },
    );
  });

  it('names the deepest failing JSON Pointer and the keyword', () => {
    const schema = {
      type: 'object',
      properties: { list: { type: 'array', items: { type: 'object', properties: { 'k~/': { type: 'string' } } } } },
    };
    const check = validateArguments(schema, { list: [{ 'k~/': 'a' }, { 'k~/': 3 }] });
    expect(check).toMatchObject({ ok: false, code: 'invalid_arguments', path: '/list/1/k~0~1', keyword: 'type' });
  });

  it('supports recursive local references that consume the instance', () => {
    const tree = {
      type: 'object',
      properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#' } } },
    };
    expect(validateArguments(tree, { name: 'a', children: [{ name: 'b', children: [{ name: 'c' }] }] })).toEqual({
      ok: true,
    });
    expect(validateArguments(tree, { children: [{ children: [{ name: 1 }] }] })).toMatchObject({
      path: '/children/0/children/0/name',
    });
  });

  it('honours the declared dialect', () => {
    // Draft-07 ignores siblings of $ref; 2020-12 applies them.
    const siblings = (dialect?: string) => ({
      ...(dialect ? { $schema: dialect } : {}),
      type: 'object',
      $defs: { any: {} },
      properties: { a: { $ref: '#/$defs/any', type: 'string' } },
    });
    expect(validateArguments(siblings('http://json-schema.org/draft-07/schema#'), { a: 1 })).toEqual({ ok: true });
    expect(validateArguments(siblings(), { a: 1 })).toMatchObject({ ok: false, code: 'invalid_arguments' });
    expect(validateArguments(siblings('https://json-schema.org/draft/2019-09/schema'), { a: 1 })).toMatchObject({
      ok: false,
    });
  });

  it('refuses schemas over the size and node limits', () => {
    const wide = {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`p${i}`, {}])),
    };
    expect(validateArguments(wide, {})).toMatchObject({ code: 'schema_unsupported', reason: 'too_large' });
    const big = { type: 'object', description: 'x'.repeat(SCHEMA_LIMITS.maxSchemaBytes) };
    expect(validateArguments(big, {})).toMatchObject({ code: 'schema_unsupported', reason: 'too_large' });
  });

  it('refuses invalid schemas and never surfaces validator internals', () => {
    expect(validateArguments([], {})).toMatchObject({ reason: 'invalid_schema' });
    expect(validateArguments({ properties: { a: 5 } }, {})).toMatchObject({ reason: 'invalid_schema' });
    expect(validateArguments({ properties: { a: { pattern: '(' } } }, {})).toMatchObject({ reason: 'invalid_schema' });
    const unresolved = validateArguments({ $ref: '#/nowhere' }, {});
    expect(unresolved).toMatchObject({ reason: 'unresolved_ref' });
    expect(JSON.stringify(unresolved)).not.toContain('github.com');
  });

  it('does not mutate the catalogued schema', () => {
    const schema = { type: 'object', properties: { a: { $ref: '#/$defs/a' } }, $defs: { a: { type: 'string' } } };
    const before = JSON.stringify(schema);
    validateArguments(schema, { a: 'x' });
    expect(JSON.stringify(schema)).toBe(before);
    expect(Object.getOwnPropertyNames(schema.properties.a)).toEqual(['$ref']);
  });
});

describe('hasNestedQuantifier', () => {
  it.each(['(a+)+', '^(\\w*\\s?)*$', '((ab)*)+', '(a{2,})*', '(x+y?)+z', '(?:[a-z]+\\.)+'])('flags %s', (p) => {
    expect(hasNestedQuantifier(p)).toBe(true);
  });

  it.each(['^[a-z]+$', '^(\\d{1,3}\\.){3}\\d{1,3}$', '(abc)+', '\\(a+\\)+', '[(a+)]+', '^(foo|bar)*$', '(a+)?'])(
    'accepts %s',
    (p) => {
      expect(hasNestedQuantifier(p)).toBe(false);
    },
  );
});
