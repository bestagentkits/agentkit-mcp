import { expect, it } from 'vitest';
import { exampleArguments, managementLink } from '../src/app/pages/tool-inspector.js';
import { pageRefinement, toolFilters } from '../src/app/pages/tools.js';

it('generates editable JSON without using upstream example or default values', () => {
  const properties = {
    id: { type: 'integer', default: 51233 },
    nested: { type: 'object', properties: { visible: { type: 'boolean' } } },
    ['__proto__']: { type: 'string', examples: ['upstream text'] },
    tags: { type: 'array' },
  };
  expect(JSON.parse(exampleArguments({ properties }))).toEqual({
    id: 0,
    nested: { visible: false },
    ['__proto__']: '<value>',
    tags: [],
  });
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [String(i), {}]));
  const sample = JSON.parse(exampleArguments({ properties: many, required: ['99'] }));
  expect(Object.keys(sample)).toHaveLength(32);
  expect(sample['99']).toBe('<value>');
});

it('preserves valid URL filters and links directly to a tool beyond the first server page', () => {
  expect(toolFilters(new URLSearchParams('q=+field+&connectionId=server&risk=bad&state=stale'))).toEqual({
    q: 'field',
    connectionId: 'server',
    risk: '',
    state: 'stale',
  });
  expect(managementLink({ connectionIndex: 59, connectionId: 'server', name: 'a/b' })).toBe(
    '/console/connections/server?tool=a%2Fb&toolsOffset=50',
  );
});

it('keeps owner access refinements out of the REST catalog query', () => {
  for (const value of ['approval_required', 'allow', 'deny', 'included', 'excluded', 'pinned', 'app']) {
    const query = new URLSearchParams({ refine: value });
    expect(pageRefinement(query)).toBe(value);
    expect(toolFilters(query)).not.toHaveProperty('refine');
  }
  expect(pageRefinement(new URLSearchParams('refine=invalid'))).toBe('');
});
