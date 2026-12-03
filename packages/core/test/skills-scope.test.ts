import { describe, expect, it } from 'vitest';
import { InsufficientScopeError } from '../src/auth/scopes.js';
import type { Principal } from '../src/auth/verifier.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider, requireSkillsRead } from '../src/skills/skill-provider.js';
import { connectClient, createTestApp, RESOURCE, rpc } from './helpers.js';

const SKILL_MD = 'skill://conventional-commits/SKILL.md';

const MODERN = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
};

function modern(method: string, params: Record<string, unknown> = {}, token?: string) {
  const req = rpc(method, { ...params, _meta: MODERN });
  return {
    ...req,
    headers: {
      ...req.headers,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

async function body(res: Response) {
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

function errorCode(result: { content?: unknown; isError?: boolean }): string | undefined {
  if (!result.isError) return undefined;
  const [first] = result.content as { text: string }[];
  return JSON.parse(first?.text ?? '{}').error?.code;
}

const principal = (scopes: string[]): Principal => ({ subject: 'user-1', clientId: 'client-1', scopes, expiresAt: 0 });

describe('requireSkillsRead provider guard', () => {
  it('refuses list, get and read for a principal without skills:read before the provider runs', async () => {
    let calls = 0;
    const inner = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const counted = {
      list: (p: Principal | undefined) => {
        calls++;
        return inner.list(p);
      },
      get: (uri: string, p: Principal | undefined) => {
        calls++;
        return inner.get(uri, p);
      },
      read: (uri: string, p: Principal | undefined) => {
        calls++;
        return inner.read(uri, p);
      },
    };
    const guarded = requireSkillsRead(counted);
    const noScope = principal(['mcp:discover']);
    await expect(guarded.list(noScope)).rejects.toBeInstanceOf(InsufficientScopeError);
    await expect(guarded.get(SKILL_MD, noScope)).rejects.toMatchObject({
      code: 'insufficient_scope',
      scope: 'skills:read',
    });
    await expect(guarded.read(SKILL_MD, noScope)).rejects.toBeInstanceOf(InsufficientScopeError);
    expect(calls).toBe(0);
  });

  it('serves a principal with skills:read and anonymous callers', async () => {
    const guarded = requireSkillsRead(await createStaticSkillProvider(BUILTIN_SKILL_FILES));
    for (const caller of [principal(['skills:read']), undefined]) {
      expect((await guarded.list(caller)).length).toBeGreaterThan(0);
      expect((await guarded.get(SKILL_MD, caller))?.uri).toBe(SKILL_MD);
      expect(await guarded.read(SKILL_MD, caller)).toBeDefined();
    }
  });
});

describe('skills:read enforcement over MCP', () => {
  it('refuses native skills/list and resources/read for a token without skills:read', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ scope: 'mcp:discover' });
    const list = await body(await fetchApp(RESOURCE, modern('skills/list', {}, token)));
    expect(list.result).toBeUndefined();
    expect(list.error).toMatchObject({ code: -32600, data: { error: 'insufficient_scope', scope: 'skills:read' } });
    expect(list.error.message).toContain('skills:read');

    const client = await connectClient(fetchApp, token);
    await expect(client.readResource({ uri: SKILL_MD })).rejects.toThrow(/skills:read/);
    await client.close();
  });

  it('refuses every compatibility tool for a token without skills:read', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const client = await connectClient(fetchApp, await issuer.sign({ scope: '' }));
    const calls = [
      { name: 'skills_search', arguments: { query: 'commit' } },
      { name: 'skills_list_available', arguments: {} },
      { name: 'skills_read', arguments: { uri: SKILL_MD } },
    ];
    for (const call of calls) {
      expect(errorCode(await client.callTool(call)), call.name).toBe('insufficient_scope');
    }
    // Diagnostics stay reachable so the caller can see which scopes it holds.
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.isError).toBeFalsy();
    await client.close();
  });

  it('serves native and compatibility skills to a token with skills:read', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ scope: 'skills:read' });
    const list = await body(await fetchApp(RESOURCE, modern('skills/list', {}, token)));
    expect(list.error, JSON.stringify(list.error)).toBeUndefined();
    expect(list.result.skills.length).toBeGreaterThan(0);

    const client = await connectClient(fetchApp, token);
    const read = await client.readResource({ uri: SKILL_MD });
    expect((read.contents[0] as { text?: string }).text).toContain('# Conventional Commits');
    const search = await client.callTool({ name: 'skills_search', arguments: { query: 'commit' } });
    expect(search.isError).toBeFalsy();
    const available = await client.callTool({ name: 'skills_list_available', arguments: {} });
    expect(available.isError).toBeFalsy();
    const file = await client.callTool({ name: 'skills_read', arguments: { uri: SKILL_MD } });
    expect(file.isError).toBeFalsy();
    await client.close();
  });

  it('keeps public skills open to anonymous callers in AUTH_MODE=optional', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const list = await body(await fetchApp(RESOURCE, modern('skills/list')));
    expect(list.error, JSON.stringify(list.error)).toBeUndefined();
    expect(list.result.skills.length).toBeGreaterThan(0);

    const client = await connectClient(fetchApp);
    const read = await client.readResource({ uri: SKILL_MD });
    expect((read.contents[0] as { text?: string }).text).toContain('# Conventional Commits');
    for (const call of [
      { name: 'skills_search', arguments: { query: 'commit' } },
      { name: 'skills_list_available', arguments: {} },
      { name: 'skills_read', arguments: { uri: SKILL_MD } },
    ]) {
      expect((await client.callTool(call)).isError, call.name).toBeFalsy();
    }
    await client.close();
  });

  it('still refuses a token without skills:read in AUTH_MODE=optional', async () => {
    const { fetchApp, issuer } = await createTestApp({ AUTH_MODE: 'optional' });
    const client = await connectClient(fetchApp, await issuer.sign({ scope: 'mcp:invoke' }));
    const result = await client.callTool({ name: 'skills_list_available', arguments: {} });
    expect(errorCode(result)).toBe('insufficient_scope');
    await client.close();
  });
});
