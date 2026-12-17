import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffCollections, operationBreaking } from '../../src/apivault/diff.js';
import { parseYaml } from '../../src/apivault/import/yaml.js';
import { type RestOperation, validateOperation } from '../../src/apivault/model.js';
import { buildOpenApiDocument } from '../../src/openapi/document.js';

const op = (input: Record<string, unknown>): RestOperation =>
  validateOperation({ name: 'op', method: 'GET', path: '/x', risk: 'read', ...input } as never);

describe('breaking-change classification', () => {
  it('flags method, path, required, removed, moved and narrowed parameters', () => {
    const before = op({
      path: '/users/{id}',
      parameters: [
        { name: 'id', in: 'path', schema: { type: ['string', 'integer'] } },
        { name: 'q', in: 'query', schema: { type: 'string', maxLength: 50 } },
        { name: 'sort', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] } },
        { name: 'trace', in: 'query', schema: { type: 'string' } },
        { name: 'gone', in: 'query', schema: { type: 'string' } },
      ],
    });
    const after = op({
      method: 'HEAD',
      path: '/people/{id}',
      parameters: [
        { name: 'id', in: 'path', schema: { type: 'integer' } },
        { name: 'q', in: 'query', required: true, schema: { type: 'string', maxLength: 10 } },
        { name: 'sort', in: 'query', schema: { type: 'string', enum: ['asc'] } },
        { name: 'trace', in: 'header', schema: { type: 'string' } },
        { name: 'page', in: 'query', required: true, schema: { type: 'integer' } },
      ],
    });
    expect(operationBreaking(before, after).map((change) => `${change.code}:${change.at}`)).toEqual([
      'method_changed:method',
      'path_changed:path',
      'type_narrowed:id',
      'parameter_now_required:q',
      'type_narrowed:q',
      'type_narrowed:sort',
      'parameter_moved:trace',
      'parameter_added_required:page',
      'parameter_removed:gone',
    ]);
  });

  it('flags body changes at depth and leaves widenings alone', () => {
    const body = (schema: Record<string, unknown>, required = false) => ({ required, schema });
    const before = op({
      method: 'POST',
      risk: 'write',
      body: body({
        type: 'object',
        properties: { a: { type: 'integer' }, b: { type: 'object', properties: { c: { type: 'string' } } } },
      }),
    });
    const narrowed = op({
      method: 'POST',
      risk: 'write',
      body: body(
        {
          type: 'object',
          required: ['a'],
          additionalProperties: false,
          properties: {
            a: { type: 'integer' },
            b: { type: 'object', properties: { c: { type: 'string', format: 'email' } } },
          },
        },
        true,
      ),
    });
    expect(operationBreaking(before, narrowed).map((change) => `${change.code}:${change.at}`)).toEqual([
      'body_now_required:body',
      'type_narrowed:body',
    ]);
    const deeper = op({
      method: 'POST',
      risk: 'write',
      body: body({
        type: 'object',
        required: ['a'],
        properties: {
          a: { type: 'integer' },
          b: { type: 'object', properties: { c: { type: 'string', format: 'email' } } },
        },
      }),
    });
    expect(operationBreaking(before, deeper).map((change) => `${change.code}:${change.at}`)).toEqual([
      'body_property_required:body.a',
      'type_narrowed:body.b.c',
    ]);
    const widened = op({
      method: 'POST',
      risk: 'write',
      description: 'more text',
      body: body({ type: 'object', properties: { a: { type: 'number' }, b: { type: 'object' } } }),
    });
    expect(operationBreaking(before, widened)).toEqual([]);
    expect(operationBreaking(before, op({ method: 'POST', risk: 'write' })).map((change) => change.code)).toEqual([
      'body_removed',
    ]);
  });

  it('diffs operations and environments by name, with removals breaking', () => {
    const env = (name: string, baseUrl: string) => ({
      name,
      baseUrl,
      variables: {},
      credentialQuery: null,
      active: name === 'prod',
      ownCredential: false,
    });
    const diff = diffCollections(
      {
        operations: [op({ name: 'a' }), op({ name: 'b' })],
        environments: [env('prod', 'https://a.test'), env('dev', 'https://d.test')],
      },
      { operations: [op({ name: 'b', title: 'B' }), op({ name: 'c' })], environments: [env('prod', 'https://b.test')] },
    );
    expect(diff.operations).toEqual({
      added: ['c'],
      removed: ['a'],
      changed: [{ name: 'b', fields: ['title'], breaking: [] }],
      unchanged: 0,
    });
    expect(diff.environments).toEqual({
      added: [],
      removed: ['dev'],
      changed: [{ name: 'prod', fields: ['baseUrl'] }],
      unchanged: 0,
    });
    expect(diff.breaking).toEqual([
      { code: 'operation_removed', at: 'a', operation: 'a' },
      { code: 'environment_removed', at: 'dev', environment: 'dev' },
    ]);
  });
});

describe('YAML subset reader', () => {
  it('reads the committed OpenAPI document back to the value it was written from', () => {
    const text = readFileSync(fileURLToPath(new URL('../../../../docs/openapi.yaml', import.meta.url)), 'utf8');
    expect(parseYaml(text)).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument())));
  });

  it('reads block and flow collections, quoted, plain and block scalars and comments', () => {
    const text = [
      '# comment',
      '---',
      'a: 1',
      'b:',
      '  - x',
      '  - y: 2',
      '    z: "q\\n\\u00e9"',
      'c: |',
      '  line1',
      '    indented',
      'd: >-',
      '  folded',
      '  text',
      '',
      '  para',
      "e: [1, 'it''s', {f: g, h: [true, null]}]",
      'k: plain text # trailing',
      'url: https://x.test/a#frag',
      'i:',
      '- 1',
      '- - 2',
      '  - 3',
      "'quoted key': ~",
      'multi: first',
      '  second',
      'n: [',
      '  1,',
      '  2 ]',
      '...',
    ].join('\n');
    expect(parseYaml(text)).toEqual({
      a: 1,
      b: ['x', { y: 2, z: 'q\né' }],
      c: 'line1\n  indented\n',
      d: 'folded text\npara',
      e: [1, "it's", { f: 'g', h: [true, null] }],
      k: 'plain text',
      url: 'https://x.test/a#frag',
      i: [1, [2, 3]],
      'quoted key': null,
      multi: 'first second',
      n: [1, 2],
    });
  });
});
