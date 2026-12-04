import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { InsufficientScopeError } from '../src/auth/scopes.js';
import type { Principal } from '../src/auth/verifier.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import {
  createSkillsExtension,
  createStaticSkillProvider,
  INSUFFICIENT_SCOPE_ERROR_CODE,
  requireSkillsRead,
  requireSkillsReadChallenge,
  skillsScopeChallenge,
} from '../src/skills/skill-provider.js';
import { connectClient, createTestApp, RESOURCE, rpc } from './helpers.js';

const SKILL_MD = 'skill://conventional-commits/SKILL.md';

const MODERN = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
};

function modern(method: string, params: Record<string, unknown> = {}, token?: string) {
  const req = rpc(method, { ...params, _meta: MODERN });
  // 2026-era requests name their target in Mcp-Name: the tool for tools/call, the URI for resources/read.
  const name = method === 'tools/call' ? params.name : method === 'resources/read' ? params.uri : undefined;
  return {
    ...req,
    headers: {
      ...req.headers,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

async function body(res: Response) {
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

const principal = (scopes: string[]): Principal => ({
  subject: 'user-1',
  clientId: 'client-1',
  scopes,
  expiresAt: 0,
  kind: 'user',
});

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
    // Wrapping an already guarded provider again adds no second layer.
    expect(requireSkillsRead(guarded)).toBe(guarded);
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
  async function expectScopeChallenge(res: Response) {
    expect(res.status).toBe(403);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="skills:read"');
    expect(challenge).toContain('resource_metadata=');
  }

  it('answers native skills/list, skills/get and skill resources/read with a 403 scope challenge', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ scope: 'mcp:discover' });
    await expectScopeChallenge(await fetchApp(RESOURCE, modern('skills/list', {}, token)));
    await expectScopeChallenge(await fetchApp(RESOURCE, modern('skills/get', { uri: SKILL_MD }, token)));
    await expectScopeChallenge(await fetchApp(RESOURCE, modern('resources/read', { uri: SKILL_MD }, token)));

    const client = await connectClient(fetchApp, token);
    await expect(client.readResource({ uri: SKILL_MD })).rejects.toThrow(/Insufficient scope.*skills:read/);
    await client.close();
  });

  it.each(['SKILL://conventional-commits/SKILL.md', 'Skill://conventional-commits/SKILL.md'])(
    'challenges resources/read whatever the case of the scheme (%s)',
    async (uri) => {
      const { fetchApp, issuer } = await createTestApp();
      const token = await issuer.sign({ scope: 'mcp:discover' });
      await expectScopeChallenge(await fetchApp(RESOURCE, modern('resources/read', { uri }, token)));
    },
  );

  it('answers every compatibility tool with a 403 scope challenge', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ scope: '' });
    for (const call of [
      { name: 'skills_search', arguments: { query: 'commit' } },
      { name: 'skills_list_available', arguments: {} },
      { name: 'skills_read', arguments: { uri: SKILL_MD } },
    ]) {
      await expectScopeChallenge(await fetchApp(RESOURCE, modern('tools/call', call, token)));
    }
    // Diagnostics stay reachable so the caller can see which scopes it holds.
    const client = await connectClient(fetchApp, token);
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.isError).toBeFalsy();
    await client.close();
  });

  it('refuses in band with a server-defined error code where no scope challenge is possible', async () => {
    const server = new McpServer({ name: 'in-memory', version: '1.0.0' });
    const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    // An embedder attaching the extension directly still gets the scope rule.
    createSkillsExtension(skills, () => principal(['mcp:discover'])).attach(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'in-memory-client', version: '1.0.0' });
    await client.connect(clientTransport);
    await expect(client.readResource({ uri: SKILL_MD })).rejects.toMatchObject({
      code: INSUFFICIENT_SCOPE_ERROR_CODE,
      data: { error: 'insufficient_scope', scope: 'skills:read' },
    });
    expect(INSUFFICIENT_SCOPE_ERROR_CODE).toBeGreaterThanOrEqual(-32099);
    expect(INSUFFICIENT_SCOPE_ERROR_CODE).toBeLessThanOrEqual(-32000);
    await client.close();
    await server.close();
  });

  it('challenges only authenticated callers without skills:read on skills paths', () => {
    const request = (method: string, params?: Record<string, unknown>) => ({ method, params });
    const noScope = { scopes: ['mcp:discover'] };
    expect(skillsScopeChallenge({ request: request('skills/list'), authInfo: noScope })).toMatchObject({
      scopes: ['skills:read'],
    });
    expect(skillsScopeChallenge({ request: request('skills/list') })).toBeUndefined();
    expect(skillsScopeChallenge({ request: request('skills/list'), authInfo: { scopes: ['skills:read'] } })).toBe(
      undefined,
    );
    expect(skillsScopeChallenge({ request: request('tools/list'), authInfo: noScope })).toBeUndefined();
    expect(
      skillsScopeChallenge({ request: request('tools/call', { name: 'server_info' }), authInfo: noScope }),
    ).toBeUndefined();
    expect(
      skillsScopeChallenge({ request: request('resources/read', { uri: 'file:///x' }), authInfo: noScope }),
    ).toBeUndefined();
    expect(
      skillsScopeChallenge({ request: request('resources/read', { uri: 'SKILL://a/SKILL.md' }), authInfo: noScope }),
    ).toMatchObject({ scopes: ['skills:read'] });
    // Compatibility tools carry their own per-tool challenge, so a hidden tool is never challenged.
    expect(
      skillsScopeChallenge({ request: request('tools/call', { name: 'skills_read' }), authInfo: noScope }),
    ).toBeUndefined();
    expect(requireSkillsReadChallenge({ authInfo: noScope })).toEqual({
      scopes: ['skills:read'],
      errorDescription: 'This operation requires the skills:read scope',
    });
    expect(requireSkillsReadChallenge({})).toBeUndefined();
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

  it('still challenges a token without skills:read in AUTH_MODE=optional', async () => {
    const { fetchApp, issuer } = await createTestApp({ AUTH_MODE: 'optional' });
    const token = await issuer.sign({ scope: 'mcp:invoke' });
    const res = await fetchApp(RESOURCE, modern('tools/call', { name: 'skills_list_available', arguments: {} }, token));
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="skills:read"');
  });
});

describe('tool call tracking', () => {
  it('hands every tool call to trackWork and leaves its result unchanged', async () => {
    const tracked: Promise<unknown>[] = [];
    const { fetchApp, issuer } = await createTestApp({}, { trackWork: (work) => tracked.push(work) });
    const token = await issuer.sign({ scope: 'skills:read' });
    const client = await connectClient(fetchApp, token);
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.isError).toBeFalsy();
    const search = await client.callTool({ name: 'skills_search', arguments: { query: 'commit' } });
    expect(search.isError).toBeFalsy();
    await client.close();
    expect(tracked).toHaveLength(2);
    await expect(Promise.all(tracked)).resolves.toHaveLength(2);
  });
});
