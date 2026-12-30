import { describe, expect, it } from 'vitest';
import { AGENTKIT_API_TOOL_NAMES, AGENTKIT_API_TOOL_SCOPES } from '../../src/modules/agentkit-api/index.js';
import { compactTool } from '../../src/tools/tool-listing.js';
import { createAgentApiHarness, payload } from './agentkit-api-harness.js';
import { ADMIN, AGENT_AUDIENCE } from './fake-agent-api.js';

const USER = 'site:read site:write';
const EVERY = 'site:read site:write site:admin:read site:admin:write';
const agentApi = (name: string) => name.startsWith('agentkit_api_');

async function listed(h: Awaited<ReturnType<typeof createAgentApiHarness>>, scope: string) {
  const client = await h.mcp(await h.token(scope));
  return (await client.listTools()).tools.filter((tool) => agentApi(tool.name));
}

describe('agentkit_api module: catalog', () => {
  it('lists five tools with honest annotations', async () => {
    const h = await createAgentApiHarness();
    const tools = await listed(h, EVERY);
    expect(tools.map((tool) => tool.name)).toEqual(AGENTKIT_API_TOOL_NAMES);
    expect(AGENTKIT_API_TOOL_NAMES).toHaveLength(5);
    for (const tool of tools) {
      const writes = tool.name === 'agentkit_api_write';
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writes);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(writes);
      expect(AGENTKIT_API_TOOL_SCOPES[tool.name]).toEqual(
        writes ? ['site:write', 'site:admin:write'] : ['site:read', 'site:admin:read'],
      );
    }
  });

  it('lists read tools to a holder of either read scope and the write tool to a holder of either write scope', async () => {
    const h = await createAgentApiHarness();
    const readers = AGENTKIT_API_TOOL_NAMES.filter((name) => name !== 'agentkit_api_write');
    for (const scope of ['site:read', 'site:admin:read']) {
      expect((await listed(h, scope)).map((tool) => tool.name)).toEqual(readers);
    }
    for (const scope of ['site:write', 'site:admin:write']) {
      expect((await listed(h, scope)).map((tool) => tool.name)).toEqual(['agentkit_api_write']);
    }
    expect(await listed(h, 'skills:read account:read')).toEqual([]);
    expect(h.fake.state.counts).toEqual({ metadata: 0, token: 0, api: 0 });
  });

  it('advertises the user scopes, never the admin ones, and lists each tool with either scope', async () => {
    const h = await createAgentApiHarness();
    const metadata = await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp');
    const { scopes_supported: scopes } = (await metadata.json()) as { scopes_supported: string[] };
    expect(scopes.filter((scope) => scope.startsWith('site:')).sort()).toEqual(['site:read', 'site:write']);
    const document = (await (await h.fetchApp('https://gw.test/api/v1/capabilities')).json()) as {
      tools: { name: string; scopesAnyOf?: string[][] }[];
    };
    const tool = (name: string) => document.tools.find((entry) => entry.name === name);
    expect(tool('agentkit_api_search')?.scopesAnyOf).toEqual([['site:read'], ['site:admin:read']]);
    expect(tool('agentkit_api_write')?.scopesAnyOf).toEqual([['site:write'], ['site:admin:write']]);
  });

  it('stays off without its audience, says why and advertises no site scope', async () => {
    const h = await createAgentApiHarness({ env: { AGENTKIT_API_AUDIENCE: '' } });
    const client = await h.mcp(await h.token(`${EVERY} skills:read`));
    expect((await client.listTools()).tools.some((tool) => agentApi(tool.name))).toBe(false);
    const info = JSON.stringify(payload(await client.callTool({ name: 'server_info', arguments: {} })));
    expect(info).toContain('needs AGENTKIT_API_AUDIENCE');
    const metadata = await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp');
    const { scopes_supported: scopes } = (await metadata.json()) as { scopes_supported: string[] };
    expect(scopes.some((scope) => scope.startsWith('site:'))).toBe(false);
  });

  it('keeps the compact listing of the five tools small', async () => {
    const h = await createAgentApiHarness();
    const tools = (await listed(h, EVERY)).map(compactTool);
    expect(Math.ceil(JSON.stringify(tools).length / 4)).toBeLessThan(1_200);
  });
});

