import { documentedOperations } from '@agentkit-mcp/core/openapi';
import { describe, expect, it } from 'vitest';
import { ENDPOINT_KEYS, OPTIONAL_PATHS } from '../src/app/api.js';

describe('console API contract', () => {
  it('calls only routes the OpenAPI document describes', () => {
    const documented = new Set(documentedOperations());
    const undocumented = ENDPOINT_KEYS.filter((key) => !documented.has(key));
    expect(undocumented).toEqual([]);
  });

  it('lists each route once', () => {
    expect(new Set(ENDPOINT_KEYS).size).toBe(ENDPOINT_KEYS.length);
  });

  it('only probes routes outside the typed contract', () => {
    const documented = new Set(documentedOperations());
    for (const path of Object.values(OPTIONAL_PATHS)) expect(documented.has(`GET ${path}`)).toBe(false);
  });
});
