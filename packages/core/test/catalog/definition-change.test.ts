import { describe, expect, it } from 'vitest';
import { type ChangeReason, definitionChange } from '../../src/catalog/definition-change.js';

const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
/** `if` that always holds; from entries, because a literal with `then` reads as a promise. */
const conditional = (schema: unknown) =>
  Object.fromEntries([
    ['if', {}],
    ['then', schema],
  ]);
const text = { type: 'string' };
const number = { type: 'number' };

interface Parts {
  input?: unknown;
  output?: unknown;
  hints?: unknown;
  view?: string;
}
const definition = ({ input = object({ q: text }), output = null, hints = null, view }: Parts) => ({
  inputSchema: input,
  outputSchema: output,
  annotations: hints,
  view: view ?? null,
});
const change = (before: Parts, after: Parts) => definitionChange(definition(before), definition(after));

/** `[what changed, before, after]`, one per line of the tables below. */
type Case = [string, unknown, unknown];

const nested = (depth: number, leaf: unknown): unknown => (depth === 0 ? leaf : object({ a: nested(depth - 1, leaf) }));
const branching = (depth: number, leaf: unknown): unknown =>
  depth === 0 ? leaf : { anyOf: [branching(depth - 1, leaf), branching(depth - 1, { ...text, minLength: depth })] };

