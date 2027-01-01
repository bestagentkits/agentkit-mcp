import type { SavedSkillView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { NAV, navLock, TITLES } from '../src/app/app.js';
import { readFacts, savedBy, waitingFirst } from '../src/app/pages/memory.js';
import { href, parseRoute } from '../src/app/router.js';

const skill = (name: string, waiting: boolean): SavedSkillView => {
  const text = { description: 'd', instructions: 'i', savedBy: 'agent', savedAt: 1 };
  return { name, uri: `skill://saved/${name}/SKILL.md`, active: text, waiting: waiting ? text : null, revision: 1 };
};

describe('Console memory page', () => {
  it('is a page under Skills that needs management access', () => {
    expect(parseRoute('/console/memory')).toEqual({ page: 'memory' });
    expect(href('/memory')).toBe('/console/memory');
    expect(TITLES.memory).toBe('Memory');
    const section = NAV.find((entry) => entry.items.some((item) => item.path === '/memory'));
    expect(section?.area).toBe('skills');
    const item = section?.items.find((entry) => entry.path === '/memory');
    expect(item && navLock(item, [], ['mcp:manage'])).toBe('needs mcp:manage');
    expect(item && navLock(item, ['mcp:manage'], ['mcp:manage'])).toBeNull();
  });

  it('puts skills waiting for the owner first and hides opaque client ids', () => {
    const names = waitingFirst([skill('b', false), skill('c', true), skill('a', false)]).map((s) => s.name);
    expect(names).toEqual(['c', 'a', 'b']);
    expect(savedBy('claude')).toBe('claude');
    expect(savedBy('0b9f3c52-6a1e-4f0a-9d3b-2f6c1a7e8d90')).toBe('one of your agents');
  });

  it('reads every page of facts, and approves, discards and deletes through the console proxy', async () => {
    const calls: { path: string; method: string; csrf: string | null; body: unknown }[] = [];
    const client = createClient({
      csrf: () => 'session-csrf',
      fetch: async (path, init) => {
        const method = init?.method ?? 'GET';
        calls.push({
          path,
          method,
          csrf: new Headers(init?.headers).get('x-console-csrf'),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (method !== 'GET') return new Response(null, { status: 204 });
        const last = path.includes('offset=100');
        return Response.json({ items: [{ id: last ? 'two' : 'one' }], nextOffset: last ? null : 100, total: 2 });
      },
    });
    const facts = await readFacts(client, 'cua hang');
    expect(facts.ok && facts.data.map((fact) => fact.id)).toEqual(['one', 'two']);
    expect(calls[0]?.path).toBe('/console/api/v1/memory/facts?q=cua+hang&limit=100&offset=0');

    await client.post('POST /memory/skills/{name}/approve', { name: 'weekly' }, { revision: 3 });
    await client.del('DELETE /memory/skills/{name}', { name: 'weekly' }, { revision: 3, waiting: 'true' });
    await client.del('DELETE /memory/facts/{factId}', { factId: 'one' });
    expect(calls.slice(2)).toEqual([
      {
        path: '/console/api/v1/memory/skills/weekly/approve',
        method: 'POST',
        csrf: 'session-csrf',
        body: { revision: 3 },
      },
      {
        path: '/console/api/v1/memory/skills/weekly?revision=3&waiting=true',
        method: 'DELETE',
        csrf: 'session-csrf',
        body: null,
      },
      { path: '/console/api/v1/memory/facts/one', method: 'DELETE', csrf: 'session-csrf', body: null },
    ]);
  });
});
