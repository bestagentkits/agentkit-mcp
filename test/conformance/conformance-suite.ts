import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestIssuer, type TestIssuer } from './test-issuer.js';

/**
 * Loopback resource URL shared by every adapter. Host checks compare hostnames only, so the Node
 * adapter can listen on an ephemeral port while still serving this resource and audience.
 */
export const RESOURCE = 'http://127.0.0.1:8787/mcp';
export const METADATA_URL = 'http://127.0.0.1:8787/.well-known/oauth-protected-resource/mcp';
/** Synthetic 32-byte keyring (every byte 7); never a real key. */
export const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

export type AdapterFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** One running instance of an adapter, addressed with URLs under {@link RESOURCE}'s origin. */
export interface AdapterInstance {
  fetch: AdapterFetch;
  close(): Promise<void>;
}

/** Starts an adapter from gateway environment variables, the way its runtime would receive them. */
export type AdapterFactory = (env: Record<string, string>) => Promise<AdapterInstance>;

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

function rpcInit(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  };
}

/** The JSON-RPC message of a Streamable HTTP response, whether sent as JSON or as one SSE event. */
async function readMessage(res: Response): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const text = await res.text();
  if (res.headers.get('content-type')?.includes('application/json')) return JSON.parse(text);
  const data = text
    .split('\n')
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length);
  if (!data) throw new Error(`no SSE data in response (status ${res.status})`);
  return JSON.parse(data);
}