describe('definitionChange: input', () => {
  const compatible: Case[] = [
    ['nothing', object({ q: text }), object({ q: text })],
    ['wording', object({ q: { ...text, description: 'a' } }), object({ q: { ...text, description: 'b', title: 'Q' } })],
    ['key order', object({ a: text, b: text }), { properties: { b: text, a: text }, type: 'object' }],
    ['a new optional field', object({ q: text }), object({ q: text, limit: number })],
    [
      'a new optional field in a closed schema',
      object({ q: text }, { additionalProperties: false }),
      object({ q: text, limit: number }, { additionalProperties: false }),
    ],
    ['a required field turned optional', object({ q: text }, { required: ['q'] }), object({ q: text })],
    ['a wider type', object({ n: { type: 'integer' } }), object({ n: number })],
    ['another accepted type', object({ q: text }), object({ q: { type: ['string', 'null'] } })],
    ['another accepted branch', object({ q: text }), object({ q: { anyOf: [text, { type: 'null' }] } })],
    ['another enum value', object({ s: { enum: ['a'] } }), object({ s: { enum: ['b', 'a'] } })],
    ['a constant turned enum', object({ s: { const: 'a' } }), object({ s: { enum: ['a', 'b'] } })],
    ['enum turned free text', object({ s: { type: 'string', enum: ['a'] } }), object({ s: text })],
    ['looser limits', object({ n: { ...number, minimum: 1, maximum: 5 } }), object({ n: { ...number, minimum: 0 } })],
    ['a dropped pattern', object({ q: { ...text, pattern: '^a' } }), object({ q: text })],
    ['an opened schema', object({ q: text }, { additionalProperties: false }), object({ q: text })],
    [
      'wording under a reference',
      { $defs: { a: { ...text, description: 'x' } }, $ref: '#/$defs/a' },
      { $defs: { a: text }, $ref: '#/$defs/a' },
    ],
    [
      'wider items',
      object({ l: { type: 'array', items: { type: 'integer' } } }),
      object({ l: { type: 'array', items: number } }),
    ],
  ];
  it.each(compatible)('keeps %s compatible', (_what, before, after) => {
    expect(change({ input: before }, { input: after })).toEqual([]);
  });

  const breaking: Case[] = [
    ['a new required field', object({ q: text }), object({ q: text, id: text }, { required: ['id'] })],
    ['an optional field turned required', object({ q: text }), object({ q: text }, { required: ['q'] })],
    ['a removed field', object({ q: text, limit: number }), object({ q: text })],
    ['a renamed field', object({ q: text }), object({ query: text })],
    ['another type', object({ n: number }), object({ n: text })],
    ['a narrower type', object({ n: number }), object({ n: { type: 'integer' } })],
    ['a type where there was none', object({ n: {} }), object({ n: text })],
    ['a removed enum value', object({ s: { enum: ['a', 'b'] } }), object({ s: { enum: ['a'] } })],
    ['free text turned enum', object({ s: text }), object({ s: { ...text, enum: ['a'] } })],
    ['a stricter limit', object({ q: text }), object({ q: { ...text, maxLength: 5 } })],
    ['a new pattern', object({ q: text }), object({ q: { ...text, pattern: '^a' } })],
    ['another pattern', object({ q: { ...text, pattern: '^a' } }), object({ q: { ...text, pattern: '^b' } })],
    [
      'a new default',
      object({ dry: { type: 'boolean', default: true } }),
      object({ dry: { type: 'boolean', default: false } }),
    ],
    ['a closed schema', object({ q: text }), object({ q: text }, { additionalProperties: false })],
    ['a removed branch', object({ q: { anyOf: [text, number] } }), object({ q: { anyOf: [text] } })],
    [
      'a nested new required field',
      object({ o: object({ a: text }) }),
      object({ o: object({ a: text, b: text }, { required: ['b'] }) }),
    ],
    ['narrower items', object({ l: { type: 'array' } }), object({ l: { type: 'array', items: text } })],
    ['a keyword it does not compare', object({ q: text }), object({ q: text }, { dependentRequired: { q: ['x'] } })],
    [
      'a changed reference target',
      { $defs: { a: text }, $ref: '#/$defs/a' },
      { $defs: { a: number }, $ref: '#/$defs/a' },
    ],
    ['a field named like a keyword', object({ title: text }), object({ description: text })],
    ['a field named like a prototype member', object({}), object({ constructor: text }, { required: ['constructor'] })],
    ['a schema that accepts nothing', object({ q: text }), object({ q: false })],
    [
      'a narrower type for a name a map may hold',
      object({ l: { type: 'object', additionalProperties: text } }),
      object({ l: object({ env: { enum: ['prod'] } }, { additionalProperties: text }) }),
    ],
    [
      'a type for a name an explicitly open schema may hold',
      object({}, { additionalProperties: true }),
      object({ env: number }, { additionalProperties: true }),
    ],
    [
      'a type for a name a pattern covers',
      { type: 'object', patternProperties: { '^x-': text } },
      { type: 'object', patternProperties: { '^x-': text }, properties: { 'x-a': { enum: ['b'] } } },
    ],
    ['a type for a name that was only required', { required: ['id'] }, object({ id: number }, { required: ['id'] })],
    [
      'fields named only in branches that are gone',
      object({}, { anyOf: [object({ path: text }), object({ url: text })] }),
      object({}),
    ],
    ['an object that no longer names its fields', object({ o: object({ a: text }) }), object({ o: {} })],
    ['items that no longer name their fields', { type: 'array', items: object({ a: text }) }, { type: 'array' }],
    [
      'a type for a field that a branch names',
      object({}, { anyOf: [object({ z: text })] }),
      object({ z: { enum: ['a'] } }, { anyOf: [object({ z: text })] }),
    ],
    [
      'a type in a branch for a field the schema names',
      object({ z: text }, { anyOf: [object({ y: text })] }),
      object({ z: text }, { anyOf: [object({ y: text, z: { enum: ['a'] } })] }),
    ],
    [
      'a dropped keyword that made values count as evaluated',
      object({ q: text }, { additionalProperties: text, unevaluatedProperties: false }),
      object({ q: text }, { unevaluatedProperties: false }),
    ],
    [
      'a reference into text that only describes',
      { examples: [text], properties: { x: { $ref: '#/examples/0' } } },
      { examples: [number], properties: { x: { $ref: '#/examples/0' } } },
    ],
    [
      'a type for an inner field that allOf names',
      object({ d: object({ a: text }) }, { allOf: [object({ d: object({ limit: text }) })] }),
      object({ d: object({ a: text, limit: number }) }, { allOf: [object({ d: object({ limit: text }) })] }),
    ],
    [
      'an enum for an inner field that then names',
      object({ d: object({ a: text }) }, conditional(object({ d: object({ mode: { enum: ['x', 'y'] } }) }))),
      object(
        { d: object({ a: text, mode: { enum: ['x'] } }) },
        conditional(object({ d: object({ mode: { enum: ['x', 'y'] } }) })),
      ),
    ],
    [
      'an enum for a name that a map in a branch may hold',
      object({ d: object({ a: text }) }, { anyOf: [object({ d: { additionalProperties: text } })] }),
      object(
        { d: object({ a: text, e: { enum: ['p'] } }) },
        { anyOf: [object({ d: { additionalProperties: text } })] },
      ),
    ],
    [
      'types for a free-form inner object',
      object({ env: { type: 'object', description: 'Variables, name to value' } }),
      object({ env: object({ PORT: { type: 'integer' } }) }),
    ],
    [
      'types for free-form items',
      object({ rows: { type: 'array', items: { type: 'object' } } }),
      object({ rows: { type: 'array', items: object({ id: number }) } }),
    ],
    ['a dropped name that was only required', { type: 'object', required: ['id'] }, { type: 'object' }],
    [
      'another draft where the drafts read a keyword differently',
      object({ l: { type: 'array', items: [text] } }, { $schema: 'http://json-schema.org/draft-07/schema#' }),
      object({ l: { type: 'array', items: [text] } }, { $schema: 'https://json-schema.org/draft/2020-12/schema' }),
    ],
  ];
  it.each(breaking)('calls %s breaking', (_what, before, after) => {
    expect(change({ input: before }, { input: after })).toEqual(['input_changed']);
  });

  it('compares a tool with many fields', () => {
    const fields = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_${i}`, { ...text, maxLength: i }]));
    expect(change({ input: object(fields) }, { input: object({ ...fields, extra: text }) })).toEqual([]);
  });

  it('counts a schema too deep or too large to compare as breaking, and soon', () => {
    expect(change({ input: nested(10, text) }, { input: nested(10, { type: ['string', 'null'] }) })).toEqual([]);
    expect(change({ input: nested(80, text) }, { input: nested(80, { type: ['string', 'null'] }) })).toEqual([
      'input_changed',
    ]);
    const started = performance.now();
    expect(change({ input: branching(11, text) }, { input: branching(11, number) })).toEqual(['input_changed']);
    expect(performance.now() - started).toBeLessThan(2_000);
    // Few nodes, but one long text to read again for each of many branches; and more text than it reads at all.
    const long = '\n'.repeat(60_000);
    const branches = Array.from({ length: 5_000 }, (_, i) => ({ 'x-a': i }));
    const again = performance.now();
    expect(change({ input: { anyOf: [{ 'x-a': long }] } }, { input: { anyOf: branches } })).toEqual(['input_changed']);
    expect(change({ input: object({ q: { const: long.repeat(5) } }) }, { input: object({ q: {} }) })).toEqual([
      'input_changed',
    ]);
    expect(performance.now() - again).toBeLessThan(1_000);
  });
});

describe('definitionChange: output, hints and view', () => {
  const outputs: [string, unknown, unknown, ChangeReason[]][] = [
    ['a new promise', null, object({ id: text }), []],
    ['a new field', object({ id: text }), object({ id: text, name: text }), []],
    ['a field now always present', object({ id: text }), object({ id: text }, { required: ['id'] }), []],
    ['a narrower value', object({ n: number }), object({ n: { type: 'integer' } }), []],
    ['a dropped schema', object({ id: text }), null, ['output_changed']],
    ['a removed field', object({ id: text, name: text }), object({ id: text }), ['output_changed']],
    [
      'a field no longer always present',
      object({ id: text }, { required: ['id'] }),
      object({ id: text }),
      ['output_changed'],
    ],
    ['a new enum value', object({ s: { enum: ['a'] } }), object({ s: { enum: ['a', 'b'] } }), ['output_changed']],
    [
      'a new field a closed schema excludes',
      object({ id: text }, { additionalProperties: false }),
      object({ id: text, x: text }, { additionalProperties: false }),
      ['output_changed'],
    ],
  ];
  it.each(outputs)('output: %s', (_what, before, after, reasons) => {
    expect(change({ output: before }, { output: after })).toEqual(reasons);
  });

  const hints: [string, unknown, unknown, ChangeReason[]][] = [
    ['no longer read-only', { readOnlyHint: true }, { readOnlyHint: false }, ['hints_riskier']],
    ['no longer said to be read-only', { readOnlyHint: true }, null, ['hints_riskier']],
    ['now destructive', null, { destructiveHint: true }, ['hints_riskier']],
    ['no longer said to be harmless', { destructiveHint: false }, {}, ['hints_riskier']],
    ['no longer idempotent', { idempotentHint: true }, { idempotentHint: false }, ['hints_riskier']],
    ['now open world', { openWorldHint: false }, { openWorldHint: true }, ['hints_riskier']],
    ['a hint that is not a boolean', { readOnlyHint: true }, { readOnlyHint: 'true' }, ['hints_riskier']],
    ['now read-only', null, { readOnlyHint: true }, []],
    ['no longer destructive', { destructiveHint: true }, { destructiveHint: false }, []],
    ['a new title', { title: 'A' }, { title: 'B' }, []],
  ];
  it.each(hints)('hints: %s', (_what, before, after, reasons) => {
    expect(change({ hints: before }, { hints: after })).toEqual(reasons);
  });

  it('reports every reason, and a changed view link', () => {
    expect(change({ view: 'ui://a' }, { view: 'ui://b' })).toEqual(['view_changed']);
    expect(change({}, { view: 'ui://a', input: object({}), hints: { destructiveHint: true } })).toEqual([
      'input_changed',
      'hints_riskier',
      'view_changed',
    ]);
  });
});
