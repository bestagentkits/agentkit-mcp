import { describe, expect, it } from 'vitest';
import { sample, sendArguments } from '../src/app/pages/api-vault-send.js';

const operation = {
  parameters: [
    { name: 'id', in: 'path', schema: { type: 'integer' } },
    { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'integer' } } },
    { name: 'limit', in: 'query', schema: { type: ['integer', 'null'] } },
  ],
};

describe('what a send carries', () => {
  it('starts a body with only the required and given fields', () => {
    const schema = {
      type: 'object',
      required: ['label'],
      properties: { label: { type: 'string' }, active: { type: 'boolean' }, plan: { default: 'pro' } },
    };
    expect(sample(schema)).toEqual({ label: '', plan: 'pro' });
  });

  it('types parameters by their schema and drops empty list items', () => {
    expect(sendArguments(operation, { id: '7', tags: '1, 2,', limit: '5' }, '')).toEqual({
      args: { id: 7, tags: [1, 2], limit: 5 },
    });
  });

  it('refuses a number it would silently change', () => {
    expect(sendArguments(operation, { id: '9007199254740993' }, '')).toHaveProperty('problem');
    expect(sendArguments(operation, {}, '{"id": 9007199254740993}')).toHaveProperty('problem');
    expect(sendArguments(operation, {}, '{"id": "9007199254740993"}')).toHaveProperty('args');
  });

  it('wraps GraphQL variables', () => {
    const graphql = { protocol: 'graphql' };
    expect(sendArguments(graphql, {}, '{"id":"1"}')).toEqual({ args: { variables: { id: '1' } } });
    expect(sendArguments(graphql, {}, '{}')).toEqual({ args: {} });
    expect(sendArguments(graphql, {}, '[1]')).toHaveProperty('problem');
  });
});
