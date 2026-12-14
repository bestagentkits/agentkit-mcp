import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { claudeCommand } from '../src/app/pages/client-setup.js';
import { readLibrary, skillPath } from '../src/app/pages/skill-library.js';
import { searchLink } from '../src/app/pages/skills.js';

describe('Console skill navigation', () => {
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