async function connect(fetchImpl: AdapterFetch, token?: string): Promise<Client> {
  const client = new Client({ name: 'conformance', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    // The client only calls fetch with a URL and init, which is the AdapterFetch contract.
    fetch: fetchImpl as typeof fetch,
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  await client.connect(transport);
  return client;
}

const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

/**
 * MCP-level checks every runtime adapter must pass with the same configuration: discovery and
 * initialize, tools/list, skills resources, auth refusal, the skills:read scope challenge, and a
 * gateway storage round-trip.
 */
export function defineConformanceSuite(adapterName: string, startAdapter: AdapterFactory): void {
  describe(`conformance: ${adapterName}`, () => {
    let issuer: TestIssuer;
    let baseEnv: Record<string, string>;
    const instances: AdapterInstance[] = [];

    beforeAll(async () => {
      issuer = await startTestIssuer();
      baseEnv = {
        MCP_RESOURCE_URL: RESOURCE,
        OAUTH_ISSUER: issuer.issuer,
        OAUTH_JWKS_URL: issuer.jwksUrl,
        DEPLOY_ENV: 'conformance',
      };
    });
    afterAll(async () => {
      await Promise.all(instances.splice(0).map((instance) => instance.close()));
      await issuer?.close();
    });

    /** Starts one instance per scenario; the suite closes them all at the end. */
    function scenario(env: Record<string, string>) {
      const handle: { current?: AdapterInstance } = {};
      beforeAll(async () => {
        handle.current = await startAdapter({ ...baseEnv, ...env });
        instances.push(handle.current);
      });
      const fetchApp: AdapterFetch = (input, init) => {
        if (!handle.current) throw new Error('adapter not started');
        return handle.current.fetch(input, init);
      };
      return fetchApp;
    }
    const token = (scope: string, sub?: string) => issuer.sign({ scope, ...(sub ? { sub } : {}) }, RESOURCE);

    describe('public capabilities (AUTH_MODE=optional)', () => {
      const fetchApp = scenario({ AUTH_MODE: 'optional' });

      it('serves /healthz with the shared shape', async () => {
        const res = await fetchApp('http://127.0.0.1:8787/healthz');
        expect(res.status).toBe(200);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await res.json()).toEqual({ status: 'ok', version: '0.0.0-development', environment: 'conformance' });
      });

      it('publishes RFC 9728 protected resource metadata for the resource', async () => {
        const res = await fetchApp(METADATA_URL);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          resource: RESOURCE,
          authorization_servers: [issuer.issuer],
          scopes_supported: ['skills:read'],
        });
      });

      it('initializes a 2026-era client through discovery', async () => {
        const client = await connect(fetchApp);
        expect(client.getServerVersion()).toMatchObject({ name: 'agentkit-mcp' });
        await client.close();
      });

      it('answers a legacy 2025-11-25 initialize', async () => {
        const res = await fetchApp(
          RESOURCE,
          rpcInit('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'legacy', version: '1' },
          }),
        );
        expect(res.status).toBe(200);
        const message = await readMessage(res);
        expect(message.result).toMatchObject({
          protocolVersion: '2025-11-25',
          serverInfo: { name: 'agentkit-mcp' },
          capabilities: { extensions: { 'io.modelcontextprotocol/skills': {} } },
        });
      });

      it('lists the public tools and no gateway tools', async () => {
        const client = await connect(fetchApp);
        const names = await toolNames(client);
        expect(names).toEqual(
          expect.arrayContaining([
            'server_info',
            'server_health',
            'skills_search',
            'skills_list_available',
            'skills_read',
          ]),
        );
        expect(names.filter((name) => name.startsWith('mcp_'))).toEqual([]);
        await client.close();
      });

      it('lists skills natively with skills/list', async () => {
        const res = await fetchApp(
          RESOURCE,
          rpcInit(
            'skills/list',
            {
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
              },
            },
            { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' },
          ),
        );
        const message = await readMessage(res);
        expect(message.error, JSON.stringify(message.error)).toBeUndefined();
        const skills = (message.result?.skills ?? []) as { frontmatter: { name: string } }[];
        expect(skills.map((skill) => skill.frontmatter.name)).toEqual(
          expect.arrayContaining(['agentkit-mcp-getting-started', 'conventional-commits']),
        );
      });

      it('reads skill files as resources and through the compatibility tools', async () => {
        const client = await connect(fetchApp);
        const resource = await client.readResource({ uri: 'skill://agentkit-mcp-getting-started/SKILL.md' });
        expect((resource.contents[0] as { text?: string }).text).toContain('# Getting started with AgentKit MCP');

        const read = await client.callTool({
          name: 'skills_read',
          arguments: { uri: 'skill://conventional-commits/SKILL.md' },
        });
        const file = read.structuredContent as { text: string; digest: string };
        expect(file.text).toContain('# Conventional Commits');
        expect(file.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
        await client.close();
      });
    });

    describe('auth refusal (AUTH_MODE=required)', () => {
      const fetchApp = scenario({ AUTH_MODE: 'required' });

      it('refuses an MCP request without a token with a challenge naming the metadata', async () => {
        const res = await fetchApp(RESOURCE, rpcInit('tools/list'));
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${METADATA_URL}"`);
      });

      it('refuses a token issued for another resource', async () => {
        const wrongAudience = await issuer.sign({ scope: 'skills:read' }, 'https://other.test/mcp');
        const res = await fetchApp(RESOURCE, rpcInit('tools/list', {}, { authorization: `Bearer ${wrongAudience}` }));
        expect(res.status).toBe(401);
      });

      it('serves a valid token verified against the remote key set', async () => {
        const client = await connect(fetchApp, await token('skills:read', 'user-42'));
        expect(await toolNames(client)).toContain('skills_search');
        const info = await client.callTool({ name: 'server_info', arguments: {} });
        expect(info.structuredContent).toMatchObject({ principal: { subject: 'user-42' }, authMode: 'required' });
        await client.close();
      });

      it('challenges a token without skills:read on every skills path and serves one with it', async () => {
        const modern = (method: string, params: Record<string, unknown>, bearer: string, name?: string) =>
          rpcInit(
            method,
            {
              ...params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
              },
            },
            {
              authorization: `Bearer ${bearer}`,
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': method,
              ...(name ? { 'mcp-name': name } : {}),
            },
          );
        const uri = 'skill://conventional-commits/SKILL.md';
        const noScope = await token('mcp:discover');
        const refused = [
          modern('skills/list', {}, noScope),
          modern('resources/read', { uri }, noScope, uri),
          modern('tools/call', { name: 'skills_read', arguments: { uri } }, noScope, 'skills_read'),
        ];
        for (const init of refused) {
          const res = await fetchApp(RESOURCE, init);
          expect(res.status, String(init.body)).toBe(403);
          const challenge = res.headers.get('www-authenticate') ?? '';
          expect(challenge).toContain('error="insufficient_scope"');
          expect(challenge).toContain('scope="skills:read"');
          expect(challenge).toContain(`resource_metadata="${METADATA_URL}"`);
        }

        const holder = await token('skills:read');
        const listed = await readMessage(await fetchApp(RESOURCE, modern('skills/list', {}, holder)));
        expect(listed.error, JSON.stringify(listed.error)).toBeUndefined();
        expect(((listed.result?.skills ?? []) as unknown[]).length).toBeGreaterThan(0);
        const read = await readMessage(
          await fetchApp(
            RESOURCE,
            modern('tools/call', { name: 'skills_read', arguments: { uri } }, holder, 'skills_read'),
          ),
        );
        expect(read.error, JSON.stringify(read.error)).toBeUndefined();
        expect(read.result?.isError).toBeFalsy();
      });

      it('keeps /healthz public', async () => {
        expect((await fetchApp('http://127.0.0.1:8787/healthz')).status).toBe(200);
      });
    });

    describe('gateway storage (MODULES=gateway, AUTH_MODE=optional)', () => {
      const fetchApp = scenario({ AUTH_MODE: 'optional', MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING });

      async function api(method: string, path: string, bearer?: string, body?: unknown) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const res = await fetchApp(`http://127.0.0.1:8787/api/v1${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        return { status: res.status, json: text ? JSON.parse(text) : null };
      }

      it('requires a token on the management API even in optional mode', async () => {
        expect((await api('GET', '/policies')).status).toBe(401);
      });

      it('round-trips a policy through storage, scoped to its owner', async () => {
        const manager = await token('mcp:manage');
        const created = await api('POST', '/policies', manager, { action: 'invoke', effect: 'deny' });
        expect(created.status).toBe(201);
        const id = created.json.policy.id as string;

        const listed = await api('GET', '/policies', manager);
        expect(listed.status).toBe(200);
        expect(listed.json.items.map((policy: { id: string }) => policy.id)).toEqual([id]);

        const otherOwner = await api('GET', '/policies', await token('mcp:manage', 'user-2'));
        expect(otherOwner.json.items).toEqual([]);

        expect((await api('DELETE', `/policies/${id}`, manager)).status).toBe(204);
        expect((await api('GET', '/policies', manager)).json.items).toEqual([]);
      });

      it('advertises gateway tools to a scoped caller and reads its connections from storage', async () => {
        const anonymous = await connect(fetchApp);
        expect((await toolNames(anonymous)).filter((name) => name.startsWith('mcp_'))).toEqual([]);
        await anonymous.close();

        const client = await connect(fetchApp, await token('mcp:discover'));
        expect(await toolNames(client)).toEqual(expect.arrayContaining(['mcp_list_servers', 'mcp_search_tools']));
        const servers = await client.callTool({ name: 'mcp_list_servers', arguments: {} });
        expect(servers.isError).toBeFalsy();
        await client.close();
      });
    });
  });
}
