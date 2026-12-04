import type { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { parseConfig } from '../src/config.js';
import { createGatewayApp } from '../src/http-app.js';
import { BUILTIN_SKILL_FILES, createStaticSkillProvider } from '../src/index.js';
import type { GatewayModule, ModuleServices } from '../src/modules/module.js';
import { moduleServes } from '../src/modules/module.js';
import { ALL, createAccountHarness } from './first-party-api/account-harness.js';
import { connectClient, createTestApp, ISSUER, RESOURCE, rpc } from './helpers.js';

const OWNER = '6f1c2a3e-0b7d-4c55-9a10-2f3e4d5c6b7a';
const CLIENT = 'aksvc_DDDDDDDDDDDDDDDDDDDDDD';
const serviceClaims = (scope: string) => ({
  sub: CLIENT,
  client_id: CLIENT,
  principal_type: 'service',
  owner_type: 'user',
  owner_id: OWNER,
  scope,
});

/** A module that serves every signed-in caller a tool and a route, opting in to service principals or not. */
function probeModule(id: string, servicePrincipals?: boolean): GatewayModule {
  return {
    id,
    description: `${id} module`,
    scopes: [],
    ...(servicePrincipals === undefined ? {} : { servicePrincipals }),
    available: () => ({ ok: true }),
    registerTools(server, _services, principal) {
      if (!principal) return;
      server.registerTool(`${id}_whoami`, { inputSchema: z.object({}) }, async () => ({
        content: [{ type: 'text', text: principal.subject }],
      }));
    },
    registerRoutes(app: Hono, services: ModuleServices) {
      app.get(`/api/v1/${id}`, async (c) => {
        const principal = await services.authenticate(c.req.raw);
        if (principal instanceof Response) return principal;
        return c.json({ subject: principal.subject });
      });
    },
  };
}

describe('modules deny service principals by default', () => {
  it('decides by principal kind and opt-in', () => {
    const base = { subject: 's', clientId: 'c', scopes: [], expiresAt: 0 };
    const closed = probeModule('closed');
    const open = probeModule('open', true);
    expect(moduleServes(closed, { ...base, kind: 'service' })).toBe(false);
    expect(moduleServes(open, { ...base, kind: 'service' })).toBe(true);
    expect(moduleServes(closed, { ...base, kind: 'user' })).toBe(true);
    expect(moduleServes(closed, { ...base, kind: 'delegated' })).toBe(true);
    expect(moduleServes(closed, undefined)).toBe(true);
  });

  // Synthetic probe modules are the only route-level coverage of the 403 wrapper: every shipped
  // module that registers routes (the gateway) opts in, so no real route stays closed to test.
  it('hides a module that does not opt in from a service principal, tools and routes alike (synthetic modules)', async () => {
    const { issuer, fetchApp } = await createTestApp(
      { MODULES: 'closed,open' },
      { modules: [probeModule('closed'), probeModule('open', true)] },
    );
    const service = await issuer.sign(serviceClaims('skills:read'), { expiresIn: '60s' });
    const person = await issuer.sign({ sub: OWNER });

    const asService = await connectClient(fetchApp, service);
    const serviceTools = (await asService.listTools()).tools.map((tool) => tool.name);
    expect(serviceTools).toContain('open_whoami');
    expect(serviceTools).not.toContain('closed_whoami');
    const unknown = await asService.callTool({ name: 'closed_whoami', arguments: {} }).then(
      (result) => result,
      (error: unknown) => error,
    );
    expect(JSON.stringify(unknown)).not.toContain(CLIENT);

    const asPerson = await connectClient(fetchApp, person);
    expect((await asPerson.listTools()).tools.map((tool) => tool.name)).toContain('closed_whoami');

    const route = (path: string, bearer: string) =>
      fetchApp(`https://gw.test/api/v1/${path}`, { headers: { authorization: `Bearer ${bearer}` } });
    const refused = await route('closed', service);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe('principal_not_allowed');
    expect(await (await route('open', service)).json()).toEqual({ subject: CLIENT });
    expect(await (await route('closed', person)).json()).toEqual({ subject: OWNER });
  });

  it("never lets a service principal reach a person's account or contributor data, even with leaked scopes", async () => {
    const h = await createAccountHarness();
    const token = await h.issuer.sign(serviceClaims(`${ALL} skills:read`), { expiresIn: '60s' });
    const client = await h.mcp(token);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools.some((name) => name.startsWith('account_') || name.startsWith('contributor_'))).toBe(false);

    // No scope challenge either: the module is closed to this principal, not short of a scope.
    const res = await h.raw(token, 'tools/call', { name: 'account_get_overview', arguments: {} });
    expect(res.status).not.toBe(403);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(h.fake.state.counts).toEqual({ metadata: 0, token: 0, api: 0 });
    expect(h.audits).toEqual([]);
  });

  it('answers 401 invalid_token when a custom verifier names an internal or unknown principal kind', async () => {
    for (const principalKind of ['system', 'robot']) {
      const app = createGatewayApp({
        config: parseConfig(
          { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required', MODULES: 'open' },
          { version: '1' },
        ),
        skills: await createStaticSkillProvider(BUILTIN_SKILL_FILES),
        modules: [probeModule('open', true)],
        verifyAccessToken: async (token) => ({
          token,
          clientId: 'client-1',
          scopes: ['skills:read'],
          expiresAt: Math.floor(Date.now() / 1000) + 600,
          resource: new URL(RESOURCE),
          extra: { subject: 'someone', principalKind },
        }),
      });
      const auth = { authorization: 'Bearer t' };
      const mcp = await app.fetch(
        new Request(RESOURCE, { ...rpc('tools/list'), headers: { ...rpc('tools/list').headers, ...auth } }),
      );
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get('www-authenticate')).toContain('invalid_token');
      const route = await app.fetch(new Request('https://gw.test/api/v1/open', { headers: auth }));
      expect(route.status).toBe(401);
    }
  });
});
