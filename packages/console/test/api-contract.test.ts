import { documentedOperations } from '@agentkit-mcp/core/openapi';
import { describe, expect, it } from 'vitest';
import { ENDPOINT_KEYS } from '../src/app/api.js';

describe('console API contract', () => {
  it('calls only routes the OpenAPI document describes', () => {
    const documented = new Set(documentedOperations());
    const undocumented = ENDPOINT_KEYS.filter((key) => !documented.has(key));
    expect(undocumented).toEqual([]);
  });

  it('lists each route once', () => {
    expect(new Set(ENDPOINT_KEYS).size).toBe(ENDPOINT_KEYS.length);
  });

  it('reads the health snapshot and Attention Inbox through the typed contract', () => {
    expect(ENDPOINT_KEYS).toContain('GET /observability/health/snapshot');
    expect(ENDPOINT_KEYS).toContain('GET /observability/incidents');
  });
});