describe('agentkit_api module: reading', () => {
  it('searches with only the read scopes held, for the website audience, with the delegated token', async () => {
    const h = await createAgentApiHarness();
    const subject = await h.token(USER);
    const client = await h.mcp(subject);
    const found = payload(
      await client.callTool({
        name: 'agentkit_api_search',
        arguments: { q: 'notes', limit: 5, includeUnavailable: false },
      }),
    );
    expect(found.operations.map((entry: { id: string }) => entry.id)).toContain('get.notes');
    expect(found).not.toHaveProperty('adminNote');
    expect(h.fake.state.exchanges[0]).toMatchObject({
      scope: 'site:read',
      resource: AGENT_AUDIENCE,
      subject_token: subject,
    });
    const request = h.fake.state.requests[0];
    expect(request).toMatchObject({ method: 'GET', path: '/operations', search: '?q=notes&limit=5' });
    expect(request?.authorization).toMatch(/^Bearer dlg-/);
    expect(request?.authorization).not.toContain(subject);
  });

  it('tells an admin without the admin scope how to ask for it', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER, ADMIN));
    const found = payload(await client.callTool({ name: 'agentkit_api_search', arguments: {} }));
    expect(found.adminNote).toContain('admin: true');
  });

  it('describes an operation and reads it with path and query, never a write scope', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const described = payload(
      await client.callTool({ name: 'agentkit_api_describe', arguments: { operationId: 'get.notes' } }),
    );
    expect(described.operation).toMatchObject({ id: 'get.notes', requiredScope: 'site:read' });
    const read = payload(
      await client.callTool({
        name: 'agentkit_api_read',
        arguments: { operationId: 'get.notes', query: { limit: 2 } },
      }),
    );
    expect(read).toMatchObject({ status: 'completed', data: { ran: 'get.notes' } });
    expect(h.fake.state.requests[1]).toMatchObject({
      method: 'POST',
      path: '/operations/get.notes',
      body: { query: { limit: 2 } },
      idempotencyKey: null,
    });
    expect(h.fake.state.exchanges.map((form) => form.scope)).toEqual(['site:read']);
  });

  it('runs GET operations only, and points a changing GET to the write tool', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const refused = await client.callTool({ name: 'agentkit_api_read', arguments: { operationId: 'patch.profile' } });
    expect(refused.isError).toBe(true);
    expect(payload(refused).error).toMatchObject({ code: 'invalid_arguments' });
    expect(h.fake.state.counts.token).toBe(0);
    const changing = await client.callTool({
      name: 'agentkit_api_read',
      arguments: { operationId: 'get.newsletter.unsubscribe' },
    });
    expect(payload(changing).error).toMatchObject({ code: 'insufficient_scope', scope: 'site:write' });
    expect(payload(changing).error.remediation).toContain('agentkit_api_write');
    expect(h.fake.state.executed).toEqual([]);
  });

  it('refuses an operation id that could leave the operations path', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    for (const operationId of ['..', '../actions/x', 'get/notes']) {
      const result = await client.callTool({ name: 'agentkit_api_describe', arguments: { operationId } });
      expect(result.isError, operationId).toBe(true);
    }
    expect(h.fake.state.counts.api).toBe(0);
  });
});

