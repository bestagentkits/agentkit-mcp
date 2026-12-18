import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import { type DeviceHarness, deviceEnv, errorOf as deviceErrorOf, setupDevice } from './device-harness.js';
import { echoFunction, FUNCTIONS_ON, setupFunctions, TEXT_IN } from './function-harness.js';
import { testFunctionRuntime } from './function-test-runtime.js';
import { auditRows, type Payload, payload } from './gateway-harness.js';
import { SERVER, SHARING_ON, type SharingSetup, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * Rights that end between two nested calls end for the next one (ADR 0043): each nested call checks
 * the caller's grants, policy, workspace membership and device route as they stand when it is made,
 * and answers the code a direct call would answer at that moment.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** A runtime that runs `between` before the code's second tool call. */
function between(action: { current: (() => Promise<void>) | null }): GatewayModuleOptions {
  return {
    functionRuntime: testFunctionRuntime({
      beforeCall: async (index) => {
        if (index === 1 && action.current) await action.current();
      },
    }),
  };
}

/** Source calling `server`/`tool` twice and reporting each code. */
const twice = (server: string, tool: string, args: string) => `async function main(input, tools) {
  const codes = [];
  for (let i = 0; i < 2; i += 1) {
    const r = await tools.call('${server}', '${tool}', ${args});
    codes.push(r.ok ? 'ok' : r.error.code);
  }
  return { said: codes.join(',') };
}`;

describe('reusable functions: revocation between nested calls', () => {
  it('denies the next call once an invoke deny policy lands, as a direct call is denied', async () => {
    const action: { current: (() => Promise<void>) | null } = { current: null };
    const h = await setupFunctions(FUNCTIONS_ON, between(action));
    await h.saveApproved(echoFunction({ source: twice('upstream', 'echo', '{ text: input.text }') }));
    action.current = async () => {
      const res = await h.api('POST', '/policies', h.manager, {
        level: 'tool',
        target: `${h.connectionId}/echo`,
        action: 'invoke',
        effect: 'deny',
      });
      expect(res.status).toBeLessThan(300);
    };
    const result = await h.call({ name: 'say', input: { text: 'x' } });
    expect(result.structuredContent?.output).toEqual({ said: 'ok,policy_denied' });
    expect(h.upstreamCalls).toEqual(['echo']);
    const direct = await h.agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'x' } },
    });
    expect(payload(direct).error.code).toBe('policy_denied');
  });

  it('stops the run once its version is rolled back, before the next call', async () => {
    const action: { current: (() => Promise<void>) | null } = { current: null };
    const h = await setupFunctions(FUNCTIONS_ON, between(action));
    const v1 = await h.saveApproved(echoFunction());
    const { name: _name, ...next } = echoFunction({ source: twice('upstream', 'echo', '{ text: input.text }') });
    await h.versionApproved(v1.functionId as string, next);
    action.current = async () => {
      const rolled = await h.api('POST', `/functions/${v1.functionId}/rollback`, h.manager, { version: 1 });
      expect(rolled.status).toBe(200);
    };
    const result = await h.call({ name: 'say', input: { text: 'x' } });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({ code: 'function_revoked', details: { version: 2 } });
    expect(h.upstreamCalls).toEqual(['echo']);
    expect((await auditRows(h, 'gateway.function.call')).at(-1)).toMatchObject({
      outcome: 'denied',
      detail: { code: 'function_revoked' },
    });
  });

  it('stops the run once the caller token expires, sending nothing more', async () => {
    const action: { current: (() => Promise<void>) | null } = { current: null };
    const h = await setupFunctions(FUNCTIONS_ON, between(action));
    await h.saveApproved(echoFunction({ source: twice('upstream', 'echo', '{ text: input.text }') }));
    const later = Date.now() + 24 * 3600_000;
    action.current = async () => {
      vi.spyOn(Date, 'now').mockReturnValue(later);
    };
    const result = await h.call({ name: 'say', input: { text: 'x' } });
    expect(payload(result).error.code).toBe('token_expired');
    expect(h.upstreamCalls).toEqual(['echo']);
  });

  it('refuses the next shared call once the member is removed from the workspace, as a direct call is', async () => {
    const action: { current: (() => Promise<void>) | null } = { current: null };
    const h: SharingSetup = await sharingSetup({
      env: { ...SHARING_ON, ...FUNCTIONS_ON },
      moduleOptions: between(action),
    });
    const ws = await sharedWorkspace(h);
    expect((await ws.delegate({ member: 'alice' })).status).toBe(201);
    const alice = await h.manage('alice');
    const aliceReview = await h.manage('alice', 'console-review');
    const saved = await h.api('POST', '/functions', alice, {
      name: 'who',
      source: twice(SERVER, 'whoami', '{}'),
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { said: { type: 'string' } }, required: ['said'] },
      tools: [{ server: SERVER, tool: 'whoami' }],
    });
    expect(saved.status).toBe(201);
    const { functionId, digest } = saved.json.version;
    const approve = (path: string) => h.api('POST', path, aliceReview, { digest });
    expect((await approve(`/functions/${functionId}/versions/1/approve`)).status).toBe(200);
    action.current = async () => {
      expect((await h.api('DELETE', `/api-workspaces/${ws.id}/members/alice`, h.owner)).status).toBeLessThan(300);
    };
    const agent = await h.agentOf('alice');
    const result = await agent.callTool({ name: 'mcp_call_function', arguments: { name: 'who', input: {} } });
    const direct = await h.call('alice', 'whoami', {});
    const directCode = payload(direct).error.code as string;
    expect(directCode).toBe('server_not_found');
    expect(payload(result).output).toEqual({ said: `ok,${directCode}` });
    expect(h.sent()).toHaveLength(1);
  });

  describe('device route', () => {
    let d: DeviceHarness | undefined;
    afterEach(() => {
      d?.restoreTiming();
      d = undefined;
    });

    it('refuses the next device call once the device is revoked, as a direct call is', async () => {
      const action: { current: (() => Promise<void>) | null } = { current: null };
      d = await setupDevice({ vars: deviceEnv(FUNCTIONS_ON), moduleOptions: between(action) });
      const h = d;
      const device = await h.enrollDevice();
      expect((await h.personalRoute(device.id)).status).toBe(200);
      await h.approveAll(h.connectionId);
      const saved = await h.api('POST', '/functions', h.manager, {
        name: 'user',
        source: twice('billing', 'get_user', "{ id: '42' }"),
        inputSchema: TEXT_IN,
        outputSchema: { type: 'object', properties: { said: { type: 'string' } }, required: ['said'] },
        tools: [{ server: 'billing', tool: 'get_user' }],
      });
      expect(saved.status).toBe(201);
      const { functionId, digest } = saved.json.version;
      const approved = await h.api('POST', `/functions/${functionId}/versions/1/approve`, h.reviewer, { digest });
      expect(approved.status).toBe(200);
      action.current = async () => {
        expect((await h.api('POST', `/api-devices/${device.id}/revoke`, h.manager)).status).toBe(200);
      };
      const running = h.agent.callTool({
        name: 'mcp_call_function',
        arguments: { name: 'user', input: { text: 'x' } },
      });
      await device.pollOnce(2000);
      const result = (await running) as { structuredContent?: Payload };
      const direct = await h.call('get_user', { id: '42' });
      const directCode = deviceErrorOf(direct).code as string;
      expect(directCode).toMatch(/^device_/);
      expect(result.structuredContent?.output).toEqual({ said: `ok,${directCode}` });
      expect(h.counts).toEqual({ gatewaySends: 0, deviceSends: 1 });
    });
  });
});
