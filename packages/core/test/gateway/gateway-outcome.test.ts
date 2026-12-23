import { describe, expect, it } from 'vitest';
import { auditRows, createGatewayHarness, onlyAgentSends, payload, standaloneEventOne } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

/**
 * Three connections to the same in-process upstream under different hosts: `upstream.test` always
 * works, `down.test` stops answering anything once `down` is set, and `flaky.test` breaks only the
 * `tools/call` request itself, after the handshake succeeded (the upstream may have run the call).
 */
async function setup() {
  const state = { down: false };
  const reuse = standaloneEventOne();
  const route: { fetch: typeof fetch } = { fetch };
  const h = await createGatewayHarness(
    {},
    {
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname } = new URL(request.url);
        if (hostname === 'down.test' && state.down) throw new TypeError('fetch failed');
        if (hostname === 'flaky.test' && (await request.clone().text()).includes('"tools/call"')) {
          throw new TypeError('fetch failed');
        }
        if (hostname === 'loop.test' && (await request.clone().text()).includes('"tools/call"')) {
          // The upstream received the call, then keeps redirecting it past the allowance.
          return new Response(null, { status: 307, headers: { location: 'https://loop.test/mcp' } });
        }
        if (hostname === 'resume.test' && request.method === 'POST') {
          if ((await request.clone().text()).includes('"tools/call"')) {
            // The upstream answers the call with an event stream that breaks before the result,
            // so the client resumes it with GET requests until the allowance refuses one.
            return new Response('id: e1\ndata: \n\n', {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
        }
        if (hostname === 'reuse.test' && request.method === 'GET') {
          // Never reached at the call's allowance: every resume is refused before it is sent.
          if (request.headers.has('last-event-id')) return new Response('reached', { status: 500 });
          return reuse.answer(request);
        }
        if (hostname === 'reuse.test' && (await request.clone().text()).includes('"tools/call"')) {
          // The call's stream also starts at event 1 and breaks before the result, so its resume
          // carries an id the standalone stream ended with too.
          await reuse.sent();
          return new Response('id: 1\ndata: \n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (hostname === 'resume.test' && request.method === 'GET' && request.headers.has('last-event-id')) {
          return new Response('id: e2\ndata: \n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return route.fetch(request);
      },
    },
  );
  route.fetch = h.upstream.fetch as typeof fetch;
  const manager = await h.token(MANAGE, 'user-1', 'console');
  for (const [name, url] of [
    ['upstream', 'https://upstream.test/mcp'],
    ['down', 'https://down.test/mcp'],
    ['flaky', 'https://flaky.test/mcp'],
    ['loop', 'https://loop.test/mcp'],
    ['resume', 'https://resume.test/mcp'],
    ['reuse', 'https://reuse.test/mcp'],
  ] as const) {
    expect((await h.addConnection(manager, name, url)).status).toBe(201);
  }
  const agent = await h.mcp(await h.token(AGENT));
  const call = async (server: string, tool: string, extra: Record<string, unknown> = {}) =>
    payload(
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server, tool, arguments: { text: 'hi' }, ...extra },
      }),
    );
  return { h, state, reuse, manager, agent, call };
}

describe('upstream failures', () => {
  it('keeps the other connections working while one upstream is down', async () => {
    const { state, agent, call } = await setup();
    state.down = true;
    const failed = await call('down', 'echo');
    // The handshake never got through, so nothing ran upstream and the outcome is known.
    expect(failed.error).toMatchObject({ code: 'transport_error' });
    expect(failed.error.outcome).toBeUndefined();
    const ok = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'still here' } },
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.stringify(ok.content)).toContain('still here');
    const listed = await agent.callTool({ name: 'mcp_list_servers', arguments: {} });
    expect(listed.isError).toBeFalsy();
  });

  it('reports a known outcome when the budget refuses the call while it is still redirected', async () => {
    const { h, call } = await setup();
    const read = await call('loop', 'echo');
    // Every answer was a redirect, so no handler received the call and nothing ran.
    expect(read.error).toMatchObject({ code: 'budget_exceeded' });
    expect(read.error.outcome).toBeUndefined();
    expect(read.error.message).toContain('the refused request was not sent');
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail).not.toHaveProperty('outcomeUnknown');
  });

  it('reports an unknown outcome when the budget refuses a resume after the upstream answered the call', async () => {
    const { h, call } = await setup();
    const startedAt = Date.now();
    const read = await call('resume', 'echo');
    // Ends after the SDK's reconnect delay, not the 30 s upstream deadline.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(read.error).toMatchObject({ code: 'budget_exceeded', outcome: 'unknown', retryable: true });
    expect(read.error.message).toContain('after it answered the tool call');
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail).toMatchObject({
      code: 'budget_exceeded',
      outcomeUnknown: true,
    });
  }, 15_000);

  it('ends at once when the budget refuses a resume whose id the standalone stream also ended with', async () => {
    const { reuse, call } = await setup();
    reuse.reset();
    const startedAt = Date.now();
    const read = await call('reuse', 'echo');
    // The resume may continue the call's own stream, so its refusal ends the call at once rather
    // than after the 30 s upstream deadline.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(read.error).toMatchObject({ code: 'budget_exceeded', outcome: 'unknown', retryable: true });
  }, 15_000);

  it('reports an unknown outcome when the call broke after it was sent, retryable only for a read', async () => {
    const { h, manager, call } = await setup();
    const read = await call('flaky', 'echo');
    expect(read.error).toMatchObject({ code: 'transport_error', outcome: 'unknown', retryable: true });

    const pending = await call('flaky', 'fails');
    expect(pending.status).toBe('approval_required');
    await onlyAgentSends(h);
    const decided = await h.api('POST', `/approvals/${pending.approvalId}/decision`, manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const write = await call('flaky', 'fails', { approvalId: pending.approvalId });
    expect(write.error).toMatchObject({ code: 'transport_error', outcome: 'unknown', retryable: false });
    expect(write.error.remediation).toContain('Check whether its effect happened');
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail).toMatchObject({ outcomeUnknown: true });

    // The approval was single use, so repeating the write needs a new human decision.
    expect((await call('flaky', 'fails', { approvalId: pending.approvalId })).error?.code).not.toBe('transport_error');
  });
});
