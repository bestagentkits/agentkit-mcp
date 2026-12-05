import { MAX_BODY_BYTES, nativeExtensionIds } from '@agentkit-mcp/core';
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
const API = 'http://127.0.0.1:8787/api/v1';
/** A browser origin the header scenarios allow through `ALLOWED_ORIGINS`. */
const ALLOWED_ORIGIN = 'https://app.example';
/** The SDK transport's request body cap. */
const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** JSON-RPC codes: parse error, header and body disagree, unsupported protocol version (2026 era). */
const PARSE_ERROR = -32700;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

function rpcInit(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  };
}

/**
 * A 2026-era request: the revision in the body envelope and, unless overridden, the same revision
 * in MCP-Protocol-Version and the method in Mcp-Method. An empty header value removes the header.
 */
function modernInit(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  version = '2026-07-28',
) {
  const merged: Record<string, string> = {
    ...MCP_HEADERS,
    'mcp-protocol-version': version,
    'mcp-method': method,
    ...headers,
  };
  for (const [key, value] of Object.entries(merged)) if (value === '' && key !== 'origin') delete merged[key];
  return {
    method: 'POST',
    headers: merged,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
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
 * initialize, tools/list, skills resources, auth refusal, the skills:read scope challenge, request
 * and header handling in both protocol eras (MCP-Protocol-Version, Origin, Accept, body size,
 * methods), and a gateway storage round-trip.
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

      it('advertises exactly the registry native extensions on both eras, whatever the client declares', async () => {
        const declared = { extensions: { 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/ui': {} } };
        const legacy = await readMessage(
          await fetchApp(
            RESOURCE,
            rpcInit('initialize', {
              protocolVersion: '2025-11-25',
              capabilities: declared,
              clientInfo: { name: 'legacy', version: '1' },
            }),
          ),
        );
        const discovered = await readMessage(await fetchApp(RESOURCE, modernInit('server/discover')));
        const extensionsOf = (message: { result?: Record<string, unknown> }) =>
          Object.keys((message.result?.capabilities as { extensions?: object } | undefined)?.extensions ?? {});
        expect(extensionsOf(legacy)).toEqual([...nativeExtensionIds('legacy')]);
        expect(extensionsOf(discovered)).toEqual([...nativeExtensionIds('modern')]);
        expect(legacy.result?.capabilities).not.toHaveProperty('tasks');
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

    describe('request and header handling (AUTH_MODE=optional, ALLOWED_ORIGINS set)', () => {
      const fetchApp = scenario({
        AUTH_MODE: 'optional',
        ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
      });
      const legacyInit = (headers: Record<string, string> = {}, clientName = 'legacy') =>
        rpcInit(
          'initialize',
          { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: clientName, version: '1' } },
          headers,
        );
      const errorOf = async (res: Response) => (await res.json()) as { error: { code: number; message: string } };

      describe('MCP-Protocol-Version', () => {
        it('serves a legacy request without the header (the transport default revision)', async () => {
          const message = await readMessage(await fetchApp(RESOURCE, rpcInit('tools/list')));
          expect(message.error, JSON.stringify(message.error)).toBeUndefined();
          expect(message.result?.tools).toBeDefined();
        });

        it('serves a legacy request naming a supported revision', async () => {
          const res = await fetchApp(RESOURCE, rpcInit('tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }));
          expect(res.status).toBe(200);
          expect((await readMessage(res)).result?.tools).toBeDefined();
        });

        it('refuses a legacy request naming an unsupported revision with 400', async () => {
          const res = await fetchApp(RESOURCE, rpcInit('tools/list', {}, { 'mcp-protocol-version': '1999-01-01' }));
          expect(res.status).toBe(400);
          expect((await errorOf(res)).error.message).toContain('Unsupported protocol version');
        });

        it('negotiates a legacy initialize naming an unknown revision down to the latest legacy one', async () => {
          const res = await fetchApp(
            RESOURCE,
            rpcInit('initialize', {
              protocolVersion: '1999-01-01',
              capabilities: {},
              clientInfo: { name: 'x', version: '1' },
            }),
          );
          expect(res.status).toBe(200);
          expect((await readMessage(res)).result?.protocolVersion).toBe('2025-11-25');
        });

        it('serves a 2026-era request whose header matches its body', async () => {
          const res = await fetchApp(RESOURCE, modernInit('tools/list'));
          expect(res.status).toBe(200);
          expect((await readMessage(res)).result?.tools).toBeDefined();
        });

        it('refuses a 2026-era request without the header, or with one that disagrees with the body', async () => {
          for (const headers of [{ 'mcp-protocol-version': '' }, { 'mcp-protocol-version': '2025-11-25' }]) {
            const res = await fetchApp(RESOURCE, modernInit('tools/list', {}, headers));
            expect(res.status, JSON.stringify(headers)).toBe(400);
            expect((await errorOf(res)).error.code).toBe(HEADER_MISMATCH);
          }
        });

        it('refuses a 2026-era request whose Mcp-Method header disagrees with the body', async () => {
          const res = await fetchApp(RESOURCE, modernInit('tools/list', {}, { 'mcp-method': 'tools/call' }));
          expect(res.status).toBe(400);
          expect((await errorOf(res)).error.code).toBe(HEADER_MISMATCH);
        });

        it('refuses a 2026-era request whose Mcp-Name is missing or disagrees with the body', async () => {
          const params = { name: 'server_info', arguments: {} };
          for (const headers of [{}, { 'mcp-name': 'skills_read' }, { 'mcp-name': '=?base64?not base64?=' }] as Record<
            string,
            string
          >[]) {
            const res = await fetchApp(RESOURCE, modernInit('tools/call', params, headers));
            expect(res.status, JSON.stringify(headers)).toBe(400);
            expect((await errorOf(res)).error.code).toBe(HEADER_MISMATCH);
          }
        });

        it('serves a 2026-era tools/call whose Mcp-Name matches, plain or Base64-encoded', async () => {
          const params = { name: 'server_info', arguments: {} };
          for (const name of ['server_info', `=?base64?${btoa('server_info')}?=`]) {
            const res = await fetchApp(RESOURCE, modernInit('tools/call', params, { 'mcp-name': name }));
            expect(res.status, name).toBe(200);
            expect((await readMessage(res)).result?.content).toBeDefined();
          }
        });

        it('refuses a legacy request whose Mcp-Method or Mcp-Name disagrees with the body', async () => {
          const cases: [string, Record<string, unknown>, Record<string, string>][] = [
            ['tools/list', {}, { 'mcp-method': 'tools/call' }],
            ['tools/call', { name: 'server_info', arguments: {} }, { 'mcp-name': 'skills_read' }],
            ['tools/call', { name: 'server_info', arguments: {} }, { 'mcp-name': '=?base64?%%%?=' }],
            ['resources/read', { uri: 'skill://a/SKILL.md' }, { 'mcp-name': 'skill://b/SKILL.md' }],
          ];
          for (const [method, params, headers] of cases) {
            const res = await fetchApp(RESOURCE, rpcInit(method, params, headers));
            expect(res.status, JSON.stringify(headers)).toBe(400);
            const { error } = await errorOf(res);
            expect(error.code).toBe(HEADER_MISMATCH);
            // The refusal names the header, never a value from the body.
            expect(error.message).not.toContain('skill://');
          }
        });

        it('refuses a routing header on a legacy batch, which no single header can describe', async () => {
          const res = await fetchApp(RESOURCE, {
            method: 'POST',
            headers: { ...MCP_HEADERS, 'mcp-method': 'tools/list' },
            body: JSON.stringify([
              { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
              { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
            ]),
          });
          expect(res.status).toBe(400);
          expect((await errorOf(res)).error.code).toBe(HEADER_MISMATCH);
        });

        it('serves a legacy request whose routing headers agree with the body', async () => {
          const res = await fetchApp(
            RESOURCE,
            rpcInit(
              'tools/call',
              { name: 'server_info', arguments: {} },
              {
                'mcp-method': 'tools/call',
                'mcp-name': `=?base64?${btoa('server_info')}?=`,
              },
            ),
          );
          expect(res.status).toBe(200);
          const message = await readMessage(res);
          expect(message.error, JSON.stringify(message.error)).toBeUndefined();
        });

        it('refuses a 2026-era request naming an unknown revision and lists the supported ones', async () => {
          const res = await fetchApp(RESOURCE, modernInit('tools/list', {}, {}, '2099-01-01'));
          expect(res.status).toBe(400);
          const body = (await res.json()) as { error: { code: number; data: { supported: string[] } } };
          expect(body.error.code).toBe(UNSUPPORTED_VERSION);
          expect(body.error.data.supported).toContain('2026-07-28');
        });
      });

      describe('Origin validation', () => {
        const ERAS = {
          legacy: (headers: Record<string, string>) => legacyInit(headers),
          '2026': (headers: Record<string, string>) => modernInit('tools/list', {}, headers),
        };
        for (const [era, request] of Object.entries(ERAS)) {
          it(`refuses a foreign, a port-mismatched and an opaque Origin with 403 (${era} era)`, async () => {
            for (const origin of ['https://evil.example', `${ALLOWED_ORIGIN}:8443`, 'null']) {
              const res = await fetchApp(RESOURCE, request({ origin }));
              expect(res.status, origin).toBe(403);
              expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
              await res.body?.cancel();
            }
          });

          it(`serves an allowed Origin with CORS headers echoing it (${era} era)`, async () => {
            const res = await fetchApp(RESOURCE, request({ origin: ALLOWED_ORIGIN }));
            expect(res.status).toBe(200);
            expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
            expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
            expect(res.headers.get('vary')).toContain('Origin');
            expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
            await res.body?.cancel();
          });
        }

        it('treats an empty Origin as absent', async () => {
          const res = await fetchApp(RESOURCE, legacyInit({ origin: '' }));
          expect(res.status).toBe(200);
          expect(res.headers.get('access-control-allow-origin')).toBeNull();
          await res.body?.cancel();
        });

        it('answers a CORS preflight from an allowed Origin without credentials, and refuses a foreign one', async () => {
          const preflight = (origin: string) =>
            fetchApp(RESOURCE, {
              method: 'OPTIONS',
              headers: {
                origin,
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'authorization, mcp-protocol-version',
              },
            });
          const allowed = await preflight(ALLOWED_ORIGIN);
          expect(allowed.status).toBe(204);
          expect(allowed.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
          expect(allowed.headers.get('access-control-allow-headers')).toContain('Mcp-Protocol-Version');
          expect(allowed.headers.get('access-control-allow-headers')).toContain('Authorization');
          // Only what the stateless transport serves: GET and DELETE answer 405 (see below).
          expect(allowed.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
          const foreign = await preflight('https://evil.example');
          expect(foreign.status).toBe(403);
          expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
          await foreign.body?.cancel();
        });

        it('refuses a foreign Origin on the management API before authentication', async () => {
          const res = await fetchApp(`${API}/policies`, {
            headers: { origin: 'https://evil.example', authorization: `Bearer ${await token('mcp:manage')}` },
          });
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ error: { code: 'forbidden_origin' } });
        });
      });

      describe('Accept negotiation', () => {
        it('refuses a legacy POST that does not accept both JSON and SSE with 406', async () => {
          for (const accept of ['application/json', 'text/event-stream', 'text/html', '*/*']) {
            const res = await fetchApp(RESOURCE, legacyInit({ accept }));
            expect(res.status, accept).toBe(406);
            expect((await errorOf(res)).error.message).toContain('Not Acceptable');
          }
        });

        it('refuses a legacy POST without an Accept header with 406', async () => {
          const init = legacyInit();
          const headers = new Headers(init.headers);
          headers.delete('accept');
          const res = await fetchApp(RESOURCE, { ...init, headers });
          expect(res.status).toBe(406);
          await res.body?.cancel();
        });

        it('answers a legacy POST accepting both as a single SSE event', async () => {
          const res = await fetchApp(RESOURCE, legacyInit());
          expect(res.status).toBe(200);
          expect(res.headers.get('content-type')).toContain('text/event-stream');
          expect((await readMessage(res)).result?.protocolVersion).toBe('2025-11-25');
        });

        it('answers a 2026-era request with plain JSON, including for a client that accepts only JSON', async () => {
          for (const accept of [MCP_HEADERS.accept, 'application/json']) {
            const res = await fetchApp(RESOURCE, modernInit('tools/list', {}, { accept }));
            expect(res.status, accept).toBe(200);
            expect(res.headers.get('content-type'), accept).toContain('application/json');
            expect((await res.json()).result.tools).toBeDefined();
          }
        });

        it('refuses a body that is not application/json with 415', async () => {
          const res = await fetchApp(RESOURCE, legacyInit({ 'content-type': 'text/plain' }));
          expect(res.status).toBe(415);
          await res.body?.cancel();
        });

        it('answers malformed JSON with a JSON-RPC parse error', async () => {
          const res = await fetchApp(RESOURCE, { method: 'POST', headers: MCP_HEADERS, body: '{not json' });
          expect(res.status).toBe(400);
          expect((await errorOf(res)).error.code).toBe(PARSE_ERROR);
        });
      });

      describe('request size', () => {
        const oversizeName = 'x'.repeat(MCP_MAX_BODY_BYTES + 1);

        it('refuses an MCP body over 4 MiB with 413 in the legacy era', async () => {
          const res = await fetchApp(RESOURCE, legacyInit({}, oversizeName));
          expect(res.status).toBe(413);
          expect((await errorOf(res)).error.message).toContain('Payload Too Large');
        });

        it('refuses an MCP body over 4 MiB with 413 in the 2026 era', async () => {
          const res = await fetchApp(RESOURCE, modernInit('tools/list', { padding: oversizeName }));
          expect(res.status).toBe(413);
          await res.body?.cancel();
        });

        it('serves a body well under the limit', async () => {
          const res = await fetchApp(RESOURCE, legacyInit({}, 'x'.repeat(1024 * 1024)));
          expect(res.status).toBe(200);
          await res.body?.cancel();
        });

        it('refuses a management API body over its limit with 413 payload_too_large', async () => {
          const res = await fetchApp(`${API}/policies`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${await token('mcp:manage')}` },
            body: JSON.stringify({ action: 'invoke', effect: 'deny', padding: 'x'.repeat(MAX_BODY_BYTES) }),
          });
          expect(res.status).toBe(413);
          expect(await res.json()).toMatchObject({ error: 'payload_too_large' });
        });
      });

      describe('method not allowed', () => {
        for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
          it(`answers ${method} on the stateless MCP endpoint with 405 and Allow: POST`, async () => {
            const res = await fetchApp(RESOURCE, {
              method,
              headers: MCP_HEADERS,
              ...(method === 'PUT' || method === 'PATCH' ? { body: legacyInit().body } : {}),
            });
            expect(res.status).toBe(405);
            expect(res.headers.get('allow')).toBe('POST');
            await res.body?.cancel();
          });
        }

        it('opens no SSE stream for a GET that accepts text/event-stream', async () => {
          const res = await fetchApp(RESOURCE, { method: 'GET', headers: { accept: 'text/event-stream' } });
          expect(res.status).toBe(405);
          expect(res.headers.get('content-type')).not.toContain('text/event-stream');
          await res.body?.cancel();
        });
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

      it('opens a 2026-era listen stream for a caller whose lists can change, and no other', async () => {
        const notifications = { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true };
        const discover = await readMessage(
          await fetchApp(
            RESOURCE,
            modernInit('server/discover', {}, { authorization: `Bearer ${await token('mcp:discover')}` }),
          ),
        );
        expect(discover.result?.capabilities).toMatchObject({ tools: { listChanged: true } });

        const res = await fetchApp(
          RESOURCE,
          modernInit(
            'subscriptions/listen',
            { notifications },
            { authorization: `Bearer ${await token('mcp:discover')}` },
          ),
        );
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const reader = res.body?.getReader();
        if (!reader) throw new Error('no listen stream');
        let text = '';
        while (!text.includes('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
        }
        const ack = JSON.parse(
          text
            .split('\n')
            .find((line) => line.startsWith('data: '))
            ?.slice(6) ?? '{}',
        );
        expect(ack).toMatchObject({ method: 'notifications/subscriptions/acknowledged', params: { notifications } });
        await reader.cancel();

        // An anonymous caller is acknowledged with nothing honored, and the stream completes at once.
        const anonymous = await (
          await fetchApp(RESOURCE, modernInit('subscriptions/listen', { notifications }))
        ).text();
        expect(anonymous).toContain('"notifications":{}');
        expect(anonymous).toContain('"resultType":"complete"');
      });
    });
  });
}
