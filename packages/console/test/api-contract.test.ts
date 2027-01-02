import { CONSOLE_CHANGES, consoleChange } from '@agentkit-mcp/core';
import { documentedOperations } from '@agentkit-mcp/core/openapi';
import { describe, expect, it } from 'vitest';
import { ENDPOINT_KEYS, UPLOAD_ROUTES } from '../src/app/api.js';

describe('console API contract', () => {
  it('calls only routes the OpenAPI document describes', () => {
    const documented = new Set(documentedOperations());
    const undocumented = ENDPOINT_KEYS.filter((key) => !documented.has(key));
    expect(undocumented).toEqual([]);
  });

  it('lists each route once', () => {
    expect(new Set(ENDPOINT_KEYS).size).toBe(ENDPOINT_KEYS.length);
  });

  it('names every change the console makes, and the gateway replays exactly those', () => {
    const changes = [...ENDPOINT_KEYS.filter((key) => !key.startsWith('GET ')), ...UPLOAD_ROUTES];
    const sample = (key: string) => {
      const [method = '', path = ''] = key.split(' ');
      return [method, `/api/v1${path.replace(/\{[A-Za-z]+\}/g, 'x1')}`] as const;
    };
    // Every change the client can send is one the proxy replays...
    for (const key of changes) expect(consoleChange(...sample(key)), key).toBeDefined();
    // ...and every change the proxy replays is one the client sends.
    const covered = new Set(changes.map((key) => consoleChange(...sample(key))));
    expect(CONSOLE_CHANGES.filter((change) => !covered.has(change))).toEqual([]);
  });

  it('may name an issue and send its agent new directions, and nothing that starts a run', () => {
    const fields = consoleChange('POST', '/api/v1/swarm/runs/run_1/commands')?.fields;
    expect(fields).toEqual(['action', 'requestId', 'decision', 'capMicros', 'issue', 'before', 'text']);
    expect(consoleChange('POST', '/api/v1/swarm/runs')).toBeUndefined();
  });

  it('reads the health snapshot and Attention Inbox through the typed contract', () => {
    expect(ENDPOINT_KEYS).toContain('GET /observability/health/snapshot');
    expect(ENDPOINT_KEYS).toContain('GET /observability/incidents');
  });
});
