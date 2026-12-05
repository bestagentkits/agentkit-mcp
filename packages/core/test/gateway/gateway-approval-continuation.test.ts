import { describe, expect, it } from 'vitest';
import { RESOURCE, rpc } from '../helpers.js';
import { auditRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const PAGE = 'https://as.test/account/mcp/approvals';
const URL_ELICITATION = { elicitation: { url: {} } };

async function setup(env: Record<string, string> = {}) {
  const h = await createGatewayHarness(env, { approvalWaitMs: 0 });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const agent = await h.token(AGENT, 'user-1', 'client-1', { grant_id: 'grant-1' });
  return { ...h, manager, agent, connectionId: added.json.connection.id as string };
}

type Harness = Awaited<ReturnType<typeof setup>>;

const pageUrl = (id: string) => `${PAGE}/${id}?resource=${encodeURIComponent(RESOURCE)}`;

/** One `tools/call` on the 2026-07-28 wire, the client's capabilities in the request envelope. */
async function modernCall(
  h: Harness,
  token: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = URL_ELICITATION,
): Promise<Payload> {
  const request = rpc('tools/call', {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  const res = await h.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': String(params.name),
    },
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : text;
  return JSON.parse(json ?? '{}') as Payload;
}

const call = (args: Record<string, unknown> = { text: 'go' }) => ({
  name: 'mcp_call_tool',
  arguments: { server: 'upstream', tool: 'fails', arguments: args },
});

const retry = (
  requestState: string,
  args: Record<string, unknown> = { text: 'go' },
  action: 'accept' | 'decline' | 'cancel' = 'accept',
) => ({ ...call(args), requestState, inputResponses: { approval: { action } } });

async function held(h: Harness) {
  const first = await modernCall(h, h.agent, call());
  expect(first.result.resultType).toBe('input_required');
  const approvalId = new URL(first.result.inputRequests.approval.params.url).pathname.split('/').at(-1) as string;
  return { first, approvalId, requestState: first.result.requestState as string };
}

const errorCode = (response: Payload) => payload(response.result).error?.code;

/** Calls that reached the upstream: every audited invoke that was not refused or held. */
async function upstreamCalls(h: Harness): Promise<number> {
  const rows = await auditRows(h, 'gateway.tool.invoke');
  return rows.filter((r) => r.outcome !== 'denied' && r.outcome !== 'approval_required').length;
}

describe('approval continuation: website fallback', () => {
  it('links the approval page on every approval_required answer', async () => {
    const h = await setup();
    const client = await h.mcp(h.agent);
    const pending = payload(await client.callTool(call()));
    expect(pending).toMatchObject({ status: 'approval_required', approvalUrl: pageUrl(pending.approvalId) });
    await client.close();

    // A 2026-07-28 client that did not declare URL elicitation gets the same JSON answer.
    const modern = await modernCall(h, h.agent, call({ text: 'other' }), {});
    const answer = payload(modern.result);
    expect(answer).toMatchObject({ status: 'approval_required', approvalUrl: pageUrl(answer.approvalId) });
  });

  it('uses APPROVAL_PAGE_URL when the deployment names its own page', async () => {
    const h = await setup({ APPROVAL_PAGE_URL: 'https://approve.example/held/' });
    const client = await h.mcp(h.agent);
    const pending = payload(await client.callTool(call()));
    expect(pending.approvalUrl).toBe(
      `https://approve.example/held/${pending.approvalId}?resource=${encodeURIComponent(RESOURCE)}`,
    );
    await client.close();
  });

  it('shows the person the exact call while it waits, and only to its owner', async () => {
    const h = await setup();
    const { approvalId } = await held(h);
    const read = await h.api('GET', `/approvals/${approvalId}`, h.manager);
    expect(read.status).toBe(200);
    expect(read.json.approval).toMatchObject({
      id: approvalId,
      status: 'pending',
      connectionName: 'upstream',
      toolName: 'fails',
      requesterClientId: 'client-1',
      arguments: { text: 'go' },
      tool: { current: true },
    });
    const stranger = await h.api('GET', `/approvals/${approvalId}`, await h.token(MANAGE, 'user-2', 'console'));
    expect(stranger.status).toBe(404);
    expect((await h.api('GET', '/approvals/nope', h.manager)).status).toBe(404);

    // A decided-then-consumed approval no longer carries its arguments.
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });
    expect((await h.api('GET', `/approvals/${approvalId}`, h.manager)).json.approval.arguments).toBeNull();
  });

  it('keeps no arguments too large for the page, and never shows ones that fail the digest', async () => {
    const h = await setup();
    const big = { text: 'x'.repeat(17 * 1024) };
    const first = await modernCall(h, h.agent, call(big));
    const id = new URL(first.result.inputRequests.approval.params.url).pathname.split('/').at(-1);
    const read = await h.api('GET', `/approvals/${id}`, h.manager);
    expect(read.json.approval).toMatchObject({ status: 'pending', arguments: null });

    const { approvalId } = await held(h);
    await h.db.prepare('UPDATE approvals SET args_digest = ? WHERE id = ?').bind('sha256:other', approvalId).run();
    expect((await h.api('GET', `/approvals/${approvalId}`, h.manager)).json.approval.arguments).toBeNull();
  });

  it('clears the arguments of a denied approval', async () => {
    const h = await setup();
    const { approvalId } = await held(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'denied' });
    const row = await h.db
      .prepare('SELECT args_sealed FROM approvals WHERE id = ?')
      .bind(approvalId)
      .first<{ args_sealed: string | null }>();
    expect(row?.args_sealed).toBeNull();
  });
});