describe('agentkit_api module: admin step-up', () => {
  it('challenges for the scope a call needs before any exchange', async () => {
    const h = await createAgentApiHarness();
    const cases: [string, string, Record<string, unknown>, string][] = [
      ['skills:read', 'agentkit_api_search', {}, 'site:read'],
      ['skills:read', 'agentkit_api_write', { operationId: 'patch.profile' }, 'site:write'],
      ['site:read', 'agentkit_api_write', { operationId: 'patch.profile' }, 'site:write'],
      [USER, 'agentkit_api_read', { operationId: 'get.admin.users' }, 'site:admin:read'],
      [USER, 'agentkit_api_write', { operationId: 'post.admin.notices' }, 'site:admin:write'],
      // An admin operation whose id does not say so is asked for with `admin: true`.
      [USER, 'agentkit_api_write', { operationId: 'post.articles', admin: true }, 'site:admin:write'],
    ];
    for (const [held, name, args, scope] of cases) {
      const res = await h.raw(await h.token(held, ADMIN), name, args);
      expect(res.status, `${name} ${scope}`).toBe(403);
      expect(res.headers.get('www-authenticate')).toContain(`scope="${scope}"`);
    }
    expect(h.fake.state.counts.token).toBe(0);
  });

  it('runs admin operations once the admin scopes are granted', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(EVERY, ADMIN));
    const users = payload(
      await client.callTool({ name: 'agentkit_api_read', arguments: { operationId: 'get.admin.users' } }),
    );
    expect(users.status).toBe('completed');
    expect(h.fake.state.exchanges[0]?.scope).toBe('site:admin:read site:read');
    const posted = payload(
      await client.callTool({
        name: 'agentkit_api_write',
        arguments: { operationId: 'post.articles', admin: true, body: { title: 'Synthetic' } },
      }),
    );
    expect(posted.status).toBe('completed');
    expect(h.fake.state.exchanges[1]?.scope).toBe('site:admin:write site:write');
    expect(h.fake.state.executed[1]).toEqual({ id: 'post.articles', args: { body: { title: 'Synthetic' } } });
  });

  it('names the admin scope when the website asks for it, and never offers it to a non-admin twice', async () => {
    const h = await createAgentApiHarness();
    const admin = await h.mcp(await h.token(USER, ADMIN));
    const missing = payload(
      await admin.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'post.articles' } }),
    );
    expect(missing.error).toMatchObject({ code: 'insufficient_scope', scope: 'site:admin:write' });
    expect(missing.error.remediation).toContain('admin: true');
    const user = await h.mcp(await h.token(EVERY));
    const refused = payload(
      await user.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'post.articles' } }),
    );
    expect(refused.error).toMatchObject({ code: 'forbidden' });
    expect(refused.error.remediation).toContain('admin role');
  });
});

describe('agentkit_api module: changing', () => {
  it('runs a direct change with the write scope and an idempotency key', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const done = payload(
      await client.callTool({
        name: 'agentkit_api_write',
        arguments: { operationId: 'patch.profile', body: { name: 'Synthetic' } },
      }),
    );
    expect(done).toMatchObject({ status: 'completed', idempotency: { replayed: false } });
    expect(h.fake.state.exchanges[0]?.scope).toBe('site:write');
    expect(h.fake.state.requests[0]).toMatchObject({
      method: 'POST',
      path: '/operations/patch.profile',
      body: { body: { name: 'Synthetic' } },
      idempotencyKey: done.idempotency.key,
    });
    const mine = payload(
      await client.callTool({
        name: 'agentkit_api_write',
        arguments: { operationId: 'patch.profile', idempotencyKey: 'my-key-0001' },
      }),
    );
    expect(mine.idempotency.key).toBe('my-key-0001');
  });

  it('previews a destructive change, then commits it with the returned arguments', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const args = { operationId: 'delete.notes.by-noteId', path: { noteId: 'note-1' } };
    const preview = payload(await client.callTool({ name: 'agentkit_api_write', arguments: args }));
    expect(preview).toMatchObject({ status: 'confirmation_required', preview: { method: 'DELETE' } });
    expect(preview.next).toContain('Show the person the preview');
    expect(preview.confirm).toMatchObject({ tool: 'agentkit_api_write', arguments: args });
    expect(h.fake.state.executed).toEqual([]);
    const done = payload(await client.callTool({ name: 'agentkit_api_write', arguments: preview.confirm.arguments }));
    expect(done.status).toBe('completed');
    expect(h.fake.state.executed).toEqual([{ id: args.operationId, args: { path: args.path } }]);
    expect(h.fake.state.requests[1]?.idempotencyKey).toBe(preview.confirm.arguments.idempotencyKey);
    const stale = payload(await client.callTool({ name: 'agentkit_api_write', arguments: preview.confirm.arguments }));
    expect(stale.error).toMatchObject({ code: 'confirmation_stale' });
    expect(stale.error.remediation).toContain('without confirmationToken');
  });

  it('hands a money change to the person and reports its status only to them', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const prepared = payload(
      await client.callTool({
        name: 'agentkit_api_write',
        arguments: { operationId: 'post.payouts', body: { amount: 1 } },
      }),
    );
    expect(prepared).toMatchObject({ status: 'approval_required' });
    expect(prepared.approvalUrl).toContain(prepared.actionId);
    expect(prepared.next).toContain('Do not call agentkit_api_write again');
    expect(prepared).not.toHaveProperty('confirm');
    expect(h.fake.state.executed).toEqual([]);
    const status = payload(
      await client.callTool({ name: 'agentkit_api_action', arguments: { actionId: prepared.actionId } }),
    );
    expect(status.action).toMatchObject({ status: 'pending', operationId: 'post.payouts' });
    expect(status.next).toContain('Do not poll');
    const other = await h.mcp(await h.token(USER, 'user-2', 'grant-2'));
    const foreign = payload(
      await other.callTool({ name: 'agentkit_api_action', arguments: { actionId: prepared.actionId } }),
    );
    expect(foreign.error).toMatchObject({ code: 'not_found' });
  });
});

