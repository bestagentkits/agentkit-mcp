import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { sha256Hex } from '../src/tools/skill-compat-tools.js';
import { connectClient, createTestApp, RESOURCE, rpc } from './helpers.js';

async function readSse(res: Response) {
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

describe('static skill provider', () => {
  it('publishes digests that match the file bytes', async () => {
    const provider = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const entries = await provider.list(undefined);
    expect(entries.length).toBeGreaterThanOrEqual(5);
    for (const entry of entries) {
      expect(entry.uri).toMatch(/^skill:\/\/[a-z0-9-]+\/SKILL\.md$/);
      if (entry.resources === 'dynamic') throw new Error('builtin skills are static');
      for (const resource of entry.resources) {
        const file = await provider.read(resource.uri, undefined);
        expect(file).toBeDefined();
        expect(resource.digest).toBe(`sha256:${await sha256Hex(file?.bytes ?? new Uint8Array())}`);
        expect(resource.size).toBe(file?.bytes.length);
      }
    }
  });

  it('rejects malformed file keys', async () => {
    await expect(createStaticSkillProvider({ 'SKILL.md': 'x' })).rejects.toThrow(/<skill>\/<path>/);
  });
});

describe('Skills over MCP', () => {
  it('lists skills natively with skills/list (2026-07-28 request)', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const req = rpc('skills/list', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
      },
    });
    const res = await fetchApp(RESOURCE, {
      ...req,
      headers: { ...req.headers, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' },
    });
    const body = await readSse(res);
    expect(body.error, JSON.stringify(body.error)).toBeUndefined();
    const names = body.result.skills.map((s: { frontmatter: { name: string } }) => s.frontmatter.name);
    expect(names).toContain('conventional-commits');
  });

  it('serves skill files through the compatibility tools with a digest', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const client = await connectClient(fetchApp);
    const search = await client.callTool({ name: 'skills_search', arguments: { query: 'commit message' } });
    const results = (search.structuredContent as { results: { uri: string; name: string }[] }).results;
    expect(results[0]?.name).toBe('conventional-commits');

    const read = await client.callTool({ name: 'skills_read', arguments: { uri: results[0]?.uri } });
    const file = read.structuredContent as { text: string; digest: string };
    expect(file.text).toContain('# Conventional Commits');
    expect(file.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const missing = await client.callTool({ name: 'skills_read', arguments: { uri: 'skill://nope/SKILL.md' } });
    expect(missing.isError).toBe(true);
    await client.close();
  });

  it('reads a skill file with resources/read on a legacy session', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const client = await connectClient(fetchApp);
    const res = await client.readResource({ uri: 'skill://mcp-tool-design/references/annotations.md' });
    const first = res.contents[0] as { text?: string };
    expect(first.text).toContain('Annotation guide');
    await client.close();
  });
});
