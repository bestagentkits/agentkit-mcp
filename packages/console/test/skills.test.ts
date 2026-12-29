import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { claudeCommand } from '../src/app/pages/client-setup.js';
import { coreSkills } from '../src/app/pages/kit-skills.js';
import { readLibrary, skillPath } from '../src/app/pages/skill-library.js';
import { searchLink } from '../src/app/pages/skills.js';

describe('Console skill navigation', () => {
  it('groups shared Core skills once, preferring a ready kit over an unselected copy', () => {
    const shared = { identity: '@agentkit/plan', selected: false, ready: false };
    const other = { ...shared, identity: '@agentkit/synthetic-child' };
    const ready = { ...shared, selected: true, ready: true };
    expect(
      coreSkills([
        { kit: 'first', state: 'available', skills: [shared, other] },
        { kit: 'second', state: 'available', skills: [ready] },
      ]),
    ).toEqual([{ kit: 'second', skill: ready }]);
    expect(coreSkills([])).toEqual([]);
  });

  it('sends purchase checks and owner selections through the console proxy with the current revision and CSRF', async () => {
    const calls: { path: string; method: string; csrf: string | null; body: unknown }[] = [];
    const client = createClient({
      csrf: () => 'session-csrf',
      fetch: async (path, init) => {
        calls.push({
          path,
          method: init?.method ?? 'GET',
          csrf: new Headers(init?.headers).get('x-console-csrf'),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json({ revision: 1, kits: [] });
      },
    });
    await client.get('GET /skills/kits');
    const body = { revision: 1, kit: 'synthetic', identity: '@agentkit/example', enabled: true };
    await client.patch('PATCH /skills/kits', {}, body);
    expect(calls).toEqual([
      { path: '/console/api/v1/skills/kits', method: 'GET', csrf: null, body: null },
      { path: '/console/api/v1/skills/kits', method: 'PATCH', csrf: 'session-csrf', body },
    ]);
  });

  it('preserves canonical resource URLs in the quoted client command', () => {
    expect(claudeCommand('http://[::1]:8787/team%20mcp')).toBe(
      "claude mcp add --transport http agentkit 'http://[::1]:8787/team%20mcp'",
    );
    expect(claudeCommand("https://example.org/it's")).toContain("it'\"'\"'s");
  });
  it('keeps exact release references separate from normalized keywords', () => {
    expect(searchLink('@Acme')).toBe('/console/skills/store?q=acme');
    expect(searchLink(' React_native  hooks ')).toBe('/console/skills/store?q=react+native+hooks');
    expect(searchLink('@acme/notes@1.0.0-RC')).toBe('/console/skills/store?identity=%40acme%2Fnotes&version=1.0.0-RC');
  });

  it('reads all owner pages and sends the observed revision when removing a package', async () => {
    const calls: string[] = [];
    const client = createClient({
      fetch: async (url, init) => {
        calls.push(url);
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        const last = url.includes('offset=100');
        return Response.json({
          items: [{ identity: last ? '@acme/other' : '@acme/notes' }],
          nextOffset: last ? null : 100,
        });
      },
    });
    const result = await readLibrary(client);
    expect(result.ok && result.data.map((s) => s.identity)).toEqual(['@acme/notes', '@acme/other']);
    await client.del('DELETE /skills/library/{publisher}/{slug}', skillPath('@acme/notes'), { revision: 7 });
    expect(calls.at(-1)).toBe('/console/api/v1/skills/library/acme/notes?revision=7');
  });
});