describe('agentkit_api module: failures', () => {
  it('points to the typed tool or the website for an operation it cannot run', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const typed = payload(
      await client.callTool({ name: 'agentkit_api_read', arguments: { operationId: 'get.account' } }),
    );
    expect(typed.error).toMatchObject({ code: 'operation_unavailable', details: { tool: 'account_get_overview' } });
    expect(typed.error.remediation).toContain('account_get_overview');
    const excluded = payload(
      await client.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'post.webhooks.demo' } }),
    );
    expect(excluded.error).toMatchObject({
      code: 'operation_unavailable',
      details: { websiteUrl: 'https://site.test/help' },
    });
    const missing = payload(
      await client.callTool({ name: 'agentkit_api_describe', arguments: { operationId: 'get.nothing' } }),
    );
    expect(missing.error.remediation).toContain('agentkit_api_search');
    const readOnly = payload(
      await client.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'post.notes.preview' } }),
    );
    expect(readOnly.error.remediation).toContain('cannot run');
  });

  it("reports an operation's own refusal as such, not as a sign-in problem", async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    h.fake.state.nextResponse = () =>
      Response.json(
        { code: 'operation_failed', error: 'Name is taken', httpStatus: 401, data: { field: 'name' } },
        { status: 401 },
      );
    const result = await client.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'patch.profile' } });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({
      code: 'operation_failed',
      status: 401,
      details: { httpStatus: 401, data: { field: 'name' } },
    });
    expect(payload(result).error.message).toContain('Name is taken');
  });

  it('never calls a change with an unknown outcome safe to repeat', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    const failures: (() => Response | Promise<Response>)[] = [
      () => Response.json({ code: 'operation_failed', error: 'boom', httpStatus: 500 }, { status: 500 }),
      () => Promise.reject(new TypeError('connection reset')),
    ];
    for (const failure of failures) {
      h.fake.state.nextResponse = failure;
      const result = payload(
        await client.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'patch.profile' } }),
      );
      expect(result.error.remediation).toContain('may or may not have happened');
      expect(result.error).not.toHaveProperty('retryable');
      expect(result.error.idempotency.key).toBeTruthy();
      expect(h.audits.at(-1)?.detail).toMatchObject({ outcomeUnknown: true, operationId: 'patch.profile' });
    }
    h.fake.state.nextResponse = () =>
      Response.json({ code: 'rate_limited', error: 'slow down' }, { status: 429, headers: { 'retry-after': '7' } });
    const limited = payload(
      await client.callTool({ name: 'agentkit_api_write', arguments: { operationId: 'patch.profile' } }),
    );
    expect(limited.error).toMatchObject({ code: 'rate_limited', retryable: true, retryAfterSeconds: 7 });
  });

  it('audits the tool, operation and scopes, never arguments, results or tokens', async () => {
    const h = await createAgentApiHarness();
    const client = await h.mcp(await h.token(USER));
    await client.callTool({
      name: 'agentkit_api_write',
      arguments: { operationId: 'patch.profile', body: { name: 'Synthetic-private-value' } },
    });
    expect(h.audits.at(-1)).toMatchObject({
      action: 'agentkit_api.tool.call',
      outcome: 'success',
      target: 'agentkit_api_write',
      detail: { operationId: 'patch.profile', scope: 'site:write', effect: 'destructive', apiRequests: 1 },
    });
    const recorded = JSON.stringify(h.audits);
    expect(recorded).not.toContain('Synthetic-private-value');
    expect(recorded).not.toContain('dlg-');
  });
});