describe('approval continuation: in-band (URL elicitation)', () => {
  it('asks in-band, waits for the decision, then runs the exact call once', async () => {
    const h = await setup();
    const { first, approvalId, requestState } = await held(h);
    expect(first.result.inputRequests.approval).toEqual({
      method: 'elicitation/create',
      params: { mode: 'url', url: pageUrl(approvalId), message: expect.stringContaining('needs your approval') },
    });
    expect(first.result.requestState).not.toContain(approvalId);

    // Accepted in the client but not decided yet: asked again with the same page and a fresh state.
    const early = await modernCall(h, h.agent, retry(requestState));
    expect(early.result.resultType).toBe('input_required');
    expect(early.result.inputRequests.approval.params).toMatchObject({
      url: pageUrl(approvalId),
      message: expect.stringContaining('still waiting'),
    });

    const approved = await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(approved.status).toBe(200);
    const done = await modernCall(h, h.agent, retry(early.result.requestState));
    expect(done.result.isError).toBe(true); // the upstream `fails` tool answers isError itself
    expect(done.result.content).toEqual([{ type: 'text', text: 'tool failed' }]);
    expect(await upstreamCalls(h)).toBe(1);

    // The same state again is a replay of a consumed approval.
    expect(errorCode(await modernCall(h, h.agent, retry(requestState)))).toBe('approval_invalid');
    expect(await upstreamCalls(h)).toBe(1);

    const consumes = await auditRows(h, 'gateway.approval.consume');
    expect(consumes.map((r) => `${r.outcome}:${r.detail.reason ?? ''}`)).toEqual(['success:', 'denied:not_approved']);
    const invokes = await auditRows(h, 'gateway.tool.invoke');
    expect(invokes.filter((r) => r.outcome === 'approval_required').map((r) => r.detail.inBand)).toEqual([true, true]);
  });

  it('refuses a state for other arguments, another caller, or tampered with', async () => {
    const h = await setup();
    const { approvalId, requestState } = await held(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });

    expect(errorCode(await modernCall(h, h.agent, retry(requestState, { text: 'changed' })))).toBe('approval_invalid');
    const otherGrant = await h.token(AGENT, 'user-1', 'client-1', { grant_id: 'grant-2' });
    expect(errorCode(await modernCall(h, otherGrant, retry(requestState)))).toBe('approval_invalid');
    // Another owner cannot even resolve the server; the state opens only under its own owner anyway.
    const otherOwner = await h.token(AGENT, 'user-2', 'client-1', { grant_id: 'grant-1' });
    expect(errorCode(await modernCall(h, otherOwner, retry(requestState)))).toBe('server_not_found');
    const tampered = `${requestState.slice(0, -6)}AAAAAA`;
    expect(errorCode(await modernCall(h, h.agent, retry(tampered)))).toBe('approval_invalid');
    expect(errorCode(await modernCall(h, h.agent, retry('x'.repeat(5000))))).toBe('approval_invalid');

    const reasons = (await auditRows(h, 'gateway.approval.consume')).map((r) => r.detail.reason);
    expect(reasons).toEqual(Array(4).fill('invalid_state'));
    // None of them used the approval: the bound call still runs once.
    const done = await modernCall(h, h.agent, retry(requestState));
    expect(done.result.content).toEqual([{ type: 'text', text: 'tool failed' }]);
  });

  it('answers approval_denied for a denied call and never reaches the upstream', async () => {
    const h = await setup();
    const { approvalId, requestState } = await held(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'denied' });
    expect(errorCode(await modernCall(h, h.agent, retry(requestState)))).toBe('approval_denied');
    expect(await upstreamCalls(h)).toBe(0);
    expect((await auditRows(h, 'gateway.approval.consume')).at(-1)?.detail.reason).toBe('denied');
  });

  it('leaves the approval pending when the person declines in the client', async () => {
    const h = await setup();
    const { approvalId, requestState } = await held(h);
    for (const action of ['decline', 'cancel'] as const) {
      const declined = payload((await modernCall(h, h.agent, retry(requestState, { text: 'go' }, action))).result);
      expect(declined.error.code).toBe('approval_declined');
      expect(declined.error.remediation).toContain(pageUrl(approvalId));
    }
    expect((await h.api('GET', `/approvals/${approvalId}`, h.manager)).json.approval.status).toBe('pending');
  });

  it('refuses an approval whose tool changed after the decision', async () => {
    const h = await setup();
    const { approvalId, requestState } = await held(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });
    const fails = h.tools.current.find((tool) => tool.name === 'fails');
    if (fails) fails.description = 'A different tool now';
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const tool = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items.find(
      (t: { name: string }) => t.name === 'fails',
    );
    await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(errorCode(await modernCall(h, h.agent, retry(requestState)))).toBe('approval_invalid');
    expect((await auditRows(h, 'gateway.approval.consume')).at(-1)?.detail.reason).toBe('mismatch');
    expect(await upstreamCalls(h)).toBe(0);
  });

  it('keeps the approval page answer for a client that cannot run URL elicitation', async () => {
    const h = await setup();
    const form = await modernCall(h, h.agent, call(), { elicitation: { form: {} } });
    expect(payload(form.result)).toMatchObject({ status: 'approval_required' });
  });
});
